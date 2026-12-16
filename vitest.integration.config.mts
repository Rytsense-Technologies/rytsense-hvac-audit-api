import { defineConfig } from 'vitest/config';

// Integration tests: need a real PostgreSQL database in TEST_DATABASE_URL (its name must
// contain "test"). The schema in that database is dropped and rebuilt on every run.
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['tests/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
