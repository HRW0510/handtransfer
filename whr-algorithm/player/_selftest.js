// Node 自测：假 canvas + 严格 NaN 检查，跑一遍 player 的三种风格
const fs = require('fs');
const path = require('path');

const calls = [];
let nanCount = 0;

function makeCtx() {
  const grad = { addColorStop() {} };
  return new Proxy({}, {
    get(_, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return () => grad;
      }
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
}

const ctx = makeCtx();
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
  const p = path.join(__dirname, 'samples', '_demo', path.basename(url));
  const text = fs.readFileSync(p, 'utf8');
  return { ok: true, status: 200, json: async () => JSON.parse(text) };
};

require('./skeleton-player.js');

(async () => {
  for (const style of ['figure', 'skeleton', 'glow']) {
    for (const term of ['HELLO', 'THANKS', 'STOP']) {
      const p = new window.SkeletonPlayer(canvas, { style });
      await p.load('./samples/_demo/' + term + '.json');
      calls.length = 0;
      p.play({ loop: true });
      await new Promise(r => setTimeout(r, 220));
      p.stop();
      console.log(`[${style}] ${term}: ${p.frames.length} frames, ${calls.length} draw calls / 220ms, NaN=${nanCount}`);
    }
  }
  // 再单帧跑一遍，确认首帧也不炸
  const p = new window.SkeletonPlayer(canvas, { style: 'figure' });
  await p.load('./samples/_demo/HELLO.json');
  p.setStyle('glow'); p.setStyle('figure');
  console.log('单帧 + 切风格 OK，NaN=' + nanCount);
  process.exit(nanCount ? 2 : 0);
})().catch(e => { console.error('EXCEPTION:', e); process.exit(1); });
