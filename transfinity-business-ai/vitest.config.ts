import { defineConfig } from 'vitest/config';

/**
 * Test projects:
 *   unit         pure logic, no database              packages/**, departments/** (*.test.ts)
 *   integration  real PostgreSQL + in-process API      tests/integration, departments/<id>/tests
 *   security     tenant isolation, approval bypass ...  tests/security
 *   performance  latency budgets on the in-process API  tests/performance
 * Database-backed projects share one test database, so they run in a single fork, file by file.
 */
const dbProject = (name: string, include: string[]) => ({
  test: {
    name,
    include,
    globalSetup: ['tests/helpers/global-setup.ts'],
    setupFiles: ['tests/helpers/env.ts'],
    pool: 'forks' as const,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/*/src/**/*.test.ts', 'departments/*/src/**/*.test.ts', 'services/*/src/**/*.test.ts'], setupFiles: ['tests/helpers/env.ts'] } },
      dbProject('integration', ['tests/integration/**/*.test.ts', 'departments/*/tests/**/*.test.ts']),
      dbProject('security', ['tests/security/**/*.test.ts']),
      dbProject('performance', ['tests/performance/**/*.test.ts']),
    ],
  },
});
