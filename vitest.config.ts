import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['server/test/**/*.test.ts', 'test/fake-ha/test/**/*.test.ts', 'web/test/**/*.test.ts'],
    testTimeout: 10000,
  },
});
