import { randomBytes, createHash } from 'node:crypto';
const CATS = ['社會', '教育', '健康', '科技', '文化'].map((c) => [c, c]); const cat = { name: 'category', label: '分類', type: 'select', required: true, options: CATS };
const hash = (t) => createHash('sha256').update(t).digest('hex'); const EDIT = ['admin', 'editor'];
export default {
  roles: ['admin', 'editor', 'reporter', 'reader'], adminRole: 'admin', registerRoles: ['reader'],
  schema: `
CREATE TABLE IF NOT EXISTS likes(content_id INTEGER NOT NULL REFERENCES content(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(content_id,user_id));
CREATE TABLE IF NOT EXISTS bookmarks(content_id INTEGER NOT NULL REFERENCES content(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(content_id,user_id));
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, content_id INTEGER NOT NULL REFERENCES content(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS subscribers(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, token TEXT NOT NULL UNIQUE, at TEXT NOT NULL DEFAULT (datetime('now')));`,
  cms: {
    writers: ['admin', 'editor', 'reporter'], publishers: EDIT, topics: ['新聞線索', '更正內容', '投稿與合作', '其他'],
    types: {
      investigation: { label: '深度報導', filters: ['category', 'tags'], fields: [{ name: 'subtitle', label: '副標題', max: 120 }, cat, { name: 'tags', label: '標籤', type: 'lines', rows: 3, hint: '每行一個' }, { name: 'featured', label: '放在首頁頭條', type: 'check' }, { name: 'sources', label: '消息來源', type: 'lines', rows: 3, hint: '每行一個，會公開顯示。匿名受訪者請寫明匿名原因' }] },
      breaking: { label: '快訊', filters: ['category'], fields: [cat, { name: 'bar', label: '顯示在頁面上方', type: 'check' }] },
      report: { label: '專題報告', filters: ['category'], fields: [cat, { name: 'pdf', label: '全文 PDF', type: 'file' }] },
      data: { label: '數據', fields: [{ name: 'unit', label: '單位', max: 20, required: true, hint: '例如：人、%' }, { name: 'rows', label: '數值', type: 'lines', rows: 6, required: true, hint: '每行一筆，格式：名稱,數值' }, { name: 'source', label: '資料來源', max: 300, required: true, hint: '機構、資料名稱和年份' }, { name: 'link', label: '來源網址', max: 500 }],
        check: (d, fail) => { if (d.rows?.some((r) => !/^[^,，]+[,，]\s*\d+(\.\d+)?$/.test(r))) fail('rows', '每行要寫成「名稱,數值」，數值不能是負數'); if (d.link && !/^https?:\/\//.test(d.link)) fail('link', '網址要以 https:// 開頭'); } },
    },
    settingsDefault: { name: '燃楓新聞', tagline: '大學校園的調查報導與即時新聞' },
    settings: [{ name: 'name', label: '媒體名稱', required: true, max: 40 }, { name: 'tagline', label: '一句話介紹', max: 80 }, { name: 'about', label: '關於我們', type: 'textarea', rows: 7, max: 4000 }, { name: 'principles', label: '編輯原則', type: 'textarea', rows: 6, max: 4000 }, { name: 'corrections', label: '更正方式', type: 'textarea', rows: 3, max: 1000 }, { name: 'address', label: '地址', max: 120 }, { name: 'phone', label: '電話', max: 40 }, { name: 'email', label: '電子郵件', type: 'email' }, { name: 'hours', label: '服務時間', max: 80 }],
  },
  onDelete({ db }, u) { for (const t of ['likes', 'bookmarks', 'comments']) db.prepare(`DELETE FROM ${t} WHERE user_id=?`).run(u.id); },
  exportData: ({ db }, u) => ({ 留言: db.prepare('SELECT c.title 文章,m.text 內容,m.status 狀態,m.at 時間 FROM comments m JOIN content c ON c.id=m.content_id WHERE m.user_id=?').all(u.id), 喜歡: db.prepare('SELECT c.title 文章 FROM likes l JOIN content c ON c.id=l.content_id WHERE l.user_id=?').all(u.id), 收藏: db.prepare('SELECT c.title 文章,b.at 時間 FROM bookmarks b JOIN content c ON c.id=b.content_id WHERE b.user_id=?').all(u.id) }),
  routes({ api, need, limit, validate, HttpError, audit, cms }) {
    const { q, all, run, live, localNow, SEL, LIVE, pub } = cms;
    const item = (id) => { const c = q('SELECT type FROM content WHERE id=?', id); if (!c || c.type === 'data') throw new HttpError(404, '找不到這篇內容。'); return live(c.type, id); };
    const state = (c, u) => ({ likes: q('SELECT COUNT(*) n FROM likes WHERE content_id=?', c.id).n, liked: !!u && !!q('SELECT 1 FROM likes WHERE content_id=? AND user_id=?', c.id, u.id), saved: !!u && !!q('SELECT 1 FROM bookmarks WHERE content_id=? AND user_id=?', c.id, u.id), comments: all("SELECT m.id,m.text,m.status,m.at,u.name,m.user_id=? mine FROM comments m JOIN users u ON u.id=m.user_id WHERE m.content_id=? AND (m.status='approved' OR (m.status='pending' AND m.user_id=?)) ORDER BY m.id", u?.id ?? 0, c.id, u?.id ?? 0) });
    api.get('/front', (_req, res) => { const now = localNow(); const list = (w, n, o = 'c.publish_at DESC,c.id DESC') => all(`${SEL} WHERE ${w} AND ${LIVE} ORDER BY ${o} LIMIT ${n}`, now).map((r) => { const { body, ...c } = pub(r); return r.type === 'data' ? pub(r) : c; });
      res.json({ featured: list("c.type='investigation' AND json_extract(c.data,'$.featured')=1", 1)[0] ?? null, investigations: list("c.type='investigation'", 9), breaking: list("c.type='breaking'", 6), bar: list("c.type='breaking' AND json_extract(c.data,'$.bar')=1", 1)[0] ?? null, reports: list("c.type='report'", 3), data: list("c.type='data'", 1)[0] ?? null, trending: list("c.type IN('investigation','breaking','report') AND c.views>0", 5, 'c.views DESC,c.id DESC') }); });
    api.get('/engage/:id', (req, res) => res.json(state(item(req.params.id), req.user)));
    api.post('/engage/:id/like', need(), limit('like', 60, 10), (req, res) => { const c = item(req.params.id); if (!run('DELETE FROM likes WHERE content_id=? AND user_id=?', c.id, req.user.id).changes) run('INSERT INTO likes VALUES(?,?)', c.id, req.user.id); res.json(state(c, req.user)); });
    api.post('/engage/:id/save', need(), limit('save', 60, 10), (req, res) => { const c = item(req.params.id); if (!run('DELETE FROM bookmarks WHERE content_id=? AND user_id=?', c.id, req.user.id).changes) run('INSERT INTO bookmarks(content_id,user_id) VALUES(?,?)', c.id, req.user.id); res.json(state(c, req.user)); });
    api.get('/saved', need(), (req, res) => res.json(all(`SELECT c.*,u.name author FROM bookmarks b JOIN content c ON c.id=b.content_id LEFT JOIN users u ON u.id=c.author_id WHERE b.user_id=? AND ${LIVE} ORDER BY b.at DESC,b.rowid DESC LIMIT 200`, req.user.id, localNow()).map((r) => { const { body, ...c } = pub(r); return c; })));
    api.post('/engage/:id/comments', need(), limit('comment', 10, 10), (req, res) => { const c = item(req.params.id); const b = validate(req.body, { text: { label: '留言', required: true, min: 2, max: 1000 } }); run('INSERT INTO comments(content_id,user_id,text,status) VALUES(?,?,?,?)', c.id, req.user.id, b.text, EDIT.includes(req.user.role) ? 'approved' : 'pending'); res.status(201).json(state(c, req.user)); });
    api.delete('/comments/:id', need(), (req, res) => { const m = q('SELECT * FROM comments WHERE id=?', req.params.id); if (!m || (m.user_id !== req.user.id && !EDIT.includes(req.user.role))) throw new HttpError(404, '找不到這則留言。'); run('DELETE FROM comments WHERE id=?', m.id); audit(req.user, 'comment.delete', m.id); res.json({ ok: true }); });
    const ed = need(...EDIT);
    api.get('/edit-comments', ed, (_req, res) => res.json(all("SELECT m.id,m.text,m.status,m.at,u.name,c.title,c.type,c.id content_id FROM comments m JOIN users u ON u.id=m.user_id JOIN content c ON c.id=m.content_id ORDER BY m.status='pending' DESC,m.id DESC LIMIT 300")));
    api.patch('/edit-comments/:id', ed, (req, res) => { const b = validate(req.body, { status: { label: '狀態', required: true, oneOf: ['approved', 'hidden'] } }); if (!run('UPDATE comments SET status=? WHERE id=?', b.status, req.params.id).changes) throw new HttpError(404, '找不到這則留言。'); audit(req.user, 'comment.' + b.status, req.params.id); res.json({ ok: true }); });
    // 不透露信箱是否已訂閱：重複登記也回傳格式相同、但無效的連結
    api.post('/subscribe', limit('subscribe', 10, 60), (req, res) => { const b = validate(req.body, { email: { label: '電子郵件', type: 'email', required: true }, consent: { label: '同意', type: 'boolean' } }); if (!b.consent) throw new HttpError(400, '請檢查標示的欄位。', 'VALIDATION', { consent: '要先同意才能訂閱' }); const t = randomBytes(18).toString('base64url'); run('INSERT OR IGNORE INTO subscribers(email,token) VALUES(?,?)', b.email, hash(t)); res.status(201).json({ path: '/unsubscribe#' + t }); });
    api.post('/unsubscribe', limit('unsubscribe', 20, 60), (req, res) => { const b = validate(req.body, { token: { label: '連結', required: true, max: 100 } }); if (!run('DELETE FROM subscribers WHERE token=?', hash(b.token)).changes) throw new HttpError(404, '這個連結無效，或已經取消訂閱。'); res.json({ ok: true }); });
    api.get('/subscribers', ed, (_req, res) => res.json(all('SELECT id,email,at FROM subscribers ORDER BY id DESC')));
    api.get('/subscribers/csv', ed, (req, res) => { audit(req.user, 'subscriber.export'); res.type('text/csv; charset=utf-8').attachment('subscribers.csv').send(cms.csv([['電子郵件', '訂閱時間'], ...all('SELECT email,at FROM subscribers ORDER BY id').map((r) => [r.email, r.at])])); });
    api.delete('/subscribers/:id', ed, (req, res) => { run('DELETE FROM subscribers WHERE id=?', req.params.id); audit(req.user, 'subscriber.delete', req.params.id); res.json({ ok: true }); });
  },
};
