import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './', // собранная папка работает из любого пути
  plugins: [react()],
  optimizeDeps: { exclude: ['mupdf'] }, // mupdf сам грузит свой .wasm рядом с собой
  worker: { format: 'es' },
  build: { target: 'esnext', assetsInlineLimit: 0 },
  server: { port: 5173 },
});
