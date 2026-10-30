/**
 * sign-bridge · 播放组件（无依赖，单文件）
 *
 * 宿主只做三件事：
 *   const p = new SignPlayer(document.getElementById('sign'), { baseUrl: 'http://127.0.0.1:8000' });
 *   await p.play(segments);   // segments 来自 /v1/text-to-sign
 *   p.stop();
 *
 * 约定见 contracts/api.md：
 *   - sign        播视频
 *   - fingerspell 无视频但有术语 → 大字 + 指语提示
 *   - subtitle    纯文字卡片
 *   - 视频 404 自动降级，不抛异常
 */
(function (global) {
  'use strict';

  const MODE_LABEL = {
    fingerspell: '该词暂无手语视频',
    subtitle: '暂无手语',
  };

  class SignPlayer {
    /**
     * @param {HTMLElement} el 容器
     * @param {{baseUrl?: string, onSegment?: Function, onEnd?: Function, onError?: Function}} [opts]
     */
    constructor(el, opts = {}) {
      if (!el) throw new Error('SignPlayer: 需要一个容器元素');
      this.el = el;
      this.baseUrl = (opts.baseUrl || '').replace(/\/$/, '');
      this.onSegment = opts.onSegment || null;
      this.onEnd = opts.onEnd || null;
      this.onError = opts.onError || null;
      this._stopped = false;
      this._timer = null;
      this._video = null;
      this.el.classList.add('sign-player');
      this.el.innerHTML = '';
    }

    /** 播放一串 segments，返回 Promise（播完 resolve，被 stop 则 reject('stopped')） */
    play(segments) {
      this.stop();
      this._stopped = false;
      const list = Array.isArray(segments) ? segments : [];
      this.el.innerHTML = '';

      if (!list.length) {
        this._card('这段没有可播放的手语');
        return Promise.resolve();
      }

      return new Promise((resolve, reject) => {
        let i = 0;
        const next = () => {
          if (this._stopped) return reject(new Error('stopped'));
          if (i >= list.length) {
            if (this.onEnd) this.onEnd();
            return resolve();
          }
          const seg = list[i++];
          if (this.onSegment) this.onSegment(seg, i - 1, list.length);
          this._render(seg).then(next, (e) => {
            if (this.onError) this.onError(e, seg);
            next();
          });
        };
        next();
      });
    }

    stop() {
      this._stopped = true;
      if (this._timer) { clearTimeout(this._timer); this._timer = null; }
      if (this._video) {
        try { this._video.pause(); } catch (e) { /* noop */ }
        this._video = null;
      }
    }

    // ---------------------------------------------------------------- 内部

    _render(seg) {
      if (seg && seg.mode === 'sign' && seg.media) {
        return this._playVideo(seg).catch(() => this._card(
          `${seg.text}　（视频缺失，已降级）`, 'fingerspell'
        ));
      }
      return this._playCard(seg);
    }

    _playVideo(seg) {
      return new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.src = this.baseUrl + seg.media;
        video.autoplay = true;
        video.playsInline = true;
        video.muted = true;          // 手语视频无音轨，静音避免浏览器拦截自动播放
        video.className = 'sign-player__video';
        video.setAttribute('data-text', seg.text || '');
        this.el.innerHTML = '';
        this.el.appendChild(video);
        this._video = video;

        let settled = false;
        const done = (ok) => {
          if (settled) return;
          settled = true;
          ok ? resolve() : reject(new Error('video-failed'));
        };
        video.addEventListener('error', () => done(false), { once: true });
        video.addEventListener('ended', () => done(true), { once: true });
        // 兜底：视频卡住也别把整个播放挂死
        const guard = setTimeout(() => {
          if (!settled && video.readyState < 2) done(false);
        }, 3000);
        video.addEventListener('canplay', () => clearTimeout(guard), { once: true });
        video.play().catch(() => done(false));
      });
    }

    _playCard(seg) {
      const mode = (seg && seg.mode) || 'subtitle';
      return new Promise((resolve) => {
        this._card((seg && seg.text) || '', mode);
        const dur = Math.max(900, ((seg && seg.duration) || 1.5) * 1000);
        this._timer = setTimeout(() => { this._timer = null; resolve(); }, dur);
      });
    }

    _card(text, mode) {
      const box = document.createElement('div');
      box.className = 'sign-player__card sign-player__card--' + (mode || 'subtitle');
      const p = document.createElement('p');
      p.textContent = text || '';
      box.appendChild(p);
      const hint = MODE_LABEL[mode];
      if (hint) {
        const s = document.createElement('span');
        s.className = 'sign-player__hint';
        s.textContent = hint;
        box.appendChild(s);
      }
      this.el.innerHTML = '';
      this.el.appendChild(box);
    }
  }

  global.SignPlayer = SignPlayer;
  if (typeof module !== 'undefined' && module.exports) module.exports = SignPlayer;
})(typeof window !== 'undefined' ? window : globalThis);
