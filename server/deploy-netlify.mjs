// 部署到 Netlify：node server/deploy-netlify.mjs <網站 ID> [--prod]
// 在暫存資料夾安裝 Linux 版的 SQLite 模組，不動到這台電腦的 node_modules。
import { execSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const [id, ...rest] = process.argv.slice(2); if (!/^[\da-f-]{36}$/.test(id ?? '')) { console.error('用法：node server/deploy-netlify.mjs <網站 ID> [--prod]'); process.exit(1); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-')); const run = (c, cwd = dir, env = {}) => execSync(c, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
try {
  run('npx vite build', process.cwd(), { VITE_NETLIFY: '1' });
  for (const f of ['server', 'netlify', 'dist', 'package.json', 'package-lock.json', 'netlify.toml']) fs.cpSync(f, path.join(dir, f), { recursive: true });
  run('npm ci --omit=dev --no-audit --no-fund', dir, { npm_config_platform: 'linux', npm_config_arch: 'x64', npm_config_libc: '' });
  const bin = fs.readFileSync(path.join(dir, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node')); if (bin.subarray(1, 4).toString() !== 'ELF') throw new Error('SQLite 模組不是 Linux 版');
  const nb = execSync('netlify deploy --help', { encoding: 'utf8' }).includes('--no-build') ? '--no-build' : ''; // 新版指令預設會重新建置
  run(`netlify deploy ${nb} --dir dist --functions netlify/functions --site ${id} ${rest.includes('--prod') ? '--prod' : ''}`);
} finally { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { console.log('暫存資料夾沒有刪除：' + dir); } }
