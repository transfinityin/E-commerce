// One-time local setup: creates .env from .env.example with freshly generated secrets.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, '.env');
if (existsSync(target)) {
  console.log('.env already exists — leaving it untouched.');
} else {
  let env = readFileSync(path.join(root, '.env.example'), 'utf8');
  env = env.replace(/^DATA_ENCRYPTION_KEY=.*$/m, `DATA_ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`);
  writeFileSync(target, env);
  console.log('Created .env with a new DATA_ENCRYPTION_KEY.');
  console.log('IMPORTANT: back this key up. Encrypted documents cannot be read without it.');
}
console.log('\nNext steps:\n  1. npm run db:up        (starts PostgreSQL in Docker)\n  2. npm run db:migrate\n  3. npm run db:seed      (optional demo company)\n  4. npm run dev');
