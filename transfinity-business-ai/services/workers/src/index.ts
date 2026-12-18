import { closePool } from '@transfinity/database';
import { assertRuntimeConfig, createJobRunner, loadEnv } from '@transfinity/platform';

/**
 * Standalone background worker. Run one or more of these in production
 * (and set EMBEDDED_WORKER=false on the API). Jobs are claimed with SKIP LOCKED,
 * so workers scale horizontally without double-processing.
 */
loadEnv();
assertRuntimeConfig();
const platform = await createJobRunner({ log: (msg, extra) => console.warn(`[worker] ${msg}`, extra ?? '') });
platform.start();
console.log(`[worker] ${platform.runner.workerId} started — polling the job queue`);

const shutdown = async () => {
  console.log('[worker] shutting down');
  await platform.stop();
  await closePool();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
