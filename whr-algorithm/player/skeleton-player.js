/* skeleton-player.js (v4 人物版) —— 关键点序列 → 手语动画
 *
 * 三种风格：
 *   figure   默认。有头有脸、有衣有裤、四肢是渐细胶囊，手有掌形和五指。
 *            坐标里的 z 被当成"离镜头的远近"用来微调粗细，看起来有前后。
 *   skeleton 纯骨架（v3 的样子），演示"这确实是从关键点来的"时用。
 *   glow     只有关节点和光路，适合投在深色背景上当背景动画。
 *
 * 数据格式见 contracts/keypoints.md（258 维/帧：姿态 33×4 + 左手 21×3 + 右手 21×3）
 * 用法：
 *   const p = new SkeletonPlayer(canvas, { style: 'figure' });
 *   await p.load('./samples/C001.json');  // 或 p.loadData(json)
 *   p.play({ loop: true, speed: 1 });
 */
(function (global) {
  'use strict';

  const POSE_N = 33, HAND_N = 21;
  const POSE_LEN = POSE_N * 4, HAND_LEN = HAND_N * 3;
  const DIM = POSE_LEN + HAND_LEN * 2;

  // 骨架模式用的连线表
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
  // MediaPipe 手部 21 点的五根手指
  const FINGERS = [
    [0, 1, 2, 3, 4],        // 拇指
    [0, 5, 6, 7, 8],        // 食指
    [5, 9, 10, 11, 12],     // 中指
    [9, 13, 14, 15, 16],    // 无名指
    [13, 17, 18, 19, 20]    // 小指
  ];
  const WRIST_L = 15, WRIST_R = 16;

  const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : 0;
  const mid = (a, b) => (a && b) ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : (a || b || null);
  const dist = (a, b) => (a && b) ? Math.hypot(a[0] - b[0], a[1] - b[1]) : 0;

  const C = {
    skin: '#f2c9a4',
    skinShade: '#e0a97f',
    shirt: '#3b82f6',
    shirtDark: '#1d4ed8',
    pants: '#3b4557',
    pantsDark: '#2a3342',
    hair: '#1b2431',
    shoe: '#20262f',
    ink: '#0b1220',
    eye: '#1b2431',
    outline: 'rgba(8,13,22,0.55)'
  };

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
        style: 'glow',         // glow | figure | skeleton
        poseColor: '#7dd3fc',
        handColor: '#fbbf24',
        lineWidth: 3,
        padding: 30,
        fps: 15,
        loop: true,
        speed: 1,
        smooth: true,
        glow: true,
        bg: true              // 是否画渐变背景
      }, opts || {});

      this.frames = [];
      this.fps = this.opts.fps;
      this.termId = '';
      this.nmm = new Set();
      this._raf = null;
      this._stopped = true;
      this._t0 = 0;
      this._bounds = null;
      this._depth = null;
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
      this.termId = data.term_id || data.gloss || '';
      this._bounds = this._computeBounds();
      this._depth = this._computeDepth();
      this._setupCanvas();
      this._drawAt(0);
      return this;
    }

    setStyle(style) {
      this.opts.style = style;
      if (this.frames.length) this._drawAt(this._lastT || 0);
    }

    /* 非手动标记（nmm）：由句式规则给出，关键点里没有这些参数。
     * 支持：brow_up 挑眉 / head_tilt 倾头 / head_shake 摇头 / mouth_open 张嘴
     * 口径：这是规则驱动的示意性表情，不是从数据里学出来的 NMM 建模。 */
    setNmm(list) {
      this.nmm = new Set((list || []).filter(Boolean));
      if (this.frames.length) this._drawAt(this._lastT || 0);
      return this;
    }

    getNmm() { return Array.from(this.nmm); }

    /* ---------------- 画布与映射 ---------------- */

    _setupCanvas() {
      const rect = this.canvas.getBoundingClientRect();
      const cssW = this.canvas.width, cssH = this.canvas.height;
      if (rect.width && Math.abs(rect.width - cssW) > 2) {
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
      // 定框只看躯干（鼻子/耳朵/双肩/双胯），**不参与手臂和手**。
      // 原因：录的时候另一只手可能垂在大腿边，腕点离肩将近两个肩宽，
      // 把它算进框里，整个人就被压到画面一角，手语区域缩成一小团——看着像"手挤在一起"。
      const TORSO = [0, 7, 8, 11, 12, 23, 24];
      const tx = [], ty = [];
      for (const f of this.frames) {
        for (const i of TORSO) {
          if (f[i * 4 + 3] <= 0.3) continue;
          const x = f[i * 4], y = f[i * 4 + 1];
          if (!isFinite(x) || !isFinite(y)) continue;
          tx.push(x); ty.push(y);
        }
      }
      const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.round((arr.length - 1) * p)))];
      if (tx.length < 8) return { minX: 0, maxX: 1, minY: 0, maxY: 1 };
      tx.sort((a, b) => a - b); ty.sort((a, b) => a - b);
      let minX = q(tx, 0.05), maxX = q(tx, 0.95), minY = q(ty, 0.05), maxY = q(ty, 0.95);
      if (!(maxX > minX)) { minX = tx[0]; maxX = tx[tx.length - 1] || minX + 1; }
      if (!(maxY > minY)) { minY = ty[0]; maxY = ty[ty.length - 1] || minY + 1; }

      const torsoH = Math.max(maxY - minY, 1e-3);
      const cx = (minX + maxX) / 2;

      // 上半身之外再往下留一段大腿：只给躯干的话，画面里会出现"一根竖着的蛋"，
      // 看着不像人。留 0.6 个躯干高，够画到膝盖上沿。
      const top = minY - torsoH * 0.10;
      const bottom = maxY + torsoH * 0.62;
      const padX = torsoH * 0.55;
      let h = Math.max(bottom - top, torsoH * 1.2);
      let w = Math.max((maxX - minX) + padX * 2, h * 1.15);
      const cy = (top + bottom) / 2;
      minX = cx - w / 2; maxX = cx + w / 2;
      minY = cy - h / 2; maxY = cy + h / 2;
      return { minX, maxX, minY, maxY };
    }

    // z 的全局范围，用来做"离镜头远近"的粗细微调
    _computeDepth() {
      let lo = Infinity, hi = -Infinity;
      for (const f of this.frames) {
        for (let i = 0; i < POSE_N; i++) {
          if (f[i * 4 + 3] <= 0.3) continue;
          const z = f[i * 4 + 2];
          if (!isFinite(z)) continue;
          lo = Math.min(lo, z); hi = Math.max(hi, z);
        }
      }
      if (!isFinite(lo) || hi - lo < 1e-6) return { lo: 0, hi: 1 };
      return { lo, hi };
    }

    _p(x, y) {
      const b = this._bounds;
      const W = this._W, H = this._H, pad = this.opts.padding * this._dpr;
      const s = Math.min((W - pad * 2) / (b.maxX - b.minX), (H - pad * 2) / (b.maxY - b.minY));
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      return [W / 2 + (x - cx) * s, H / 2 + (y - cy) * s];
    }

    _zf(f, i) {  // 该点的深度系数 0.85 ~ 1.15
      if (!this._depth) return 1;
      const { lo, hi } = this._depth;
      const z = f[i * 4 + 2];
      if (!isFinite(z)) return 1;
      const t = (z - lo) / (hi - lo);          // 0 近 ~ 1 远（mediapipe 的 z 越小越近）
      return 1 + (0.5 - t) * 0.3;
    }

    /* ---------------- 基础绘制 ---------------- */

    _capPath(a, b, r1, r2) {
      if (!a || !b) return false;
      const ctx = this.ctx;
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      ctx.beginPath();
      if (len < 1e-4) {
        ctx.arc(a[0], a[1], Math.max(r1, r2), 0, Math.PI * 2);
        return true;
      }
      const ang = Math.atan2(dy, dx);
      const nx = -Math.sin(ang), ny = Math.cos(ang);
      ctx.arc(a[0], a[1], r1, ang + Math.PI / 2, ang - Math.PI / 2, false);
      ctx.lineTo(b[0] - nx * r2, b[1] - ny * r2);
      ctx.arc(b[0], b[1], r2, ang - Math.PI / 2, ang + Math.PI / 2, false);
      ctx.closePath();
      return true;
    }

    _cap(a, b, r1, r2, fill, outline) {   // 一头粗一头细的胶囊（带圆头）
      if (!this._capPath(a, b, r1, r2)) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.fillStyle = fill;
      ctx.fill();
      if (outline) {
        ctx.strokeStyle = outline;
        ctx.lineWidth = 1.1 * this._dpr;
        ctx.stroke();
      }
      ctx.restore();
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

    _grad(from, to, c1, c2) {     // 有渐变就用，没有（测试环境）就退回纯色
      const ctx = this.ctx;
      if (typeof ctx.createLinearGradient !== 'function' || !from || !to) return c1;
      const g = ctx.createLinearGradient(from[0], from[1], to[0], to[1]);
      if (!g || typeof g.addColorStop !== 'function') return c1;
      g.addColorStop(0, c1);
      g.addColorStop(1, c2);
      return g;
    }

    _bg() {
      const ctx = this.ctx, W = this._W, H = this._H;
      if (!this.opts.bg) { ctx.clearRect(0, 0, W, H); return; }
      let g = null;
      if (typeof ctx.createRadialGradient === 'function') {
        g = ctx.createRadialGradient(W * 0.5, H * 0.32, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.75);
      }
      if (g && typeof g.addColorStop === 'function') {
        g.addColorStop(0, '#1b2a44');
        g.addColorStop(0.55, '#101a2c');
        g.addColorStop(1, '#080d16');
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = '#101a2c';
      }
      ctx.fillRect(0, 0, W, H);
    }

    /* ---------------- 主绘制 ---------------- */

    _readFrame(f) {
      const pose = [];
      for (let i = 0; i < POSE_N; i++) {
        const x = f[i * 4], y = f[i * 4 + 1], v = f[i * 4 + 3];
        pose.push(v > 0.3 ? this._p(x, y) : null);
      }
      const hands = [];
      for (let h = 0; h < 2; h++) {
        const base = POSE_LEN + h * HAND_LEN;
        const arr = [];
        for (let i = 0; i < HAND_N; i++) {
          const x = f[base + i * 3], y = f[base + i * 3 + 1];
          arr.push((!x && !y) ? null : this._p(x, y));
        }
        hands.push(arr);
      }
      return { pose, hands };
    }

    _drawAt(t) {
      const n = this.frames.length;
      this._lastT = t;
      const i0 = Math.floor(t) % n;
      const i1 = (i0 + 1) % n;
      const frac = t - Math.floor(t);
      const f = this.opts.smooth && frac > 0 ? lerpArr(this.frames[i0], this.frames[i1], frac) : this.frames[i0];

      this._bg();
      const { pose, hands } = this._readFrame(f);
      const style = this.opts.style;

      if (style === 'skeleton') this._drawSkeleton(pose, hands);
      else if (style === 'glow') this._drawGlow(pose, hands);
      else this._drawFigure(pose, hands);
    }

    /* ---- figure：有衣有脸的人物 ---- */

    _drawFigure(pose, hands) {
      const dpr = this._dpr;
      const R = (v) => v * dpr;

      this._shadow(pose);

      // 腿：大腿粗、小腿收
      this._cap(pose[23], pose[25], R(10), R(7.5), C.pants, C.outline);
      this._cap(pose[24], pose[26], R(10), R(7.5), C.pants, C.outline);
      this._cap(pose[25], pose[27], R(7.5), R(4.6), C.pantsDark, C.outline);
      this._cap(pose[26], pose[28], R(7.5), R(4.6), C.pantsDark, C.outline);
      // 鞋（踝 → 脚尖）
      this._cap(pose[27], pose[31], R(5.2), R(4.1), C.shoe, C.outline);
      this._cap(pose[28], pose[32], R(5.2), R(4.1), C.shoe, C.outline);

      // 手臂画在躯干之后：垂下来的那只手才看得见
      const arm = (sh, el, wr) => {
        this._cap(sh, el, R(7), R(5.4), C.shirt, C.outline);      // 短袖
        this._cap(el, wr, R(5.2), R(3.8), C.skin, C.outline);     // 小臂
      };

      // 脖子
      const hc = this._headCenter(pose), hr = this._headR(pose);
      if (hc) {
        const shMid = mid(pose[11], pose[12]);
        if (shMid) {
          const neckLen = Math.min(hr * 0.85, Math.abs(shMid[1] - (hc[1] + hr * 0.6)));
          this._cap([hc[0], hc[1] + hr * 0.6], [shMid[0], hc[1] + hr * 0.6 + Math.max(neckLen, hr * 0.35)], R(5.5), R(8.5), C.skinShade, C.outline);
        }
      }

      // 躯干（画在手臂之后，肩线压在袖子上）
      this._torso(pose);

      // 肩头两块，把蛋形上身撑出肩膀
      const ctx = this.ctx;
      for (const s of [pose[11], pose[12]]) {
        if (!s) continue;
        ctx.save(); ctx.fillStyle = C.shirt;
        ctx.beginPath(); ctx.arc(s[0], s[1], R(6.2), 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }

      arm(pose[11], pose[13], pose[15]);
      arm(pose[12], pose[14], pose[16]);

      this._head(pose);
      this._hands(pose, hands);
    }

    _shadow(pose) {
      const feet = mid(pose[27], pose[28]) || pose[27] || pose[28];
      if (!feet) return;
      const ctx = this.ctx, dpr = this._dpr;
      const rx = 60 * dpr, ry = 14 * dpr, y = feet[1] + 26 * dpr;
      ctx.save();
      let g = null;
      if (typeof ctx.createRadialGradient === 'function') g = ctx.createRadialGradient(feet[0], y, 0, feet[0], y, rx);
      if (g && typeof g.addColorStop === 'function') {
        g.addColorStop(0, 'rgba(0,0,0,0.5)');
        g.addColorStop(0.65, 'rgba(0,0,0,0.18)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
      } else ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.beginPath();
      if (typeof ctx.ellipse === 'function') ctx.ellipse(feet[0], y, rx, ry, 0, 0, Math.PI * 2);
      else ctx.arc(feet[0], y, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    _headCenter(pose) {
      const eL = pose[2], eR = pose[5], nose = pose[0];
      const r = this._headR(pose);
      if (eL && eR) {
        const eyes = mid(eL, eR);
        return [eyes[0], eyes[1] - r * 0.12];
      }
      if (nose) return [nose[0], nose[1] - r * 0.25];
      const ears = mid(pose[7], pose[8]);
      return ears ? [ears[0], ears[1]] : null;
    }

    _headR(pose) {
      let r = dist(pose[7], pose[8]) * 0.72;
      if (!r || !isFinite(r)) r = dist(pose[2], pose[5]) * 1.7;
      if (!r || !isFinite(r)) r = 20 * this._dpr;
      return r;
    }

    _torso(pose) {
      const sL = pose[11], sR = pose[12], hL = pose[23], hR = pose[24];
      if (!sL || !sR || !hL || !hR) return;
      const dpr = this._dpr;
      const midS = mid(sL, sR), midH = mid(hL, hR);
      const rS = dist(sL, sR) * 0.42 + 2 * dpr;      // 肩半宽（收窄一点，别画成蛋）
      const rH = Math.max(dist(hL, hR) * 0.40, rS * 0.72);
      // 整块躯干就是一根竖着的粗胶囊：圆肩、圆胯，没有方角
      // 顶端往下让 rS*0.75，不然圆头会盖住脖子；底端收在胯上，别盖住大腿
      this._cap([midS[0], midS[1] + rS * 0.75], [midH[0], midH[1] - rH * 0.15], rS, rH,
                this._grad(midS, midH, C.shirt, C.shirtDark), C.outline);
    }

    _head(pose) {
      const c = this._headCenter(pose);
      if (!c) return;
      const r = this._headR(pose);
      const ctx = this.ctx, dpr = this._dpr;
      const nmm = this.nmm || new Set();

      // 头部姿态：倾头是固定角度，摇头按帧号做左右摆动（暂停时停在最后一相）
      let angle = 0;
      if (nmm.has('head_tilt')) angle += 0.22;
      if (nmm.has('head_shake')) angle += 0.15 * Math.sin((this._lastT || 0) * 1.7);

      ctx.save();
      if (angle) {
        ctx.translate(c[0], c[1]);
        ctx.rotate(angle);
        ctx.translate(-c[0], -c[1]);
      }

      // 脸
      ctx.save();
      ctx.fillStyle = C.skin;
      ctx.strokeStyle = C.outline;
      ctx.lineWidth = 1.1 * dpr;
      ctx.beginPath();
      ctx.arc(c[0], c[1], r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // 头发：只盖头顶和两侧，不糊住整张脸
      ctx.fillStyle = C.hair;
      ctx.beginPath();
      ctx.arc(c[0], c[1], r * 1.02, Math.PI, Math.PI * 2, false);
      ctx.quadraticCurveTo(c[0] + r * 0.55, c[1] - r * 0.10, c[0] + r * 0.92, c[1] + r * 0.10);
      ctx.lineTo(c[0] + r * 0.86, c[1] - r * 0.02);
      ctx.quadraticCurveTo(c[0] + r * 0.4, c[1] - r * 0.22, c[0] - r * 0.2, c[1] - r * 0.18);
      ctx.quadraticCurveTo(c[0] - r * 0.7, c[1] - r * 0.12, c[0] - r * 0.92, c[1] + r * 0.10);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      // 眼睛
      const er = Math.max(r * 0.075, 1.3 * dpr);
      if (pose[2]) this._dot(pose[2], C.eye, er, false);
      if (pose[5]) this._dot(pose[5], C.eye, er, false);

      // 眉毛：只在调用 setNmm('brow_up') 时画，抬高一点
      if (nmm.has('brow_up')) {
        const eL = pose[2] || [c[0] - r * 0.30, c[1] - r * 0.08];
        const eR = pose[5] || [c[0] + r * 0.30, c[1] - r * 0.08];
        const up = r * 0.42, len = r * 0.30;
        ctx.save();
        ctx.strokeStyle = C.hair;
        ctx.lineWidth = Math.max(r * 0.075, 1.6 * dpr);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(eL[0] - len, eL[1] - up); ctx.lineTo(eL[0] + len, eL[1] - up - r * 0.06);
        ctx.moveTo(eR[0] - len, eR[1] - up - r * 0.06); ctx.lineTo(eR[0] + len, eR[1] - up);
        ctx.stroke();
        ctx.restore();
      }

      // 嘴：陈述是一条下弯的线，mouth_open 时画成椭圆
      const mouth = mid(pose[9], pose[10]);
      if (mouth) {
        ctx.save();
        ctx.strokeStyle = 'rgba(150,80,70,0.9)';
        ctx.fillStyle = 'rgba(120,52,48,0.85)';
        ctx.lineWidth = Math.max(r * 0.055, 1.2 * dpr);
        ctx.lineCap = 'round';
        if (nmm.has('mouth_open')) {
          ctx.beginPath();
          if (typeof ctx.ellipse === 'function') {
            ctx.ellipse(mouth[0], mouth[1] + r * 0.10, r * 0.17, r * 0.13, 0, 0, Math.PI * 2);
          } else {
            ctx.arc(mouth[0], mouth[1] + r * 0.10, r * 0.15, 0, Math.PI * 2);
          }
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(mouth[0] - r * 0.16, mouth[1] + r * 0.04);
          ctx.quadraticCurveTo(mouth[0], mouth[1] + r * 0.12, mouth[0] + r * 0.16, mouth[1] + r * 0.04);
          ctx.stroke();
        }
        ctx.restore();
      }

      ctx.restore();
    }

    _hands(pose, hands) {
      const dpr = this._dpr;
      // 光晕先画：手是手语的全部信息，用一圈柔光把它从身体上"提"出来
      for (let h = 0; h < 2; h++) {
        const hand = hands[h];
        if (!hand.some(Boolean)) continue;
        const pts = hand.filter(Boolean);
        if (!pts.length) continue;
        let cx = 0, cy = 0;
        for (const q of pts) { cx += q[0]; cy += q[1]; }
        cx /= pts.length; cy /= pts.length;
        const r = Math.max(8 * dpr, Math.min(this.canvas.width, this.canvas.height) * 0.07);
        if (typeof this.ctx.createRadialGradient !== 'function') continue;
        const g = this.ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
        if (!g || typeof g.addColorStop !== 'function') continue;
        g.addColorStop(0, 'rgba(255, 214, 158, 0.30)');
        g.addColorStop(0.55, 'rgba(255, 190, 120, 0.10)');
        g.addColorStop(1, 'rgba(255, 190, 120, 0)');
        this.ctx.save();
        this.ctx.fillStyle = g;
        this.ctx.beginPath();
        this.ctx.arc(cx, cy, r, 0, Math.PI * 2);
        this.ctx.fill();
        this.ctx.restore();
      }
      for (let h = 0; h < 2; h++) {
        const hand = hands[h];
        if (!hand.some(Boolean)) continue;
        const wrist = pose[h === 0 ? WRIST_L : WRIST_R];
        if (wrist && hand[0]) this._cap(wrist, hand[0], 3.6 * dpr, 3.2 * dpr, C.skin, C.outline);

        // 手掌：腕 + 拇指根 + 四个掌指关节（不能含指尖，否则会画出尖角）
        const palm = [hand[0], hand[1], hand[5], hand[9], hand[13], hand[17]].filter(Boolean);
        if (palm.length >= 3) {
          const ctx = this.ctx;
          ctx.save();
          ctx.fillStyle = C.skin;
          ctx.strokeStyle = C.outline;
          ctx.lineWidth = 1.1 * dpr;
          ctx.beginPath();
          ctx.moveTo(palm[0][0], palm[0][1]);
          for (let i = 1; i < palm.length; i++) ctx.lineTo(palm[i][0], palm[i][1]);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
        // 掌心加一块，让手掌有厚度（只画手指会像耙子）
        if (hand[0] && hand[9]) this._cap(hand[0], hand[9], 5.2 * dpr, 4.4 * dpr, C.skin, null);

        // 五指：一节比一节细
        for (const finger of FINGERS) {
          for (let i = 0; i < finger.length - 1; i++) {
            const a = hand[finger[i]], b = hand[finger[i + 1]];
            const base = finger === FINGERS[0] ? 2.8 : 2.4;
            const r1 = base * dpr * (1 - i * 0.10);
            this._cap(a, b, r1, r1 * 0.8, C.skin, null);
          }
        }
        // 掌指关节，让手不是一个色块
        for (const i of [5, 9, 13, 17]) this._dot(hand[i], 'rgba(226,186,150,0.9)', 1.5, false);
      }
    }

    /* ---- skeleton：v3 的火柴人 ---- */

    _drawSkeleton(pose, hands) {
      const W = { torso: 7, arm: 5.5, fore: 4.5, leg: 6.5, shin: 5, head: 2.5, finger: 2 };
      const dpr = this._dpr;
      this._poly([pose[11], pose[12], pose[24], pose[23]], 'rgba(125,211,252,0.10)');
      const limb = (a, b, w) => this._stroke(pose[a], pose[b], this.opts.poseColor, w, false);
      limb(11, 12, W.torso);
      limb(11, 23, W.torso); limb(12, 24, W.torso);
      limb(11, 13, W.arm); limb(13, 15, W.fore);
      limb(12, 14, W.arm); limb(14, 16, W.fore);
      limb(23, 25, W.leg); limb(25, 27, W.shin);
      limb(24, 26, W.leg); limb(26, 28, W.shin);
      limb(27, 31, W.shin); limb(28, 32, W.shin);
      limb(0, 11, W.head * 0.7); limb(0, 12, W.head * 0.7);
      const skip = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32];
      for (const [a, b] of POSE_EDGES) {
        if (skip.includes(a) && skip.includes(b)) continue;
        this._stroke(pose[a], pose[b], 'rgba(125,211,252,0.55)', 1.6, false);
      }
      for (let h = 0; h < 2; h++) {
        const hand = hands[h];
        const wrist = pose[h === 0 ? WRIST_L : WRIST_R];
        if (wrist && hand[0]) this._stroke(wrist, hand[0], this.opts.handColor, W.fore, true);
        this._poly([hand[0], hand[1], hand[5], hand[9], hand[13], hand[17]], 'rgba(251,191,36,0.22)');
        for (const [a, b] of HAND_EDGES) {
          const w = b <= 4 ? W.finger * 1.3 : (b % 4 === 0 ? W.finger * 0.8 : W.finger);
          this._stroke(hand[a], hand[b], this.opts.handColor, w, true);
        }
        for (let i = 0; i < HAND_N; i++) this._dot(hand[i], i === 0 ? '#fde68a' : this.opts.handColor, i === 0 ? 3 : 1.6, true);
      }
      if (pose[0]) {
        let r = 0;
        if (pose[7] && pose[8]) r = dist(pose[7], pose[8]) * 0.95;
        if (!r || !isFinite(r)) r = 18 * dpr;
        const ctx = this.ctx;
        ctx.save();
        ctx.strokeStyle = this.opts.poseColor;
        ctx.lineWidth = W.head * dpr;
        ctx.shadowColor = this.opts.poseColor;
        ctx.shadowBlur = 8 * dpr;
        ctx.beginPath();
        ctx.arc(pose[0][0], pose[0][1] - r * 0.35, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    /* ---- glow：只留关节点 ---- */

    _drawGlow(pose, hands) {
      const dpr = this._dpr;
      for (const [a, b] of POSE_EDGES) {
        this._stroke(pose[a], pose[b], 'rgba(125,211,252,0.35)', 2.2, true);
      }
      for (let i = 0; i < POSE_N; i++) if (pose[i]) this._dot(pose[i], 'rgba(226,240,255,0.95)', 2.4, true);
      for (let h = 0; h < 2; h++) {
        const hand = hands[h];
        for (const [a, b] of HAND_EDGES) this._stroke(hand[a], hand[b], 'rgba(251,191,36,0.7)', 2, true);
        for (let i = 0; i < HAND_N; i++) if (hand[i]) this._dot(hand[i], 'rgba(253,230,138,0.95)', 2, true);
      }
      if (pose[0]) {
        this._dot(pose[0], 'rgba(125,211,252,0.9)', 5, true);
      }
    }

    /* ---------------- 播放 ---------------- */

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

    /* 播一遍就停，返回 Promise——句子级播放要等这一词播完再上下一个词 */
    playOnce(opts) {
      this.stop();
      const speed = (opts && opts.speed) || this.opts.speed;
      this._stopped = false;
      this._t0 = 0;
      const total = this.frames.length;
      return new Promise((resolve) => {
        const done = (v) => { this._onceResolve = null; resolve(v); };
        this._onceResolve = done;
        const step = (now) => {
          if (this._stopped) { done(false); return; }
          try {
            if (!this._t0) this._t0 = now;
            const sec = Math.max(0, now - this._t0) / 1000 * speed;
            let t = sec * this.fps;
            if (!isFinite(t)) t = 0;
            if (t >= total) { this._drawAt(total - 1); this._stopped = true; done(true); return; }
            this._drawAt(t);
          } catch (e) {
            this._error(e && e.message ? e.message : String(e));
            this._stopped = true;
            done(false);
            return;
          }
          this._raf = requestAnimationFrame(step);
        };
        this._raf = requestAnimationFrame(step);
      });
    }

    stop() {
      this._stopped = true;
      if (this._raf) cancelAnimationFrame(this._raf);
      this._raf = null;
      const r = this._onceResolve;
      this._onceResolve = null;
      if (r) r(false);
    }

    get isPlaying() { return !this._stopped; }
  }

  global.SkeletonPlayer = SkeletonPlayer;
})(window);
