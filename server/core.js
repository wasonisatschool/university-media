import express from 'express';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createAI } from './ai.js';
import { HttpError, validate } from './http.js';
import { CMS_SCHEMA, installCms } from './cms.js';

const scrypt = promisify(crypto.scrypt);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const SESSION_DAYS = 7;
const DUMMY = 'AAAAAAAAAAAAAAAAAAAAAA==:' + Buffer.alloc(64).toString('base64');
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64')}:${(await scrypt(pw, salt, 64)).toString('base64')}`;
}
export async function checkPassword(pw, stored) {
  const [s, h] = stored.split(':');
  return crypto.timingSafeEqual(await scrypt(pw, Buffer.from(s, 'base64'), 64), Buffer.from(h, 'base64'));
}
const FILE_TYPES = {
  '.pdf': ['application/pdf', (b) => b.subarray(0, 5).toString() === '%PDF-'],
  '.png': ['image/png', (b) => b.subarray(1, 4).toString() === 'PNG'],
  '.jpg': ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8],
  '.jpeg': ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8],
  '.webp': ['image/webp', (b) => b.subarray(8, 12).toString() === 'WEBP'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', (b) => b.subarray(0, 2).toString() === 'PK'],
  '.txt': ['text/plain; charset=utf-8', (b) => !b.includes(0)],
};
const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', pw TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS links(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, target TEXT, detail TEXT, at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS ai_usage(id INTEGER PRIMARY KEY, month TEXT NOT NULL, user_id INTEGER, feature TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cost REAL NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL, scope TEXT NOT NULL, scope_id INTEGER, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));`;

// site: { schema, roles, adminRole, registerRoles, routes(ctx), canReadFile(ctx,user,file) }
export function createApp(site, { dataDir = 'data', aiClient, env = process.env, distDir = 'dist', memo = () => new Map(), files } = {}) {
  const memory = dataDir === ':memory:';
  const uploadDir = memory ? fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'site-')) : path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const db = new Database(memory ? ':memory:' : path.join(dataDir, 'app.db'));
  db.pragma('journal_mode = WAL'); db.pragma('foreign_keys = ON');
  db.exec(BASE_SCHEMA + (site.cms ? CMS_SCHEMA : '') + (site.schema ?? ''));
  const ai = createAI({ db, client: aiClient, env });
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', Number(env.TRUST_PROXY));
  const secure = env.NODE_ENV === 'production' && env.COOKIE_INSECURE !== '1';

  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; media-src 'self' blob: https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" });
    // 寫入請求只接受同源，搭配 SameSite cookie 防止 CSRF
    if (!['GET', 'HEAD'].includes(req.method)) {
      const o = req.get('origin'); let ok = !o;
      try { ok ||= new URL(o).host === req.get('host') || (env.DEV_ORIGIN && o === env.DEV_ORIGIN); } catch { ok = false; }
      if (!ok) return next(new HttpError(403, '不允許的來源。', 'ORIGIN'));
    }
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => {
    const raw = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
    req.user = raw ? db.prepare("SELECT u.id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.status='active'").get(sha(raw), Date.now()) ?? null : null;
    next();
  });

  const audit = (user, action, target = null, detail = null) => db.prepare('INSERT INTO audit(user_id,action,target,detail) VALUES(?,?,?,?)').run(user?.id ?? null, action, target && String(target), detail && JSON.stringify(detail));
  const need = (...roles) => (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, '請先登入。', 'AUTH'));
    if (roles.length && !roles.includes(req.user.role)) return next(new HttpError(403, '你沒有這項權限。', 'FORBIDDEN'));
    next();
  };
  const hits = memo(db, 'hits');
  const limit = (name, max, minutes) => (req, _res, next) => {
    const now = Date.now(), k = `${name}:${req.ip}`; let h = hits.get(k);
    if (hits.size > 10000) for (const [kk, vv] of hits) if (vv.until < now) hits.delete(kk);
    if (!h || h.until < now) h = { n: 0, until: now + minutes * 60000 };
    h.n++; if (h.n <= max + 1) hits.set(k, h);
    next(h.n > max ? new HttpError(429, '操作太頻繁，請稍後再試。', 'RATE') : undefined);
  };
  const startSession = (res, id) => {
    const t = crypto.randomBytes(32).toString('base64url');
    db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(t), id, Date.now() + SESSION_DAYS * 864e5);
    res.cookie('sid', t, { httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_DAYS * 864e5, path: '/' });
  };
  const userSpec = { email: { label: '電子郵件', type: 'email', required: true, max: 200 }, name: { label: '姓名', required: true, max: 60 }, password: { label: '密碼', required: true, min: 10, max: 200 } };
  const addUser = async (b, role) => {
    const hash = await hashPassword(b.password);
    try { return db.prepare('INSERT INTO users(email,name,role,pw) VALUES(?,?,?,?)').run(b.email.toLowerCase(), b.name, role, hash).lastInsertRowid; }
    catch (e) { if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new HttpError(409, '這個電子郵件已經註冊。', 'DUPLICATE', { email: '這個電子郵件已經註冊' }); throw e; }
  };
  const admins = () => db.prepare("SELECT COUNT(*) n FROM users WHERE role=? AND status='active'").get(site.adminRole).n;
  // 第一位管理員：主控台印出一次性設定碼，不使用預設密碼
  let setupCode = admins() ? null : env.SETUP_CODE || crypto.randomBytes(12).toString('base64url');

  const api = express.Router();
  api.get('/session', (req, res) => res.json({ user: req.user, needsSetup: Boolean(setupCode), registerRoles: site.registerRoles ?? [], ai: { configured: ai.status().configured } }));
  api.post('/setup', limit('setup', 10, 15), async (req, res) => {
    if (!setupCode) throw new HttpError(409, '管理員已經建立。');
    if (sha(String(req.body?.code ?? '')) !== sha(setupCode)) throw new HttpError(400, '設定碼不正確。', 'VALIDATION', { code: '設定碼不正確' });
    const b = validate(req.body, userSpec); const code = setupCode; setupCode = null;
    try { const id = await addUser(b, site.adminRole); audit({ id }, 'setup'); startSession(res, id); res.status(201).json({ ok: true }); } catch (e) { setupCode = code; throw e; }
  });
  api.post('/register', limit('register', 10, 60), async (req, res) => {
    const role = req.body?.role ?? site.registerRoles?.[0];
    if (!site.registerRoles?.includes(role)) throw new HttpError(403, '這個網站不開放自行註冊。', 'FORBIDDEN');
    const id = await addUser(validate(req.body, userSpec), role);
    site.onRegister?.({ db }, id, role); audit({ id }, 'register'); startSession(res, id); res.status(201).json({ ok: true });
  });
  api.post('/login', limit('login', 10, 15), async (req, res) => {
    const b = validate(req.body, { email: { label: '電子郵件', required: true }, password: { label: '密碼', required: true } });
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(b.email.toLowerCase());
    const ok = await checkPassword(b.password, u?.pw ?? DUMMY);
    if (!u || !ok || u.status !== 'active') throw new HttpError(401, '電子郵件或密碼不正確。', 'LOGIN');
    startSession(res, u.id); audit(u, 'login'); res.json({ ok: true });
  });
  api.post('/logout', (req, res) => {
    const raw = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (raw) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(raw));
    res.clearCookie('sid', { path: '/' }); res.json({ ok: true });
  });
  api.put('/me', need(), async (req, res) => {
    const b = validate(req.body, { name: userSpec.name, currentPassword: { label: '目前密碼' }, newPassword: { label: '新密碼', min: 10, max: 200 } });
    if (b.newPassword) {
      const { pw } = db.prepare('SELECT pw FROM users WHERE id=?').get(req.user.id);
      if (!b.currentPassword || !(await checkPassword(b.currentPassword, pw))) throw new HttpError(400, '目前密碼不正確。', 'VALIDATION', { currentPassword: '目前密碼不正確' });
      db.prepare('UPDATE users SET pw=? WHERE id=?').run(await hashPassword(b.newPassword), req.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.user.id); startSession(res, req.user.id);
    }
    db.prepare('UPDATE users SET name=? WHERE id=?').run(b.name, req.user.id); res.json({ ok: true });
  });

  // 刪除帳號：清掉姓名、信箱和密碼。各站在 onDelete 決定要刪哪些個人內容
  const eraseUser = (id) => { db.prepare("UPDATE users SET name='已刪除的使用者',email=?,status='deleted',pw=? WHERE id=?").run(`deleted-${id}@invalid`, DUMMY, id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(id); db.prepare('DELETE FROM links WHERE user_id=?').run(id); };
  api.post('/me/delete', need(), limit('delme', 10, 15), async (req, res) => {
    const b = validate(req.body, { password: { label: '密碼', required: true, max: 200 } }); const { pw } = db.prepare('SELECT pw FROM users WHERE id=?').get(req.user.id);
    if (!(await checkPassword(b.password, pw))) throw new HttpError(400, '請檢查標示的欄位。', 'VALIDATION', { password: '密碼不正確' });
    const files = db.transaction(() => { if (req.user.role === site.adminRole && admins() <= 1) throw new HttpError(409, '你是唯一的管理員。請先指定另一位管理員，再刪除帳號。'); const f = site.onDelete?.(ctx, req.user) ?? []; eraseUser(req.user.id); audit(req.user, 'user.selfdelete', req.user.id); return f; })();
    files.forEach(removeFile); res.clearCookie('sid', { path: '/' }); res.json({ ok: true });
  });
  api.get('/me/export', need(), limit('export', 10, 60), (req, res) => { const { id } = req.user; res.attachment('my-data.json').json({ 匯出時間: new Date().toISOString(), 帳號: db.prepare('SELECT email,name,role,created_at FROM users WHERE id=?').get(id), ...(site.cms && { 我寫的內容: db.prepare('SELECT type,title,summary,body,status,created_at,updated_at FROM content WHERE author_id=?').all(id) }), ...site.exportData?.(ctx, req.user) }); });

  const admin = need(site.adminRole);
  const passwordLink = (id) => { const t = crypto.randomBytes(24).toString('base64url'); db.prepare('DELETE FROM links WHERE user_id=? OR expires<?').run(id, Date.now()); db.prepare('INSERT INTO links VALUES(?,?,?)').run(sha(t), id, Date.now() + 48 * 36e5); return `/set-password#${t}`; };
  api.post('/set-password', limit('setpw', 10, 15), async (req, res) => {
    const b = validate(req.body, { token: { label: '連結', required: true, max: 100 }, password: userSpec.password });
    const hash = await hashPassword(b.password);
    const id = db.transaction(() => { const l = db.prepare("SELECT l.user_id FROM links l JOIN users u ON u.id=l.user_id WHERE l.token=? AND l.expires>? AND u.status='active'").get(sha(b.token), Date.now()); if (!l) throw new HttpError(410, '這個連結已經用過或過期，請管理員重新產生。', 'LINK');
      db.prepare('DELETE FROM links WHERE user_id=?').run(l.user_id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(l.user_id); db.prepare('UPDATE users SET pw=? WHERE id=?').run(hash, l.user_id); return l.user_id; })();
    startSession(res, id); audit({ id }, 'user.password'); res.json({ ok: true });
  });
  api.post('/admin/users/:id/link', admin, (req, res) => { if (!db.prepare("SELECT 1 FROM users WHERE id=? AND status='active'").get(req.params.id)) throw new HttpError(404, '找不到啟用中的使用者。'); audit(req.user, 'user.link', req.params.id); res.json({ path: passwordLink(req.params.id) }); });
  // 管理員刪除帳號：保留對方建立的內容
  api.delete('/admin/users/:id', admin, (req, res) => {
    const u = db.prepare("SELECT * FROM users WHERE id=? AND status<>'deleted'").get(req.params.id); if (!u) throw new HttpError(404, '找不到使用者。');
    if (u.id === req.user.id) throw new HttpError(409, '不能刪除自己的帳號。');
    eraseUser(u.id); audit(req.user, 'user.delete', u.id); res.json({ ok: true });
  });
  api.get('/admin/users', admin, (_q, res) => res.json(db.prepare("SELECT id,email,name,role,status,created_at FROM users WHERE status<>'deleted' ORDER BY id").all()));
  api.post('/admin/users', admin, async (req, res) => {
    // 沒填密碼就產生一次性連結，由本人自行設定
    const b = validate(req.body, { ...userSpec, password: { ...userSpec.password, required: false }, role: { label: '角色', required: true, oneOf: site.roles } });
    const invite = !b.password; if (invite) b.password = crypto.randomBytes(24).toString('base64url');
    const id = await addUser(b, b.role); site.onRegister?.({ db }, id, b.role); audit(req.user, 'user.create', id); res.status(201).json({ id, ...(invite && { path: passwordLink(id) }) });
  });
  api.patch('/admin/users/:id', admin, (req, res) => {
    const u = db.prepare("SELECT * FROM users WHERE id=? AND status<>'deleted'").get(req.params.id); if (!u) throw new HttpError(404, '找不到使用者。');
    const b = validate({ role: u.role, status: u.status, ...req.body }, { role: { label: '角色', required: true, oneOf: site.roles }, status: { label: '狀態', required: true, oneOf: ['active', 'frozen'] } });
    if (u.role === site.adminRole && u.status === 'active' && (b.role !== site.adminRole || b.status !== 'active') && admins() <= 1) throw new HttpError(409, '至少要保留一位啟用中的管理員。');
    db.prepare('UPDATE users SET role=?,status=? WHERE id=?').run(b.role, b.status, u.id);
    if (b.status === 'frozen') db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    audit(req.user, 'user.update', u.id, b); res.json({ ok: true });
  });
  api.get('/admin/audit', admin, (_q, res) => res.json(db.prepare('SELECT a.*,u.name user_name FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 200').all()));
  api.get('/admin/ai', admin, (_q, res) => res.json({ ...ai.status(), usage: db.prepare('SELECT feature,COUNT(*) calls,SUM(cost) cost FROM ai_usage WHERE month=? GROUP BY feature').all(new Date().toISOString().slice(0, 7)) }));

  const filePath = (id) => path.join(uploadDir, id);
  const saveFile = (req, scope, scopeId = null, { images = false } = {}) => {
    const name = path.basename(decodeURIComponent(req.get('x-filename') ?? '')).slice(0, 150); const ext = path.extname(name).toLowerCase();
    const type = FILE_TYPES[ext]; const buf = req.body;
    if (!type || (images && !type[0].startsWith('image/'))) throw new HttpError(400, images ? '只接受 PNG、JPG、WebP 圖片。' : '只接受 PDF、DOCX、TXT 和圖片。', 'FILE_TYPE');
    if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, '檔案是空的。', 'FILE_EMPTY');
    if (!type[1](buf)) throw new HttpError(400, '檔案內容與副檔名不符。', 'FILE_TYPE');
    const id = crypto.randomUUID(); fs.writeFileSync(filePath(id), buf); files?.added.push(id);
    db.prepare('INSERT INTO files(id,owner_id,scope,scope_id,name,mime,size) VALUES(?,?,?,?,?,?,?)').run(id, req.user?.id ?? null, scope, scopeId, name, type[0], buf.length);
    return { id, name, mime: type[0], size: buf.length, url: `/api/files/${id}` };
  };
  const readFile = (id) => fs.readFileSync(filePath(id));
  const removeFile = (id) => { db.prepare('DELETE FROM files WHERE id=?').run(id); fs.rmSync(filePath(id), { force: true }); files?.removed.push(id); };
  const rawBody = express.raw({ type: () => true, limit: env.MAX_UPLOAD ?? '15mb' });
  const ctx = { db, ai, api, need, limit, audit, validate, HttpError, saveFile, readFile, removeFile, rawBody, env, uploadDir, memo: (name) => memo(db, name) };
  api.get('/files/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM files WHERE id=?').get(req.params.id);
    // 無權限與不存在回同樣結果，不洩漏檔案是否存在
    if (!f || !(f.scope === 'public' || (site.canReadFile?.(ctx, req.user, f)))) throw new HttpError(404, '找不到檔案。');
    res.set('Content-Type', f.mime); res.set('Content-Disposition', `${f.mime.startsWith('image/') || f.mime.startsWith('audio/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.set('Cache-Control', f.scope === 'public' ? 'public, max-age=3600' : 'private, no-store');
    res.sendFile(path.resolve(filePath(f.id)));
  });
  site.cms && installCms(ctx, site.cms);
  site.routes?.(ctx);
  api.use((_q, _r, next) => next(new HttpError(404, '找不到這個功能。', 'NOT_FOUND')));
  app.use('/api', api);
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir)); app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(path.resolve(distDir, 'index.html')) : next()));
  }
  app.use((err, _req, res, _next) => {
    const status = err.status ?? 500; if (status >= 500 && !(err instanceof HttpError)) console.error(err);
    const msg = err instanceof HttpError ? err.message : status === 413 ? '檔案或內容太大。' : status < 500 ? '請求格式不正確。' : '伺服器發生錯誤，請稍後再試。';
    res.status(status).json({ error: msg, code: err instanceof HttpError ? err.code : 'ERROR', fields: err.fields });
  });
  return { app, ctx, setupCode: () => setupCode, close: () => { db.close(); if (memory) fs.rmSync(uploadDir, { recursive: true, force: true }); } };
}

export function start(site, port) {
  const s = createApp(site, { dataDir: process.env.DATA_DIR ?? 'data' });
  const host = process.env.HOST ?? '127.0.0.1';
  s.app.listen(port, host, () => { console.log(`http://${host}:${port}`); if (s.setupCode()) console.log(`尚未建立管理員。請開啟 /setup，輸入設定碼：${s.setupCode()}`); });
}
