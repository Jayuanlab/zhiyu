import { defineConfig } from 'vite';

export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  server: {
    host: '127.0.0.1',
    port: 4316,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4315',
        changeOrigin: true,
      },
    },
  },
});
