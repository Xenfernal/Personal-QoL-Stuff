// ==UserScript==
// @name         Kick Tweak
// @namespace    https://github.com/Xenfernal
// @version      0.7
// @icon         https://kick.com/favicon.ico
// @description  Tweaks for kick.com. Player controls, volume and quality retention, VOD resume, and optional Auto-Confirm Mature for adults on Kick. Native settings built for TamperMonkey (Might not be compatible with other Userscript Managers).
// @author       Xen
// @match        https://kick.com/*
// @exclude      https://kick.com/dashboard*
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @sandbox      JavaScript
// @inject-into  page
// @noframes
// @homepageURL  https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL  https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/KT.user.js
// @updateURL    https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/KT.user.js
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(() => {
  'use strict';

  // ── core: modules, settings, settings panel, toast ─────────────────────────
  // every tweak is a module (src/modules/*.js) that registers itself with defineModule().
  // the core loads each module's settings, starts the switched-on ones (each on its own, so one
  // broken module can't take the others down) and builds one settings panel for all of them.

  // a second copy (installed twice, or in two managers) would run every tweak twice
  // (a flag on the page's window: at document-start there is no <html> element yet)
  if (unsafeWindow.kicktweaksLoaded) return;
  unsafeWindow.kicktweaksLoaded = true;

  const LOG = '[kicktweaks]';

  /**
   * @typedef {object} Module
   * @property {string} id         storage key and css prefix (`kt-<id>-…`), never renamed
   * @property {string} name       switch label in the panel
   * @property {string} [hint]     one line under the switch
   * @property {boolean} [defaultOn]  defaults to true unless explicitly false
   * @property {object} defaults   the module's settings
   * @property {Array} fields      [[section, [[key, label, control, hint?]]]]; control: 'switch' | [[value, text]]
   * @property {(settings: object) => ({ refresh?: () => void } | void)} start  runs once, if switched on
   */
  /** @type {Module[]} */
  const MODULES = [];
  const defineModule = (mod) => MODULES.push(mod);

  const enabled = GM_getValue('modules', {});
  const defaultOn = (mod) => mod.defaultOn !== false;
  const isOn = (mod) => defaultOn(mod) ? enabled[mod.id] !== false : enabled[mod.id] === true;
  const store = {};
  const running = {};

  function h(tag, props, ...children) {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children.filter(Boolean));
    return el;
  }

  // kick is dark unless <html> has the `light` class; the body colour is the fallback for anything else
  function isDark() {
    const root = document.documentElement.classList;
    if (root.contains('light')) return false;
    if (root.contains('dark')) return true;
    const [r, g, b, a = 1] = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []).map(Number);
    return r === undefined || a === 0 || r + g + b < 384;
  }

  let toastTimer;
  function toast(text) {
    let el = document.querySelector('.kt-toast');
    if (!el) document.body.append((el = h('div', { className: 'kt-toast', role: 'status' })));
    el.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 2500);
  }

  // ── kick: selectors, pages, route changes, dom changes ────────────────────
  // every selector the script relies on lives here, so a kick update is fixed in one place.
  // rules: ids, data-testid, aria-label and element names only. kick's class names are tailwind
  // utilities that change with every redesign.
  const SEL = {
    player: { css: '#injected-channel-player' },
    video: { css: 'video#video-player' },
    matureButton: { css: 'button[data-testid="mature"]' },
    muteButton: { css: '#injected-channel-player button[aria-label^="Mute"], #injected-channel-player button[aria-label^="Unmute"]' },
    volumeSlider: { css: '#injected-channel-player [role="slider"][aria-label="Volume"]' },
  };
  const $ = (key, root = document) => root.querySelector(SEL[key].css);
  const $$ = (key, root = document) => [...root.querySelectorAll(SEL[key].css)];

  // first path segments that are kick pages, not channels
  const RESERVED = new Set(['browse', 'category', 'categories', 'following', 'search', 'dashboard', 'settings', 'subscriptions',
    'drops', 'events', 'kicks', 'terms-of-service', 'privacy-policy', 'community-guidelines', 'popout', 'clips', 'video', 'signup', 'login']);

  /** 'home' | 'channel' | 'vod' | 'clip' | 'other', with the channel slug where there is one */
  function page(url = location.href) {
    const parts = new URL(url, location.href).pathname.split('/').filter(Boolean);
    if (!parts.length) return { type: 'home' };
    const slug = parts[0].toLowerCase();
    if (RESERVED.has(slug)) return { type: 'other' };
    if (parts.length === 1) return { type: 'channel', slug };
    if (parts[1] === 'videos' && parts[2]) return { type: 'vod', slug, id: parts[2] };
    if (parts[1] === 'clips' && parts[2]) return { type: 'clip', slug, id: parts[2] };
    return { type: 'other', slug };
  }

  // kick is a next.js app: it changes pages with history.pushState, without a reload.
  // onRoute(fn) calls fn(page()) now and after every change of the path.
  const routeListeners = [];
  let lastPath = location.pathname;
  function onRoute(fn) {
    routeListeners.push(fn);
    try { fn(page()); } catch (err) { console.error(LOG, err); }
  }
  function routeChanged() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    const info = page();
    for (const fn of routeListeners) {
      try { fn(info); } catch (err) { console.error(LOG, err); }
    }
  }
  for (const name of ['pushState', 'replaceState']) {
    const history = unsafeWindow.history;
    const original = history[name];
    history[name] = function (...args) {
      const result = original.apply(this, args);
      routeChanged();
      return result;
    };
  }
  unsafeWindow.addEventListener('popstate', routeChanged);

  // one MutationObserver for every module: observe(fn) calls fn() at most once per frame after the dom changed
  const domListeners = [];
  let domQueued = false;
  const domObserver = new MutationObserver(() => {
    if (domQueued) return;
    domQueued = true;
    requestAnimationFrame(() => {
      domQueued = false;
      for (const fn of domListeners) {
        try { fn(); } catch (err) { console.error(LOG, err); }
      }
    });
  });
  function observe(fn) {
    domListeners.push(fn);
    if (domListeners.length === 1) domObserver.observe(document, { childList: true, subtree: true });
    fn();
  }

  function startModules() {
    for (const mod of MODULES) {
      store[mod.id] = { ...mod.defaults, ...GM_getValue(mod.id, {}) };
      try {
        if (isOn(mod)) running[mod.id] = mod.start(store[mod.id]) || {};
      } catch (err) {
        console.error(LOG, `${mod.id} failed to start`, err);
      }
    }
  }

  // ── settings panel ───────────────────────────────────────────────────────
  // Close the settings panel when another Kick Tweak settings panel opens.
  const PANEL_EVENT = 'kick-tweak:settings-open';
  let announcing = false;

  function openSettings() {
    if (document.querySelector('.kt-overlay')) return;
    announcing = true;
    document.dispatchEvent(new CustomEvent(PANEL_EVENT));
    announcing = false;

    /** inputs[module id] = { '': module switch, [key]: field } */
    const inputs = {};
    const control = (id, key, kind) => {
      const input = kind === 'switch' ? h('input', { type: 'checkbox', role: 'switch', className: 'kt-switch' })
        : h('select', {}, ...kind.map(([value, text]) => h('option', { value, textContent: text })));
      input.dataset.key = key ? `${id}.${key}` : id;
      (inputs[id] ||= {})[key] = input;
      return input;
    };
    const row = (input, label, hint, className = 'kt-row') =>
      h('label', { className }, h('span', { textContent: label }, hint && h('small', { textContent: hint })), input);
    const volumeStatus = h('div', { className: 'kt-current-volume', role: 'status' });
    const updateVolumeStatus = () => {
      const v = page().type === 'channel' && $('player')?.querySelector(SEL.video.css);
      let value = 'No live player detected';
      if (v?.isConnected && v.readyState >= 1 && v.duration === Infinity && !/\/ads\//.test(v.currentSrc)) {
        const percent = Math.round(v.volume * 100) + '%';
        value = v.muted ? 'Muted (volume set to ' + percent + ')' : percent;
      }
      const text = 'Current player volume: ' + value;
      if (volumeStatus.textContent !== text) volumeStatus.textContent = text;
    };
    const section = (mod) => h('section', { className: 'kt-module' },
      row(control(mod.id, '', 'switch'), mod.name, mod.hint, 'kt-row kt-head'),
      ...mod.fields.map(([title, rows]) => h('div', { className: 'kt-fields' },
        h('h3', { textContent: title }),
        ...rows.flatMap(([key, label, kind, hint]) => {
          const field = row(control(mod.id, key, kind), label, hint);
          return mod.id === 'player' && key === 'rememberVolume' ? [field, volumeStatus] : [field];
        }))));

    const value = (input) => (input.type === 'checkbox' ? input.checked : input.value);
    const sync = () => {
      for (const mod of MODULES) {
        const { '': on, ...fields } = inputs[mod.id];
        for (const input of Object.values(fields)) input.disabled = !on.checked;
      }
    };
    const fill = (values, modules) => {
      for (const mod of MODULES) {
        for (const [key, input] of Object.entries(inputs[mod.id])) {
          input[input.type === 'checkbox' ? 'checked' : 'value'] = key ? values(mod)[key] : modules(mod);
        }
      }
      sync();
    };
    const close = () => {
      overlay.remove();
      theme.disconnect();
      clearInterval(volumeTimer);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener(PANEL_EVENT, onOtherPanel);
    };
    const onOtherPanel = () => announcing || close();
    const save = () => {
      let reload = false;
      for (const mod of MODULES) {
        const { '': on, ...fields } = inputs[mod.id];
        const settings = store[mod.id];
        for (const [key, input] of Object.entries(fields)) settings[key] = value(input);
        GM_setValue(mod.id, { ...settings });
        if (on.checked !== isOn(mod)) reload = true;
        enabled[mod.id] = on.checked;
        if (running[mod.id]?.refresh) running[mod.id].refresh();
      }
      GM_setValue('modules', { ...enabled });
      close();
      if (reload) toast('Reload Kick to switch tweaks on or off');
    };
    const onKey = (e) => e.key === 'Escape' && (e.stopPropagation(), close());
    const button = (textContent, className, onclick) => h('button', { type: 'button', textContent, className, onclick });

    const overlay = h('div', { className: 'kt-overlay', onclick: (e) => { if (e.target === overlay) close(); } },
      h('div', { className: `kt-panel${isDark() ? ' kt-dark' : ''}`, role: 'dialog', ariaLabel: 'Kick Tweak settings' },
        h('header', {},
          h('h2', { textContent: 'Kick Tweak' }),
          h('span', { textContent: `v${GM_info.script.version}` }),
          button('×', 'kt-x', close)),
        h('main', {}, ...MODULES.map(section)),
        h('footer', {},
          button('Reset to defaults', 'kt-link', () => fill((mod) => mod.defaults, defaultOn)),
          button('Save', 'kt-primary', save),
          button('Close', 'kt-secondary', close))));
    // follow kick's theme while the panel is open: kick switches the class on <html>
    const theme = new MutationObserver(() => overlay.firstChild.classList.toggle('kt-dark', isDark()));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    theme.observe(document.body, { attributes: true, attributeFilter: ['style'] });
    overlay.addEventListener('change', sync);
    fill((mod) => store[mod.id], isOn);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener(PANEL_EVENT, onOtherPanel);
    document.body.append(overlay);
    updateVolumeStatus();
    // Read only while settings are open, including when the player is replaced.
    const volumeTimer = setInterval(updateVolumeStatus, 250);
  }

  const CORE_CSS = `
    .kt-toast { position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%); z-index: 2147483647; pointer-events: none;
      padding: 12px 16px; border-radius: 4px; background: #53fc18; color: #000; font-weight: 600;
      font: 15px/20px var(--font-sans, Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif);
      box-shadow: 0 4px 16px rgba(0, 0, 0, .4); animation: kt-in .15s ease-out; }
    @keyframes kt-in { from { opacity: 0; transform: translate(-50%, 8px); } }
    .kt-overlay { position: fixed; inset: 0; z-index: 2147483647; display: grid; place-items: center; background: rgba(0, 0, 0, .6);
      font: 15px/1.35 var(--font-sans, Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif); }
    .kt-panel { color-scheme: light; --bg: #fff; --fg: #0b0e0f; --muted: #5b6469; --line: #d5dadd; --accent: #2fa80b;
      position: relative; inset: auto; display: block; margin: 0; padding: 0; border: 0;
      box-sizing: border-box; width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 32px); overflow: auto;
      background: var(--bg); color: var(--fg); border-radius: 16px; box-shadow: 0 8px 28px rgba(0, 0, 0, .25); }
    .kt-panel.kt-dark { color-scheme: dark; --bg: #191b1f; --fg: #eff1f2; --muted: #8b9396; --line: #34383c; --accent: #53fc18; box-shadow: 0 0 0 1px #34383c, 0 8px 28px rgba(0, 0, 0, .5); }
    .kt-panel * { box-sizing: border-box; font: inherit; color: inherit; }
    .kt-panel header, .kt-panel footer { position: sticky; z-index: 1; display: flex; align-items: center; gap: 12px; padding: 14px 20px; background: var(--bg); }
    .kt-panel header { top: 0; border-bottom: 1px solid var(--line); }
    .kt-panel footer { bottom: 0; border-top: 1px solid var(--line); }
    .kt-panel h2 { margin: 0; font-size: 20px; font-weight: 800; }
    .kt-panel header span { color: var(--muted); font-size: 13px; }
    .kt-panel main { padding: 0 20px; }
    .kt-module { padding: 8px 0 12px; }
    .kt-module + .kt-module { border-top: 1px solid var(--line); }
    .kt-head > span { font-size: 17px; font-weight: 800; }
    .kt-head small { font-weight: 400; }
    .kt-panel h3 { margin: 10px 0 2px; color: var(--muted); font-size: 13px; font-weight: 700; }
    .kt-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 8px 0; cursor: pointer; }
    .kt-row:has(:disabled) { opacity: .5; cursor: default; }
    .kt-fields:not(:has(:enabled)) h3 { opacity: .5; }
    .kt-row small { display: block; color: var(--muted); font-size: 13px; }
    .kt-current-volume { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
    .kt-row select { flex: none; width: 230px; padding: 8px 10px; border: 1px solid var(--line);
      border-radius: 6px; background: var(--bg); outline: none; }
    .kt-row select:focus { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
    .kt-switch { appearance: none; flex: none; position: relative; width: 44px; height: 24px; margin: 0; border-radius: 12px;
      background: var(--line); cursor: pointer; transition: background-color .2s; }
    .kt-switch::before { content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%;
      background: #fff; transition: transform .2s; }
    .kt-switch:checked { background: var(--accent); }
    .kt-switch:checked::before { transform: translateX(20px); }
    .kt-panel button, .kt-link { border: 0; background: none; cursor: pointer; text-decoration: none; }
    .kt-link { color: var(--muted) !important; font-size: 14px; }
    .kt-link:hover { text-decoration: underline; }
    .kt-panel footer .kt-link { margin-right: auto; }
    .kt-x { margin-left: auto; font-size: 26px !important; line-height: 1 !important; padding: 0 4px; }
    .kt-primary, .kt-secondary { padding: 8px 20px; border-radius: 9999px; font-weight: 700 !important; }
    .kt-primary { background: var(--accent) !important; color: #000 !important; }
    .kt-secondary { border: 1px solid var(--line) !important; }
  `;

  // ── player: keeps kick's player where it was ───────────────────────────────
  // kick re-renders the player whenever its layout crosses the 1024px breakpoint (resizing or snapping the window,
  // opening devtools) and reloads the stream: a vod starts again from 0, a live stream drops to a low quality for a
  // moment (docs/research.md). kick keeps the quality only per tab (sessionStorage `stream_quality`).
  // kick doesn't resume vods (logged out, 2026-12-11); a link with ?t=<seconds> is its own way to start somewhere.
  // mute, theatre (t), fullscreen (f) and seeking (arrows) are kick's own and left alone.
  defineModule({
    id: 'player',
    name: 'Player',
    hint: 'Fixes for Kick\'s video player',
    defaults: { keepPosition: true, resume: true, quality: true, rememberVolume: true, scrollVolume: false, volumeStep: '5' },
    fields: [
      ['Playback', [
        ['keepPosition', 'Keep the position when the layout changes', 'switch', 'Kick restarts a VOD from the beginning when the window crosses 1024px'],
        ['resume', 'Continue VODs where you stopped', 'switch', 'Even after closing the tab. A timestamp in the link takes priority.'],
        ['quality', 'Remember the quality in new tabs', 'switch', 'Kick forgets it in every new tab'],
      ]],
      ['Controls', [
        ['rememberVolume', 'Remember Volume', 'switch', 'Restores your last volume across live channels and tabs without changing mute. Kick’s slider may still show 50%.'],
        ['scrollVolume', 'Scroll over the volume control to change the volume', 'switch', 'Over Kick\'s mute button and volume slider'],
        ['volumeStep', 'Volume step per scroll', [['1', '1%'], ['2', '2%'], ['5', '5%'], ['10', '10%']]],
      ]],
    ],
    start(settings) {
      // every setting is read when it is needed, so saving the panel applies it without a reload
      const QUALITY = 'stream_quality';
      let quality = GM_getValue('player:quality', null);
      // before kick's player starts (document-start): a new tab gets the last quality picked in any tab
      if (settings.quality && quality !== null && sessionStorage.getItem(QUALITY) === null) sessionStorage.setItem(QUALITY, quality);
      const rememberQuality = () => {
        if (!settings.quality) return;
        const current = sessionStorage.getItem(QUALITY);
        if (current === null || current === quality) return;
        quality = current;
        GM_setValue('player:quality', quality);
      };
      unsafeWindow.addEventListener('pagehide', rememberQuality);

      // where the player was before kick reloaded it; restored once the reloaded stream has its metadata
      let last = null;
      let pending = null;
      let holdPause = 0;
      let video = null;
      const hooked = new WeakSet();

      // vod positions, saved per vod id: { id: [seconds, saved at] }; the oldest go past KEEP
      const KEEP = 200;
      let vod = null; // id of the vod on this page; kept, because onRoute runs once the url already shows the next page
      let resumed = false; // this page's vod was resumed, or had nothing to resume
      let saved = 0;
      const isAd = (v) => /\/ads\//.test(v.currentSrc);
      // a late event of a <video> from the page before must not take this page's resume
      let path, generation = 0;
      // A route can change before the outgoing player leaves the DOM.
      const departed = new WeakMap();
      const current = (v) => v === video && v.isConnected && v === $('video')
        && departed.get(v) !== v.currentSrc;
      const active = (v) => current(v) && path === location.pathname;
      const savePosition = (v, now) => {
        if (!settings.resume || !resumed || !vod || pending || !current(v) || isAd(v) || v.readyState < 1) return;
        if (!now && Date.now() - saved < 5000) return;
        saved = Date.now();
        const positions = GM_getValue('player:positions', {});
        // the start and the end aren't worth resuming; a vod of a stream still running keeps growing, so its end moves
        if (v.currentTime < 30 || v.duration - v.currentTime < 60) delete positions[vod];
        else positions[vod] = [Math.floor(v.currentTime), Date.now()];
        const ids = Object.keys(positions);
        if (ids.length > KEEP) ids.sort((a, b) => positions[a][1] - positions[b][1]).slice(0, ids.length - KEEP).forEach((id) => delete positions[id]);
        GM_setValue('player:positions', positions);
      };
      const resume = (v) => {
        if (resumed || pending || !vod || !current(v)) return;
        if (!settings.resume || new URLSearchParams(location.search).has('t')) { resumed = true; return; }
        const position = GM_getValue('player:positions', {})[vod];
        if (!position) { resumed = true; return; }
        // a preroll ad plays in the same <video> first; the vod comes with the next metadata
        if (isAd(v) || !(v.duration > position[0] + 10)) return;
        resumed = true;
        if (Math.abs(v.currentTime - position[0]) > 10) v.currentTime = position[0];
      };
      const remember = (v) => {
        // only the page's current <video>: a removed one keeps playing for a moment, then the browser pauses it
        if (!active(v) || pending || v.readyState < 2 || v.currentTime < 1 || v.ended) return;
        last = { path: location.pathname, video: v, time: v.currentTime, duration: v.duration, paused: v.paused, rate: v.playbackRate };
      };
      const reloaded = () => {
        // same page, not just played to the end (then kick may start it over on purpose)
        if (!settings.keepPosition || !last || last.path !== location.pathname || last.duration - last.time < 5) return;
        pending = last;
      };
      const restore = (v) => {
        if (!pending || !active(v) || pending.path !== location.pathname) return;
        const before = pending;
        pending = null;
        if (page().type === 'vod' && Math.abs(v.currentTime - before.time) > 1) v.currentTime = before.time;
        if (v.playbackRate !== before.rate) v.playbackRate = before.rate;
        if (before.paused) {
          // kick plays the reloaded stream, sometimes more than once; a play by the user starts with a click or a key
          holdPause = Date.now() + 10000;
          v.pause();
        }
      };
      // One attempt per live player. Never learn from volumechange (also fired by ads and startup).
      const VOLUME = 'player:volume';
      let volumeDone = false, volumeTimer, drag = null;
      const resetVolume = () => {
        clearTimeout(volumeTimer);
        volumeTimer = undefined;
        volumeDone = false;
        drag = null;
      };
      const channel = (v) => settings.rememberVolume && v && active(v) && page().type === 'channel'
        && !isAd(v) && (Number.isNaN(v.duration) || v.duration === Infinity);
      const live = (v) => channel(v) && v.duration === Infinity && v.readyState >= 1;
      const scheduleVolume = (v) => {
        if (volumeDone || volumeTimer !== undefined || !live(v)) return;
        // Let startup settle, then read the shared value afresh. A slider press can unmute.
        volumeTimer = setTimeout(() => {
          volumeTimer = undefined;
          if (volumeDone || !live(v)) return;
          volumeDone = true;
          const value = GM_getValue(VOLUME, null);
          if (Number.isFinite(value) && value >= 0 && value <= 1 && v.volume !== value) v.volume = value;
        }, 400);
      };

      // Keys, drags and the wheel bridge require a change. A direct press can reselect the current level.
      const intent = (v, reselect = false) => {
        if (!channel(v)) return;
        volumeDone = true;
        const owner = generation, before = v.volume, previous = GM_getValue(VOLUME, null);
        setTimeout(() => {
          if (owner !== generation || !channel(v)) return;
          if (!reselect && v.volume === before) return;
          if (GM_getValue(VOLUME, null) === previous) GM_setValue(VOLUME, v.volume);
        });
      };
      document.addEventListener('pointerdown', (e) => {
        if (!e.isTrusted || e.button !== 0 || !channel(video)) return;
        const slider = $('volumeSlider');
        const track = slider?.parentElement?.parentElement;
        if (!track?.contains(e.target)) return;
        drag = e.pointerId;
        // Use the wheel handler's horizontal 0–100 scale only when UI, media and press agree.
        const box = track.getBoundingClientRect();
        const shown = slider.getAttribute('aria-valuenow');
        const reselect = box.width > 0 && box.height > 0 && !!shown?.trim()
          && Math.fround(Number(shown) / 100) === Math.fround(video.volume)
          && e.clientY >= box.top && e.clientY <= box.bottom
          && Math.abs(e.clientX - (box.left + box.width * video.volume)) <= 0.5;
        intent(video, reselect);
      }, true);
      document.addEventListener('pointermove', (e) => {
        if (e.isTrusted && e.pointerId === drag && (e.buttons & 1)) intent(video);
      }, true);
      for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, (e) => {
        if (e.isTrusted && e.pointerId === drag) drag = null;
      }, true);
      document.addEventListener('keydown', (e) => {
        if (e.isTrusted && /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(e.key)
          && $('volumeSlider')?.contains(e.target)) intent(video);
      }, true);

      const deferRestore = (v) => {
        if (!active(v)) return;
        const owner = generation;
        setTimeout(() => {
          if (owner !== generation || !active(v) || v.readyState < 1) return;
          restore(v);
          resume(v);
        });
      };
      const hook = (v) => {
        hooked.add(v);
        for (const type of ['loadedmetadata', 'durationchange', 'canplay', 'playing'])
          v.addEventListener(type, () => scheduleVolume(v));
        v.addEventListener('timeupdate', () => { remember(v); rememberQuality(); savePosition(v); });
        v.addEventListener('pause', () => { remember(v); savePosition(v, true); });
        v.addEventListener('seeked', () => remember(v));
        v.addEventListener('emptied', () => { if (active(v)) reloaded(); });
        // after kick's own start-up code, which plays from 0
        v.addEventListener('loadedmetadata', () => deferRestore(v));
        v.addEventListener('play', () => { if (Date.now() < holdPause && active(v)) v.pause(); });
      };
      for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, (e) => { if (e.isTrusted) holdPause = 0; }, true);
      unsafeWindow.addEventListener('pagehide', () => { if (video) savePosition(video, true); });
      onRoute(() => {
        // leaving a vod by a link: its position is saved before the next page starts
        if (video) savePosition(video, true);
        if (video && video.isConnected) departed.set(video, video.currentSrc);
        path = location.pathname;
        generation++;
        resetVolume();
        const p = page();
        vod = p.type === 'vod' ? p.id : null;
        last = null; pending = null; holdPause = 0; video = null; resumed = false; saved = 0;
      });
      observe(() => {
        const v = $('video');
        if (!v || v === video) return;
        // kick swapped the whole <video>: the old one is gone, the new one starts at 0
        if (last && last.video === video && !video?.isConnected) reloaded();
        generation++;
        resetVolume();
        video = v;
        if (!hooked.has(v)) hook(v);
        scheduleVolume(v);
        if (v.readyState >= 1) deferRestore(v);
      });

      // Preserve Kick's normal slider behavior for intentional wheel input.
      document.addEventListener('wheel', (e) => {
        if (!settings.scrollVolume || e.deltaY === 0 || !video || !active(video)) return;
        const slider = $('volumeSlider');
        const mute = $('muteButton');
        const area = mute?.parentElement;
        if (!slider || !area?.contains(slider) || !area.contains(e.target)) return;
        e.preventDefault();
        if (e.isTrusted) intent(video);
        const track = slider.parentElement.parentElement;
        const step = (Number(settings.volumeStep) || 5) * (e.deltaY < 0 ? 1 : -1);
        const volume = Math.min(100, Math.max(0, Math.round(video.volume * 100) + step));
        const box = track.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, composed: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
          clientX: box.left + box.width * volume / 100, clientY: box.top + box.height / 2, button: 0 };
        track.dispatchEvent(new PointerEvent('pointerdown', { ...at, buttons: 1 }));
        track.dispatchEvent(new PointerEvent('pointerup', { ...at, buttons: 0 }));
      }, { passive: false, capture: true });

      return { refresh() {
        if (!settings.rememberVolume) resetVolume();
      } };
    },
  });

  // Adult opt-in for the single English player notice observed on Kick.
  defineModule({
    id: 'mature',
    name: 'Auto-Confirm Mature',
    hint: 'Adults only. Allow Kick Tweak to select “I am 18+” on your behalf on the live player’s mature-content notice. Applies after reload.',
    defaultOn: false,
    defaults: {},
    fields: [],
    start() {
      if (window.top !== window || location.origin !== 'https://kick.com') return;
      const warning = 'This content is for mature viewers only. You must be 18 or older to view it.';
      const offer = 'Try 1080p resolution Watch in HD free for 60 seconds Try 1080p Not now';
      const text = (el) => el.innerText.trim().replace(/\s+/g, ' ');
      const visible = (el) => el.isConnected && !el.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]')
        && el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true });
      const usable = (el, label) => {
        if (!visible(el) || el.disabled || el.matches(':disabled') || el.form || text(el) !== label
          || el.textContent.trim() !== label || el.matches('[aria-labelledby],[aria-describedby],[formaction]')
          || (el.hasAttribute('aria-label') && el.getAttribute('aria-label') !== label)) return false;
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0 &&
          el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      };
      const target = (root) => {
        if (!visible(root) || $$('video', root).length !== 1 || $$('video').length !== 1
          || root.closest('form') || root.querySelector('input,select,textarea,iframe,form,a[href],[contenteditable]')
          || document.querySelector('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return;
        const buttons = root.querySelectorAll('button');
        const exact = warning + ' I am 18+ Cancel';
        const body = text(root);
        if (body !== exact && body !== offer + ' ' + exact) return;
        if (buttons.length !== (body === exact ? 2 : 4) || $$('matureButton', root).length !== 1) return;
        const accept = buttons[buttons.length - 2], cancel = buttons[buttons.length - 1];
        if (accept !== $('matureButton', root) || accept.parentElement !== cancel.parentElement
          || !usable(accept, 'I am 18+') || !usable(cancel, 'Cancel')) return;
        return { accept, cancel };
      };

      let timer, visit = 0, channel, onCancel;
      const outgoing = new WeakSet();
      const stop = () => {
        clearTimeout(timer);
        if (onCancel) document.removeEventListener('click', onCancel, true);
        onCancel = null;
      };
      onRoute(({ type, slug }) => {
        if (type === 'channel' && slug === channel) return;
        channel = type === 'channel' ? slug : null;
        stop();
        // A still-mounted outgoing player cannot attest for the new channel.
        if (visit) for (const root of $$('player')) outgoing.add(root);
        const token = ++visit;
        if (!channel || channel === 'embed' || !/^\/[a-z0-9_-]+\/?$/i.test(location.pathname)) return;
        const deadline = performance.now() + 10000;
        let remaining = 20;
        const currentVisit = () => token === visit && performance.now() < deadline
          && location.pathname.toLowerCase().replace(/\/$/, '') === '/' + slug;
        // Capture the native decision before the page can replace the notice.
        onCancel = (e) => {
          if (!e.isTrusted || !currentVisit()) return;
          const button = e.target.closest?.('button');
          if (!button || button.textContent.trim() !== 'Cancel') return;
          const root = button.closest(SEL.player.css);
          if (root && !outgoing.has(root) && target(root)?.cancel === button) stop();
        };
        document.addEventListener('click', onCancel, true);
        const check = () => {
          if (token !== visit) return;
          if (!currentVisit() || enabled.mature !== true || GM_getValue('modules', {})?.mature !== true) return stop();
          const roots = $$('player');
          if (!document.hidden && roots.length === 1 && !outgoing.has(roots[0])) {
            const button = target(roots[0])?.accept;
            if (button) {
              // No queued retry after a click, even if the control or player remounts.
              stop();
              button.click();
              return;
            }
          }
          if (--remaining) timer = setTimeout(check, 500);
          else stop();
        };
        timer = setTimeout(check, 250);
      });
    },
  });

  // ── start ────────────────────────────────────────────────────────────────
  GM_addStyle(CORE_CSS);
  GM_registerMenuCommand('Settings', openSettings);
  startModules();
})();
