// Restore a backup made by scripts/backup.mjs into the database in DATABASE_URL.
//   npm run db:restore -- backups/<timestamp> --yes
// The target database must be empty (create a fresh one, or run "npm run db:reset -- --yes"
// and then drop the schema), because the dump recreates every table.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(root, '.env'));
} catch {
  /* checked below */
}
const args = process.argv.slice(2);
const dirArg = args.find((a) => !a.startsWith('--'));
if (!dirArg || !args.includes('--yes')) {
  console.error('Usage: npm run db:restore -- backups/<timestamp> --yes\n(--yes confirms that the target database will be overwritten)');
  process.exit(1);
}
const dir = path.resolve(root, dirArg);
const dump = path.join(dir, 'database.sql');
const url = process.env.DATABASE_URL;
if (!existsSync(dump) || !url) {
  console.error(!url ? 'DATABASE_URL is not set.' : `No database.sql in ${dir}`);
  process.exit(1);
}
const shell = process.platform === 'win32';
const has = (cmd) => spawnSync(cmd, ['--version'], { stdio: 'ignore', shell }).status === 0;
const reset = 'DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS app CASCADE; CREATE SCHEMA public;';
let ok = false;
if (has('psql')) {
  ok = spawnSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', '-c', reset], { stdio: 'inherit', shell }).status === 0 && spawnSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', '-f', dump], { stdio: 'inherit', shell }).status === 0;
} else if (has('docker')) {
  const u = new URL(url);
  const base = ['exec', '-i', 'transfinity_business_ai_db', 'psql', '-v', 'ON_ERROR_STOP=1', '-q', '-U', decodeURIComponent(u.username), u.pathname.slice(1)];
  ok = spawnSync('docker', [...base, '-c', reset], { stdio: 'inherit' }).status === 0 && spawnSync('docker', base, { input: readFileSync(dump), stdio: ['pipe', 'inherit', 'inherit'] }).status === 0;
} else {
  console.error('Neither psql nor docker was found on PATH.');
  process.exit(1);
}
if (!ok) {
  console.error('Restore failed.');
  process.exit(1);
}
if (existsSync(path.join(dir, 'storage'))) {
  cpSync(path.join(dir, 'storage'), path.resolve(root, process.env.STORAGE_DIR ?? 'storage'), { recursive: true });
  console.log('Document storage restored.');
}
console.log('Database restored. Start the app with "npm run dev".');
