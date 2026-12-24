// 備份資料庫與上傳檔案。網站執行中也可以備份：npm run backup
import Database from 'better-sqlite3'; import fs from 'node:fs'; import path from 'node:path';
export async function backup(dataDir, outDir, now = new Date()) {
  const src = path.join(dataDir, 'app.db'); if (!fs.existsSync(src)) throw new Error(`找不到資料庫：${src}`);
  const dest = path.join(outDir, new Date(now.getTime() + 8 * 36e5).toISOString().slice(0, 19).replace(/[:T]/g, '-')); if (fs.existsSync(dest)) throw new Error(`備份已經存在：${dest}`); fs.mkdirSync(dest, { recursive: true });
  const db = new Database(src, { fileMustExist: true }); try { await db.backup(path.join(dest, 'app.db')); } finally { db.close(); }
  const up = path.join(dataDir, 'uploads'); if (fs.existsSync(up)) fs.cpSync(up, path.join(dest, 'uploads'), { recursive: true });
  const c = new Database(path.join(dest, 'app.db')); try { c.pragma('journal_mode = DELETE'); if (c.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('備份檔沒有通過完整性檢查。'); } finally { c.close(); }
  return dest;
}
if (process.argv[1]?.endsWith('backup.js')) try { console.log('已備份到 ' + await backup(process.env.DATA_DIR ?? 'data', process.env.BACKUP_DIR ?? 'backups')); } catch (e) { console.error(e.message); process.exitCode = 1; }
