// Node 自测：假 canvas + 严格 NaN 检查，跑一遍 player
const fs = require('fs');
const path = require('path');

const calls = [];
let nanCount = 0;
const ctx = new Proxy({}, {
  get(_, prop) {
    return (...args) => {
      for (const a of args) {
        if (typeof a === 'number' && !isFinite(a)) {
          nanCount++;
          if (nanCount <= 3) console.log('!! NaN arg in', prop, args);
        }
      }
      calls.push(prop);
    };
  },
  set() { return true; }
});
const canvas = {
  width: 560, height: 420,
  getContext: () => ctx,
  getBoundingClientRect: () => ({ width: 560, height: 420 })
};

global.window = global;
global.devicePixelRatio = 1;
global.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 16);
global.cancelAnimationFrame = (id) => clearTimeout(id);
global.fetch = async (url) => {
  const p = path.join(__dirname, 'samples', path.basename(url));
  const text = fs.readFileSync(p, 'utf8');
  return { ok: true, status: 200, json: async () => JSON.parse(text) };
};

require('./skeleton-player.js');

(async () => {
  for (const term of ['HELLO', 'THANKS', 'STOP']) {
    const p = new window.SkeletonPlayer(canvas);
    await p.load('./samples/' + term + '.json');
    calls.length = 0;
    p.play({ loop: true });
    await new Promise(r => setTimeout(r, 300));
    p.stop();
    console.log(`${term}: ${p.frames.length} frames, ${calls.length} draw calls / 300ms, NaN=${nanCount}`);
  }
  process.exit(nanCount ? 2 : 0);
})().catch(e => { console.error('EXCEPTION:', e); process.exit(1); });
