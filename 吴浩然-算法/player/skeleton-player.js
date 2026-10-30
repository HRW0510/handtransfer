/* skeleton-player.js (v2) —— 把「关键点序列」画成会动的手语骨架
 *
 * 数据格式（contracts/keypoints.md）：
 *   { "term_id": "HELLO", "fps": 15, "frames": [[258 个数], ...] }
 *   258 = 姿态 33 点 × 4（x,y,z,vis） + 左手 21 点 × 3 + 右手 21 点 × 3
 *
 * v2 修的东西：
 *   - 自动播放（加载完就能动，不用再点一次）
 *   - rAF 时间戳兜底（有些环境给的不是 performance.now 基准）
 *   - NaN/Infinity 保护（坏坐标会让 canvas 静默画空，最难查）
 *   - 画腕→手的连接线（v1 里手会飘在手臂外面）
 *   - 出错时把错误直接写在画布上，而不是留一块黑屏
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

  const POSE_N = 33, HAND_N = 21;
  const POSE_LEN = POSE_N * 4, HAND_LEN = HAND_N * 3;
  const DIM = POSE_LEN + HAND_LEN * 2; // 258
  const WRIST_L = 15, WRIST_R = 16;    // MediaPipe 姿态里的左右腕

  const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : null;

  class SkeletonPlayer {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = Object.assign({
        poseColor: '#7dd3fc',
        handColor: '#fbbf24',
        lineWidth: 3,
        padding: 24,
        fps: 15,
        loop: true
      }, opts || {});
      this.frames = [];
      this.fps = this.opts.fps;
      this.termId = '';
      this._raf = null;
      this._stopped = true;
      this._t0 = 0;
      this._bounds = null;
    }

    static get DIM() { return DIM; }

    async load(url) {
      const r = await fetch(url, { cache: 'no-store' });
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
      this.fps = data.fps || this.opts.fps;
      this.termId = data.term_id || '';
      this._bounds = this._computeBounds();
      this._drawFrame(0);
      return this;
    }

    _computeBounds() {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      let seen = 0;
      for (const f of this.frames) {
        for (let i = 0; i < POSE_N; i++) {
          const v = num(f[i * 4 + 3]);
          const x = num(f[i * 4]), y = num(f[i * 4 + 1]);
          if (v !== null && v > 0.3 && x !== null && y !== null) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            seen++;
          }
        }
        for (let h = 0; h < 2; h++) {
          const base = POSE_LEN + h * HAND_LEN;
          for (let i = 0; i < HAND_N; i++) {
            const x = num(f[base + i * 3]), y = num(f[base + i * 3 + 1]);
            if (x === null || y === null || (x === 0 && y === 0)) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            seen++;
          }
        }
      }
      if (!seen || !isFinite(minX) || !isFinite(maxX)) {
        return { minX: 0, maxX: 1, minY: 0, maxY: 1 };
      }
      // 每边留 5% 余量，避免贴在边框上
      const padX = Math.max((maxX - minX) * 0.05, 1e-3);
      const padY = Math.max((maxY - minY) * 0.05, 1e-3);
      return { minX: minX - padX, maxX: maxX + padX, minY: minY - padY, maxY: maxY + padY };
    }

    _project(x, y) {
      const b = this._bounds;
      const W = this.canvas.width, H = this.canvas.height;
      const pad = this.opts.padding;
      const bw = Math.max(b.maxX - b.minX, 1e-3);
      const bh = Math.max(b.maxY - b.minY, 1e-3);
      const s = Math.min((W - pad * 2) / bw, (H - pad * 2) / bh);
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      const px = W / 2 + (x - cx) * s;
      const py = H / 2 + (y - cy) * s;
      return [px, py];
    }

    _line(a, b, color, width) {
      if (!a || !b) return;
      const ctx = this.ctx;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }

    _dot(p, color, r) {
      if (!p) return;
      const ctx = this.ctx;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
      ctx.fill();
    }

    _drawFrame(idx) {
      const ctx = this.ctx;
      const f = this.frames[((idx % this.frames.length) + this.frames.length) % this.frames.length];
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

      // ---- 姿态 ----
      const pose = [];
      for (let i = 0; i < POSE_N; i++) {
        const x = num(f[i * 4]), y = num(f[i * 4 + 1]), v = num(f[i * 4 + 3]);
        pose.push((x !== null && y !== null && v !== null && v > 0.3) ? this._project(x, y) : null);
      }
      for (const [a, b] of POSE_EDGES) this._line(pose[a], pose[b], this.opts.poseColor, this.opts.lineWidth);
      for (const p of pose) this._dot(p, this.opts.poseColor, 2.5);

      // ---- 双手 ----
      const wristIdx = [WRIST_L, WRIST_R];
      for (let h = 0; h < 2; h++) {
        const base = POSE_LEN + h * HAND_LEN;
        const hand = [];
        for (let i = 0; i < HAND_N; i++) {
          const x = num(f[base + i * 3]), y = num(f[base + i * 3 + 1]);
          hand.push((x === null || y === null || (x === 0 && y === 0)) ? null : this._project(x, y));
        }
        if (!hand.some(Boolean)) continue;

        // 腕 → 手：v1 缺了这条，手看起来是飘着的
        const w = pose[wristIdx[h]];
        if (w && hand[0]) this._line(w, hand[0], this.opts.handColor, this.opts.lineWidth - 1);

        for (const [a, b] of HAND_EDGES) this._line(hand[a], hand[b], this.opts.handColor, this.opts.lineWidth - 1);
        for (const p of hand) this._dot(p, this.opts.handColor, 2);
      }
    }

    _error(msg) {
      const ctx = this.ctx;
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.fillStyle = '#f87171';
      ctx.font = '16px system-ui, sans-serif';
      ctx.fillText('播放出错：' + msg, 20, 40);
      if (typeof console !== 'undefined') console.error('[SkeletonPlayer]', msg);
    }

    play(opts) {
      this.stop();
      const loop = (opts && typeof opts.loop === 'boolean') ? opts.loop : this.opts.loop;
      this._stopped = false;
      this._t0 = 0;                       // 第一帧时用 rAF 时间戳当起点
      const total = this.frames.length;

      const step = (now) => {
        if (this._stopped) return;
        try {
          if (!this._t0) this._t0 = now;
          const elapsed = Math.max(0, now - this._t0);
          let i = Math.floor((elapsed / 1000) * this.fps);
          if (!isFinite(i) || i < 0) i = 0;
          if (i >= total) {
            if (!loop) {
              this._drawFrame(total - 1);
              this._stopped = true;
              return;
            }
            i = i % total;
          }
          this._drawFrame(i);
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
