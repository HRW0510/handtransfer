/**
 * mms-sign-player.js —— 在浏览器里播放 MMS-Player 合成的手语动画（ES module）
 *
 * 动画不是这里算的：服务端把句子写成 MMS 表格，交给 MMS-Player（DFKI，Blender）合成，
 * 用 `main.py --export-preview-json` 导出逐帧骨骼变换（mms-preview 格式，见 MMS-Player 的
 * player/preview_exporter.py）。本组件只做 MMS-Player 自带 WebGUI 3D 预览（WebGUI/static/viewer3d.js）
 * 同样的事：按骨骼名把每帧的 position / quaternion / scale 和面部形变权重套到 Gloria 角色上，
 * 另外补上产品需要的播放控制、事件和字幕时间轴。
 *
 * 用法：
 *   import { MmsSignPlayer } from './mms-sign-player.js';
 *   const p = new MmsSignPlayer(document.getElementById('stage'));
 *   await p.init();                                   // 加载 Gloria
 *   await p.load(res.animation.url, res.animation.rows);
 *   p.addEventListener('rowchange', (e) => showSubtitle(e.detail.row));
 *   p.addEventListener('ended', () => ...);
 *   p.play(); p.pause(); p.resume(); p.stop(); p.replay(); p.setSpeed(0.75);
 *
 * 状态：idle（没加载）→ ready → playing ⇄ paused → ended；stop() 回到 stopped（停在第 0 帧）。
 * 事件：loaded、statechange、rowchange、timeupdate、ended、speedchange、error。
 * 字幕时间轴：落在某一行帧区间内就是那一行；落在两行之间的过渡段时仍算上一行，
 * 到下一行的起始帧才切换（字幕与该词的动作同时出现）。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const tmpQuat = [0, 0, 0, 1];

export const SPEEDS = [0.5, 0.75, 1, 1.25];
const MAX_DT = 0.1;   // 单帧最多推进 0.1 秒：标签页切回来时不会一下跳到结尾

/** 校验并展开 mms-preview 数据。任何长度或数值不对都直接报错，不带病播放。 */
function prepare(data) {
  if (!data || data.format !== 'mms-preview') throw new Error('不是 mms-preview 动画数据');
  const bones = data.bones;
  const frames = data.frame_count;
  const t = data.tracks || {};
  if (!Array.isArray(bones) || !bones.length) throw new Error('动画数据缺少骨骼列表');
  if (!Number.isInteger(frames) || frames < 1) throw new Error('动画帧数无效：' + frames);
  if (!(data.fps > 0)) throw new Error('动画帧率无效：' + data.fps);
  const nb = bones.length;
  const flat = (arr, n, label) => {
    if (!Array.isArray(arr) || arr.length !== frames) {
      throw new Error(`${label} 轨道应有 ${frames} 帧，实际 ${arr ? arr.length : 0}`);
    }
    const out = new Float32Array(frames * nb * n);
    arr.forEach((row, f) => {
      if (!Array.isArray(row) || row.length !== nb * n) throw new Error(`${label} 第 ${f} 帧长度应为 ${nb * n}`);
      out.set(row, f * nb * n);
    });
    for (let i = 0; i < out.length; i++) {
      if (!Number.isFinite(out[i])) throw new Error(`${label} 含非数值`);
    }
    return out;
  };
  const nm = (data.morph_names || []).length;
  let morphs = null;
  if (nm) {
    if (!Array.isArray(data.morphs) || data.morphs.length !== frames) throw new Error('面部形变轨道帧数不对');
    morphs = new Float32Array(frames * nm);
    data.morphs.forEach((row, f) => {
      if (!Array.isArray(row) || row.length !== nm) throw new Error(`面部形变第 ${f} 帧长度应为 ${nm}`);
      morphs.set(row, f * nm);
    });
  }
  return {
    fps: data.fps, frames, frameStart: data.frame_start, nb, boneNames: data.bones,
    pos: flat(t.position, 3, 'position'), quat: flat(t.quaternion, 4, 'quaternion'), scale: flat(t.scale, 3, 'scale'),
    morphNames: data.morph_names || [], nm, morphs,
  };
}

export class MmsSignPlayer extends EventTarget {
  constructor(container, opts = {}) {
    super();
    this.container = container;
    this.opts = Object.assign({ characterUrl: '/mms-character/gloria.glb', speed: 1, background: 0xe9eef5 }, opts);
    this.state = 'idle';
    this.anim = null;
    this.rows = [];
    this.time = 0;
    this.speed = this.opts.speed;
    this.rowIndex = -1;
    this._last = 0;
    this._needsRender = true;
    this._loadId = 0;
  }

  // ------------------------------------------------------------ 场景与角色

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.toneMapping = THREE.NeutralToneMapping;
      this.container.appendChild(renderer.domElement);
      renderer.domElement.style.display = 'block';
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      this.renderer = renderer;

      const scene = new THREE.Scene();
      scene.background = new THREE.Color(this.opts.background);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8070, 1.6));
      const key = new THREE.DirectionalLight(0xffffff, 1.8);
      key.position.set(80, 250, 250);
      scene.add(key);
      const back = new THREE.DirectionalLight(0xffffff, 0.8);
      back.position.set(-150, 200, -200);
      scene.add(back);
      this.scene = scene;

      // 单位是厘米（与 Blender 场景一致）；角色面朝 +Z
      this.camera = new THREE.PerspectiveCamera(30, 1, 1, 5000);
      const gltf = await new GLTFLoader().loadAsync(this.opts.characterUrl);
      scene.add(gltf.scene);
      gltf.scene.updateMatrixWorld(true);
      this.character = gltf.scene;
      this._frameUpperBody();

      new ResizeObserver(() => this.resize()).observe(this.container);
      this.resize();
      const loop = (now) => { this._raf = requestAnimationFrame(loop); this._tick(now); };
      this._raf = requestAnimationFrame(loop);
    })();
    return this._initPromise;
  }

  /** 取景：手语区（头顶到髋部），按骨骼位置算，不依赖网格包围盒。 */
  _frameUpperBody() {
    const pos = (n) => {
      const o = this.character.getObjectByName(n);
      return o ? o.getWorldPosition(new THREE.Vector3()) : null;
    };
    const head = pos('Bone_Head') || new THREE.Vector3(0, 148, 0);
    const pelvis = pos('Bone_Pelvis') || new THREE.Vector3(0, 85, 0);
    this._top = head.y + 20;          // 头顶留一点空
    this._bottom = pelvis.y - 4;      // 到髋部：手语动作基本都在这以上
    this._viewH = this._top - this._bottom;
    this._centerX = head.x;
  }

  resize() {
    if (!this.renderer) return;
    const w = this.container.clientWidth || 640;
    const h = this.container.clientHeight || 480;
    if (w < 2 || h < 2) return;       // 被隐藏（关闭数字人、折叠）时不改相机，恢复后再算
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // 竖向装下"头顶到髋部"，横向装下手语区（约等于这段高度的 1.05 倍宽）
    const tan = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const distH = (this._viewH * 1.06) / 2 / tan;
    const distW = (this._viewH * 1.05) / 2 / (tan * this.camera.aspect);
    const dist = Math.max(distH, distW);
    // 横向受限时画面会比手语区高：顶端对齐头顶，多出的高度留在下方，不让人物沉到画面中间
    const visH = 2 * dist * tan;
    const cy = this._top + this._viewH * 0.03 - visH / 2;
    this.camera.position.set(this._centerX, cy, dist);
    this.camera.lookAt(this._centerX, cy, 0);
    this.camera.updateProjectionMatrix();
    this._needsRender = true;
  }

  // ------------------------------------------------------------ 动画

  clearAnimation() {
    this._loadId++;
    this.anim = null;
    this.rows = [];
    this.rowIndex = -1;
    this._setState('idle');
    this._setTime(0);
  }

  /** 加载一段合成好的动画。rows 是服务端返回的时间轴（每行带 start_frame / end_frame / seg / role）。 */
  async load(source, rows = []) {
    const id = ++this._loadId;
    try {
      await this._load(source, rows, id);
    } catch (e) {
      if (id !== this._loadId) return;
      this._emit('error', { stage: 'load', message: e.message, error: e });
      throw e;
    }
  }

  async _load(source, rows, id) {
    await this.init();
    if (id !== this._loadId) return;
    let data = source;
    if (typeof source === 'string') {
      const r = await fetch(source, { cache: 'no-store' });
      if (!r.ok) throw new Error('动画加载失败 HTTP ' + r.status + '：' + source);
      data = await r.json();
    }
    if (id !== this._loadId) return;
    const anim = prepare(data);
    if (this.state === 'playing' || this.state === 'paused') this._setState('stopped');   // 换数据前先停住旧动画
    this.anim = anim;
    this.rows = rows;
    const missing = [];
    this.bones = this.anim.boneNames.map((n) => {
      const o = this.character.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(n));
      if (!o) missing.push(n);
      return o || null;
    });
    this.missingBones = missing;
    this.morphMaps = [];
    this.character.traverse((o) => {
      if (!o.isMesh || !o.morphTargetDictionary) return;
      const idx = new Int32Array(this.anim.nm).fill(-1);
      this.anim.morphNames.forEach((n, i) => { if (n in o.morphTargetDictionary) idx[i] = o.morphTargetDictionary[n]; });
      this.morphMaps.push({ mesh: o, idx });
    });
    this.rowIndex = -1;
    this._setTime(0);
    this._setState('ready');
    this._emit('loaded', { duration: this.duration, frames: this.anim.frames, fps: this.anim.fps, missingBones: missing });
  }

  get duration() { return this.anim ? (this.anim.frames - 1) / this.anim.fps : 0; }
  get frame() { return this.anim ? this.anim.frameStart + Math.min(this.time * this.anim.fps, this.anim.frames - 1) : 0; }
  get currentRow() { return this.rowIndex >= 0 ? this.rows[this.rowIndex] : null; }

  play() {
    if (!this.anim) return false;
    if (this.state === 'ended' || this.time >= this.duration) this._setTime(0);
    this._last = 0;
    this._setState('playing');
    return true;
  }

  pause() {
    if (this.state !== 'playing') return false;
    this._setState('paused');
    return true;
  }

  resume() {
    if (this.state !== 'paused') return false;
    this._last = 0;
    this._setState('playing');
    return true;
  }

  /** 停止：回到开头并停住。之后不会再有 rowchange / ended，直到再次 play()。 */
  stop() {
    if (!this.anim) return false;
    this._setState('stopped');
    this._setTime(0);
    return true;
  }

  replay() {
    if (!this.anim) return false;
    this._setTime(0);
    this._last = 0;
    this._setState('playing');
    return true;
  }

  seek(t) { if (this.anim) this._setTime(t); }

  /** 倍速只接受 SPEEDS 里的值，免得误传 0 或负数让播放卡住。 */
  setSpeed(v) {
    const n = Number(v);
    if (!SPEEDS.includes(n)) return false;
    this.speed = n;
    this._emit('speedchange', { speed: n });
    return true;
  }

  /** 某一行（rows 下标）的起始时间，秒。 */
  rowStartTime(i) {
    const r = this.rows[i];
    if (!r || !this.anim) return null;
    return Math.max(0, (r.start_frame - this.anim.frameStart) / this.anim.fps);
  }

  /** 测试用：当前某根骨骼的局部四元数。 */
  boneQuaternion(name) {
    const o = this.character && this.character.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(name));
    return o ? o.quaternion.toArray().map((v) => +v.toFixed(5)) : null;
  }

  // ------------------------------------------------------------ 内部

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _setState(s) {
    if (this.state === s) return;
    const prev = this.state;
    this.state = s;
    this._emit('statechange', { state: s, prev });
  }

  _setTime(t) {
    this.time = Math.min(Math.max(t, 0), this.duration);
    this._applyPose(this.time);
    this._updateRow();
    this._emit('timeupdate', { time: this.time, duration: this.duration, frame: this.frame });
  }

  /** 当前帧落在哪一行；落在两行之间的过渡段时仍算上一行，到下一行起始帧才切换。 */
  _rowAt(frame) {
    let last = -1;
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (frame >= r.start_frame && frame <= r.end_frame) return i;
      if (r.end_frame < frame) last = i;
    }
    return last;
  }

  _updateRow() {
    const i = this._rowAt(this.frame);
    if (i === this.rowIndex) return;
    const prev = this.rowIndex;
    this.rowIndex = i;
    this._emit('rowchange', { index: i, prev, row: i >= 0 ? this.rows[i] : null, time: this.time });
  }

  _applyPose(t) {
    const a = this.anim;
    if (!a || !this.bones) return;
    const f = Math.min(Math.max(t * a.fps, 0), a.frames - 1);
    const i0 = Math.floor(f);
    const i1 = Math.min(i0 + 1, a.frames - 1);
    const k = f - i0;
    const nb = a.nb;
    for (let b = 0; b < nb; b++) {
      const bone = this.bones[b];
      if (!bone) continue;
      let o0 = (i0 * nb + b) * 3, o1 = (i1 * nb + b) * 3;
      bone.position.set(
        a.pos[o0] + (a.pos[o1] - a.pos[o0]) * k,
        a.pos[o0 + 1] + (a.pos[o1 + 1] - a.pos[o0 + 1]) * k,
        a.pos[o0 + 2] + (a.pos[o1 + 2] - a.pos[o0 + 2]) * k);
      bone.scale.set(
        a.scale[o0] + (a.scale[o1] - a.scale[o0]) * k,
        a.scale[o0 + 1] + (a.scale[o1 + 1] - a.scale[o0 + 1]) * k,
        a.scale[o0 + 2] + (a.scale[o1 + 2] - a.scale[o0 + 2]) * k);
      o0 = (i0 * nb + b) * 4; o1 = (i1 * nb + b) * 4;
      THREE.Quaternion.slerpFlat(tmpQuat, 0, a.quat, o0, a.quat, o1, k);
      bone.quaternion.fromArray(tmpQuat);
    }
    if (a.morphs) {
      for (const { mesh, idx } of this.morphMaps) {
        const w = mesh.morphTargetInfluences;
        for (let m = 0; m < a.nm; m++) {
          const j = idx[m];
          if (j < 0) continue;
          const v0 = a.morphs[i0 * a.nm + m], v1 = a.morphs[i1 * a.nm + m];
          w[j] = v0 + (v1 - v0) * k;
        }
      }
    }
    this._needsRender = true;
  }

  _tick(now) {
    const dt = this._last ? Math.min((now - this._last) / 1000, MAX_DT) : 0;
    this._last = now;
    if (this.state === 'playing' && this.anim) {
      const t = this.time + dt * this.speed;
      if (t >= this.duration) {
        this._setTime(this.duration);
        this._setState('ended');
        this._emit('ended', { duration: this.duration });
      } else {
        this._setTime(t);
      }
    }
    if (this._needsRender && this.renderer) {
      this._needsRender = false;
      this.renderer.render(this.scene, this.camera);
    }
  }
}
