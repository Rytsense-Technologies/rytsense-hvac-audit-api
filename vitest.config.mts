import { defineConfig } from 'vitest/config';

// Unit tests: no database needed. Includes the original Milestone 1 scoring tests, unchanged.
export default defineConfig({
  test: {
    include: ['src/**/__tests__/**/*.test.ts', 'tests/unit/**/*.test.ts'],
    environment: 'node',
  },
});
