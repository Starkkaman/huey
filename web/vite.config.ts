import { defineConfig } from 'vite';

// base './' so assets resolve under the HA ingress path (/api/hassio_ingress/<token>/).
export default defineConfig({
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: Number(process.env.HUEY_VITE_PORT ?? 5173),
    proxy: {
      '/api': { target: `http://127.0.0.1:${process.env.HUEY_PORT ?? 8099}`, ws: true },
    },
  },
});
