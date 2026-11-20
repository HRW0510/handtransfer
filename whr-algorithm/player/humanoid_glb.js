/**
 * humanoid_glb.js —— 用带蒙皮的人形 glb（Mixamo 骨架）驱动手语动作
 *
 * 与前一代 humanoid3d.js（程序化圆柱人）的区别：这里用的是**真实角色资产**，
 * 有皮肤、衣服、头发，观感接近商业数字人；代价是需要一个合规授权的模型文件。
 *
 * 约束（踩过的坑，改代码前先读）：
 *   1. 绝对不要替换 mesh.material —— 一旦换成新的 MeshStandardMaterial，r128 下
 *      material.skinning 默认 false，网格会永远停在绑定姿态（T-pose）。
 *      要改颜色就在**原材质**上改 color / roughness。
 *   2. 不要给 gltf.scene 套 Group 再缩放 —— 骨骼与网格会分处不同缩放空间，
 *      蒙皮直接炸开（表现为人物变成几块巨大曲面）。直接缩 gltf.scene 本身。
 *   3. 骨骼名会被 GLTFLoader 净化（`mixamorig:LeftArm` → `LeftArm` 或 `mixamorigLeftArm`），
 *      统一用 replace 去掉前缀再建索引。
 *   4. 取景必须在缩放并 updateMatrixWorld 之后做，否则包围盒是按原始尺度算的。
 */
(function (global) {
  'use strict';

  const T = global.THREE;

  const KP = {
    nose: 0, leftShoulder: 11, rightShoulder: 12,
    leftElbow: 13, rightElbow: 14, leftWrist: 15, rightWrist: 16,
    leftHip: 23, rightHip: 24, leftKnee: 25, rightKnee: 26,
    leftAnkle: 27, rightAnkle: 28,
  };


  // 不同资产的骨骼命名不一样（Mixamo: LeftArm / UE: L_Upperarm / Maya: L_Arm）。
  // 这里给出"标准名 → 候选名"的映射，_install 时按实际存在的名字补齐 alias。
  const BONE_ALIAS = {
    Hips: ['Hips', 'Pelvis'],
    Spine: ['Spine01', 'Spine', 'Spine1', 'spine_01'],
    Spine1: ['Spine02', 'Spine1', 'Spine2', 'spine_02'],
    Neck: ['Neck', 'NeckTwist01', 'neck_01'],
    Head: ['Head', 'head'],
    LeftShoulder: ['L_Clavicle', 'LeftShoulder', 'clavicle_l'],
    RightShoulder: ['R_Clavicle', 'RightShoulder', 'clavicle_r'],
    LeftArm: ['L_Upperarm', 'LeftArm', 'upperarm_l', 'Left_UpperArm'],
    RightArm: ['R_Upperarm', 'RightArm', 'upperarm_r', 'Right_UpperArm'],
    LeftForeArm: ['L_Forearm', 'LeftForeArm', 'lowerarm_l', 'Left_LowerArm'],
    RightForeArm: ['R_Forearm', 'RightForeArm', 'lowerarm_r', 'Right_LowerArm'],
    LeftHand: ['L_Hand', 'LeftHand', 'hand_l'],
    RightHand: ['R_Hand', 'RightHand', 'hand_r'],
    LeftUpLeg: ['L_Thigh', 'LeftUpLeg', 'thigh_l'],
    RightUpLeg: ['R_Thigh', 'RightUpLeg', 'thigh_r'],
    LeftLeg: ['L_Calf', 'LeftLeg', 'calf_l'],
    RightLeg: ['R_Calf', 'RightLeg', 'calf_r'],
  };

  const HAND_CHAINS = {
    Thumb: [1, 2, 3, 4], Index: [5, 6, 7, 8], Middle: [9, 10, 11, 12],
    Ring: [13, 14, 15, 16], Pinky: [17, 18, 19, 20],
  };

  class HumanoidGLB {
    constructor(canvas, opts) {
      opts = opts || {};
      this.canvas = canvas;
      this.opts = Object.assign({
        scale: 0.21,           // 1 归一化单位（肩宽）≈ 多少米
        suit: 0x2f3a4a,
        background: 0xeef2f7,
        fps: 15,
        tint: true,
      }, opts);

      this.bones = {};
      this.rest = {};
      this.frames = null;
      this.playing = false;
      this.nmm = new Set();
      this._raf = 0;

      this._initScene();
    }

    _initScene() {
      const w = this.canvas.clientWidth || 720;
      const h = this.canvas.clientHeight || 720;
      this.renderer = new T.WebGLRenderer({ canvas: this.canvas, antialias: true, preserveDrawingBuffer: true });
      this.renderer.setPixelRatio(Math.min(global.devicePixelRatio || 1, 2));
      this.renderer.setSize(w, h, false);
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = T.PCFSoftShadowMap;
      this.renderer.outputEncoding = T.sRGBEncoding;
      this.renderer.toneMapping = T.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.05;

      this.scene = new T.Scene();
      this.scene.background = new T.Color(this.opts.background);

      this.camera = new T.PerspectiveCamera(32, w / h, 0.05, 100);

      this.scene.add(new T.HemisphereLight(0xffffff, 0xd9e2ee, 0.95));

      const key = new T.DirectionalLight(0xffffff, 1.5);
      key.position.set(2.0, 3.6, 3.0);
      key.castShadow = true;
      key.shadow.mapSize.set(2048, 2048);
      key.shadow.camera.near = 0.5;
      key.shadow.camera.far = 12;
      key.shadow.camera.left = -2;
      key.shadow.camera.right = 2;
      key.shadow.camera.top = 2.4;
      key.shadow.camera.bottom = -0.4;
      key.shadow.bias = -0.0015;
      this.scene.add(key);

      const rim = new T.DirectionalLight(0xbfd4ff, 0.9);
      rim.position.set(-2.4, 2.6, -2.6);
      this.scene.add(rim);

      const fill = new T.DirectionalLight(0xffffff, 0.35);
      fill.position.set(-1.4, 1.4, 2.2);
      this.scene.add(fill);

      const ground = new T.Mesh(new T.CircleGeometry(3.0, 64), new T.ShadowMaterial({ opacity: 0.24 }));
      ground.rotation.x = -Math.PI / 2;
      ground.receiveShadow = true;
      this.scene.add(ground);
    }

    async load(url) {
      const loader = new T.GLTFLoader();
      const gltf = await new Promise((res, rej) => loader.load(url, res, undefined, rej));
      this._install(gltf);
      return this;
    }

    async loadFromBuffer(buf, base) {
      const loader = new T.GLTFLoader();
      const gltf = await new Promise((res, rej) => loader.parse(buf, base || '', res, rej));
      this._install(gltf);
      return this;
    }

    _install(gltf) {
      const root = gltf.scene;
      this.root = root;

      root.traverse((o) => {
        if (o.isMesh || o.isSkinnedMesh) {
          o.castShadow = true;
          o.frustumCulled = false;
          // 只改原材质参数，不替换材质（保留 skinning）
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          mats.forEach((m) => {
            if (!m) return;
            if (this.opts.tint && m.color) m.color.offsetHSL(0, -0.05, -0.06);
            if ('roughness' in m) m.roughness = Math.min(1, (m.roughness ?? 0.7) + 0.05);
            m.needsUpdate = true;
          });
        }
        if (o.isBone) {
          const n = o.name.replace(/^mixamorig[:._-]?/i, '');
          this.bones[n] = o;
        }
      });

      this._boneNames = Object.keys(this.bones).slice(0, 8).join(',');
      this.scene.add(root);
      root.updateMatrixWorld(true);

      // 归一化到 1.72 m 并贴地
      const box = new T.Box3().setFromObject(root);
      const height = Math.max(box.max.y - box.min.y, 1e-4);
      const s = 1.72 / height;
      root.scale.multiplyScalar(s);
      root.updateMatrixWorld(true);
      const box2 = new T.Box3().setFromObject(root);
      root.position.y -= box2.min.y;
      root.updateMatrixWorld(true);

      // 有些资产（如 Michelle）骨骼在另一套单位里，Box3 归一化后骨骼仍可能很大/很小，
      // 这里再按"头到脚"的骨骼跨度校正一次。
      const hv = new T.Vector3(), fv = new T.Vector3();
      const bHead = this.bones['Head'], bFoot = this.bones['LeftFoot'] || this.bones['LeftToeBase'];
      if (bHead && bFoot) {
        bHead.getWorldPosition(hv); bFoot.getWorldPosition(fv);
        const span = Math.abs(hv.y - fv.y);
        if (span > 2.6 || span < 0.8) {
          const k = 1.72 / Math.max(span * 1.12, 1e-3);
          root.scale.multiplyScalar(k);
          root.updateMatrixWorld(true);
          const b3 = new T.Box3().setFromObject(root);
          root.position.y -= b3.min.y;
          root.updateMatrixWorld(true);
        }
      }

      // 建立别名（标准名 → 资产里的真实骨骼名）
      this.alias = {};
      // Gloria（MMS-Player / AVASAG 角色）专用别名：Bone_* + Finger{0..4}{seg}
      if (this.bones['Bone_L_UpperArm'] || this.bones['Bone_Pelvis']) {
        const G = {
          Hips: 'Bone_Pelvis', Spine: 'Bone_Spine', Spine1: 'Bone_Spine1', Spine2: 'Bone_Spine2',
          Neck: 'Bone_Neck', Head: 'Bone_Head',
          LeftShoulder: 'Bone_L_Clavicle', LeftArm: 'Bone_L_UpperArm', LeftForeArm: 'Bone_L_Forearm', LeftHand: 'Bone_L_Hand',
          RightShoulder: 'Bone_R_Clavicle', RightArm: 'Bone_R_UpperArm', RightForeArm: 'Bone_R_Forearm', RightHand: 'Bone_R_Hand',
          LeftUpLeg: 'Bone_L_Thigh', LeftLeg: 'Bone_L_Calf', LeftFoot: 'Bone_L_Foot',
          RightUpLeg: 'Bone_R_Thigh', RightLeg: 'Bone_R_Calf', RightFoot: 'Bone_R_Foot',
        };
        const FING = [['Thumb', 0], ['Index', 1], ['Middle', 2], ['Ring', 3], ['Pinky', 4]];
        ['Left', 'Right'].forEach((side) => {
          const pre = side === 'Left' ? 'Bone_L_Finger' : 'Bone_R_Finger';
          FING.forEach(([canon, idx]) => {
            const segs = ['', '1', '2', '3'].map((tail) => pre + idx + tail);
            segs.slice(0, 3).forEach((nm, i) => { G[side + 'Hand' + canon + (i + 1)] = nm; });
          });
        });
        Object.keys(G).forEach((k) => { if (this.bones[G[k]]) this.alias[k] = G[k]; });
      }

      // 手指：LeftHandIndex1 → L_Index1 / R_Pinky3 / HandMid2 …
      [['Left', 'L'], ['Right', 'R']].forEach(([side, pre]) => {
        [['Thumb', 'Thumb'], ['Index', 'Index'], ['Middle', 'Mid'], ['Ring', 'Ring'], ['Pinky', 'Pinky']].forEach(([canon, short]) => {
          for (let i = 1; i <= 3; i++) {
            const key = side + 'Hand' + canon + i;
            const cands = [pre + '_' + short + i, pre + '_' + canon + i, side + 'Hand' + short + i, 'Hand' + canon + i];
            const hit = cands.find((c) => this.bones[c]);
            if (hit) this.alias[key] = hit;
          }
        });
      });
      Object.keys(BONE_ALIAS).forEach((k) => {
        const hit = BONE_ALIAS[k].find((c) => this.bones[c]);
        if (hit) this.alias[k] = hit;
      });

      // 记录静止姿态（父空间）
      const up = new T.Vector3(0, 1, 0);
      Object.keys(this.bones).forEach((n) => {
        const b = this.bones[n];
        const q = b.quaternion.clone();
        this.rest[n] = { quat: q, dir: up.clone().applyQuaternion(q).normalize() };
      });

      // 取景
      const b3 = new T.Box3().setFromObject(root);
      const c = b3.getCenter(new T.Vector3());
      const hh = b3.max.y - b3.min.y;
      const dist = (hh * 0.95) / Math.tan((this.camera.fov * Math.PI / 180) / 2);
      this.camera.position.set(c.x, c.y + hh * 0.02, c.z + dist);
      this.camera.lookAt(c.x, c.y + hh * 0.02, c.z);
      this.camera.lookAt(c.x, c.y, c.z);
      this.camera.updateProjectionMatrix();
      this.viewInfo = { center: c.toArray(), height: hh, dist, bones: Object.keys(this.bones).length };

      // 连续渲染：无头截图需要"正在画"，否则合成时是空的
      this._loop();
    }

    _loop() {
      this._raf = requestAnimationFrame(() => {
        if (!this.playing) this.renderer.render(this.scene, this.camera);
        this._loop();
      });
    }

    setFrames(frames) {
      this.frames = frames.map((f) => (f.points ? f.points : Float32Array.from(f)));
    }
    setNmm(list) { this.nmm = new Set(list || []); }
    getNmm() { return Array.from(this.nmm); }

    play(opts) {
      opts = opts || {};
      this.speed = opts.speed || 1;
      this.playing = true;
      const t0 = performance.now();
      const tick = () => {
        if (!this.playing) return;
        const total = this.frames.length / this.opts.fps;
        const t = ((performance.now() - t0) / 1000 * this.speed) % total;
        const fi = Math.min(this.frames.length - 1, (t * this.opts.fps) | 0);
        this._applyFrame(this.frames[fi]);
        this.renderer.render(this.scene, this.camera);
        this._raf2 = requestAnimationFrame(tick);
      };
      tick();
    }

    stop() {
      this.playing = false;
      if (this._raf2) cancelAnimationFrame(this._raf2);
      this._raf2 = 0;
    }

    poseAt(i) {
      if (!this.frames || !this.frames.length) return;
      const idx = Math.max(0, Math.min(this.frames.length - 1, i | 0));
      try {
        this._applyFrame(this.frames[idx]);
      } catch (e) {
        this.poseError = e.message + ' | ' + (e.stack || '').split('\n')[1];
      }
      this.renderer.render(this.scene, this.camera);
    }


    /** 按当前姿态重新取景（换角色/姿态后调用，保证人完整在画面里） */
    frame(margin) {
      margin = margin || 1.15;
      // 蒙皮网格的 Box3 取的是绑定态几何包围盒，姿态变化后不可信；
      // 这里改用骨骼世界坐标来取景。
      const box = new T.Box3();
      const v = new T.Vector3();
      const names = ['Hips', 'Spine1', 'Neck', 'Head', 'LeftHand', 'RightHand', 'LeftLeg', 'RightLeg'];
      let n = 0;
      names.forEach((nm) => {
        const b = this.bones[(this.alias && this.alias[nm]) || nm];
        if (!b) return;
        b.getWorldPosition(v);
        box.expandByPoint(v);
        n++;
      });
      if (!n) box.setFromObject(this.root);
      const c = box.getCenter(new T.Vector3());
      const hh = Math.max(box.max.y - box.min.y, 0.3);
      const ww = Math.max(box.max.x - box.min.x, 0.3);
      const tan = Math.tan((this.camera.fov * Math.PI / 180) / 2);
      const dist = Math.max((hh * margin) / tan, (ww * margin) / (tan * this.camera.aspect));
      this.camera.position.set(c.x, c.y, c.z + dist);
      this.camera.lookAt(c.x, c.y, c.z);
      this.camera.updateProjectionMatrix();
      this.renderer.render(this.scene, this.camera);
      return { center: c.toArray().map(x => +x.toFixed(2)), h: +hh.toFixed(2), w: +ww.toFixed(2), dist: +dist.toFixed(2), bones: n };
    }

    resize() {
      const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
      if (!w || !h) return;
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.render(this.scene, this.camera);
    }

    // ---------- 关键点 → 骨骼 ----------

    _p(f, i) {
      const o = i * 4;
      if (f[o + 3] !== undefined && f[o + 3] <= 0.25) return null;
      return this._w(f[o], f[o + 1], f[o + 2]);
    }

    _w(x, y, z) {
      const s = this.opts.scale;
      return new T.Vector3(x * s, -y * s, -(z || 0) * s);
    }

    _hand(f, side, idx) {
      const base = 132 + (side === 'Left' ? 0 : 63);
      const o = base + idx * 3;
      const x = f[o], y = f[o + 1], z = f[o + 2];
      if (x === 0 && y === 0 && z === 0) return null;
      const wrist = this._w(f[base], f[base + 1], f[base + 2]);
      if (idx === 0) return wrist;
      const k = this.opts.scale / 2.0;   // 手部坐标单独缩放：先按经验系数
      return new T.Vector3(wrist.x + x * k * 0.12, wrist.y - y * k * 0.12, wrist.z - (z || 0) * k * 0.12);
    }

    /** 平滑 + 限幅的方向瞄准：手部关键点噪声大，直接 aim 会让手指抽筋 */
    _aimSmooth(name, dir, alpha, maxDeg) {
      if (!dir || dir.lengthSq() < 1e-12) return;
      const cache = this._dirCache || (this._dirCache = new Map());
      const d = dir.clone().normalize();
      const prev = cache.get(name);
      const mixed = prev ? prev.clone().multiplyScalar(1 - alpha).add(d.multiplyScalar(alpha)).normalize() : d;
      cache.set(name, mixed);
      const rest = this.rest[name];
      let target = mixed;
      if (rest) {
        const limit = (maxDeg || 80) * Math.PI / 180;
        const ang = rest.wdir.angleTo(mixed);
        if (ang > limit) {
          const axis = new T.Vector3().crossVectors(rest.wdir, mixed);
          if (axis.lengthSq() < 1e-9) return;
          target = rest.wdir.clone().applyAxisAngle(axis.normalize(), limit);
        }
      }
      this._aim(name, target);
    }

    _aim(name, dirWorld) {
      const real = (this.alias && this.alias[name]) || name;
      const b = this.bones[real];
      const rest = this.rest[real];
      this._aimStat = this._aimStat || { called: 0, done: 0, miss: [] };
      this._aimStat.called++;
      if (!b || !rest || !dirWorld || dirWorld.lengthSq() < 1e-9) {
        if (this._aimStat.miss.length < 6) this._aimStat.miss.push(name + (b ? '' : '(noBone)') + (rest ? '' : '(noRest)'));
        return;
      }
      this._aimStat.done++;
      const pq = b.parent.getWorldQuaternion(new T.Quaternion());
      const local = dirWorld.clone().normalize().applyQuaternion(pq.invert()).normalize();
      const q = new T.Quaternion().setFromUnitVectors(rest.dir, local);
      b.quaternion.copy(q.multiply(rest.quat));
      b.updateMatrixWorld(true);
    }

    _applyFrame(f) {
      this._n = (this._n || 0) + 1;
      const P = (k) => this._p(f, KP[k]);
      const lSh = P('leftShoulder'), rSh = P('rightShoulder');
      const lEl = P('leftElbow'), rEl = P('rightElbow');
      const lWr = P('leftWrist'), rWr = P('rightWrist');
      const lHip = P('leftHip'), rHip = P('rightHip');
      const lKn = P('leftKnee'), rKn = P('rightKnee');
      const lAn = P('leftAnkle'), rAn = P('rightAnkle');

      const neck = (lSh && rSh) ? lSh.clone().add(rSh).multiplyScalar(0.5) : null;
      const hips = (lHip && rHip) ? lHip.clone().add(rHip).multiplyScalar(0.5) : null;
      if (neck) this._aim('Neck', neck.clone().sub(hips || neck).normalize());
      if (hips) {
        this._aim('Spine', (neck ? neck.clone().sub(hips) : null) || new T.Vector3(0, 1, 0));
        this._aim('Spine1', (neck ? neck.clone().sub(hips) : null) || new T.Vector3(0, 1, 0));
        this._aim('Spine2', (neck ? neck.clone().sub(hips) : null) || new T.Vector3(0, 1, 0));
      }
      // 头部暂不 aim：不同角色头骨轴向差异大，硬对齐会把头压下去；表情层后续用偏移量处理

      const arm = (side, sh, el, wr) => {
        if (sh && el) this._aim(side + 'Arm', el.clone().sub(sh));
        if (el && wr) this._aim(side + 'ForeArm', wr.clone().sub(el));
        const palm = this._hand(f, side, 9) || this._hand(f, side, 0);
        if (wr && palm) this._aimSmooth(side + 'Hand', palm.clone().sub(wr), 0.35, 55);
      };
      arm('Left', lSh, lEl, lWr);
      arm('Right', rSh, rEl, rWr);

      const leg = (side, hip, kn, an) => {
        if (hip && kn) this._aim(side + 'UpLeg', kn.clone().sub(hip));
        if (kn && an) this._aim(side + 'Leg', an.clone().sub(kn));
      };
      leg('Left', lHip, lKn, lAn);
      leg('Right', rHip, rKn, rAn);

      if (this.opts.fingers === false) return;
      for (const side of ['Left', 'Right']) {
        for (const fname of Object.keys(HAND_CHAINS)) {
          const chain = HAND_CHAINS[fname];
          for (let i = 0; i < 3; i++) {
            const a = this._hand(f, side, chain[i]);
            const b2 = this._hand(f, side, chain[i + 1]);
            if (a && b2) this._aimSmooth(side + 'Hand' + fname + (i + 1), b2.clone().sub(a), 0.3, 60);
          }
        }
      }
    }
  }

  global.HumanoidGLB = HumanoidGLB;
})(window);
