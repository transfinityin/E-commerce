import { existsSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '@transfinity/database';

let loaded = false;
/** Load `.env` from the repository root once (real environment variables win). */
export function loadEnv(): void {
  if (loaded) return;
  loaded = true;
  const file = path.join(REPO_ROOT, '.env');
  if (existsSync(file)) {
    try {
      process.loadEnvFile(file);
    } catch (err) {
      console.warn('[env] could not read .env:', (err as Error).message);
    }
  }
}

/** Fail fast with a readable message when required configuration is missing. */
export function assertRuntimeConfig(): void {
  const missing = ['DATABASE_URL', 'DATA_ENCRYPTION_KEY'].filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`Missing configuration: ${missing.join(', ')}. Run "npm run setup" to create .env, then start PostgreSQL ("npm run db:up").`);
  }
}
