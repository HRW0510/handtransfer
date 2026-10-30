// Node 自测：假 canvas + 严格 NaN 检查，跑一遍 player
const fs = require('fs');
const path = require('path');

const calls = [];
let nanCount = 0;
const ctx = new Proxy({}, {
  get(_, prop) {
    return (...args) => {
      for (const a of args) {
        if (typeof a === 'number' && (!isFinite(a) || Number.isNaN(a))) {
          nanCount++;
          if (nanCount <= 3) console.log('!! NaN 参数在', prop, args);
        }
      }
      calls.push(prop);
    };
  },
  set() { return true; }
});
const canvas = { width: 560, height: 420, getContext: () => ctx };

global.window = global;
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
    console.log(`${term}: ${p.frames.length} 帧, 300ms 内绘图 ${calls.length} 次, NaN ${nanCount} 个, 边界 ${JSON.stringify(p._bounds).slice(0, 80)}`);
  }
  process.exit(nanCount ? 2 : 0);
})().catch(e => { console.error('异常:', e); process.exit(1); });
