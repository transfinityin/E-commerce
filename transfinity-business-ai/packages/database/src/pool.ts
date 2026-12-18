import pg from 'pg';

const { Pool, types } = pg;
// NUMERIC -> number (amounts are numeric(14,2); safe for JS doubles), BIGINT -> number, DATE -> 'YYYY-MM-DD' string.
types.setTypeParser(1700, (v) => Number(v));
types.setTypeParser(20, (v) => Number(v));
types.setTypeParser(1082, (v) => v);

let pool: pg.Pool | undefined;

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set. Copy .env.example to .env and start PostgreSQL (npm run db:up).');
  return url;
}

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl(),
      max: Number(process.env.DATABASE_POOL_SIZE ?? 10),
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' } : undefined,
    });
    pool.on('error', (err) => console.error('[db] idle client error', err.message));
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}
