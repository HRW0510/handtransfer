import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export type ClientMode = 'mock' | 'persistent-development';
export function clientMode(value: string | undefined): ClientMode {
  if (!value || value === 'mock') return 'mock';
  if (value === 'persistent-development') return value;
  throw new Error(`未知课堂后端模式：${value}；仅支持 mock 或 persistent-development`);
}

export const mockProxy = (target = 'http://127.0.0.1:8765') => ({
  '/api/classroom/v1': { target, changeOrigin: false },
  '/mock': { target, changeOrigin: false },
  '/health': { target, changeOrigin: false },
});
export const persistentProxy = (target = 'http://127.0.0.1:8010') => ({
  '/api/classroom/v1': { target, changeOrigin: false },
  '/health': { target, changeOrigin: false },
  '/readiness': { target, changeOrigin: false },
});
export const classroomProxy = (mode: ClientMode, target?: string) => mode === 'mock' ? mockProxy(target || undefined) : persistentProxy(target || undefined);

export default defineConfig(() => {
  const mode = clientMode(process.env.VITE_CLASSROOM_MODE);
  const proxy = classroomProxy(mode, process.env.CLASSROOM_API_TARGET);
  return {
    build: { rollupOptions: { input: {
      main: fileURLToPath(new URL('./index.html', import.meta.url)),
      student: fileURLToPath(new URL('./src/student/preview.html', import.meta.url)),
      teacher: fileURLToPath(new URL('./src/teacher/preview.html', import.meta.url)),
    } } },
    server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy },
    preview: { host: '127.0.0.1', proxy },
  };
});
