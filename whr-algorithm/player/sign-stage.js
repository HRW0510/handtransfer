/**
 * sign-stage.js —— "数字人主讲"组件：MmsSignPlayer + 字幕条 + 控制条 + 状态提示 + 按句队列（ES module）
 *
 * 页面给三个挂载点，组件在里面生成自己的界面：
 *   const stage = new SignStage({
 *     stage: el1,        // 数字人画布与状态提示
 *     subtitle: el2,     // 字幕条（可以放在页面任何位置，比如跨两栏）
 *     controls: el3,     // 播放控制条
 *     fullscreen: el4,   // 全屏时放大的容器，默认 stage 的父元素
 *     scene: 'course',
 *   });
 *   await stage.init();
 *   stage.setSentences(['你好！上课了。', '谢谢大家来上课。']);
 *   stage.goTo(0);                    // 合成并播放第 0 句；播完按"连续播放"开关决定是否接下一句
 *   stage.playText('谢谢', '术语');   // 单独播一个词或一句，不打乱句子列表
 *
 * 事件：ready、sentencechange {index}、sentenceended {index, text}、allended、termended {text}、
 *       state {state}、unavailable {message}、error {message}。
 * 每句话单独请求 POST /v1/text-to-animation（服务端按内容缓存），播放当前句时预取下一句。
 * 跳句、停止时旧请求的结果一律作废，不会突然冒出来播放。
 * 服务不可用或某句合成失败：照实提示，字幕照常显示，课程其余部分不受影响；不伪造动画或进度。
 */
import { MmsSignPlayer, SPEEDS } from './mms-sign-player.js';

export const REASON = {
  not_in_vocab: '词表里没有这个词',
  no_asset: '词表有，但还没录动作',
  unverified_vocabulary: '收了词，但没有可靠打法',
  no_mms_entry: '数字人词典里还没有这个词',
};

const PREF_KEY = 'signcore.stage.prefs';
const SENTENCE_GAP_MS = 500;   // 连续播放时句与句之间的停顿

function loadPrefs() {
  try { return Object.assign({ speed: 1, subtitleSize: 26, continuous: true }, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); }
  catch (e) { return { speed: 1, subtitleSize: 26, continuous: true }; }
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids) if (c) el.append(c);
  return el;
}

const fmt = (t) => {
  t = Math.max(0, t || 0);
  return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
};

export class SignStage extends EventTarget {
  constructor(opts) {
    super();
    this.opts = Object.assign({ apiBase: '', scene: 'course', characterUrl: '/mms-character/gloria.glb' }, opts);
    this.els = { stage: opts.stage, subtitle: opts.subtitle, controls: opts.controls,
                 fullscreen: opts.fullscreen || opts.stage.parentElement };
    this.prefs = loadPrefs();
    this.sentences = [];
    this.index = -1;            // 当前句；播放术语时为 -1
    this.term = null;           // 正在播放的术语文字
    this.res = null;            // 当前句（或术语）的接口响应
    this.available = null;      // 服务端 MMS-Player 是否可用
    this.state = 'idle';        // idle | loading | synth | ready | playing | paused | ended | stopped | unavailable | error
    this._token = 0;
    this._cache = new Map();    // text → Promise<response>
    this._build();
    this.player = new MmsSignPlayer(this.ui.canvasBox, { characterUrl: this.opts.characterUrl, speed: this.prefs.speed });
    this._syncControls();
    this._wirePlayer();
    this._wireGlobal();
  }

  // ------------------------------------------------------------ 界面

  _build() {
    const ui = this.ui = {};
    // 舞台
    ui.canvasBox = h('div', { class: 'ss-canvas' });
    ui.status = h('div', { class: 'ss-status', role: 'status', 'aria-live': 'polite' });
    ui.statusText = h('div', { class: 'ss-status-text' });
    ui.statusAct = h('div', { class: 'ss-status-act' });
    ui.status.append(ui.statusText, ui.statusAct);
    ui.banner = h('div', { class: 'ss-banner', hidden: true });
    ui.caption = h('div', { class: 'ss-caption', 'aria-hidden': 'true' });
    this.els.stage.classList.add('ss-stage');
    this.els.stage.append(ui.canvasBox, ui.caption, ui.banner, ui.status);

    // 字幕
    ui.sub = h('div', { class: 'ss-sub', 'aria-live': 'polite' });
    ui.subLine = h('div', { class: 'ss-sub-line' });
    ui.subMeta = h('div', { class: 'ss-sub-meta' });
    ui.sub.append(ui.subLine, ui.subMeta);
    this.els.subtitle.classList.add('ss-subtitle');
    this.els.subtitle.append(ui.sub);
    this._applySubtitleSize();

    // 控制条
    const b = (cls, label, title, on) => h('button', { class: 'sc-btn ' + cls, type: 'button', 'aria-label': title, title, onclick: on, text: label });
    ui.btnPlay = b('primary ss-play', '播放', '播放 / 暂停（空格）', () => this.toggle());
    ui.btnReplay = b('', '重播本句', '重播本句（R）', () => this.replaySentence());
    ui.btnPrev = b('icon', '‹', '上一句（←）', () => this.prev());
    ui.btnNext = b('icon', '›', '下一句（→）', () => this.next());
    ui.btnStop = b('ghost', '停止', '停止', () => this.stop());
    ui.counter = h('span', { class: 'ss-counter', text: '' });
    ui.bar = h('div', { class: 'ss-bar', role: 'slider', 'aria-label': '本句进度', tabindex: '0', 'aria-valuemin': '0' });
    ui.barFill = h('i');
    ui.bar.append(ui.barFill);
    ui.bar.addEventListener('pointerdown', (e) => this._seekFromBar(e));
    ui.time = h('span', { class: 'ss-time', text: '0:00 / 0:00' });
    ui.speed = h('select', { class: 'sc-select ss-speed', 'aria-label': '播放速度', title: '播放速度' });
    for (const s of SPEEDS) ui.speed.append(h('option', { value: String(s), text: s + '×' }));
    ui.speed.value = String(this.prefs.speed);
    ui.speed.addEventListener('change', () => { this.player.setSpeed(Number(ui.speed.value)); this._savePref('speed', Number(ui.speed.value)); });
    ui.cont = h('label', { class: 'ss-check', title: '一句播完自动接下一句' },
      h('input', { type: 'checkbox' }), document.createTextNode('连续播放'));
    ui.contBox = ui.cont.querySelector('input');
    ui.contBox.checked = !!this.prefs.continuous;
    ui.contBox.addEventListener('change', () => this._savePref('continuous', ui.contBox.checked));
    ui.subSmaller = b('sm', 'A−', '字幕变小', () => this._bumpSubtitle(-2));
    ui.subBigger = b('sm', 'A+', '字幕变大', () => this._bumpSubtitle(2));
    ui.btnFull = b('sm', '全屏', '全屏（F）', () => this.toggleFullscreen());

    const row1 = h('div', { class: 'ss-row' }, ui.btnPlay, ui.btnReplay, ui.btnPrev, ui.counter, ui.btnNext, ui.bar, ui.time);
    const row2 = h('div', { class: 'ss-row ss-row-2' }, ui.speed, ui.cont,
      h('span', { class: 'ss-sep' }), h('span', { class: 'sc-small sc-muted', text: '字幕' }), ui.subSmaller, ui.subBigger,
      h('span', { class: 'ss-sep' }), ui.btnFull, ui.btnStop);
    this.els.controls.classList.add('ss-controls');
    this.els.controls.append(row1, row2);
  }

  _status(text, { kind = 'info', action = null, busy = false } = {}) {
    const ui = this.ui;
    if (!text) { ui.status.hidden = true; return; }
    ui.status.hidden = false;
    ui.status.className = 'ss-status ' + kind + (busy ? ' busy' : '');
    ui.statusText.textContent = text;
    ui.statusAct.replaceChildren();
    if (action) ui.statusAct.append(h('button', { class: 'sc-btn sm', type: 'button', text: action.label, onclick: action.on }));
  }

  _banner(text) {
    this.ui.banner.hidden = !text;
    this.ui.banner.textContent = text || '';
  }

  _setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.els.stage.dataset.state = s;
    this._syncControls();
    this._emit('state', { state: s });
  }

  _syncControls() {
    const ui = this.ui;
    const s = this.state;
    if (!this.player) return;
    const hasAnim = !!this.player.anim && (s === 'ready' || s === 'playing' || s === 'paused' || s === 'ended' || s === 'stopped');
    const n = this.sentences.length;
    ui.btnPlay.textContent = s === 'playing' ? '暂停' : s === 'paused' ? '继续' : s === 'ended' ? '重播' : '播放';
    ui.btnPlay.disabled = !(hasAnim || (n && this.available !== false && s !== 'synth' && s !== 'loading'));
    ui.btnReplay.disabled = !hasAnim;
    ui.btnStop.disabled = !(s === 'playing' || s === 'paused' || s === 'synth');
    ui.btnPrev.disabled = !(n && this.index > 0);
    ui.btnNext.disabled = !(n && this.index < n - 1);
    ui.counter.textContent = n ? (this.index >= 0 ? `第 ${this.index + 1} / ${n} 句` : `共 ${n} 句`) : '';
  }

  _applySubtitleSize() {
    const px = Math.min(36, Math.max(20, this.prefs.subtitleSize | 0));
    this.els.subtitle.style.setProperty('--sc-subtitle-size', px + 'px');
  }

  _bumpSubtitle(d) {
    this.prefs.subtitleSize = Math.min(36, Math.max(20, (this.prefs.subtitleSize | 0) + d));
    this._applySubtitleSize();
    this._savePref('subtitleSize', this.prefs.subtitleSize);
  }

  _savePref(k, v) {
    this.prefs[k] = v;
    try { localStorage.setItem(PREF_KEY, JSON.stringify(this.prefs)); } catch (e) { /* 隐私模式下不保存 */ }
  }

  _seekFromBar(e) {
    if (!this.player.anim) return;
    const r = this.ui.bar.getBoundingClientRect();
    const k = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    this.player.seek(k * this.player.duration);
  }

  // ------------------------------------------------------------ 字幕

  _renderSubtitle(row) {
    const ui = this.ui;
    const res = this.res;
    ui.subLine.replaceChildren();
    ui.subMeta.replaceChildren();
    if (!res) {
      ui.sub.classList.add('idle');
      ui.subLine.textContent = this.sentences.length ? '点「播放」开始' : '还没有内容';
      return;
    }
    ui.sub.classList.remove('idle');
    const active = row && row.seg != null ? row.seg : -1;
    // 按原句显示（片段会丢掉手语段后面的标点），按顺序在原句里找到每个片段并标出
    const src = this.resText || res.segments.map((x) => x.text).join('');
    let pos = 0;
    res.segments.forEach((seg, i) => {
      const at = src.indexOf(seg.text, pos);
      if (at < 0) return;
      if (at > pos) ui.subLine.append(h('span', { class: 'ss-seg', text: src.slice(pos, at) }));
      const missing = seg.mode !== 'sign' || this._rowOf(i)?.role === 'missing';
      ui.subLine.append(h('span', { class: 'ss-seg' + (i === active ? ' on' : '') + (missing ? ' miss' : ''), text: seg.text }));
      pos = at + seg.text.length;
    });
    if (pos < src.length) ui.subLine.append(h('span', { class: 'ss-seg', text: src.slice(pos) }));
    if (row && row.role === 'missing') {
      ui.subMeta.append(h('span', { class: 'sc-tag warn', text: '暂无手语动作：' + (REASON[row.reason] || row.reason) }));
    } else if (row && row.role === 'sign') {
      const seg = res.segments[row.seg];
      ui.subMeta.append(h('span', { class: 'sc-tag plain', text: (seg.gloss || []).join(' ') + ' · ' + (seg.review_status || '') + ' 未审核' }));
    }
  }

  _rowOf(segIndex) {
    const rows = this.res && this.res.animation ? this.res.animation.rows : [];
    return rows.find((r) => r.seg === segIndex);
  }

  // ------------------------------------------------------------ 事件接线

  _emit(type, detail = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _wirePlayer() {
    const p = this.player;
    p.addEventListener('statechange', (e) => {
      const s = e.detail.state;
      if (['ready', 'playing', 'paused', 'ended', 'stopped'].includes(s)) this._setState(s);
      if (s === 'playing') this._status('');
      if (s === 'paused') this._status(this._hiddenPause ? '已暂停（页面切到了后台）' : '');
    });
    p.addEventListener('rowchange', (e) => {
      const row = e.detail.row;
      this._renderSubtitle(row);
      this.ui.caption.textContent = row && row.seg != null && this.res ? this.res.segments[row.seg].text : '';
    });
    p.addEventListener('timeupdate', (e) => {
      const d = e.detail.duration || 0;
      this.ui.barFill.style.width = d ? (100 * e.detail.time / d).toFixed(2) + '%' : '0';
      this.ui.bar.setAttribute('aria-valuenow', e.detail.time.toFixed(1));
      this.ui.bar.setAttribute('aria-valuemax', d.toFixed(1));
      this.ui.time.textContent = `${fmt(e.detail.time)} / ${fmt(d)}`;
    });
    p.addEventListener('ended', () => this._onEnded());
    p.addEventListener('error', (e) => this._emit('error', { message: e.detail.message }));
  }

  _wireGlobal() {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.player.state === 'playing') {
        this._hiddenPause = true;
        this.player.pause();
      }
    });
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      if (t && t.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === ' ' && t && t.tagName === 'BUTTON') return;   // 交给按钮自己的点击
      if (e.key === ' ') { e.preventDefault(); this.toggle(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.prev(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); this.next(); }
      else if (e.key === 'r' || e.key === 'R') this.replaySentence();
      else if (e.key === 'f' || e.key === 'F') this.toggleFullscreen();
    });
    document.addEventListener('fullscreenchange', () => {
      const on = document.fullscreenElement === this.els.fullscreen;
      this.ui.btnFull.textContent = on ? '退出全屏' : '全屏';
      this.els.fullscreen.classList.toggle('ss-is-full', on);
    });
  }

  // ------------------------------------------------------------ 公共方法

  async init() {
    this._setState('loading');
    this._status('正在检查手语服务…', { busy: true });
    try {
      const r = await fetch(this.opts.apiBase + '/v1/health', { cache: 'no-store' });
      const hth = await r.json();
      this.available = !!(hth.mms && hth.mms.available);
      if (!this.available) {
        this._unavailable('手语服务暂不可用：' + ((hth.mms && hth.mms.problems) || ['未配置 MMS-Player']).join('；'));
        return this;
      }
    } catch (e) {
      this._unavailable('连不上手语服务（' + e.message + '）');
      return this;
    }
    this._status('正在加载数字人…', { busy: true });
    try {
      await this.player.init();
    } catch (e) {
      this._unavailable('数字人角色加载失败：' + e.message);
      return this;
    }
    this._setState('ready');
    this._status(this.sentences.length ? '' : '还没有内容');
    this._emit('ready', {});
    return this;
  }

  _unavailable(message) {
    this.available = false;
    this._setState('unavailable');
    this._status(message + '。已改为只看字幕，课程其他内容照常可用。', { kind: 'warn' });
    this._emit('unavailable', { message });
  }

  setSentences(list) {
    this.stop();
    this.player.clearAnimation();
    this.ui.caption.textContent = '';
    this.sentences = list.map((s) => (typeof s === 'string' ? s : s.text)).filter((s) => s && s.trim());
    this.index = -1;
    this.term = null;
    this.res = null;
    this._renderSubtitle(null);
    this._syncControls();
    if (this.state !== 'unavailable' && this.state !== 'loading') this._status('');
  }

  _request(text) {
    const key = this.opts.scene + '\u0000' + text;
    if (!this._cache.has(key)) {
      const p = fetch(this.opts.apiBase + '/v1/text-to-animation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, scene: this.opts.scene }),
      }).then(async (r) => {
        const body = await r.json().catch(() => null);
        if (!r.ok || !body || !body.ok) throw new Error((body && body.error && body.error.message) || 'HTTP ' + r.status);
        return body;
      });
      p.catch(() => this._cache.delete(key));   // 失败的不缓存，下次重试
      this._cache.set(key, p);
    }
    return this._cache.get(key);
  }

  /** 跳到第 i 句并播放（play=false 时只加载不播）。 */
  async goTo(i, { play = true } = {}) {
    if (i < 0 || i >= this.sentences.length) return false;
    const token = ++this._token;
    this.index = i;
    this.term = null;
    this._hiddenPause = false;
    this._syncControls();
    this._emit('sentencechange', { index: i, text: this.sentences[i] });
    return this._show(this.sentences[i], token, play, () => this.goTo(i, { play }));
  }

  /** 单独播放一段文字（例如点术语），不改变句子列表。 */
  async playText(text, label = '') {
    const token = ++this._token;
    this.index = -1;
    this.term = text;
    this._hiddenPause = false;
    this._syncControls();
    return this._show(text, token, true, () => this.playText(text, label), label);
  }

  async _show(text, token, play, retry, label = '') {
    this.player.clearAnimation();
    this.ui.caption.textContent = '';
    this.resText = text;
    this.res = { segments: [], animation: null };
    this._renderSubtitle(null);
    this._banner('');
    if (this.available === false) {
      // 服务不可用：照样把这句文字显示在字幕里，不放动画
      this.res = { segments: [{ text, mode: 'subtitle', gloss: [], reason: null }], animation: null, status: 'empty' };
      this.resText = text;
      this._renderSubtitle(null);
      this.ui.subLine.textContent = text;
      return false;
    }
    this._setState('synth');
    this._status(label ? `正在生成「${label}」的手语…` : '正在生成手语（首次约 2–5 秒）…', { busy: true });
    let res;
    try {
      res = await this._request(text);
    } catch (e) {
      if (token !== this._token) return false;
      this._setState('error');
      this._status('这句手语没能生成：' + e.message, { kind: 'bad', action: { label: '重试', on: retry } });
      this.ui.subLine.textContent = text;
      this._emit('error', { message: e.message });
      return false;
    }
    if (token !== this._token) return false;
    this.res = res;
    this.resText = text;
    if (!res.animation) {
      this._cache.delete(this.opts.scene + '\u0000' + text);
      this._setState('error');
      const msg = (res.animation_error && res.animation_error.message) || '未知原因';
      this._status('数字人动画不可用：' + msg + '。请看字幕。', { kind: 'warn', action: { label: '重试', on: retry } });
      this._renderSubtitle(null);
      this._emit('error', { message: msg });
      return false;
    }
    try {
      await this.player.load(res.animation.url, res.animation.rows);
    } catch (e) {
      if (token !== this._token) return false;
      this._cache.delete(this.opts.scene + '\u0000' + text);
      this.res = { segments: [], animation: null };
      this._renderSubtitle(null);
      this._setState('error');
      this._status(e.message.startsWith('动画加载失败') ? e.message : '动画加载失败：' + e.message, { kind: 'bad', action: { label: '重试', on: retry } });
      return false;
    }
    if (token !== this._token) return false;
    this._banner(res.status === 'empty' ? '这句暂无手语动作，请看字幕' : '');
    this._renderSubtitle(null);
    this._status('');
    if (play) this.player.play();
    if (this.index >= 0 && this.index + 1 < this.sentences.length) {
      this._request(this.sentences[this.index + 1]).catch(() => {});   // 预取下一句
    }
    return true;
  }

  _onEnded() {
    const token = this._token;
    if (this.term != null) {
      this._emit('termended', { text: this.term });
      return;
    }
    const i = this.index;
    this._emit('sentenceended', { index: i, text: this.sentences[i] });
    if (i === this.sentences.length - 1) {
      this._emit('allended', {});
      return;
    }
    if (this.ui.contBox.checked) {
      setTimeout(() => { if (token === this._token && this.player.state === 'ended') this.goTo(i + 1); }, SENTENCE_GAP_MS);
    }
  }

  toggle() {
    const s = this.player.state;
    if (s === 'playing') { this.player.pause(); return; }
    if (s === 'paused') { this._hiddenPause = false; this.player.resume(); return; }
    if (this.player.anim && (s === 'ready' || s === 'stopped' || s === 'ended') && (this.index >= 0 || this.term != null)) {
      this.player.play();
      return;
    }
    if (this.sentences.length) this.goTo(Math.max(0, this.index));
  }

  replaySentence() { if (this.player.anim) { this._hiddenPause = false; this.player.replay(); } }
  prev() { if (this.index > 0) this.goTo(this.index - 1); }
  next() { if (this.index < this.sentences.length - 1) this.goTo(this.index + 1); }

  /** 停止：作废进行中的请求，动画回到开头。之后不会自动接下一句。 */
  stop() {
    this._token++;
    if (this.state === 'synth') this.player.clearAnimation();
    if (this.player.anim) this.player.stop();
    if (this.state === 'synth') this._setState(this.player.anim ? 'stopped' : 'ready');
    if (this.state !== 'unavailable') this._status('');
    this._banner('');
  }

  async toggleFullscreen() {
    const el = this.els.fullscreen;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await el.requestFullscreen();
    } catch (e) {
      this._emit('error', { message: '无法进入全屏：' + e.message });
    }
  }
}
