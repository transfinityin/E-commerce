import pg from 'pg';
import './env';

/** Creates the test database if needed and rebuilds the schema from migrations once per run. */
export default async function setup() {
  const url = new URL(process.env.DATABASE_URL!);
  const dbName = url.pathname.slice(1);
  if (!/test/.test(dbName)) throw new Error(`Refusing to run tests against "${dbName}" — the test database name must contain "test".`);
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(`Cannot reach PostgreSQL for tests at ${url.host}. Start it (npm run db:up) and set TEST_DATABASE_URL — see docs/TESTING.md.\n${(err as Error).message}`);
  }
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  const { migrate, closePool } = await import('@transfinity/database');
  await migrate({ reset: true });
  await closePool();
}
