/* skeleton-player.js (v3 精致版) —— 关键点序列 → 手语骨架动画
 *
 * v3 相比 v2：
 *   - 帧间插值：15fps 数据按 60fps 渲染，动作不再一顿一顿
 *   - 分部位粗细：躯干 > 大腿 > 上臂 > 前臂 > 手指
 *   - 有头（圆）、有躯干（填充）、有手掌（填充多边形）、指节渐细
 *   - 手部带微光（shadowBlur），深色背景上更清楚
 *   - 关节圆角、线帽圆头
 *
 * 仍然是「骨架」——没有表情、没有手掌朝向的真实深度。
 * 数据格式见 contracts/keypoints.md（258 维/帧）
 */
(function (global) {
  'use strict';

  const POSE_EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8],
    [9, 10], [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21],
    [17, 19], [12, 14], [14, 16], [16, 18], [16, 20], [16, 22],
    [18, 20], [11, 23], [12, 24], [23, 24],
    [23, 25], [24, 26], [25, 27], [26, 28], [27, 29], [28, 30],
    [29, 31], [30, 32], [27, 31], [28, 32]
  ];

  const HAND_EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17]
  ];

  // 不同部位画多粗
  const W = { torso: 7, arm: 5.5, fore: 4.5, leg: 6.5, shin: 5, head: 2.5, finger: 2 };

  const POSE_N = 33, HAND_N = 21;
  const POSE_LEN = POSE_N * 4, HAND_LEN = HAND_N * 3;
  const DIM = POSE_LEN + HAND_LEN * 2;
  const WRIST_L = 15, WRIST_R = 16;

  const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : 0;

  function lerpArr(a, b, t) {
    const out = new Array(DIM);
    for (let i = 0; i < DIM; i++) out[i] = a[i] + (b[i] - a[i]) * t;
    return out;
  }

  class SkeletonPlayer {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = Object.assign({
        poseColor: '#7dd3fc',
        handColor: '#fbbf24',
        torsoColor: 'rgba(125,211,252,0.10)',
        lineWidth: 3,
        padding: 26,
        fps: 15,
        loop: true,
        speed: 1,
        smooth: true,
        glow: true
      }, opts || {});
      this.frames = [];
      this.fps = this.opts.fps;
      this.termId = '';
      this._raf = null;
      this._stopped = true;
      this._t0 = 0;
      this._bounds = null;
      this._dpr = Math.min(global.devicePixelRatio || 1, 2);
    }

    static get DIM() { return DIM; }

    async load(url) {
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) throw new Error('加载失败 HTTP ' + r.status + '：' + url);
      return this.loadData(await r.json());
    }

    loadData(data) {
      if (!data || !Array.isArray(data.frames) || !data.frames.length) {
        throw new Error('数据里没有 frames');
      }
      const bad = data.frames.findIndex((f) => !Array.isArray(f) || f.length < DIM);
      if (bad >= 0) throw new Error('第 ' + bad + ' 帧维度不够（应为 ' + DIM + '）');
      this.frames = data.frames.map((f) => f.map(num));
      this.fps = data.fps || this.opts.fps;
      this.termId = data.term_id || '';
      this._bounds = this._computeBounds();
      this._setupCanvas();
      this._drawAt(0);
      return this;
    }

    _setupCanvas() {
      const rect = this.canvas.getBoundingClientRect();
      const cssW = this.canvas.width, cssH = this.canvas.height;
      if (rect.width && Math.abs(rect.width - cssW) > 2) {
        // 让画布按显示尺寸 × dpr 渲染，线条不糊
        this.canvas.width = Math.round(rect.width * this._dpr);
        this.canvas.height = Math.round((rect.width * cssH / cssW) * this._dpr);
      } else if (this._dpr > 1) {
        this.canvas.width = cssW * this._dpr;
        this.canvas.height = cssH * this._dpr;
      }
      this._W = this.canvas.width;
      this._H = this.canvas.height;
    }

    _computeBounds() {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, seen = 0;
      for (const f of this.frames) {
        for (let i = 0; i < POSE_N; i++) {
          if (f[i * 4 + 3] <= 0.3) continue;
          const x = f[i * 4], y = f[i * 4 + 1];
          if (!isFinite(x) || !isFinite(y)) continue;
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y); seen++;
        }
        for (let h = 0; h < 2; h++) {
          const base = POSE_LEN + h * HAND_LEN;
          for (let i = 0; i < HAND_N; i++) {
            const x = f[base + i * 3], y = f[base + i * 3 + 1];
            if (!x && !y) continue;
            minX = Math.min(minX, x); maxX = Math.max(maxX, x);
            minY = Math.min(minY, y); maxY = Math.max(maxY, y); seen++;
          }
        }
      }
      if (!seen || !isFinite(minX)) return { minX: 0, maxX: 1, minY: 0, maxY: 1 };
      const px = Math.max((maxX - minX) * 0.08, 1e-3);
      const py = Math.max((maxY - minY) * 0.08, 1e-3);
      return { minX: minX - px, maxX: maxX + px, minY: minY - py, maxY: maxY + py };
    }

    _p(x, y) {
      const b = this._bounds;
      const Wc = this._W, Hc = this._H, pad = this.opts.padding * this._dpr;
      const s = Math.min((Wc - pad * 2) / (b.maxX - b.minX), (Hc - pad * 2) / (b.maxY - b.minY));
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      return [Wc / 2 + (x - cx) * s, Hc / 2 + (y - cy) * s];
    }

    _stroke(a, b, color, width, glow) {
      if (!a || !b) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width * this._dpr;
      ctx.lineCap = 'round';
      if (glow) { ctx.shadowColor = color; ctx.shadowBlur = 10 * this._dpr; }
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
      ctx.restore();
    }

    _dot(p, color, r, glow) {
      if (!p) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.fillStyle = color;
      if (glow) { ctx.shadowColor = color; ctx.shadowBlur = 8 * this._dpr; }
      ctx.beginPath();
      ctx.arc(p[0], p[1], r * this._dpr, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    _poly(pts, fill) {
      if (!pts || pts.some((p) => !p)) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    _drawAt(t) {  // t = 以「帧」为单位的浮点位置
      const n = this.frames.length;
      const i0 = Math.floor(t) % n;
      const i1 = (i0 + 1) % n;
      const frac = t - Math.floor(t);
      const f = this.opts.smooth && frac > 0 ? lerpArr(this.frames[i0], this.frames[i1], frac) : this.frames[i0];

      const ctx = this.ctx;
      ctx.clearRect(0, 0, this._W, this._H);

      const pose = [];
      for (let i = 0; i < POSE_N; i++) {
        const x = f[i * 4], y = f[i * 4 + 1], v = f[i * 4 + 3];
        pose.push(v > 0.3 ? this._p(x, y) : null);
      }

      // 躯干填充（肩 11/12 + 胯 23/24）
      this._poly([pose[11], pose[12], pose[24], pose[23]], this.opts.torsoColor);

      // 主干与四肢，按部位分粗细
      const limb = (a, b, w) => this._stroke(pose[a], pose[b], this.opts.poseColor, w, false);
      limb(11, 12, W.torso);            // 肩
      limb(11, 23, W.torso); limb(12, 24, W.torso);
      limb(11, 13, W.arm); limb(13, 15, W.fore);     // 右上臂/前臂（画面左）
      limb(12, 14, W.arm); limb(14, 16, W.fore);
      limb(23, 25, W.leg); limb(25, 27, W.shin);
      limb(24, 26, W.leg); limb(26, 28, W.shin);
      limb(27, 31, W.shin); limb(28, 32, W.shin);
      limb(0, 11, W.head * 0.7); limb(0, 12, W.head * 0.7);

      // 其余姿态连线（眼耳嘴脚趾等细节）
      for (const [a, b] of POSE_EDGES) {
        if ([11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32].includes(a) &&
            [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32].includes(b)) continue;
        this._stroke(pose[a], pose[b], 'rgba(125,211,252,0.55)', 1.6, false);
      }

      // 双手：手掌填充 + 指节渐细 + 微光
      for (let h = 0; h < 2; h++) {
        const base = POSE_LEN + h * HAND_LEN;
        const hand = [];
        for (let i = 0; i < HAND_N; i++) {
          const x = f[base + i * 3], y = f[base + i * 3 + 1];
          hand.push((!x && !y) ? null : this._p(x, y));
        }
        if (!hand.some(Boolean)) continue;
        const wrist = pose[h === 0 ? WRIST_L : WRIST_R];
        if (wrist && hand[0]) this._stroke(wrist, hand[0], this.opts.handColor, W.fore, true);

        this._poly([hand[0], hand[1], hand[5], hand[9], hand[13], hand[17]],
                   'rgba(251,191,36,0.22)');

        for (const [a, b] of HAND_EDGES) {
          const w = b <= 4 ? W.finger * 1.3 : (b % 4 === 0 ? W.finger * 0.8 : W.finger);
          this._stroke(hand[a], hand[b], this.opts.handColor, w, true);
        }
        for (let i = 0; i < HAND_N; i++) {
          this._dot(hand[i], i === 0 ? '#fde68a' : this.opts.handColor, i === 0 ? 3 : 1.6, true);
        }
      }

      // 头（用两耳距离推半径）
      if (pose[0]) {
        let r = 0;
        if (pose[7] && pose[8]) r = Math.hypot(pose[8][0] - pose[7][0], pose[8][1] - pose[7][1]) * 0.95;
        if (!r || !isFinite(r)) r = 18 * this._dpr;
        const ctx2 = this.ctx;
        ctx2.save();
        ctx2.strokeStyle = this.opts.poseColor;
        ctx2.lineWidth = W.head * this._dpr;
        ctx2.shadowColor = this.opts.poseColor;
        ctx2.shadowBlur = 8 * this._dpr;
        ctx2.beginPath();
        ctx2.arc(pose[0][0], pose[0][1] - r * 0.35, r, 0, Math.PI * 2);
        ctx2.stroke();
        ctx2.restore();
        // 眼睛两个点
        for (const i of [1, 4]) if (pose[i]) this._dot(pose[i], 'rgba(230,237,247,0.9)', 2.2, false);
      }
    }

    _error(msg) {
      const ctx = this.ctx;
      ctx.clearRect(0, 0, this._W || this.canvas.width, this._H || this.canvas.height);
      ctx.fillStyle = '#f87171';
      ctx.font = (16 * this._dpr) + 'px system-ui, sans-serif';
      ctx.fillText('播放出错：' + msg, 20 * this._dpr, 40 * this._dpr);
      if (typeof console !== 'undefined') console.error('[SkeletonPlayer]', msg);
    }

    play(opts) {
      this.stop();
      const loop = (opts && typeof opts.loop === 'boolean') ? opts.loop : this.opts.loop;
      const speed = (opts && opts.speed) || this.opts.speed;
      this._stopped = false;
      this._t0 = 0;
      const total = this.frames.length;

      const step = (now) => {
        if (this._stopped) return;
        try {
          if (!this._t0) this._t0 = now;
          const sec = Math.max(0, now - this._t0) / 1000 * speed;
          let t = sec * this.fps;
          if (!isFinite(t)) t = 0;
          if (t >= total) {
            if (!loop) { this._drawAt(total - 1); this._stopped = true; return; }
            t = t % total;
          }
          this._drawAt(t);
        } catch (e) {
          this._error(e && e.message ? e.message : String(e));
          this._stopped = true;
          return;
        }
        this._raf = requestAnimationFrame(step);
      };
      this._raf = requestAnimationFrame(step);
    }

    stop() {
      this._stopped = true;
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
    }

    get isPlaying() { return !this._stopped; }
  }

  global.SkeletonPlayer = SkeletonPlayer;
})(window);
