// Database + document storage backup.
//   npm run db:backup                 → backups/<timestamp>/{database.sql, storage/, manifest.json}
// Uses pg_dump from your PostgreSQL installation, or from the Docker container when
// pg_dump is not on PATH. Keep DATA_ENCRYPTION_KEY (in .env) backed up separately:
// stored documents cannot be decrypted without it.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(root, '.env'));
} catch {
  /* fall through to the check below */
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (run "npm run setup").');
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = path.join(root, 'backups', stamp);
mkdirSync(dir, { recursive: true });
const dumpFile = path.join(dir, 'database.sql');

const has = (cmd) => spawnSync(cmd, ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' }).status === 0;
let res;
if (has('pg_dump')) {
  res = spawnSync('pg_dump', ['--no-owner', '--no-privileges', '--file', dumpFile, url], { stdio: 'inherit', shell: process.platform === 'win32' });
} else if (has('docker')) {
  const u = new URL(url);
  res = spawnSync('docker', ['exec', 'transfinity_business_ai_db', 'pg_dump', '--no-owner', '--no-privileges', '-U', decodeURIComponent(u.username), u.pathname.slice(1)], {
    encoding: 'buffer',
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (res.status === 0) writeFileSync(dumpFile, res.stdout);
  else process.stderr.write(res.stderr ?? '');
} else {
  console.error('Neither pg_dump nor docker was found on PATH.');
  process.exit(1);
}
if (res.status !== 0 || !existsSync(dumpFile) || statSync(dumpFile).size === 0) {
  console.error('Backup failed: the database dump was not created.');
  process.exit(1);
}

const storage = path.resolve(root, process.env.STORAGE_DIR ?? 'storage');
let storageCopied = false;
if (existsSync(storage)) {
  cpSync(storage, path.join(dir, 'storage'), { recursive: true });
  storageCopied = true;
}
writeFileSync(
  path.join(dir, 'manifest.json'),
  JSON.stringify({ createdAt: new Date().toISOString(), database: 'database.sql', databaseBytes: statSync(dumpFile).size, storageCopied, note: 'Documents are encrypted; DATA_ENCRYPTION_KEY from .env is required to read them.' }, null, 2),
);
console.log(`Backup written to ${path.relative(root, dir)}`);
