import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export default defineConfig({
  resolve: {
    alias: {
      '@zhiyu/agent-core': path.join(rootDir, 'packages/agent-core/src/index.ts'),
      '@openzhiyu/ai/agent/runtime': path.join(rootDir, 'packages/ai/src/agent/runtime/index.ts'),
      '@openzhiyu/ai/agent': path.join(rootDir, 'packages/ai/src/agent/index.ts'),
      '@openzhiyu/ai': path.join(rootDir, 'packages/ai/src/index.ts'),
      '@openzhiyu/shared': path.join(rootDir, 'packages/shared/src'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
