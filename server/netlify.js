// 在 Netlify 執行：主機沒有固定硬碟，所以每次寫入都把 SQLite 存回 Netlify Blobs。
// 存檔時比對版本；別的請求先寫入時，重新載入最新資料再執行一次，不會互相覆蓋。
import crypto from 'node:crypto'; import fs from 'node:fs'; import http from 'node:http'; import os from 'node:os'; import path from 'node:path'; import zlib from 'node:zlib';
import Anthropic from '@anthropic-ai/sdk';
import { createApp } from './core.js';

const DB = 'app.db', TRIES = 8, KEEP = 14;
const FILE = /^\/api\/files\/([\da-f-]{36})$/;
const json = (status, error, code) => new Response(JSON.stringify({ error, code }), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

// 操作次數限制等暫存資料要跨執行個體共用。鍵值先雜湊，資料庫裡不會出現 IP 位址
const memoTable = (secret) => (db, name) => {
  db.exec('CREATE TABLE IF NOT EXISTS memo(k TEXT PRIMARY KEY, v TEXT NOT NULL, until INTEGER NOT NULL)');
  const key = (k) => crypto.createHmac('sha256', secret).update(`${name}:${k}`).digest('base64url');
  return { size: 0, clear() {}, get(k) { const r = db.prepare('SELECT v FROM memo WHERE k=? AND until>?').get(key(k), Date.now()); return r && JSON.parse(r.v); },
    set(k, v) { const now = Date.now(); db.prepare('DELETE FROM memo WHERE until<=?').run(now); db.prepare('INSERT OR REPLACE INTO memo VALUES(?,?,?)').run(key(k), JSON.stringify(v), v?.until ?? now + 36e5); return this; } };
};

// Netlify 指令只能讀寫文字檔，所以備份存成 base64，還原時也接受 base64
const unpack = (d) => { const b = Buffer.from(d); return zlib.gunzipSync(b[0] === 0x1f && b[1] === 0x8b ? b : Buffer.from(b.toString(), 'base64')); };

export function createHost(site, { store, env = process.env, aiClient } = {}) {
  if (!env.SETUP_CODE || env.SETUP_CODE.length < 16) throw new Error('請設定 SETUP_CODE（至少 16 個字）。');
  const appEnv = { ...env, NODE_ENV: 'production', TRUST_PROXY: '1', MAX_UPLOAD: '4mb', NO_BACKGROUND: '1' };
  let cur = null, queue = Promise.resolve();
  const drop = async () => { const c = cur; cur = null; if (!c) return; c.srv.closeAllConnections(); await new Promise((r) => c.srv.close(r)); c.s.close(); fs.rmSync(c.dir, { recursive: true, force: true }); };
  // 重試時沿用同一次請求已經拿到的 AI 回覆，不重複付費
  const realAI = () => aiClient ?? (env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 50000, maxRetries: 0 }) : null);
  let replies = new Map(), ai;
  const memoAI = () => { ai ??= realAI(); return ai && { beta: { messages: { create: (p) => { const k = JSON.stringify(p); if (!replies.has(k)) replies.set(k, ai.beta.messages.create(p)); return replies.get(k); } } } }; };

  async function load() {
    const r = await store.getWithMetadata(DB, { type: 'arrayBuffer', ...(cur?.etag && { etag: cur.etag }) });
    if (cur?.etag && r && !r.data) return;
    if (r && !r.data) throw new Error('讀不到資料庫內容');
    await drop();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-')); if (r) fs.writeFileSync(path.join(dir, DB), unpack(r.data));
    const files = { added: [], removed: [] };
    const s = createApp(site, { dataDir: dir, distDir: 'none', env: appEnv, aiClient: memoAI(), memo: memoTable(env.SETUP_CODE), files });
    const srv = await new Promise((ok, no) => { const x = s.app.listen(0, '127.0.0.1', () => ok(x)); x.on('error', no); });
    cur = { s, srv, dir, files, etag: r?.etag, base: r ? changes(s) : -1 };
  }
  const changes = (s) => s.ctx.db.prepare('SELECT total_changes() n').get().n;
  // 有變更才存檔。回傳 false 代表別人先寫入了
  async function commit() {
    const n = changes(cur.s); if (n === cur.base) return true;
    const { added, removed } = cur.files; const put = added.filter((id) => !removed.includes(id));
    await Promise.all(put.map((id) => store.set('files/' + id, fs.readFileSync(path.join(cur.dir, 'uploads', id)))));
    const r = await store.set(DB, zlib.gzipSync(cur.s.ctx.db.serialize(), { level: 1 }), cur.etag ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (!r?.modified) { await Promise.allSettled(put.map((id) => store.delete('files/' + id))); return false; }
    cur.etag = r.etag; cur.base = n; await Promise.allSettled(removed.filter((id) => !put.includes(id)).map((id) => store.delete('files/' + id))); added.length = removed.length = 0; return true;
  }
  async function transact(fn) {
    replies = new Map();
    for (let i = 0; i < TRIES; i++) {
      if (i) await new Promise((r) => setTimeout(r, Math.random() * 60 * 2 ** Math.min(i, 5)));
      try { await load(); const out = await fn(cur); if (await commit()) return out; await drop(); } catch (e) { await drop(); throw e; }
    }
    return null;
  }
  // 同一個執行個體一次只處理一個請求
  const lock = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
  const send = (c, req, body, ip) => new Promise((ok, no) => {
    const u = new URL(req.url); const headers = Object.fromEntries(req.headers); for (const h of ['connection', 'transfer-encoding', 'content-length', 'expect', 'accept-encoding']) delete headers[h];
    headers.host = u.host; headers['x-forwarded-for'] = ip; if (body.length) headers['content-length'] = body.length;
    const r = http.request({ host: '127.0.0.1', port: c.srv.address().port, method: req.method, path: u.pathname + u.search, headers }, (res) => { const parts = []; res.on('data', (b) => parts.push(b)); res.on('error', no); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) })); });
    r.on('error', no); r.end(body);
  });

  async function handle(req, { ip = '0.0.0.0' } = {}) {
    try {
      const body = Buffer.from(await req.arrayBuffer());
      const r = await lock(() => transact(async (c) => {
        const id = FILE.exec(new URL(req.url).pathname)?.[1];
        if (id) { const f = path.join(c.dir, 'uploads', id); if (!fs.existsSync(f)) { const b = await store.get('files/' + id, { type: 'arrayBuffer' }); if (b) fs.writeFileSync(f, Buffer.from(b)); } }
        return send(c, req, body, ip);
      }));
      if (!r) return json(503, '同時使用的人太多，請再試一次。', 'BUSY');
      const h = new Headers(); for (const [k, v] of Object.entries(r.headers)) if (!['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'date'].includes(k)) for (const x of [v].flat()) h.append(k, x);
      if (!h.has('cache-control')) h.set('Cache-Control', 'no-store');
      return new Response([204, 304].includes(r.status) ? null : r.body, { status: r.status, headers: h });
    } catch (e) { console.error(e); return json(500, '伺服器發生錯誤，請稍後再試。', 'ERROR'); }
  }
  // 每天備份資料庫並保留最近 14 份，再執行各站的例行工作
  async function backup() {
    const b = await store.get(DB, { type: 'arrayBuffer' }); if (!b) return null;
    const key = 'backups/' + new Date().toISOString().slice(0, 10); await store.set(key, zlib.gzipSync(unpack(b)).toString('base64'));
    const old = (await store.list({ prefix: 'backups/' })).blobs.map((x) => x.key).sort().slice(0, -KEEP); await Promise.all(old.map((k) => store.delete(k))); return key;
  }
  const upkeep = () => lock(() => transact((c) => site.upkeep?.(c.s.ctx)));
  return { handle, backup, upkeep, close: () => lock(drop) };
}
