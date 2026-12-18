import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool } from './pool';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root (packages/database/src -> ../../..). */
export const REPO_ROOT = path.resolve(here, '../../..');

export interface MigrationFile {
  name: string;
  file: string;
}

/**
 * Migrations live in packages/database/migrations (core) and departments/<id>/migrations.
 * They are applied in filename order, so department files use a numeric prefix >= 0100.
 */
export function listMigrations(root = REPO_ROOT): MigrationFile[] {
  const dirs = [path.join(root, 'packages/database/migrations')];
  const deptRoot = path.join(root, 'departments');
  if (existsSync(deptRoot)) {
    // TF_ONLY_DEPARTMENTS=ceo,hr limits department migrations (used to develop/test one department in isolation).
    const only = process.env.TF_ONLY_DEPARTMENTS?.split(',').map((x) => x.trim()).filter(Boolean);
    for (const d of readdirSync(deptRoot).sort()) {
      if (only && !only.includes(d)) continue;
      const m = path.join(deptRoot, d, 'migrations');
      if (existsSync(m)) dirs.push(m);
    }
  }
  const files: MigrationFile[] = [];
  for (const dir of dirs) {
    for (const f of readdirSync(dir)) if (f.endsWith('.sql')) files.push({ name: f, file: path.join(dir, f) });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.name)) throw new Error(`Duplicate migration name: ${f.name}`);
    seen.add(f.name);
  }
  return files;
}

export async function migrate(opts: { reset?: boolean; log?: (m: string) => void } = {}): Promise<string[]> {
  const log = opts.log ?? (() => undefined);
  const client = await getPool().connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('transfinity_migrations'))");
    if (opts.reset) {
      log('Resetting schema (DROP SCHEMA public, app)');
      await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS app CASCADE;');
    }
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name as string));
    for (const m of listMigrations()) {
      if (done.has(m.name)) continue;
      log(`Applying ${m.name}`);
      const sql = readFileSync(m.file, 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [m.name]);
        await client.query('COMMIT');
        applied.push(m.name);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('transfinity_migrations'))").catch(() => undefined);
    client.release();
  }
  return applied;
}
