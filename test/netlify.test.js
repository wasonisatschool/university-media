import test from 'node:test'; import assert from 'node:assert/strict'; import crypto from 'node:crypto';
import { createHost } from '../server/netlify.js'; import site from '../server/site.js'; import { PW } from './helpers.js';
// 記憶體版的 Blobs，條件寫入的規則和正式版相同
const fake = () => { const m = new Map(); let conflicts = 0; const tag = () => `"${crypto.randomUUID()}"`; const wait = () => new Promise((r) => setTimeout(r, Math.random() * 6)); return { m, conflicts: () => conflicts,
  async get(k) { await wait(); return m.get(k)?.data ?? null; }, async getWithMetadata(k, o = {}) { await wait(); const x = m.get(k); return x ? { etag: x.etag, metadata: {}, data: o.etag === x.etag ? null : x.data } : null; },
  async set(k, d, o = {}) { if (typeof d === 'string') d = Buffer.from(d); await wait(); const x = m.get(k); if ((o.onlyIfNew && x) || (o.onlyIfMatch && x?.etag !== o.onlyIfMatch)) { conflicts++; return { modified: false }; } const etag = tag(); m.set(k, { data: Uint8Array.from(d).buffer, etag }); return { modified: true, etag }; },
  async delete(k) { m.delete(k); }, async list({ prefix }) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; } }; };
const env = { SETUP_CODE: 'test-setup-code-1234' }; const O = 'https://site.test';
const call = (h, method, url, body, { cookie = '', ip = '203.0.113.9', headers = {} } = {}) => h.handle(new Request(O + url, { method, headers: { origin: O, cookie, ...(body && !Buffer.isBuffer(body) && { 'Content-Type': 'application/json' }), ...headers }, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) }), { ip });
const sid = (r) => r.headers.get('set-cookie').split(';')[0];
const setup = (h) => call(h, 'POST', '/api/setup', { code: env.SETUP_CODE, email: 'admin@site.test', name: '管理員', password: PW });

test('資料跨執行個體保存，登入 cookie 只走 HTTPS', async () => {
  const store = fake(), a = createHost(site, { store, env }), b = createHost(site, { store, env });
  const r = await setup(a); assert.equal(r.status, 201); assert.match(r.headers.get('set-cookie'), /Secure/); const cookie = sid(r);
  const s = await (await call(b, 'GET', '/api/session', null, { cookie })).json(); assert.equal(s.user.email, 'admin@site.test'); assert.equal(s.needsSetup, false);
  assert.equal((await setup(b)).status, 409);
  assert.equal((await call(b, 'POST', '/api/logout', {}, { cookie, headers: { origin: 'https://evil.test' } })).status, 403);
  await Promise.all([a.close(), b.close()]);
});
test('同時寫入不會遺失資料', async () => {
  const store = fake(), hosts = Array.from({ length: 4 }, () => createHost(site, { store, env })); const cookie = sid(await setup(hosts[0]));
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => call(hosts[i % 4], 'POST', '/api/admin/users', { email: `u${i}@site.test`, name: `使用者${i}`, role: site.roles.at(-1), password: PW }, { cookie })));
  const ok = rs.filter((r) => r.status === 201).length; assert.ok(rs.every((r) => [201, 503].includes(r.status))); assert.ok(ok >= 8);
  hosts.push(createHost(site, { store, env })); const users = await (await call(hosts[4], 'GET', '/api/admin/users', null, { cookie })).json(); assert.equal(users.length, ok + 1); assert.ok(store.conflicts() > 0);
  await Promise.all(hosts.map((h) => h.close()));
});
test('登入次數限制跨執行個體有效，資料庫不含 IP', async () => {
  const store = fake(), hosts = [createHost(site, { store, env }), createHost(site, { store, env })]; await setup(hosts[0]); let last;
  for (let i = 0; i < 11; i++) last = await call(hosts[i % 2], 'POST', '/api/login', { email: 'admin@site.test', password: 'wrong-password' }); assert.equal(last.status, 429);
  assert.equal((await call(hosts[0], 'POST', '/api/login', { email: 'admin@site.test', password: PW }, { ip: '203.0.113.77', headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 200);
  const { gunzipSync } = await import('node:zlib'); assert.ok(!gunzipSync(Buffer.from(store.m.get('app.db').data)).includes('203.0.113.'));
  await Promise.all(hosts.map((h) => h.close()));
});
test('備份保留 14 份，而且能還原', async () => {
  const store = fake(), h = createHost(site, { store, env }); await setup(h); for (let i = 1; i <= 20; i++) await store.set(`backups/2000-01-${String(i).padStart(2, '0')}`, Buffer.from('x'));
  const key = await h.backup(); assert.ok(store.m.has(key)); assert.equal([...store.m.keys()].filter((k) => k.startsWith('backups/')).length, 14);
  await call(h, 'POST', '/api/login', { email: 'admin@site.test', password: 'wrong-password' }); await store.set('app.db', Buffer.from(store.m.get(key).data));
  const h2 = createHost(site, { store, env }); assert.equal((await call(h2, 'POST', '/api/login', { email: 'admin@site.test', password: PW })).status, 200); await Promise.all([h.close(), h2.close()]);
});
if (site.cms) test('上傳檔案存進 Blobs，換執行個體也讀得到', async () => {
  const store = fake(), a = createHost(site, { store, env }), b = createHost(site, { store, env }); const cookie = sid(await setup(a)); const png = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), Buffer.alloc(200)]);
  const up = await call(a, 'POST', '/api/media', png, { cookie, headers: { 'x-filename': 'a.png', 'content-type': 'application/octet-stream' } }); assert.equal(up.status, 201); const { url } = await up.json();
  const r = await call(b, 'GET', url); assert.equal(r.status, 200); assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.equal((await call(a, 'POST', '/api/media', Buffer.concat([png, Buffer.alloc(4.2e6)]), { cookie, headers: { 'x-filename': 'a.png', 'content-type': 'application/octet-stream' } })).status, 413); await Promise.all([a.close(), b.close()]);
});
