/**
 * humanoid3d.js —— 258 维手语关键点 → 程序化 3D 人形（无外部模型、无 glb、无骨骼蒙皮）
 *
 * 为什么不用 glb：Mixamo 的 Xbot.glb 在 three r128 下「网格 0.017 单位高、骨骼却在 1.7 单位」，
 * 蒙皮矩阵与绑定矩阵不同空间，一开 skinning 就炸。与其和绑定矩阵搏斗，不如直接用几何体拼一个
 * 可控的人形：位置全部来自关键点，所以不存在重定向误差，也不依赖任何外部资产。
 *
 * 形态：胶囊体（圆柱+两端球）拼四肢与躯干、球体做头、薄盒做手掌、细胶囊做 5 指 3 节。
 * 口径：几何驱动，不是生成式建模；可替换渲染器，不改 MMS 中间表示。
 */
(function (global) {
  'use strict';
  const _UP = new (global.THREE || window.THREE).Vector3(0, 1, 0);

  const KP = {
    nose: 0, leftShoulder: 11, rightShoulder: 12,
    leftElbow: 13, rightElbow: 14,
    leftWrist: 15, rightWrist: 16,
    leftHip: 23, rightHip: 24,
    leftKnee: 25, rightKnee: 26,
    leftAnkle: 27, rightAnkle: 28,
    leftHeel: 29, rightHeel: 30,
    leftToe: 31, rightToe: 32,
  };

  const FINGER_CHAINS = {
    Thumb: [1, 2, 3, 4],
    Index: [5, 6, 7, 8],
    Middle: [9, 10, 11, 12],
    Ring: [13, 14, 15, 16],
    Pinky: [17, 18, 19, 20],
  };

  // 手部基准长度（米）：MediaPipe 手关键点尺度与身体不一致，按掌心宽度归一
  class Humanoid3D {
    constructor(canvas, opts) {
      opts = opts || {};
      this.canvas = canvas;
      this.opts = Object.assign({
        background: 0xeef2f7,
        suitColor: 0x33415a,
        shirtColor: 0xe8edf4,
        skinColor: 0xe8b98f,
        accentColor: 0xb8412f,
        scale: 0.21,         // 1 归一化单位（肩宽）= 多少米（真实数据身高跨度约 8 单位）
        fps: 15,
      }, opts);

      this.frames = null;
      this.playing = false;
      this.speed = 1;
      this.nmm = new Set();
      this._raf = 0;
      this._t0 = 0;

      this._initScene();
      this._buildBody();
      this._applyFrame(this._neutral());
      this.renderer.render(this.scene, this.camera);
    }

    _initScene() {
      const T = global.THREE;
      const w = this.canvas.clientWidth || 640;
      const h = this.canvas.clientHeight || 640;
      this.dpr = Math.min(global.devicePixelRatio || 1, 2);

      this.renderer = new T.WebGLRenderer({ canvas: this.canvas, antialias: true, preserveDrawingBuffer: true });
      this.renderer.setPixelRatio(this.dpr);
      this.renderer.setSize(w, h, false);
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = T.PCFSoftShadowMap;
      this.renderer.outputEncoding = T.sRGBEncoding;
      this.renderer.toneMapping = T.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.05;

      this.scene = new T.Scene();
      this.scene.background = new T.Color(this.opts.background);
      this.scene.fog = new T.Fog(this.opts.background, 4.5, 11);

      this.camera = new T.PerspectiveCamera(32, w / h, 0.05, 60);
      this.camera.position.set(0, 1.02, 2.95);
      this.camera.lookAt(0, 0.95, 0);

      this.scene.add(new T.HemisphereLight(0xffffff, 0xd5dce6, 0.9));

      const key = new T.DirectionalLight(0xffffff, 1.5);
      key.position.set(1.9, 3.6, 2.8);
      key.castShadow = true;
      key.shadow.mapSize.set(2048, 2048);
      key.shadow.camera.near = 0.5;
      key.shadow.camera.far = 12;
      key.shadow.camera.left = -2.2;
      key.shadow.camera.right = 2.2;
      key.shadow.camera.top = 2.6;
      key.shadow.camera.bottom = -0.4;
      key.shadow.bias = -0.0008;
      key.shadow.radius = 3;
      this.scene.add(key);

      const rim = new T.DirectionalLight(0xcfe0ff, 1.0);
      rim.position.set(-2.4, 2.2, -2.6);
      this.scene.add(rim);

      const fill = new T.DirectionalLight(0xffffff, 0.35);
      fill.position.set(-1.2, 1.4, 2.2);
      this.scene.add(fill);

      const ground = new T.Mesh(
        new T.CircleGeometry(4.0, 64),
        new T.ShadowMaterial({ opacity: 0.26 })
      );
      ground.rotation.x = -Math.PI / 2;
      ground.receiveShadow = true;
      this.scene.add(ground);

      // 背景上的柔和暗角，让主体更"棚拍"
      const vig = new T.Mesh(
        new T.PlaneGeometry(14, 14),
        new T.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.0 })
      );
      vig.position.set(0, 1.5, -3.2);
      this.scene.add(vig);
    }

    // ---------- 几何体人形 ----------
    _mat(color, rough) {
      const T = global.THREE;
      return new T.MeshStandardMaterial({ color: color, roughness: rough == null ? 0.62 : rough, metalness: 0.04 });
    }

    _capsule(radiusTop, radiusBottom, len) {
      const T = global.THREE;
      // r128 没有 CapsuleGeometry：用圆柱 + 两端球拼
      const g = new T.CylinderGeometry(radiusTop, radiusBottom, len, 20, 1, true);
      return g;
    }

    _segmentFlat(len, rTop, rBot, mat, name) {
      const T = global.THREE;
      const grp = new T.Group();
      const body = new T.Mesh(new T.CylinderGeometry(rTop, rBot, len, 18, 1, true), mat);
      body.position.y = len / 2;
      body.castShadow = true;
      grp.add(body);
      const capTop = new T.Mesh(new T.SphereGeometry(rTop, 14, 10), mat);
      capTop.position.y = len;
      capTop.castShadow = true;
      grp.add(capTop);
      const capBot = new T.Mesh(new T.SphereGeometry(rBot, 14, 10), mat);
      capBot.castShadow = true;
      grp.add(capBot);
      grp.userData = { baseLen: len, rTop: rTop, rBot: rBot, name: name };
      this.root.add(grp);
      return grp;
    }

    _buildBody() {
      const T = global.THREE;
      const suit = this._mat(this.opts.suitColor, 0.62);
      const shirt = this._mat(this.opts.shirtColor, 0.7);
      const skin = this._mat(this.opts.skinColor, 0.72);
      const tie = this._mat(this.opts.accentColor, 0.55);
      const shoe = this._mat(0x1c222c, 0.7);

      this.root = new T.Group();
      this.scene.add(this.root);

      // 头（球 + 头发 + 五官）
      this.head = new T.Group();
      const skull = new T.Mesh(new T.SphereGeometry(0.098, 28, 22), skin);
      skull.scale.set(0.94, 1.12, 1.0);
      skull.castShadow = true;
      this.head.add(skull);
      const hair = new T.Mesh(new T.SphereGeometry(0.101, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.52), this._mat(0x241e1b, 0.9));
      hair.scale.set(0.98, 1.06, 1.04);
      hair.position.y = 0.010;
      hair.castShadow = true;
      this.head.add(hair);
      this.brows = [];
      this.eyes = [];
      for (const sx of [-1, 1]) {
        const brow = new T.Mesh(new T.BoxGeometry(0.028, 0.0055, 0.007), this._mat(0x2b2118, 0.9));
        brow.position.set(sx * 0.030, 0.012, 0.087);
        this.head.add(brow);
        this.brows.push(brow);
        const eye = new T.Mesh(new T.SphereGeometry(0.0095, 12, 10), this._mat(0x1e1c1a, 0.45));
        eye.position.set(sx * 0.030, -0.002, 0.090);
        this.head.add(eye);
        this.eyes.push(eye);
      }
      this.mouth = new T.Mesh(new T.BoxGeometry(0.026, 0.006, 0.007), this._mat(0x7d3b34, 0.8));
      this.mouth.position.set(0, -0.042, 0.085);
      this.head.add(this.mouth);
      this.root.add(this.head);

      // 身体段（全部平铺挂在 root 上，位置用绝对坐标）
      this.parts = {};
      this.parts.neck = this._segmentFlat(0.055, 0.036, 0.040, skin, 'neck');
      this.parts.chest = this._segmentFlat(0.24, 0.108, 0.092, suit, 'chest');
      this.parts.belly = this._segmentFlat(0.16, 0.092, 0.100, suit, 'belly');

      // 领口 + 领带（跟随 chest 的位置/朝向）
      this.collar = new T.Mesh(new T.CylinderGeometry(0.055, 0.030, 0.05, 16, 1, true), shirt);
      this.collar.castShadow = true;
      this.root.add(this.collar);
      this.tie = new T.Mesh(new T.BoxGeometry(0.022, 0.11, 0.010), tie);
      this.tie.castShadow = true;
      this.root.add(this.tie);

      const mkArm = (side) => {
        const a = {};
        a.upper = this._segmentFlat(0.27, 0.045, 0.038, suit, side + 'Upper');
        a.fore = this._segmentFlat(0.245, 0.038, 0.030, suit, side + 'Fore');
        a.palm = new T.Mesh(new T.BoxGeometry(0.062, 0.030, 0.085), skin);
        a.palm.castShadow = true;
        this.root.add(a.palm);
        a.fingers = {};
        for (const [name, chain] of Object.entries(FINGER_CHAINS)) {
          const segs = [];
          const lens = name === 'Thumb' ? [0.026, 0.020, 0.016] : [0.028, 0.020, 0.015];
          const r = name === 'Thumb' ? 0.0098 : 0.0085;
          for (let i = 0; i < 3; i++) {
            segs.push(this._segmentFlat(lens[i], r * (1 - i * 0.13), r * (1 - (i + 1) * 0.13), skin, side + name + i));
          }
          a.fingers[name] = { segs: segs, lens: lens };
        }
        return a;
      };
      this.arms = { Left: mkArm('Left'), Right: mkArm('Right') };

      const mkLeg = (side) => {
        const L = {};
        L.thigh = this._segmentFlat(0.40, 0.070, 0.055, suit, side + 'Thigh');
        L.shin = this._segmentFlat(0.38, 0.052, 0.038, suit, side + 'Shin');
        L.foot = new T.Mesh(new T.BoxGeometry(0.088, 0.050, 0.21), shoe);
        L.foot.castShadow = true;
        this.root.add(L.foot);
        return L;
      };
      this.legs = { Left: mkLeg('Left'), Right: mkLeg('Right') };
    }

    // ---------- 数据 ----------
    _neutral() {
      // 站姿占位帧：量级对齐真实数据（肩宽=1，y 向下为正；肩≈-0.9、髋≈+0.6、踝≈+3.2）
      const f = new Float32Array(258);
      const put = (i, x, y, z) => { const o = i * 4; f[o] = x; f[o + 1] = y; f[o + 2] = z; f[o + 3] = 1; };
      put(KP.nose, 0, -1.55, -0.05);
      put(KP.leftShoulder, -0.5, -0.90, 0);
      put(KP.rightShoulder, 0.5, -0.90, 0);
      put(KP.leftElbow, -0.62, 0.05, 0.02);
      put(KP.rightElbow, 0.62, 0.05, 0.02);
      put(KP.leftWrist, -0.68, 0.95, 0.04);
      put(KP.rightWrist, 0.68, 0.95, 0.04);
      put(KP.leftHip, -0.26, 0.62, 0);
      put(KP.rightHip, 0.26, 0.62, 0);
      put(KP.leftKnee, -0.28, 1.90, 0.02);
      put(KP.rightKnee, 0.28, 1.90, 0.02);
      put(KP.leftAnkle, -0.28, 3.15, 0.0);
      put(KP.rightAnkle, 0.28, 3.15, 0.0);
      return f;
    }

    setFrames(frames) {
      this.frames = frames.map((f) => (f.points ? f.points : Float32Array.from(f)));
      this._bounds = null;
    }
    setNmm(list) {
      this.nmm = new Set(list || []);
      this._applyNmm();
    }
    getNmm() { return Array.from(this.nmm); }

    play(opts) {
      if (!this.frames || !this.frames.length) return;
      opts = opts || {};
      this.loop = opts.loop !== false;
      this.playing = true;
      this._t0 = performance.now();
      this._tick();
    }
    stop() { this.playing = false; if (this._raf) cancelAnimationFrame(this._raf); this._raf = 0; }
    poseAt(i) {
      if (!this.frames || !this.frames.length) return;
      this._applyFrame(this.frames[Math.max(0, Math.min(this.frames.length - 1, i | 0))]);
      this.renderer.render(this.scene, this.camera);
    }

    _tick() {
      if (!this.playing) return;
      const dt = (performance.now() - this._t0) / 1000;
      const total = this.frames.length / this.opts.fps;
      const t = (dt * this.speed) % total;
      const fi = Math.min(this.frames.length - 1, (t * this.opts.fps) | 0);
      this._applyFrame(this.frames[fi]);
      this._applyNmm();
      this.renderer.render(this.scene, this.camera);
      this._raf = requestAnimationFrame(() => this._tick());
    }

    // ---------- 关键点 ----------
    _p(f, i) {
      if (i >= 33) return null;
      const o = i * 4;
      if (f[o + 3] <= 0.25) return null;
      return this._w(f[o], f[o + 1], f[o + 2]);
    }
    _hand(f, side, idx, wrist) {
      const base = 132 + (side === 'Left' ? 0 : 63);
      const o = base + idx * 3;
      const x = f[o], y = f[o + 1], z = f[o + 2];
      if (x === 0 && y === 0 && z === 0) return null;
      if (!wrist) return null;
      // 手部关键点是「腕为原点、按手大小归一」的局部坐标，必须换算到世界
      const o0 = base;
      const x0 = f[o0], y0 = f[o0 + 1], z0 = f[o0 + 2];
      // 手部关键点尺度未知：用「腕到最远指端」的最大距离做归一，目标手长约 19 cm
      let maxD = 1e-6;
      for (let i = 1; i < 21; i++) {
        const oo = base + i * 3;
        const dx = f[oo] - x0, dy = f[oo + 1] - y0, dz = f[oo + 2] - z0;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d > maxD) maxD = d;
      }
      if (maxD < 1e-3) return null;         // 这一帧没有手部数据：不要瞎放大
      const k = 0.19 / maxD;                // 手长（腕→中指端）≈ 19 cm
      const T = global.THREE;
      return new T.Vector3(
        wrist.x + (x - x0) * k,
        wrist.y - (y - y0) * k,
        wrist.z - (z - z0) * k
      );
    }
    _w(x, y, z) {
      const T = global.THREE;
      const s = this.opts.scale;
      return new T.Vector3((x - 0.5) * s, (0.5 - y) * s, -(z || 0) * s);
    }

    _place(part, from, to) {
      const T = global.THREE;
      if (!part || !from || !to) return;
      const dir = to.clone().sub(from);
      const len = dir.length();
      if (!(len > 1e-6)) return;
      part.position.copy(from);
      part.quaternion.setFromUnitVectors(_UP, dir.clone().normalize());
      const base = part.userData && part.userData.baseLen;
      if (base) part.scale.set(1, len / base, 1);
      part.updateMatrixWorld();
    }

    _applyFrame(f) {
      const T = global.THREE;
      const P = (k) => this._p(f, KP[k]);
      const mid = (a, b) => (a && b ? a.clone().add(b).multiplyScalar(0.5) : (a || b));

      const lSh = P('leftShoulder'), rSh = P('rightShoulder');
      const lHip = P('leftHip'), rHip = P('rightHip');
      const lEl = P('leftElbow'), rEl = P('rightElbow');
      const lWr = P('leftWrist'), rWr = P('rightWrist');
      const lKn = P('leftKnee'), rKn = P('rightKnee');
      const lAn = P('leftAnkle'), rAn = P('rightAnkle');
      const nose = P('nose');

      const hips = mid(lHip, rHip);
      const neck = mid(lSh, rSh);
      if (!hips || !neck) return;
      const up = neck.clone().sub(hips);
      const upN = up.clone().normalize();
      const torsoLen = up.length();

      // 躯干三段
      this._place(this.parts.belly, hips, hips.clone().add(upN.clone().multiplyScalar(torsoLen * 0.42)));
      this._place(this.parts.chest, hips.clone().add(upN.clone().multiplyScalar(torsoLen * 0.42)), neck);
      this._place(this.parts.neck, neck, neck.clone().add(upN.clone().multiplyScalar(0.055)));

      // 领口 / 领带
      if (this.collar) {
        this.collar.position.copy(neck).add(upN.clone().multiplyScalar(-0.035));
        this.collar.quaternion.setFromUnitVectors(_UP, upN);
      }
      if (this.tie) {
        this.tie.position.copy(neck).add(upN.clone().multiplyScalar(-0.10)).add(new T.Vector3(0, 0, 0.075));
        this.tie.quaternion.setFromUnitVectors(_UP, upN);
      }

      // 头：中心 = neck 上方；朝向 = nose 方向
      const headCenter = neck.clone().add(upN.clone().multiplyScalar(0.055 + 0.100));
      this.head.position.copy(headCenter);
      const faceTarget = nose || neck.clone().add(new T.Vector3(0, 0, -0.2));
      const face = faceTarget.clone().sub(neck).normalize();
      this.head.quaternion.copy(new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 0, 1), face));

      // 手臂
      const arm = (side, sh, el, wr) => {
        const A = this.arms[side];
        if (!A) return;
        if (sh && el) this._place(A.upper, sh, el);
        if (el && wr) this._place(A.fore, el, wr);
        if (!wr) return;
        const palmPt = this._hand(f, side, 9, wr);
        const midPt = this._hand(f, side, 12, wr) || palmPt;
        let handDir;
        if (palmPt) {
          handDir = palmPt.clone().sub(wr);
          if (!(handDir.length() > 1e-6)) handDir = (el ? wr.clone().sub(el) : new T.Vector3(0, 1, 0));
        } else {
          handDir = el ? wr.clone().sub(el) : new T.Vector3(0, 1, 0);
        }
        const hd = handDir.clone().normalize();
        // 掌心：薄盒，长边沿手掌方向
        A.palm.position.copy(wr).add(hd.clone().multiplyScalar(0.045));
        A.palm.quaternion.setFromUnitVectors(_UP, hd);
        // 手掌"面向"：用中指根部与腕的叉积粗略定 roll
        const handQuat = A.palm.quaternion.clone();

        for (const [name, F] of Object.entries(A.fingers)) {
          const chain = FINGER_CHAINS[name];
          const pts = chain.map((i) => this._hand(f, side, i, wr));
          if (!pts[0] || !pts[1]) continue;
          for (let i = 0; i < 3; i++) {
            const a = pts[i], b = pts[i + 1];
            if (a && b) this._place(F.segs[i], a, b);
            else if (a) this._place(F.segs[i], a, a.clone().add(hd.clone().multiplyScalar(F.lens[i])));
          }
        }
      };
      arm('Left', lSh, lEl, lWr);
      arm('Right', rSh, rEl, rWr);

      // 腿
      const leg = (side, hip, kn, an, toe) => {
        const L = this.legs[side];
        if (!L) return;
        if (hip && kn) this._place(L.thigh, hip, kn);
        if (kn && an) this._place(L.shin, kn, an);
        if (an) {
          const dir = toe ? toe.clone().sub(an) : new T.Vector3(0, 0, 0.18);
          const d = dir.clone().normalize();
          L.foot.position.copy(an).add(d.clone().multiplyScalar(0.06)).add(new T.Vector3(0, -0.02, 0));
          L.foot.quaternion.setFromUnitVectors(_UP, d);
        }
      };
      leg('Left', lHip, lKn, lAn, P('leftToe'));
      leg('Right', rHip, rKn, rAn, P('rightToe'));

      // 整体跟随髋部平移（保持脚在地面）
      this.root.position.set(-hips.x, 0.95 - hips.y, 0);
      this.root.updateMatrixWorld(true);
    }

    _applyNmm() {
      const on = this.nmm;
      const T = global.THREE;
      // 眉：抬高
      const browY = on.has('brow_up') ? 0.026 : 0.014;
      this.brows.forEach((b) => { b.position.y = browY; });
      // 嘴：张开
      if (this.mouth) {
        this.mouth.scale.set(1, on.has('mouth_open') ? 3.2 : 1, 1);
        this.mouth.position.y = on.has('mouth_open') ? -0.052 : -0.045;
      }
      // 头：倾 / 摇
      if (this.head) {
        const base = this.head.userData.baseQuat || (this.head.userData.baseQuat = this.head.quaternion.clone());
        const q = base.clone();
        if (on.has('head_tilt')) {
          q.multiply(new T.Quaternion().setFromEuler(new T.Euler(0, 0, 0.26)));
        }
        if (on.has('head_shake')) {
          const t = performance.now() / 1000;
          q.multiply(new T.Quaternion().setFromEuler(new T.Euler(0, 0.16 * Math.sin(t * 6), 0)));
        }
        this.head.quaternion.copy(q);
      }
    }

    resize() {
      const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
      if (!w || !h) return;
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h, false);
    }
  }

  global.Humanoid3D = Humanoid3D;
})(window);
