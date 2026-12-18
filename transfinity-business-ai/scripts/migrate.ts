import { closePool, migrate } from '@transfinity/database';
import { loadEnv } from '@transfinity/platform';

/** npm run db:migrate            apply pending migrations
 *  npm run db:reset              DROP everything and re-apply (asks for --yes outside tests) */
loadEnv();
const reset = process.argv.includes('--reset');
if (reset && !process.argv.includes('--yes') && process.env.NODE_ENV !== 'test') {
  console.error('db:reset deletes ALL data in the database. Re-run with:  npm run db:reset -- --yes');
  process.exit(1);
}
try {
  const applied = await migrate({ reset, log: (m) => console.log(m) });
  console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.');
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await closePool();
}
