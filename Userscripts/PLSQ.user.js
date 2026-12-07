// ==UserScript==
// @name         Prefer lowest stream quality on Twitch
// @namespace    https://github.com/Xenfernal
// @version      1.7
// @icon         https://www.google.com/s2/favicons?sz=64&domain=twitch.tv
// @author       Xen
// @description  Selects the lowest available Twitch quality per stream (SPA-safe) with minimal UI spam.
// @match        https://www.twitch.tv/*
// @grant        none
// @homepageURL  https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL  https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/PLSQ.user.js
// @updateURL    https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/PLSQ.user.js
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(() => {
  'use strict';

  /* ===== Config ===== */
  const TARGET_LOWEST_GROUP = '160p30';
  const FALLBACK_TIMEOUT_MS = 4500;
  const PLAYER_SESSION_TIMEOUT_MS = 15000;
  const WAIT_POLL_MS = 125;
  const NAV_DEBOUNCE_MS = 50;
  const ROUTE_CHANGE_EVENT = 'xen:twitch-route-change';
  const ROUTE_BUS_KEY = '__xen_twitch_route_bus_v1';
  const OBSERVED_ATTRS = Object.freeze(['class', 'style', 'src', 'aria-hidden', 'aria-expanded']);

  const BROAD_OBSERVER_OPTIONS = Object.freeze({
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: OBSERVED_ATTRS,
  });

  const CHILD_LIST_OBSERVER_OPTIONS = Object.freeze({
    childList: true,
    subtree: true,
  });

  const ADS_BITRATE_BPS = 230000;
  const ADS_EXPIRE_MS = 180 * 24 * 60 * 60 * 1000;

  const STORAGE_PRIME_PATHS = new Set([
    '/directory/following/autolurk',
  ]);

  const LS_KEYS = {
    videoQuality: 'video-quality',
    sourceTs: 's-qs-ts',
    adsBitrate: 'ads_bitrate_bps',
  };

  const SEL = {
    settingsBtn: 'button[data-a-target="player-settings-button"]',
    menuRoot: '[data-a-target="player-settings-menu"]',
    qualityMenuItem: 'button[data-a-target="player-settings-menu-item-quality"]',
    qualityOption: '[data-a-target="player-settings-submenu-quality-option"]',
  };

  const RESERVED_TOPLEVEL = new Set([
    '', 'directory', 'downloads', 'jobs', 'p', 'settings', 'wallet', 'subscriptions',
    'inventory', 'drops', 'turbo', 'prime', 'friends', 'search', 'videos', 'clips',
    'messages', 'store', 'team', 'u', 'embed', 'moderator',
  ]);

  const CHANNEL_NAME_RE = /^[a-z0-9_]{3,25}$/i;

  /* ===== State ===== */
  const state = {
    currentChannel: null,
    lastChannel: null,
    currentHref: location.href,
    navTimer: null,
    navToken: 0,
    appliedNavToken: -1,
    manualOverrideChannel: null,
    scriptClickInProgress: false,
  };

  /* ===== Utilities ===== */
  function normalisedPathname() {
    const p = location.pathname || '/';
    return p.length > 1 ? p.replace(/\/+$/, '') : p;
  }

  function shouldPrimeStorageHere() {
    return STORAGE_PRIME_PATHS.has(normalisedPathname());
  }

  function safeParseJson(raw) {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  // Twitch attaches playback through srcObject (MediaSourceHandle), leaving src/currentSrc empty.
  function getMediaIdentity(video) {
    return video?.srcObject || video?.currentSrc || video?.src || null;
  }

  function snapshotMediaIdentities() {
    const ids = new Set();
    for (const video of document.querySelectorAll('video')) {
      const id = getMediaIdentity(video);
      if (id) ids.add(id);
    }
    return ids;
  }

  function isLiveChannelPath(pathname) {
    const parts = (pathname || '').split('/').filter(Boolean);
    if (parts.length !== 1) return false;

    const seg = parts[0].toLowerCase();
    if (!CHANNEL_NAME_RE.test(seg)) return false;
    if (RESERVED_TOPLEVEL.has(seg)) return false;

    return true;
  }

  function getChannelFromLocation() {
    if (!isLiveChannelPath(location.pathname)) return null;
    const seg = location.pathname.split('/').filter(Boolean)[0];
    return seg || null;
  }

  function isManualOverrideActiveFor(channel) {
    return !!channel && state.manualOverrideChannel === channel;
  }

  function markApplied(navToken) {
    if (state.navToken === navToken) {
      state.appliedNavToken = navToken;
    }
  }

  function stillValid(navToken) {
    return (
      state.navToken === navToken &&
      state.appliedNavToken !== navToken &&
      !isManualOverrideActiveFor(state.currentChannel)
    );
  }

  function clearScheduledFallback() {
    if (state.navTimer) {
      clearTimeout(state.navTimer);
      state.navTimer = null;
    }
  }

  function scheduleIdle(fn) {
    clearScheduledFallback();
    state.navTimer = setTimeout(() => {
      state.navTimer = null;
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(fn, { timeout: 200 });
      } else {
        fn();
      }
    }, NAV_DEBOUNCE_MS);
  }

  function installSharedRouteBus() {
    const target = window;

    try {
      if (target[ROUTE_BUS_KEY]) return target;
      target[ROUTE_BUS_KEY] = true;
    } catch {
      return target;
    }

    let pending = false;
    const emitRouteChange = () => {
      if (pending) return;
      pending = true;

      const run = () => {
        pending = false;
        try {
          const EventCtor = target.Event || Event;
          target.dispatchEvent(new EventCtor(ROUTE_CHANGE_EVENT));
        } catch {
          // best-effort
        }
      };

      if (typeof queueMicrotask === 'function') {
        queueMicrotask(run);
      } else {
        setTimeout(run, 0);
      }
    };

    const routeHistory = target.history;
    for (const method of ['pushState', 'replaceState']) {
      const original = routeHistory?.[method];
      if (typeof original !== 'function' || original.__xenRouteBusWrapped) continue;

      try {
        const wrapped = function (...args) {
          const ret = original.apply(this, args);
          emitRouteChange();
          return ret;
        };

        try {
          Object.defineProperty(wrapped, '__xenRouteBusWrapped', { value: true });
        } catch {
          wrapped.__xenRouteBusWrapped = true;
        }

        routeHistory[method] = wrapped;
      } catch {
        // Keep popstate coverage if history methods cannot be wrapped.
      }
    }

    try {
      target.addEventListener('popstate', emitRouteChange, true);
    } catch {
      // best-effort
    }

    return target;
  }

  function setLocalStorageAdBitrate() {
    try {
      const current = safeParseJson(localStorage.getItem(LS_KEYS.adsBitrate));
      if (
        current &&
        current.value === ADS_BITRATE_BPS &&
        Number(current.__expireTimeEpoch) > Date.now() + 60_000
      ) {
        return;
      }

      const payload = {
        value: ADS_BITRATE_BPS,
        __expireTimeEpoch: Date.now() + ADS_EXPIRE_MS,
      };
      localStorage.setItem(LS_KEYS.adsBitrate, JSON.stringify(payload));
    } catch {
      // best-effort
    }
  }

  function setLocalStorageQuality(group) {
    try {
      const current = safeParseJson(localStorage.getItem(LS_KEYS.videoQuality));
      if (current && current.default === group) return;

      localStorage.setItem(LS_KEYS.sourceTs, String(Date.now()));
      localStorage.setItem(LS_KEYS.videoQuality, JSON.stringify({ default: group }));
    } catch {
      // best-effort
    }
  }

  function getIntersectionArea(rect) {
    const docEl = document.documentElement;
    const viewportWidth = window.innerWidth || docEl?.clientWidth || 0;
    const viewportHeight = window.innerHeight || docEl?.clientHeight || 0;

    const width = Math.max(0, Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0));
    const height = Math.max(0, Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0));
    return width * height;
  }

  function scoreElementVisibility(el) {
    if (!el || !el.isConnected) return -1;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return -1;

    const visibleArea = getIntersectionArea(rect);
    const totalArea = rect.width * rect.height;
    return visibleArea * 10 + totalArea;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected || el.hidden || el.getAttribute('aria-hidden') === 'true') {
      return false;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }

    return getIntersectionArea(rect) > 0;
  }

  function findVisibleMenuRoot(root) {
    if (!root?.isConnected) return null;

    for (const menu of root.querySelectorAll(SEL.menuRoot)) {
      if (isElementVisible(menu)) return menu;
    }

    return null;
  }

  function nextFrame() {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => resolve());
      } else {
        setTimeout(resolve, 0);
      }
    });
  }

  function scoreVideo(video) {
    let score = scoreElementVisibility(video);
    if (score < 0) return score;

    if (video.readyState >= 2) score += 250000;
    if (!video.paused && !video.ended) score += 250000;

    return score;
  }

  function findRootFromVideo(video) {
    let node = video?.parentElement || null;

    while (node && node !== document.body) {
      const settingsBtn = node.querySelector(SEL.settingsBtn);
      if (settingsBtn) {
        return { root: node, settingsBtn };
      }
      node = node.parentElement;
    }

    return null;
  }

  function findBestPlayerContext(knownMedia) {
    let bestContext = null;

    for (const video of document.querySelectorAll('video')) {
      // Only media attached since this navigation counts as a new player session.
      const mediaId = getMediaIdentity(video);
      if (!mediaId || knownMedia.has(mediaId) || video.readyState < 1) continue;

      const match = findRootFromVideo(video);
      if (!match) continue;

      const score = scoreVideo(video) + Math.max(0, scoreElementVisibility(match.settingsBtn));
      if (!bestContext || score > bestContext.score) {
        bestContext = {
          root: match.root,
          settingsBtn: match.settingsBtn,
          score,
        };
      }
    }

    return bestContext;
  }

  function waitForCondition(
    getter,
    timeoutMs,
    navToken,
    observerTarget = document.documentElement,
    observerOptions = BROAD_OBSERVER_OPTIONS,
  ) {
    return new Promise((resolve) => {
      let done = false;
      let pendingObserverCheck = false;
      let observer = null;
      let poll = null;
      let timeout = null;

      const finish = (value) => {
        if (done) return;
        done = true;

        if (observer) observer.disconnect();
        if (poll) clearInterval(poll);
        if (timeout) clearTimeout(timeout);

        resolve(value || null);
      };

      const check = () => {
        if (done) return;

        if (navToken != null && state.navToken !== navToken) {
          finish(null);
          return;
        }

        if (observerTarget && !observerTarget.isConnected) {
          finish(null);
          return;
        }

        const value = getter();
        if (value) finish(value);
      };

      const scheduleObserverCheck = () => {
        if (pendingObserverCheck || done) return;
        pendingObserverCheck = true;

        const run = () => {
          pendingObserverCheck = false;
          check();
        };

        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(run);
        } else {
          queueMicrotask(run);
        }
      };

      if (observerTarget?.isConnected) {
        observer = new MutationObserver(scheduleObserverCheck);
        observer.observe(observerTarget, observerOptions);
      }

      poll = setInterval(check, WAIT_POLL_MS);
      timeout = setTimeout(() => finish(null), timeoutMs);

      check();
    });
  }

  function waitForActivePlayerContext(timeoutMs, navToken, knownMedia) {
    // Polling only: readiness is media state, not DOM structure, so no document-wide observer.
    return waitForCondition(() => findBestPlayerContext(knownMedia), timeoutMs, navToken, null);
  }

  function clickElement(el) {
    if (!el) return false;

    const EventCtor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    state.scriptClickInProgress = true;

    try {
      el.dispatchEvent(new EventCtor('pointerdown', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new EventCtor('pointerup', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    } finally {
      queueMicrotask(() => {
        state.scriptClickInProgress = false;
      });
    }
  }

  function pressEscape() {
    const eventOptions = {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    };

    document.dispatchEvent(new KeyboardEvent('keydown', eventOptions));
    document.dispatchEvent(new KeyboardEvent('keyup', eventOptions));
  }

  // The settings menu is portalled outside the player root, so menu lookups are document-wide.
  async function closeMenuOpenedByScript(root, settingsBtn) {
    if (!findVisibleMenuRoot(document)) return;

    const closeBtn = settingsBtn?.isConnected ? settingsBtn : root?.querySelector(SEL.settingsBtn);
    if (closeBtn) {
      clickElement(closeBtn);
      await nextFrame();
    }

    if (findVisibleMenuRoot(document)) {
      pressEscape();
    }
  }

  function getElementText(el) {
    const text = [
      el?.getAttribute?.('aria-label') || '',
      el?.textContent || '',
    ].join(' ').replace(/\s+/g, ' ').trim();

    return text;
  }

  function parseQualityOptionText(text) {
    const t = (text || '').trim();
    if (!t) return null;

    const normalized = t.replace(/\s+/g, ' ');
    // Checked first so an Auto label carrying its current resolution is never ranked as explicit.
    if (/^auto\b/i.test(normalized)) return { type: 'auto', group: 'auto' };

    const qualityMatch = /(\d+)\s*p(?:\s*(\d+))?/i.exec(normalized);
    if (qualityMatch) {
      const height = Number(qualityMatch[1]);
      const fps = qualityMatch[2] ? Number(qualityMatch[2]) : 30;

      if (Number.isFinite(height) && height > 0 && Number.isFinite(fps) && fps > 0) {
        return { type: 'video', height, fps, group: `${height}p${fps}` };
      }
    }

    if (/audio\s*only/i.test(normalized)) return { type: 'audio' };
    if (/source/i.test(normalized)) return { type: 'source', group: 'chunked' };

    return null;
  }

  function chooseLowestOption(optionButtons) {
    let bestVideo = null;
    let sourceOption = null;

    for (const btn of optionButtons) {
      const info = parseQualityOptionText(getElementText(btn));
      if (!info || info.type === 'audio') continue;

      if (info.type === 'source') {
        if (!sourceOption) sourceOption = { btn, info };
        continue;
      }

      if (info.type !== 'video') continue;

      if (
        !bestVideo ||
        info.height < bestVideo.info.height ||
        (info.height === bestVideo.info.height && info.fps < bestVideo.info.fps)
      ) {
        bestVideo = { btn, info };
      }
    }

    return bestVideo || sourceOption;
  }

  function isQualityOptionSelected(btn) {
    if (!btn) return false;

    if (btn.getAttribute('aria-checked') === 'true') return true;
    if (btn.getAttribute('aria-pressed') === 'true') return true;
    if (btn.getAttribute('data-checked') === 'true') return true;

    if (btn.querySelector('input:checked,[aria-checked="true"],[data-checked="true"]')) return true;

    const className = typeof btn.className === 'string' ? btn.className : '';
    return /\bselected\b/i.test(className);
  }

  async function uiFallbackSelectLowest(navToken, knownMedia) {
    if (!stillValid(navToken)) return;

    let openedByScript = false;
    let root = null;
    let settingsBtn = null;

    try {
      const initialContext = await waitForActivePlayerContext(PLAYER_SESSION_TIMEOUT_MS, navToken, knownMedia);
      if (!stillValid(navToken) || !initialContext) return;

      root = initialContext.root;
      settingsBtn = initialContext.settingsBtn;

      if (!settingsBtn?.isConnected) return;

      // A settings menu that is already open belongs to the user: leave it, and this session, alone.
      if (findVisibleMenuRoot(document)) return;
      if (!clickElement(settingsBtn)) return;
      openedByScript = true;

      const menuObserverTarget = document.body || document.documentElement;

      const qualityMenuItem = await waitForCondition(() => {
        return findVisibleMenuRoot(document)?.querySelector(SEL.qualityMenuItem) || null;
      }, FALLBACK_TIMEOUT_MS, navToken, menuObserverTarget, CHILD_LIST_OBSERVER_OPTIONS);

      if (!stillValid(navToken) || !qualityMenuItem) return;
      if (!clickElement(qualityMenuItem)) return;

      // Wait for an explicit option: a list holding only Auto is still loading or has nothing to select.
      const chosen = await waitForCondition(() => {
        const menu = findVisibleMenuRoot(document);
        return menu ? chooseLowestOption(menu.querySelectorAll(SEL.qualityOption)) : null;
      }, FALLBACK_TIMEOUT_MS, navToken, menuObserverTarget, CHILD_LIST_OBSERVER_OPTIONS);

      if (!stillValid(navToken) || !chosen) return;

      // Twitch persists the clicked quality itself.
      if (!isQualityOptionSelected(chosen.btn) && !clickElement(chosen.btn)) return;

      markApplied(navToken);
    } finally {
      if (openedByScript) {
        await closeMenuOpenedByScript(root, settingsBtn);
      }
    }
  }

  function prepareCurrentPage(channel, primeQuality) {
    clearScheduledFallback();

    const primeHere = shouldPrimeStorageHere();
    state.currentChannel = channel;

    if (!channel && !primeHere) {
      return false;
    }

    setLocalStorageAdBitrate();
    // Priming only affects the next stream Twitch loads; skipping it when returning to the
    // channel already playing keeps the quality the user last chose for that stream.
    if (primeQuality) {
      setLocalStorageQuality(TARGET_LOWEST_GROUP);
    }

    return !!channel;
  }

  function scheduleUiFallbackForCurrentNav(knownMedia) {
    const navToken = state.navToken;
    if (!stillValid(navToken)) return;

    scheduleIdle(() => {
      if (!stillValid(navToken)) return;
      uiFallbackSelectLowest(navToken, knownMedia);
    });
  }

  function onNavigationMaybe() {
    if (state.currentHref === location.href) return;

    const nextChannel = getChannelFromLocation();
    // Media already playing (including the mini-player) is not a new session for this navigation.
    const knownMedia = snapshotMediaIdentities();
    const primeQuality = !nextChannel || nextChannel !== state.lastChannel;

    state.currentHref = location.href;
    state.navToken += 1;

    // Passing through non-channel pages keeps the manual choice for the channel left behind.
    if (nextChannel && nextChannel !== state.manualOverrideChannel) {
      state.manualOverrideChannel = null;
    }
    if (nextChannel) {
      state.lastChannel = nextChannel;
    }

    const shouldFallback = prepareCurrentPage(nextChannel, primeQuality);
    if (shouldFallback) {
      scheduleUiFallbackForCurrentNav(knownMedia);
    }
  }

  function hookHistory() {
    installSharedRouteBus().addEventListener(ROUTE_CHANGE_EVENT, onNavigationMaybe, true);
  }

  function hookManualOverride() {
    document.addEventListener('click', (e) => {
      if (state.scriptClickInProgress) return;

      const el = e.target instanceof Element ? e.target : null;
      const opt = el?.closest?.(SEL.qualityOption);
      if (!opt) return;

      state.manualOverrideChannel = state.currentChannel;
      markApplied(state.navToken);
      clearScheduledFallback();
    }, true);
  }

  function init() {
    hookHistory();
    hookManualOverride();

    const initialChannel = getChannelFromLocation();
    state.navToken += 1;
    state.lastChannel = initialChannel;

    // A page load always creates a new player, so any media found counts as its session.
    const shouldFallback = prepareCurrentPage(initialChannel, true);
    if (shouldFallback) {
      scheduleUiFallbackForCurrentNav(new Set());
    }
  }

  init();
})();
