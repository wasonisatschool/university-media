import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, fakeAI, PW } from './helpers.js';
const site = { roles: ['admin', 'member'], adminRole: 'admin', registerRoles: ['member'],
  canReadFile: (_c, u, f) => u?.id === f.owner_id,
  routes: ({ api, ai, need, rawBody, saveFile }) => {
    api.post('/ask', need(), async (q, r) => r.json({ a: await ai.call({ feature: 't', system: 's', messages: [{ role: 'user', content: 'x' }], schema: q.body.schema, maxTokens: 1000 }) }));
    api.post('/up', need(), rawBody, (q, r) => r.json(saveFile(q, 'private')));
  } };
test('設定碼只能用一次，且沒有預設密碼', async () => { const t = await boot(site); try {
  assert.equal((await t.admin.get('/api/session')).data.user.role, 'admin');
  assert.equal((await t.client().post('/api/setup', { code: 'x', email: 'a@b.co', name: 'a', password: PW })).status, 409);
} finally { await t.stop(); } });
test('註冊、登入、角色與凍結', async () => { const t = await boot(site); try {
  const m = t.client();
  assert.equal((await m.post('/api/register', { role: 'admin', email: 'x@y.co', name: 'x', password: PW })).status, 403);
  assert.equal((await m.post('/api/register', { email: 'X@y.co', name: 'x', password: 'short' })).data.fields.password, '密碼至少 10 個字');
  assert.equal((await m.post('/api/register', { email: 'X@y.co', name: 'x', password: PW })).status, 201);
  assert.equal((await t.client().post('/api/register', { email: 'x@y.co', name: 'x', password: PW })).status, 409);
  assert.equal((await m.get('/api/admin/users')).status, 403);
  assert.equal((await t.client().get('/api/admin/users')).status, 401);
  const id = (await m.get('/api/session')).data.user.id;
  await t.admin.patch(`/api/admin/users/${id}`, { status: 'frozen' });
  assert.equal((await m.get('/api/session')).data.user, null);
  assert.equal((await t.client().post('/api/login', { email: 'x@y.co', password: PW })).status, 401);
  assert.equal((await t.admin.patch('/api/admin/users/1', { role: 'member' })).status, 409);
} finally { await t.stop(); } });
test('邀請連結只能用一次；刪除帳號會清掉個資', async () => { const t = await boot(site); try {
  const r = (await t.admin.post('/api/admin/users', { role: 'member', email: 'inv@site.test', name: '受邀者' })).data; const token = r.path.split('#')[1];
  const c = t.client(); assert.equal((await c.post('/api/set-password', { token, password: PW })).status, 200); assert.equal((await c.get('/api/session')).data.user.name, '受邀者');
  assert.equal((await t.client().post('/api/set-password', { token, password: PW })).status, 410);
  assert.equal((await t.admin.del(`/api/admin/users/${r.id}`)).status, 200); assert.equal((await c.get('/api/session')).data.user, null); assert.equal(JSON.stringify((await t.admin.get('/api/admin/users')).data).includes('inv@'), false); assert.equal((await t.admin.del('/api/admin/users/1')).status, 409);
} finally { await t.stop(); } });
test('跨來源寫入被擋', async () => { const t = await boot(site); try { assert.equal((await t.admin.post('/api/logout', {}, { origin: 'https://evil.example' })).status, 403); } finally { await t.stop(); } });
test('檔案：類型檢查與私人存取', async () => { const t = await boot(site); try {
  const m = await t.user('member');
  assert.equal((await m.upload('/api/up', 'a.pdf', Buffer.from('<script>'))).status, 400);
  assert.equal((await m.upload('/api/up', 'a.html', Buffer.from('x'))).status, 400);
  const f = (await m.upload('/api/up', '證據.pdf', Buffer.from('%PDF-1.7 x'))).data; assert.equal(f.name, '證據.pdf');
  assert.equal((await m.get(f.url)).status, 200); assert.equal((await t.admin.get(f.url)).status, 404); assert.equal((await t.client().get(f.url)).status, 404);
} finally { await t.stop(); } });
test('AI：未設定時明講，不給假內容', async () => { const t = await boot(site); try { const r = await t.admin.post('/api/ask'); assert.equal(r.status, 503); assert.equal(r.data.code, 'AI_NOT_CONFIGURED'); } finally { await t.stop(); } });
test('AI：記錄費用、上限、拒答與截斷', async () => {
  const c = fakeAI({ ok: 1 }); const t = await boot(site, { aiClient: c, env: { AI_MONTHLY_BUDGET_USD: '0.0222' } }); try {
    assert.deepEqual((await t.admin.post('/api/ask', { schema: { type: 'object' } })).data.a, { ok: 1 });
    assert.ok(Math.abs((await t.admin.get('/api/admin/ai')).data.spent - 0.0014) < 1e-9);
    const both = await Promise.all([t.admin.post('/api/ask'), t.admin.post('/api/ask')]);
    assert.equal(both.filter((r) => r.data.code === 'AI_BUDGET').length >= 1, true);
  } finally { await t.stop(); }
  for (const [stop, code] of [['refusal', 'AI_REFUSED'], ['max_tokens', 'AI_INCOMPLETE'], ['schema_enforcement_failed', 'AI_INCOMPLETE']]) {
    const t2 = await boot(site, { aiClient: fakeAI({ stop_reason: stop, content: [], usage: {} }) }); try { assert.equal((await t2.admin.post('/api/ask')).data.code, code); } finally { await t2.stop(); }
  }
});
