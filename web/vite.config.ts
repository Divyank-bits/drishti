import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served by report-server.js at /orb/ in production; `npm run dev` proxies the API to it.
export default defineConfig({
  base: '/orb/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': `http://localhost:${process.env.REPORT_PORT || 3000}` },
  },
  // Local-only app: one ~160 KB gzipped bundle is fine, so no code-splitting.
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 800 },
});
