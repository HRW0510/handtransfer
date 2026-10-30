/* skeleton-player.js —— 把「关键点序列」画成会动的手语骨架
 *
 * 数据格式（contracts/keypoints.md）：
 *   { "term_id": "HELLO", "fps": 15, "frames": [[258 个数], ...] }
 *   258 = 姿态 33 点 × 4（x,y,z,vis） + 左手 21 点 × 3 + 右手 21 点 × 3
 *
 * 用法：
 *   const p = new SkeletonPlayer(canvas);
 *   await p.load('/samples/HELLO.json');
 *   p.play();
 *
 * 说明：这是「能不能形成动画」的最小验证版——火柴人。
 * 它没有表情、没有手掌朝向，可懂度远低于真人；用于证明链路，不是最终形态。
 */
(function (global) {
  'use strict';

  // MediaPipe Pose 33 点的骨架连线
  const POSE_EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8],
    [9, 10], [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21],
    [17, 19], [12, 14], [14, 16], [16, 18], [16, 20], [16, 22],
    [18, 20], [11, 23], [12, 24], [23, 24],
    [23, 25], [24, 26], [25, 27], [26, 28], [27, 29], [28, 30],
    [29, 31], [30, 32], [27, 31], [28, 32]
  ];

  // MediaPipe Hand 21 点的骨架连线
  const HAND_EDGES = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [17, 18], [18, 19], [19, 20],
    [0, 17]
  ];

  const POSE_N = 33, HAND_N = 21;
  const POSE_LEN = POSE_N * 4, HAND_LEN = HAND_N * 3;
  const DIM = POSE_LEN + HAND_LEN * 2; // 258

  class SkeletonPlayer {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = Object.assign({
        poseColor: '#7dd3fc',
        handColor: '#fbbf24',
        lineWidth: 3,
        padding: 24
      }, opts || {});
      this.frames = [];
      this.fps = 15;
      this.termId = '';
      this._raf = null;
      this._stopped = true;
      this._bounds = null;
    }

    static get DIM() { return DIM; }

    async load(url) {
      const r = await fetch(url);
      if (!r.ok) throw new Error('加载失败 HTTP ' + r.status + '：' + url);
      const data = await r.json();
      return this.loadData(data);
    }

    loadData(data) {
      if (!data || !Array.isArray(data.frames) || !data.frames.length) {
        throw new Error('数据里没有 frames');
      }
      const bad = data.frames.findIndex((f) => !Array.isArray(f) || f.length < DIM);
      if (bad >= 0) throw new Error('第 ' + bad + ' 帧维度不够（应为 ' + DIM + '）');
      this.frames = data.frames;
      this.fps = data.fps || 15;
      this.termId = data.term_id || '';
      this._bounds = this._computeBounds();
      this._drawFrame(0);
      return this;
    }

    // 所有帧取一个包围盒，保证播放时不抖
    _computeBounds() {
      const pts = [];
      for (const f of this.frames) {
        for (let i = 0; i < POSE_N; i++) {
          const x = f[i * 4], y = f[i * 4 + 1], v = f[i * 4 + 3];
          if (v > 0.3) pts.push([x, y]);
        }
        for (let h = 0; h < 2; h++) {
          const base = POSE_LEN + h * HAND_LEN;
          for (let i = 0; i < HAND_N; i++) {
            const x = f[base + i * 3], y = f[base + i * 3 + 1];
            if (x !== 0 || y !== 0) pts.push([x, y]);
          }
        }
      }
      if (!pts.length) return { minX: 0, maxX: 1, minY: 0, maxY: 1 };
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const [x, y] of pts) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      return { minX, maxX, minY, maxY };
    }

    _project(x, y) {
      const b = this._bounds;
      const W = this.canvas.width, H = this.canvas.height;
      const pad = this.opts.padding;
      const bw = Math.max(b.maxX - b.minX, 1e-3);
      const bh = Math.max(b.maxY - b.minY, 1e-3);
      const s = Math.min((W - pad * 2) / bw, (H - pad * 2) / bh);
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      return [W / 2 + (x - cx) * s, H / 2 + (y - cy) * s];
    }

    _line(f, a, b, color, width) {
      const ctx = this.ctx;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }

    _drawFrame(idx) {
      const ctx = this.ctx;
      const f = this.frames[idx % this.frames.length];
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

      // 姿态
      const pose = [];
      for (let i = 0; i < POSE_N; i++) {
        const x = f[i * 4], y = f[i * 4 + 1], v = f[i * 4 + 3];
        pose.push(v > 0.3 ? this._project(x, y) : null);
      }
      for (const [a, b] of POSE_EDGES) {
        if (pose[a] && pose[b]) this._line(f, pose[a], pose[b], this.opts.poseColor, this.opts.lineWidth);
      }
      for (const p of pose) {
        if (!p) continue;
        ctx.fillStyle = this.opts.poseColor;
        ctx.beginPath();
        ctx.arc(p[0], p[1], 2.5, 0, Math.PI * 2);
        ctx.fill();
      }

      // 双手
      for (let h = 0; h < 2; h++) {
        const base = POSE_LEN + h * HAND_LEN;
        const hand = [];
        for (let i = 0; i < HAND_N; i++) {
          const x = f[base + i * 3], y = f[base + i * 3 + 1];
          hand.push((x === 0 && y === 0) ? null : this._project(x, y));
        }
        if (!hand.some(Boolean)) continue;
        for (const [a, b] of HAND_EDGES) {
          if (hand[a] && hand[b]) this._line(f, hand[a], hand[b], this.opts.handColor, this.opts.lineWidth - 1);
        }
        for (const p of hand) {
          if (!p) continue;
          ctx.fillStyle = this.opts.handColor;
          ctx.beginPath();
          ctx.arc(p[0], p[1], 2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    play(opts) {
      this.stop();
      const loop = !!(opts && opts.loop);
      const t0 = performance.now();
      this._stopped = false;
      const step = (now) => {
        if (this._stopped) return;
        const i = Math.floor(((now - t0) / 1000) * this.fps);
        if (i >= this.frames.length) {
          if (loop) { this._raf = requestAnimationFrame(step); return; }
          this._drawFrame(this.frames.length - 1);
          this._stopped = true;
          return;
        }
        this._drawFrame(i);
        this._raf = requestAnimationFrame(step);
      };
      if (loop) {
        const t00 = performance.now();
        const loopStep = (now) => {
          if (this._stopped) return;
          const i = Math.floor((((now - t00) / 1000) * this.fps) % this.frames.length);
          this._drawFrame(i);
          this._raf = requestAnimationFrame(loopStep);
        };
        this._raf = requestAnimationFrame(loopStep);
      } else {
        this._raf = requestAnimationFrame(step);
      }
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
