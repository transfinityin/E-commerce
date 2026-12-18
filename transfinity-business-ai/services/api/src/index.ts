import { closePool, migrate } from '@transfinity/database';
import { loadEnv } from '@transfinity/platform';
import { buildApp } from './server';

/** API entry point. `EMBEDDED_WORKER=false` runs the API alone (start services/workers separately). */
async function main() {
  loadEnv();
  if (process.env.AUTO_MIGRATE !== 'false') {
    const applied = await migrate({ log: (m) => console.log(`[migrate] ${m}`) });
    if (applied.length) console.log(`[migrate] applied ${applied.length} migration(s)`);
  }
  const app = await buildApp({ embeddedWorker: process.env.EMBEDDED_WORKER !== 'false' });
  const port = Number(process.env.API_PORT ?? 4000);
  const host = process.env.API_HOST ?? '127.0.0.1';
  await app.listen({ port, host });
  const shutdown = async () => {
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`\n[api] failed to start: ${err.message}\n`);
  process.exit(1);
});
