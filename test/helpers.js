import { createApp } from '../server/core.js';
export const PW = 'test-password-123';
// 測試用的 AI 替身：只驗證流程，不代表模型品質
export const fakeAI = (reply) => { const calls = []; return { calls, beta: { messages: { create: async (p) => { calls.push(p); const r = typeof reply === 'function' ? reply(p) : reply; return r.stop_reason ? r : { stop_reason: 'end_turn', content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r) }], usage: { input_tokens: 100, output_tokens: 50 } }; } } } }; };
export async function boot(site, opts = {}) {
  const s = createApp(site, { dataDir: ':memory:', env: {}, distDir: 'none', ...opts });
  const srv = await new Promise((r) => { const x = s.app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const client = () => { let cookie = ''; const f = async (method, url, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + url, { method, headers: { ...(body && !raw && { 'Content-Type': 'application/json' }), ...(raw && { 'Content-Type': 'application/octet-stream' }), cookie, ...headers }, body: raw ? body : body && JSON.stringify(body) });
    const c = res.headers.get('set-cookie'); if (c) cookie = c.split(';')[0];
    const buf = Buffer.from(await res.arrayBuffer()); let data; try { data = JSON.parse(buf); } catch { data = buf; } return { status: res.status, data, headers: res.headers };
  }; return { get: (u) => f('GET', u), post: (u, b, h) => f('POST', u, b ?? {}, h), put: (u, b) => f('PUT', u, b), patch: (u, b) => f('PATCH', u, b), del: (u) => f('DELETE', u), upload: (u, name, buf) => f('POST', u, buf, { 'x-filename': encodeURIComponent(name) }) }; };
  const admin = client(); await admin.post('/api/setup', { code: s.setupCode(), email: 'admin@site.test', name: '管理員', password: PW });
  const user = async (role, email = `${role}@site.test`) => { await admin.post('/api/admin/users', { role, email, name: role, password: PW }); const c = client(); await c.post('/api/login', { email, password: PW }); return c; };
  return { s, base, client, admin, user, stop: () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => { s.close(); r(); }); }) };
}
