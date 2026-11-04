import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { mockProxy } from '../vite.config.ts';

/** Owns only its newly spawned child, random mock port and random Vite port. */
export async function startHarness() {
  const child = spawn('python', ['-B', 'platform/mock/server.py', '--port', '0'], { cwd: new URL('../../../', import.meta.url), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let vite: ViteDevServer | undefined;
  try {
    const target = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Python mock startup timed out')), 10000);
      child.once('error', reject); child.once('exit', code => reject(new Error(`Python exited ${code}`)));
      child.stdout!.on('data', data => { const match = String(data).match(/MOCK (http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
      child.stderr!.on('data', data => process.stderr.write(data));
    });
    vite = await createServer({ configFile: false, root: fileURLToPath(new URL('../', import.meta.url)), server: { host: '127.0.0.1', port: 0, proxy: mockProxy(target) } });
    await vite.listen();
    const address = vite.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('Missing Vite port');
    const origin = `http://127.0.0.1:${address.port}`;
    return { origin, target, close: async () => { await vite!.close(); await stopChild(child); } };
  } catch (e) { await vite?.close(); await stopChild(child); throw e; }
}
async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); child.kill(); await exited;
}
