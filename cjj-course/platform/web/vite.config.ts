import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export const mockProxy = (target = 'http://127.0.0.1:8765') => ({
  '/api/classroom/v1': { target, changeOrigin: false },
  '/mock': { target, changeOrigin: false },
  '/health': { target, changeOrigin: false },
});
export default defineConfig({
  build: { rollupOptions: { input: {
    main: fileURLToPath(new URL('./index.html', import.meta.url)),
    student: fileURLToPath(new URL('./src/student/preview.html', import.meta.url)),
    teacher: fileURLToPath(new URL('./src/teacher/preview.html', import.meta.url)),
  } } },
  server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy: mockProxy() },
});
