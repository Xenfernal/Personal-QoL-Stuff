// ==UserScript==
// @name         Bookmark X Users (Discrete Follow-Mod)
// @namespace    https://github.com/Xenfernal
// @match        https://x.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @version      1.5
// @icon         https://www.google.com/s2/favicons?sz=64&domain=x.com
// @author       Xen
// @description  Bookmark X profiles with notes if wanted. Based on the userscript by minnieo on GreasyFork. This script is improved and better compatible with Tampermonkey.
// @run-at       document-end
// @homepageURL  https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL  https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/BXU.user.js
// @updateURL    https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/BXU.user.js
// @license      MIT
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  /******************************************************************
   * Configuration / constants
   ******************************************************************/
  const STORAGE_KEY = 'User_bookmarks';
  // v1.5: persistent panel sorting, custom moves and link-based actions.
  const SORT_KEY = STORAGE_KEY + '_sortMode';
  const ORDER_KEY = STORAGE_KEY + '_customOrder';
  const SORTS = new Map([
    ['original', 'Original order'], ['nameAsc', 'Name (A–Z)'], ['nameDesc', 'Name (Z–A)'],
    ['handleAsc', '@Handle (A–Z)'], ['handleDesc', '@Handle (Z–A)'],
    ['newest', 'Newest first'], ['oldest', 'Oldest first'], ['custom', 'Custom order'],
  ]);
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  /**
   * Patch 1.3 (reliability / failure-proofing):
   * - Stop anchoring to "any More button"
   * - Resolve the real Profile Header Actions Row container (the flex div that contains More + Follow/DM/etc.)
   * - Insert bookmark button as FIRST CHILD of that container (leftmost)
   * - Never inject during "sensitive profile" interstitial (container not present => no injection)
   * - Add a small, targeted observer that tracks the header/actions region so React remounts self-heal
   * - Keep burst guardrails, but correctness is now based on container invariants
   */
  const BURST = {
    initMs: 15000,
    navMs: 9000,
    pollEveryMs: 250,
  };

  const UI = {
    sidebarBtnId: 'tm-discretefollow-sidebar-btn',
    profileBtnId: 'tm-discretefollow-profile-btn',

    listModalId: 'tm-discretefollow-modal',
    listModalContentId: 'tm-discretefollow-modal-content',

    addModalId: 'tm-discretefollow-add-modal',
    addModalContentId: 'tm-discretefollow-add-modal-content',
    addNotesId: 'tm-discretefollow-add-notes',
    addOkId: 'tm-discretefollow-add-ok',
    addCancelId: 'tm-discretefollow-add-cancel',
  };

  // Inline SVG icons (static)
  const ICONS = {
    bookmark: `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <g>
          <path d="M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5zM6.5 4c-.276 0-.5.22-.5.5v14.56l6-4.29 6 4.29V4.5c0-.28-.224-.5-.5-.5h-11z" fill="currentColor"></path>
        </g>
      </svg>
    `,
    pencil: `
      <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25Z" fill="currentColor"/>
        <path d="M20.71 7.04a1 1 0 0 0 0-1.41L18.37 3.29a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83Z" fill="currentColor"/>
      </svg>
    `,
    trash: `
      <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M6 7h12l-1 14H7L6 7Z" fill="currentColor"/>
        <path d="M9 4h6l1 2H8l1-2Z" fill="currentColor"/>
      </svg>
    `,
    close: `
      <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M18 6 6 18M6 6l12 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
      </svg>
    `,
  };

  /******************************************************************
   * GM storage helpers (Tampermonkey-first; also supports GM.*)
   ******************************************************************/
  async function gmGet(key, defaultValue) {
    try {
      if (typeof GM !== 'undefined' && typeof GM.getValue === 'function') {
        return await GM.getValue(key, defaultValue);
      }
      if (typeof GM_getValue === 'function') {
        const v = GM_getValue(key, defaultValue);
        return await Promise.resolve(v);
      }
    } catch (e) {
      console.warn('[DiscreteFollow] gmGet failed:', e);
    }
    return defaultValue;
  }

  async function gmSet(key, value) {
    try {
      if (typeof GM !== 'undefined' && typeof GM.setValue === 'function') {
        await GM.setValue(key, value);
      } else if (typeof GM_setValue === 'function') {
        await GM_setValue(key, value);
      } else {
        throw new Error('Storage unavailable');
      }
      return true;
    } catch (e) {
      console.warn('[DiscreteFollow] gmSet failed:', e);
      return false;
    }
  }

  /******************************************************************
   * Helpers
   ******************************************************************/
  function isVisible(el) {
    return !!(el && (el.offsetParent || el.getClientRects().length));
  }

  function elementFromHtml(html) {
    const t = document.createElement('template');
    t.innerHTML = String(html || '').trim();
    return t.content.firstElementChild;
  }

  function isInPrimaryNav(el) {
    return !!(el && el.closest && el.closest('nav[aria-label="Primary"]'));
  }

  function isInTweetContext(el) {
    return !!(el && el.closest && (el.closest('article') || el.closest('[data-testid="tweet"]')));
  }

  function getMainRoot() {
    return document.querySelector('main') || null;
  }

  /******************************************************************
   * URL canonicalisation (prevents duplicates across params/paths)
   ******************************************************************/
  const RESERVED_FIRST_SEG = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings',
    'compose', 'logout', 'login', 'signup', 'account', 'privacy', 'tos', 'terms',
    'help', 'intent'
  ]);

  function isHandleCandidate(seg) {
    if (!seg) return false;
    const s = String(seg);
    if (!/^[a-z0-9_]{1,15}$/i.test(s)) return false;
    if (RESERVED_FIRST_SEG.has(s.toLowerCase())) return false;
    return true;
  }

  function getHandleFromPathname(pathname) {
    const segs = String(pathname || '').split('/').filter(Boolean);
    if (!segs.length) return '';
    const first = segs[0];

    if (!isHandleCandidate(first)) return '';

    // Not a profile if it is /<handle>/status/<id>
    if (segs.length >= 2 && String(segs[1]).toLowerCase() === 'status') return '';

    return String(first).toLowerCase();
  }

  function isLikelyProfilePage() {
    return !!getHandleFromPathname(location.pathname);
  }

  function canonicaliseProfileUrl(url) {
    try {
      const u = new URL(url);

      const host = u.hostname.toLowerCase();
      if (host === 'twitter.com' || host.endsWith('.twitter.com')) u.hostname = 'x.com';
      if (host.endsWith('.x.com')) u.hostname = 'x.com';

      u.search = '';
      u.hash = '';

      const handle = getHandleFromPathname(u.pathname);
      if (handle) u.pathname = `/${handle}`;
      else u.pathname = (u.pathname || '/').replace(/\/+$/, '') || '/';

      return u.toString();
    } catch {
      return String(url || '');
    }
  }

  function canonicalProfileUrlFromLocation() {
    const handle = getHandleFromPathname(location.pathname);
    if (!handle) return '';
    try {
      const u = new URL(location.href);
      u.search = '';
      u.hash = '';
      u.hostname = 'x.com';
      u.pathname = `/${handle}`;
      return u.toString();
    } catch {
      return '';
    }
  }

  /******************************************************************
   * Bookmark normalisation + de-duplication (by canonical link)
   ******************************************************************/
  function sanitiseBookmark(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const linkRaw = (typeof raw.link === 'string' ? raw.link : '').trim();
    const userName = (typeof raw.userName === 'string' ? raw.userName : '').trim();
    const notes = typeof raw.notes === 'string' ? raw.notes : '';
    const addedAt = Number.isFinite(raw.addedAt) ? raw.addedAt : undefined;

    if (!linkRaw || !userName) return null;

    const link = canonicaliseProfileUrl(linkRaw);
    if (!link) return null;

    const cleaned = { link, userName, notes };
    if (addedAt !== undefined) cleaned.addedAt = addedAt;
    return cleaned;
  }

  function dedupeByLink(bookmarks) {
    const m = new Map();
    for (const b of bookmarks) {
      if (!b || !b.link) continue;
      if (m.has(b.link)) m.delete(b.link);
      m.set(b.link, b);
    }
    return Array.from(m.values());
  }

  async function loadBookmarks() {
    const raw = await gmGet(STORAGE_KEY, '[]');

    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = []; }
    if (!Array.isArray(parsed)) parsed = [];

    const cleaned = [];
    let changed = false;

    for (const item of parsed) {
      const c = sanitiseBookmark(item);
      if (!c) { changed = true; continue; }
      cleaned.push(c);

      const itemLink = (item && typeof item.link === 'string') ? item.link : '';
      const itemUser = (item && typeof item.userName === 'string') ? item.userName : '';
      const itemNotes = (item && typeof item.notes === 'string') ? item.notes : '';

      if (canonicaliseProfileUrl(itemLink) !== c.link || itemUser.trim() !== c.userName || itemNotes !== c.notes) {
        changed = true;
      }
    }

    const deduped = dedupeByLink(cleaned);
    if (deduped.length !== cleaned.length) changed = true;

    if (changed) await gmSet(STORAGE_KEY, JSON.stringify(deduped));
    return deduped;
  }

  async function saveBookmarks(bookmarks) {
    const cleaned = Array.isArray(bookmarks)
      ? bookmarks.map(sanitiseBookmark).filter(Boolean)
      : [];
    const deduped = dedupeByLink(cleaned);
    if (!await gmSet(STORAGE_KEY, JSON.stringify(deduped))) {
      throw new Error('Could not save bookmarks');
    }
  }

  /******************************************************************
   * Styles
   ******************************************************************/
  function addStyles() {
    const css = `
      /* ===== List modal ===== */
      #${UI.listModalId} {
        position: fixed;
        inset: 0;
        display: none;
        justify-content: center;
        align-items: center;
        background: rgba(0,0,0,0.55);
        z-index: 2147483646; /* below add modal */
        font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      }
      #${UI.listModalId}[data-open="true"] { display: flex; }

      #${UI.listModalContentId} {
        width: min(720px, 92vw);
        max-height: min(70vh, 720px);
        background: #161616;
        border: 1px solid rgba(255,255,255,0.25);
        border-radius: 14px;
        box-shadow: 0 20px 80px rgba(0,0,0,0.65);
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }

      .tm-df-modal-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 14px 14px 10px 14px;
        border-bottom: 1px solid rgba(255,255,255,0.08);
      }

      .tm-df-modal-title {
        display: flex;
        align-items: center;
        gap: 10px;
        color: rgb(231, 233, 234);
        font-size: 16px;
        font-weight: 700;
        line-height: 1.2;
      }
      .tm-df-modal-title svg { display: block; }

      .tm-df-close-btn {
        appearance: none;
        border: 1px solid rgba(255,255,255,0.18);
        background: rgba(0,0,0,0.0);
        color: rgb(231, 233, 234);
        border-radius: 10px;
        padding: 6px 8px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .tm-df-close-btn:hover { border-color: rgba(255,255,255,0.35); }

      .tm-df-list {
        list-style: none;
        padding: 12px 14px 14px 14px;
        margin: 0;
        display: flex;
        flex-direction: column;
        gap: 10px;
        overflow: auto;
      }

      .tm-df-item {
        background: #212121;
        border-radius: 12px;
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .tm-df-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      .tm-df-link {
        color: rgb(231, 233, 234);
        text-decoration: none;
        font-weight: 700;
        word-break: break-word;
      }
      .tm-df-link:hover { text-decoration: underline; }

      .tm-df-notes {
        color: rgba(231, 233, 234, 0.78);
        font-size: 13px;
        white-space: pre-wrap;
        word-break: break-word;
      }

      .tm-df-actions {
        display: inline-flex;
        gap: 8px;
        flex-shrink: 0;
      }

      .tm-df-action-btn {
        appearance: none;
        border: 1px solid rgba(255,255,255,0.14);
        background: rgba(0,0,0,0.0);
        color: rgba(231, 233, 234, 0.92);
        border-radius: 10px;
        padding: 6px 8px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
      }
      .tm-df-action-btn:hover { border-color: rgba(255,255,255,0.30); }
      .tm-df-action-btn[data-variant="edit"] { color: #CF9851; }
      .tm-df-action-btn[data-variant="delete"] { color: #CF5170; }

      .tm-df-empty {
        color: rgba(231, 233, 234, 0.75);
        padding: 18px 14px;
        font-size: 13px;
        background: transparent;
      }

      #${UI.listModalId} .tm-df-modal-header {
        flex-wrap: wrap;
        gap: 8px;
      }
      .tm-df-sort {
        margin-left: auto;
        background: #212121;
        color: rgb(231,233,234);
        color-scheme: dark;
        border: 1px solid rgba(255,255,255,.18);
        border-radius: 10px;
        padding: 6px;
        font: inherit;
        font-size: 13px;
        cursor: pointer;
      }
      .tm-df-grip {
        cursor: grab;
        touch-action: none;
        user-select: none;
        color: #aaa;
        font-size: 21px;
        padding: 5px;
        margin: -5px 0 -5px -5px;
      }
      .tm-df-item[data-moving] { opacity: .55; }
      .tm-df-item[data-drop="before"] { box-shadow: 0 -3px #55b5f9; }
      .tm-df-item[data-drop="after"] { box-shadow: 0 3px #55b5f9; }
      .tm-df-action-btn:disabled { opacity: .35; cursor: default; }
      .tm-df-actions { flex-wrap: wrap; max-width: 100%; }
      .tm-df-row .tm-df-link { flex: 1; min-width: 0; }
      .tm-df-list { overscroll-behavior: contain; }
      @media (max-width: 520px) {
        .tm-df-row { flex-wrap: wrap; }
        .tm-df-actions { width: 100%; justify-content: flex-end; gap: 5px; }
        #${UI.listModalId} .tm-df-modal-title { flex: 1; }
        .tm-df-sort { order: 1; width: 100%; }
      }

      /* ===== Add modal ===== */
      #${UI.addModalId} {
        position: fixed;
        inset: 0;
        display: none;
        justify-content: center;
        align-items: center;
        background: rgba(0,0,0,0.55);
        z-index: 2147483647; /* above list modal */
        font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      }
      #${UI.addModalId}[data-open="true"] { display: flex; }

      #${UI.addModalContentId} {
        width: min(520px, 92vw);
        background: #161616;
        border: 1px solid rgba(255,255,255,0.25);
        border-radius: 14px;
        box-shadow: 0 20px 80px rgba(0,0,0,0.65);
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }

      .tm-df-add-body {
        padding: 14px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      .tm-df-add-meta {
        color: rgba(231, 233, 234, 0.88);
        font-size: 13px;
        line-height: 1.35;
        white-space: pre-wrap;
        word-break: break-word;
      }

      .tm-df-add-notes {
        width: 100%;
        min-height: 110px;
        resize: vertical;
        border-radius: 12px;
        border: 1px solid rgba(255,255,255,0.18);
        background: #0f0f0f;
        color: rgb(231, 233, 234);
        padding: 10px 12px;
        font-size: 13px;
        outline: none;
      }
      .tm-df-add-notes:focus { border-color: rgba(255,255,255,0.35); }

      .tm-df-add-footer {
        display: flex;
        justify-content: flex-end;
        gap: 10px;
        padding: 12px 14px 14px 14px;
        border-top: 1px solid rgba(255,255,255,0.08);
      }

      .tm-df-btn {
        appearance: none;
        border-radius: 999px;
        border: 1px solid rgba(255,255,255,0.18);
        background: rgba(0,0,0,0.0);
        color: rgb(231, 233, 234);
        padding: 8px 14px;
        cursor: pointer;
        font-weight: 700;
        font-size: 13px;
      }
      .tm-df-btn:hover { border-color: rgba(255,255,255,0.35); }

      .tm-df-btn-primary {
        background: rgb(239, 243, 244);
        color: rgb(15, 20, 25);
        border-color: rgba(0,0,0,0.0);
      }

      .tm-df-btn[disabled] {
        opacity: 0.7;
        cursor: not-allowed;
      }

      /* ===== Sidebar button: low-specificity defaults beneath X's styles ===== */
      :where(#${UI.sidebarBtnId}) {
        appearance: none;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        text-decoration: none;
        cursor: pointer;
      }

      :where(#${UI.sidebarBtnId} > div) {
        display: flex;
        flex-direction: row;
        align-items: center;
        border-radius: 9999px;
      }

      #${UI.sidebarBtnId} [hidden] { display: none !important; }

      #${UI.sidebarBtnId}:hover > div {
        background-color: color-mix(in srgb, currentColor 9%, transparent);
      }

      #${UI.sidebarBtnId}:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: -2px;
      }

      /* ===== Profile button: keep it clickable and resilient to X overlays ===== */
      #${UI.profileBtnId} {
        margin-right: 8px;
        flex: 0 0 auto;
        flex-shrink: 0;
        position: relative;
        z-index: 5;
        pointer-events: auto !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        line-height: 0 !important;
      }

      /* Children must NOT intercept pointer events; click should land on the button */
      #${UI.profileBtnId} * { pointer-events: none !important; }
      #${UI.profileBtnId} svg { display: block !important; }
    `;

    try {
      if (typeof GM_addStyle === 'function') {
        GM_addStyle(css);
        return;
      }
    } catch (_) {}

    const style = document.createElement('style');
    style.textContent = css;
    document.documentElement.appendChild(style);
  }

  /******************************************************************
   * List Modal UI (safe DOM rendering)
   ******************************************************************/
  // Serialize list changes so a slow storage read cannot overwrite a later render.
  let listTasks = Promise.resolve();
  function queueList(task) {
    listTasks = listTasks.then(() => task()).catch(error => {
      console.warn('[DiscreteFollow] list action failed:', error);
      alert('Could not complete the bookmark action. Please try again.');
    });
  }

  async function savePreference(key, value) {
    if (!await gmSet(key, value)) alert('Could not save the bookmark sorting preference.');
  }

  function saveOrder(items) {
    return savePreference(ORDER_KEY, JSON.stringify(items.map(b => b.link)));
  }

  async function customBookmarks(items) {
    let saved;
    try { saved = JSON.parse(await gmGet(ORDER_KEY, 'null')); }
    catch { return items; }
    if (!Array.isArray(saved)) return items;
    const remaining = new Map(items.map(b => [b.link, b]));
    const known = [];
    for (const link of saved) {
      if (remaining.has(link)) {
        known.push(remaining.get(link));
        remaining.delete(link);
      }
    }
    // Missing links may have been added by an older script.
    return known.length ? [...Array.from(remaining.values()).reverse(), ...known] : items;
  }

  async function orderedBookmarks(items, mode) {
    if (!SORTS.has(mode) || mode === 'original') return items;
    if (mode === 'custom') return customBookmarks(items);
    if (mode === 'newest' || mode === 'oldest') {
      return items.slice().sort((a, b) => {
        const hasA = Number.isFinite(a.addedAt);
        const hasB = Number.isFinite(b.addedAt);
        if (!hasA || !hasB) return Number(hasB) - Number(hasA);
        return mode === 'newest' ? b.addedAt - a.addedAt : a.addedAt - b.addedAt;
      });
    }
    const direction = mode.endsWith('Asc') ? 1 : -1;
    const keys = new Map();
    for (const b of items) {
      let key = b.userName;
      if (mode.startsWith('handle')) {
        try { key = getHandleFromPathname(new URL(b.link).pathname) || b.link; }
        catch { key = b.link; }
      }
      keys.set(b, key);
    }
    return items.slice().sort((a, b) => direction * collator.compare(keys.get(a), keys.get(b)));
  }

  async function moveBookmark(link, action, anchor) {
    if (await gmGet(SORT_KEY, 'original') !== 'custom') return renderListModal();
    const items = await customBookmarks(await loadBookmarks());
    const from = items.findIndex(b => b.link === link);
    if (from < 0) return renderListModal();
    const [item] = items.splice(from, 1);
    let to = from + (action === 'up' ? -1 : 1);
    if (anchor) {
      to = items.findIndex(b => b.link === anchor);
      if (to < 0) return renderListModal();
      if (action === 'after') to++;
    }
    if (to < 0 || to > items.length || to === from) return;
    items.splice(to, 0, item);
    await saveOrder(items);
    await renderListModal(link, action);
  }

  let drag = null;
  function cancelDrag() {
    if (!drag) return;
    const { row, target, grip, id, frame } = drag;
    drag = null;
    cancelAnimationFrame(frame);
    delete row.dataset.moving;
    if (target) delete target.dataset.drop;
    if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id);
  }

  function installDrag(list) {
    function update() {
      if (!drag) return;
      const { row, y, x } = drag;
      if (drag.target) delete drag.target.dataset.drop;
      drag.target = null;
      const box = list.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) return;
      const edge = Math.min(40, box.height / 4);
      const speed = y < box.top + edge ? -10 : y > box.bottom - edge ? 10 : 0;
      const previous = list.scrollTop;
      if (speed) list.scrollTop += speed;
      if (previous !== list.scrollTop) drag.frame = requestAnimationFrame(update);

      // Locate the first card whose midpoint is below the pointer.
      let low = 0, high = list.children.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        const rect = list.children[mid].getBoundingClientRect();
        if (y < rect.top + rect.height / 2) high = mid;
        else low = mid + 1;
      }
      const next = list.children[low] || null;
      if (next === row || next === row.nextElementSibling) return;
      drag.target = next || list.lastElementChild;
      drag.target.dataset.drop = next ? 'before' : 'after';
    }

    list.addEventListener('pointerdown', e => {
      const grip = e.target.closest('.tm-df-grip');
      if (!grip || drag || e.button !== 0 || !e.isPrimary) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      const row = grip.closest('li');
      row.dataset.moving = 'true';
      drag = { grip, row, id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    list.addEventListener('pointermove', e => {
      if (drag?.id !== e.pointerId) return;
      drag.x = e.clientX;
      drag.y = e.clientY;
      cancelAnimationFrame(drag.frame);
      drag.frame = requestAnimationFrame(update);
    });
    list.addEventListener('pointerup', e => {
      if (drag?.id !== e.pointerId) return;
      cancelAnimationFrame(drag.frame);
      drag.x = e.clientX;
      drag.y = e.clientY;
      update();
      const link = drag.row.dataset.link;
      const anchor = drag.target?.dataset.link;
      const action = drag.target?.dataset.drop;
      cancelDrag();
      if (anchor) queueList(() => moveBookmark(link, action, anchor));
    });
    for (const event of ['pointercancel', 'lostpointercapture']) {
      list.addEventListener(event, e => {
        if (drag?.id === e.pointerId) cancelDrag();
      });
    }
    window.addEventListener('blur', cancelDrag);
  }

  function ensureListModal() {
    if (document.getElementById(UI.listModalId)) return;

    const modal = document.createElement('div');
    modal.id = UI.listModalId;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'User Bookmarks');

    const content = document.createElement('div');
    content.id = UI.listModalContentId;

    const header = document.createElement('div');
    header.className = 'tm-df-modal-header';

    const title = document.createElement('div');
    title.className = 'tm-df-modal-title';

    const titleIcon = document.createElement('span');
    titleIcon.innerHTML = ICONS.bookmark;

    const titleText = document.createElement('span');
    titleText.textContent = 'User Bookmarks';

    title.appendChild(titleIcon);
    title.appendChild(titleText);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'tm-df-close-btn';
    closeBtn.type = 'button';
    closeBtn.title = 'Close';
    closeBtn.innerHTML = ICONS.close;

    const sort = document.createElement('select');
    sort.className = 'tm-df-sort';
    sort.setAttribute('aria-label', 'Sort bookmarks');
    for (const [value, label] of SORTS) sort.add(new Option(label, value));
    sort.addEventListener('change', () => {
      cancelDrag();
      const mode = sort.value;
      queueList(async () => {
        await savePreference(SORT_KEY, mode);
        await renderListModal();
      });
    });
    header.append(title, sort, closeBtn);

    const list = document.createElement('ul');
    list.className = 'tm-df-list';

    content.appendChild(header);
    content.appendChild(list);
    modal.appendChild(content);

    closeBtn.addEventListener('click', () => closeListModal());
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeListModal();
    });
    content.addEventListener('click', (e) => e.stopPropagation());

    window.addEventListener('keydown', (e) => {
      const isOpen = modal.getAttribute('data-open') === 'true';
      if (isOpen && e.key === 'Escape') {
        if (drag) cancelDrag();
        else closeListModal();
      }
    });

    installDrag(list);
    list.addEventListener('click', e => {
      const btn = e.target.closest('button[data-action]');
      if (!btn || drag) return;
      const { action } = btn.dataset;
      const { link } = btn.closest('li').dataset;
      if (action === 'edit') queueList(() => editNotes(link));
      else if (action === 'delete') queueList(() => deleteBookmark(link));
      else queueList(() => moveBookmark(link, action));
    });

    document.body.appendChild(modal);
  }

  async function renderListModal(focusLink, action) {
    ensureListModal();
    const modal = document.getElementById(UI.listModalId);
    const list = modal.querySelector('.tm-df-list');
    const sort = modal.querySelector('.tm-df-sort');
    const mode = await gmGet(SORT_KEY, 'original');
    const bookmarks = await orderedBookmarks(await loadBookmarks(), mode);
    cancelDrag();
    const scroll = sort.value === mode ? list.scrollTop : 0;
    sort.value = SORTS.has(mode) ? mode : 'original';
    list.replaceChildren();
    let focusTarget;

    if (!bookmarks.length) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'tm-df-empty';
      emptyLi.textContent = 'No bookmarks yet. Open a profile and use the bookmark button to add one.';
      list.appendChild(emptyLi);
      return;
    }

    bookmarks.forEach((b, index) => {
      const li = document.createElement('li');
      li.className = 'tm-df-item';
      li.dataset.link = b.link;

      const row = document.createElement('div');
      row.className = 'tm-df-row';

      const a = document.createElement('a');
      a.className = 'tm-df-link';
      a.href = b.link;
      a.target = '_self';
      a.rel = 'noopener';
      a.textContent = b.userName;

      const actions = document.createElement('div');
      actions.className = 'tm-df-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'tm-df-action-btn';
      editBtn.setAttribute('data-variant', 'edit');
      editBtn.setAttribute('data-action', 'edit');
      editBtn.innerHTML = `${ICONS.pencil}<span>Edit</span>`;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'tm-df-action-btn';
      delBtn.setAttribute('data-variant', 'delete');
      delBtn.setAttribute('data-action', 'delete');
      delBtn.innerHTML = `${ICONS.trash}<span>Delete</span>`;

      if (mode === 'custom' && bookmarks.length > 1) {
        const grip = document.createElement('span');
        grip.className = 'tm-df-grip';
        grip.textContent = '⠿';
        grip.title = 'Drag to reorder';
        row.appendChild(grip);
        for (const dir of ['up', 'down']) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'tm-df-action-btn';
          btn.dataset.action = dir;
          btn.textContent = dir === 'up' ? '↑' : '↓';
          btn.title = 'Move ' + b.userName + ' ' + dir;
          btn.setAttribute('aria-label', btn.title);
          btn.disabled = dir === 'up' ? index === 0 : index === bookmarks.length - 1;
          actions.appendChild(btn);
        }
      }
      actions.appendChild(editBtn);
      actions.appendChild(delBtn);

      row.appendChild(a);
      row.appendChild(actions);

      li.appendChild(row);

      const notesText = (b.notes || '').trim();
      if (notesText) {
        const notes = document.createElement('div');
        notes.className = 'tm-df-notes';
        notes.textContent = notesText;
        li.appendChild(notes);
      }

      list.appendChild(li);
      if (focusLink === b.link) {
        focusTarget = actions.querySelector('[data-action="' + action + '"]:enabled')
          || actions.querySelector('button:enabled');
      }
    });
    list.scrollTop = scroll;
    if (focusTarget && modal.dataset.open === 'true') {
      focusTarget.focus({ preventScroll: true });
      focusTarget.closest('li').scrollIntoView({ block: 'nearest' });
    }
  }

  function openListModal() {
    ensureListModal();
    const modal = document.getElementById(UI.listModalId);
    modal.setAttribute('data-open', 'true');
    queueList(renderListModal);
  }

  function closeListModal() {
    cancelDrag();
    const modal = document.getElementById(UI.listModalId);
    if (!modal) return;
    modal.setAttribute('data-open', 'false');
  }

  /******************************************************************
   * Add/Update Dialog (OK writes, Cancel does not)
   ******************************************************************/
  function ensureAddModal() {
    if (document.getElementById(UI.addModalId)) return;

    const modal = document.createElement('div');
    modal.id = UI.addModalId;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Add bookmark');

    const content = document.createElement('div');
    content.id = UI.addModalContentId;

    const header = document.createElement('div');
    header.className = 'tm-df-modal-header';

    const title = document.createElement('div');
    title.className = 'tm-df-modal-title';

    const titleIcon = document.createElement('span');
    titleIcon.innerHTML = ICONS.bookmark;

    const titleText = document.createElement('span');
    titleText.textContent = 'Add bookmark';

    title.appendChild(titleIcon);
    title.appendChild(titleText);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'tm-df-close-btn';
    closeBtn.type = 'button';
    closeBtn.title = 'Close';
    closeBtn.innerHTML = ICONS.close;

    header.appendChild(title);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'tm-df-add-body';

    const meta = document.createElement('div');
    meta.className = 'tm-df-add-meta';
    meta.dataset.tmDfAddMeta = 'true';

    const textarea = document.createElement('textarea');
    textarea.className = 'tm-df-add-notes';
    textarea.id = UI.addNotesId;
    textarea.placeholder = 'Notes (optional)…';

    body.appendChild(meta);
    body.appendChild(textarea);

    const footer = document.createElement('div');
    footer.className = 'tm-df-add-footer';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'tm-df-btn';
    cancelBtn.type = 'button';
    cancelBtn.id = UI.addCancelId;
    cancelBtn.textContent = 'Cancel';

    const okBtn = document.createElement('button');
    okBtn.className = 'tm-df-btn tm-df-btn-primary';
    okBtn.type = 'button';
    okBtn.id = UI.addOkId;
    okBtn.textContent = 'OK';

    footer.appendChild(cancelBtn);
    footer.appendChild(okBtn);

    content.appendChild(header);
    content.appendChild(body);
    content.appendChild(footer);
    modal.appendChild(content);

    const closeAll = () => closeAddModal();
    closeBtn.addEventListener('click', closeAll);
    cancelBtn.addEventListener('click', closeAll);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeAll();
    });
    content.addEventListener('click', (e) => e.stopPropagation());

    window.addEventListener('keydown', (e) => {
      const isOpen = modal.getAttribute('data-open') === 'true';
      if (isOpen && e.key === 'Escape') closeAll();
    });

    document.body.appendChild(modal);
  }

  function closeAddModal() {
    const modal = document.getElementById(UI.addModalId);
    if (!modal) return;
    modal.setAttribute('data-open', 'false');

    modal.dataset.tmDfLink = '';
    modal.dataset.tmDfUser = '';

    const notes = document.getElementById(UI.addNotesId);
    if (notes) notes.value = '';

    const okBtn = document.getElementById(UI.addOkId);
    if (okBtn) {
      okBtn.disabled = false;
      okBtn.dataset.tmDfSaving = '';
      okBtn.removeAttribute('aria-busy');
      okBtn.onclick = null;
    }
  }

  function getProfileDisplayNamePreferUi() {
    const root = document.querySelector('div[data-testid="UserName"]');
    if (!root) return '';

    const text = (root.innerText || '').trim();
    if (!text) return '';

    const firstLine = text.split('\n').map(s => s.trim()).filter(Boolean)[0];
    return firstLine || text;
  }

  function getProfileDisplayNameOrHandleFallback() {
    const uiName = getProfileDisplayNamePreferUi();
    if (uiName) return uiName;

    const handle = getHandleFromPathname(location.pathname);
    if (handle) return `@${handle}`;

    return '';
  }

  async function openAddDialog({ link, userName, existingNotes }) {
    ensureAddModal();

    const modal = document.getElementById(UI.addModalId);
    const meta = modal.querySelector('[data-tm-df-add-meta="true"]');
    const notes = document.getElementById(UI.addNotesId);
    const okBtn = document.getElementById(UI.addOkId);

    const isUpdate = typeof existingNotes === 'string';

    modal.dataset.tmDfLink = link;
    modal.dataset.tmDfUser = userName;

    const titleSpan = modal.querySelector('.tm-df-modal-title span:last-child');
    if (titleSpan) titleSpan.textContent = isUpdate ? 'Update bookmark' : 'Add bookmark';

    meta.textContent = `${userName}\n${link}`;
    notes.value = isUpdate ? existingNotes : '';

    okBtn.disabled = false;
    okBtn.dataset.tmDfSaving = '';
    okBtn.removeAttribute('aria-busy');

    okBtn.onclick = async () => {
      if (okBtn.dataset.tmDfSaving === '1') return;
      okBtn.dataset.tmDfSaving = '1';
      okBtn.disabled = true;
      okBtn.setAttribute('aria-busy', 'true');

      try {
        const currentLink = modal.dataset.tmDfLink || '';
        const currentUser = modal.dataset.tmDfUser || '';
        const noteText = notes.value ?? '';

        if (!currentLink || !currentUser) {
          closeAddModal();
          return;
        }

        const bookmarks = await loadBookmarks();
        const idx = bookmarks.findIndex(b => b && b.link === currentLink);

        if (idx !== -1) {
          bookmarks[idx].userName = currentUser;
          bookmarks[idx].notes = String(noteText);
          if (!Number.isFinite(bookmarks[idx].addedAt)) bookmarks[idx].addedAt = Date.now();
        } else {
          bookmarks.push(sanitiseBookmark({
            link: currentLink,
            userName: currentUser,
            notes: String(noteText),
            addedAt: Date.now(),
          }));
        }

        await saveBookmarks(bookmarks);
        if (idx === -1) {
          const previous = await customBookmarks(bookmarks.slice(0, -1));
          await saveOrder([bookmarks[bookmarks.length - 1], ...previous]);
        }
        closeAddModal();

        const listModal = document.getElementById(UI.listModalId);
        if (listModal && listModal.getAttribute('data-open') === 'true') {
          queueList(renderListModal);
        }
      } catch (e) {
        console.warn('[DiscreteFollow] save failed:', e);
        alert('Could not save the bookmark. Please try again.');
        okBtn.disabled = false;
        okBtn.dataset.tmDfSaving = '';
        okBtn.removeAttribute('aria-busy');
      }
    };

    modal.setAttribute('data-open', 'true');
    setTimeout(() => {
      try { notes.focus(); } catch (_) {}
    }, 0);
  }

  /******************************************************************
   * Bookmark operations used by list modal
   ******************************************************************/
  async function editNotes(link) {
    const bookmarks = await loadBookmarks();
    const index = bookmarks.findIndex(b => b.link === link);
    if (index < 0) return renderListModal();

    const currentNotes = bookmarks[index].notes || '';
    const newNotes = prompt('Edit notes:', currentNotes);
    if (newNotes === null) return;

    bookmarks[index].notes = String(newNotes);
    await saveBookmarks(bookmarks);
    await renderListModal(link, 'edit');
  }

  async function deleteBookmark(link) {
    const bookmarks = await loadBookmarks();
    const index = bookmarks.findIndex(b => b.link === link);
    if (index < 0) return renderListModal();

    const ok = confirm(`Delete bookmark for "${bookmarks[index].userName}"?`);
    if (!ok) return;

    bookmarks.splice(index, 1);
    await saveBookmarks(bookmarks);
    await saveOrder(await customBookmarks(bookmarks));
    await renderListModal();
  }

  /******************************************************************
   * Sidebar: place User Bookmarks immediately before native More
   ******************************************************************/
  const PRIMARY_NAV = 'nav[aria-label="Primary"]';
  const SIDEBAR_MORE = 'button[data-testid="AppTabBar_More_Menu"]';
  const SIDEBAR_MORE_FALLBACK = 'button[aria-label="More menu items"][aria-haspopup="menu"]';
  const SIDEBAR_LABEL = 'User Bookmarks';

  let sidebarNav = null;
  let sidebarMore = null;
  let sidebarButton = null;
  let sidebarDirty = true;
  let sidebarVisualDirty = true;

  const scheduleSidebarRepair = throttleRAF(ensureSidebarButton);
  const sidebarObserver = new MutationObserver((records) => {
    let repair = false;
    for (const { target, type } of records) {
      if (sidebarMore && sidebarMore.contains(target)) {
        sidebarVisualDirty = true;
        repair = true;
      }
      if (target === sidebarNav || target.parentElement === sidebarNav) {
        // Ignore our own visual rebuild. Direct child insertion/removal
        // is reported on the nav itself and still checked.
        if (target !== sidebarButton) {
          repair = true;
        }
      }
      if (type === 'childList' && sidebarButton?.contains(target) && !sidebarButton.querySelector('svg')) {
        sidebarVisualDirty = true;
        repair = true;
      }
    }
    if (repair) {
      sidebarDirty = true;
      scheduleSidebarRepair();
    }
  });

  function copySidebarVisualAttributes(source, target) {
    for (const name of ['class', 'style', 'dir', 'hidden']) {
      if (source.hasAttribute(name)) target.setAttribute(name, source.getAttribute(name));
      else target.removeAttribute(name);
    }
    return target;
  }

  function buildSidebarVisual(more) {
    const layout = more.firstElementChild;
    const nativeIcon = layout?.querySelector('svg');
    if (!nativeIcon) return null;

    const row = copySidebarVisualAttributes(layout, document.createElement('div'));
    const icon = copySidebarVisualAttributes(nativeIcon, elementFromHtml(ICONS.bookmark));
    // SVG presentation attributes keep the icon compact if its CSS classes
    // stop resolving. Native sizing rules can still override these values.
    icon.setAttribute('width', nativeIcon.getAttribute('width') || '24');
    icon.setAttribute('height', nativeIcon.getAttribute('height') || '24');
    icon.setAttribute('fill', 'currentColor');
    icon.querySelector('path').removeAttribute('fill');
    const iconWrapper = nativeIcon.parentElement;
    if (iconWrapper === layout) {
      row.appendChild(icon);
    } else {
      const wrapper = copySidebarVisualAttributes(iconWrapper, document.createElement('div'));
      wrapper.appendChild(icon);
      row.appendChild(wrapper);
    }

    const nativeLabel = layout.querySelector(':scope > div[dir]');
    if (nativeLabel) {
      const label = copySidebarVisualAttributes(nativeLabel, document.createElement('div'));
      const nativeText = nativeLabel.querySelector('span');
      const text = document.createElement('span');
      if (nativeText) copySidebarVisualAttributes(nativeText, text);
      text.textContent = SIDEBAR_LABEL;
      label.appendChild(text);
      row.appendChild(label);
      // X may set a theme colour on the label but only a fill on the SVG.
      if (nativeLabel.style.color) row.style.color = nativeLabel.style.color;
    }
    return row;
  }

  function ensureSidebarButton() {
    const nav = sidebarNav?.isConnected && sidebarNav.matches(PRIMARY_NAV)
      ? sidebarNav
      : document.querySelector(PRIMARY_NAV);

    if (nav !== sidebarNav) {
      sidebarObserver.disconnect();
      sidebarNav = nav;
      sidebarDirty = true;
      if (nav) {
        sidebarObserver.observe(nav, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['data-testid', 'aria-label', 'aria-haspopup', 'class', 'style', 'dir', 'hidden', 'width', 'height'],
        });
      }
    }

    if (!sidebarDirty) return;
    sidebarDirty = false;
    const more = nav?.querySelector(`:scope > ${SIDEBAR_MORE}`)
      || nav?.querySelector(`:scope > ${SIDEBAR_MORE_FALLBACK}`)
      || null;

    // Clean up stale markup and duplicates while retaining our live button.
    for (const item of document.querySelectorAll(`#${UI.sidebarBtnId}`)) {
      if (item !== sidebarButton) item.remove();
    }

    if (more !== sidebarMore) sidebarVisualDirty = true;
    sidebarMore = more;
    if (!more) {
      sidebarButton?.remove();
      return;
    }

    if (sidebarVisualDirty) {
      const visual = buildSidebarVisual(more);
      if (!visual) {
        sidebarButton?.remove();
        return;
      }
      if (!sidebarButton) {
        sidebarButton = document.createElement('button');
        sidebarButton.id = UI.sidebarBtnId;
        sidebarButton.type = 'button';
        sidebarButton.setAttribute('aria-label', SIDEBAR_LABEL);
        sidebarButton.setAttribute('aria-haspopup', 'dialog');
        sidebarButton.setAttribute('aria-controls', UI.listModalId);
        sidebarButton.addEventListener('click', openListModal);
      }
      copySidebarVisualAttributes(more, sidebarButton);
      sidebarButton.replaceChildren(visual);
      sidebarVisualDirty = false;
    }

    if (sidebarButton.parentElement !== nav || sidebarButton.nextElementSibling !== more) {
      nav.insertBefore(sidebarButton, more);
    }
  }

  function installSidebarRecovery() {
    // The nav observer cannot see removal of its own root or an ancestor.
    const recover = () => {
      if (!document.hidden && (!sidebarNav?.isConnected || !sidebarNav.matches(PRIMARY_NAV))) {
        ensureSidebarButton();
      }
    };
    window.setInterval(recover, 2000);
    document.addEventListener('visibilitychange', recover);
    window.addEventListener('pageshow', recover);
  }

  /******************************************************************
   * Profile header actions row resolution (Patch 1.3)
   ******************************************************************/
  function isMoreMenuButton(btn) {
    if (!btn) return false;
    const a = (btn.getAttribute('aria-label') || '').toLowerCase();
    const haspopup = (btn.getAttribute('aria-haspopup') || '').toLowerCase() === 'menu';
    return haspopup && a.includes('more');
  }

  function containerHasAnyActionSignals(container) {
    if (!container || !container.querySelector) return false;

    // Strong signal: Follow button wrapper used in profile headers.
    if (container.querySelector('div[data-testid="placementTracking"]')) return true;

    // Common profile header signals
    if (container.querySelector('button[data-testid="sendDMFromProfile"]')) return true;

    // Follow/unfollow testids tend to be "<userId>-follow"/"<userId>-unfollow"
    if (container.querySelector('button[data-testid$="-follow"], button[data-testid$="-unfollow"]')) return true;

    // Fallback: "Follow @handle" aria-label lives on the follow button
    const followByAria = container.querySelector('button[aria-label^="Follow @"]');
    if (followByAria) return true;

    // Own profile: "Edit profile" / "Set up profile" are common
    const btns = Array.from(container.querySelectorAll('button, a')).filter(isVisible);
    for (const b of btns) {
      const t = (b.textContent || '').trim().toLowerCase();
      if (t === 'edit profile' || t === 'set up profile' || t === 'edit' || t === 'profile') {
        return true;
      }
      const aria = (b.getAttribute && b.getAttribute('aria-label') || '').trim().toLowerCase();
      if (aria === 'edit profile' || aria === 'set up profile') {
        return true;
      }
    }

    return false;
  }

  /**
   * Resolve the *real* profile header actions row container (the div containing More + Follow/DM/etc).
   * Returns { container, moreBtn } or null.
   *
   * Key property: interstitial (sensitive profile warning) generally lacks follow/placementTracking/etc.
   * This resolver therefore naturally returns null on the interstitial, preventing early injection.
   */
  function resolveProfileActionsRow() {
    const main = getMainRoot();
    if (!main) return null;
    if (!isLikelyProfilePage()) return null;

    // Candidate "More" buttons in MAIN only, excluding tweets and left nav
    const mores = Array.from(main.querySelectorAll('button[data-testid="userActions"], button[aria-haspopup="menu"][aria-label]'))
      .filter(isVisible)
      .filter(isMoreMenuButton)
      .filter(b => !isInPrimaryNav(b))
      .filter(b => !isInTweetContext(b));

    if (!mores.length) return null;

    const userNameRoot = main.querySelector('div[data-testid="UserName"]');
    const uRect = userNameRoot ? userNameRoot.getBoundingClientRect() : null;
    const uMid = uRect ? (uRect.top + uRect.height / 2) : null;

    let best = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const moreBtn of mores) {
      const container = moreBtn.parentElement;
      if (!container || container === main) continue;
      if (!isVisible(container)) continue;
      if (isInPrimaryNav(container) || isInTweetContext(container)) continue;

      // Must contain this More button, and must look like a real profile actions row
      if (!containerHasAnyActionSignals(container)) continue;

      // Score by closeness to username block (helps when multiple profile-like mores exist)
      let score = 0;
      if (uMid !== null) {
        const r = container.getBoundingClientRect();
        const mid = r.top + r.height / 2;
        score = Math.abs(mid - uMid);
      }

      if (score < bestScore) {
        bestScore = score;
        best = { container, moreBtn };
      }
    }

    return best;
  }

  function getMoreBtnSignature(moreBtn) {
    if (!moreBtn) return '';
    const cls = moreBtn.className || '';
    const st = moreBtn.getAttribute('style') || '';
    return `${cls}|${st}`;
  }

  function syncProfileButtonInner(btn, moreBtn) {
    const inner = moreBtn.firstElementChild;
    if (!inner) {
      btn.innerHTML = ICONS.bookmark;
      return;
    }

    const clone = inner.cloneNode(true);

    const oldSvg = clone.querySelector('svg');
    const newSvg = elementFromHtml(ICONS.bookmark);

    if (newSvg) {
      if (oldSvg) {
        const cls = oldSvg.getAttribute('class');
        const st = oldSvg.getAttribute('style');
        if (cls) newSvg.setAttribute('class', cls);
        if (st) newSvg.setAttribute('style', st);
        oldSvg.replaceWith(newSvg);
      } else {
        clone.insertBefore(newSvg, clone.firstChild);
      }
    }

    // Clear any label spans
    clone.querySelectorAll('span').forEach(s => { s.textContent = ''; });

    while (btn.firstChild) btn.removeChild(btn.firstChild);
    btn.appendChild(clone);
  }

  function scrubMisplacedProfileButton() {
    const btn = document.getElementById(UI.profileBtnId);
    if (!btn) return;

    // If it somehow ends up in the left nav or outside main, remove it so we can reinsert correctly.
    const main = getMainRoot();
    if (isInPrimaryNav(btn) || (main && !main.contains(btn))) {
      try { btn.remove(); } catch (_) {}
    }
  }

  function enforceProfileButtonPlacement(container, btn) {
    if (!container || !btn) return;

    // Must be leftmost (first element child) in the actions row container
    const firstEl = container.firstElementChild;
    if (firstEl !== btn) {
      container.insertBefore(btn, firstEl);
    }
  }

  /******************************************************************
   * Targeted profile header observer (Patch 1.3)
   ******************************************************************/
  let headerMo = null;
  let headerObservedNode = null;

  function disconnectHeaderObserver() {
    if (headerMo) {
      try { headerMo.disconnect(); } catch (_) {}
      headerMo = null;
    }
    headerObservedNode = null;
  }

  function ensureHeaderObserverFor(container) {
    if (!container) return;

    const observeNode = container.parentElement || container;
    if (!observeNode) return;

    if (headerObservedNode === observeNode && headerMo) return;

    disconnectHeaderObserver();

    headerObservedNode = observeNode;
    headerMo = new MutationObserver(() => {
      // React remounts/replaces nodes: re-assert invariants
      scheduleEnsures();
    });

    try {
      headerMo.observe(observeNode, { childList: true, subtree: true });
    } catch (e) {
      console.warn('[DiscreteFollow] header observer failed:', e);
      disconnectHeaderObserver();
    }
  }

  /******************************************************************
   * Ensure Profile Button (Patch 1.3 insertion: first in actions row)
   ******************************************************************/
  function ensureProfileButton() {
    scrubMisplacedProfileButton();

    if (!isLikelyProfilePage()) {
      disconnectHeaderObserver();
      return;
    }

    const resolved = resolveProfileActionsRow();
    if (!resolved) {
      // Do NOT inject into interstitial / incomplete header states.
      // Header observer also not set here; burst logic will try again while active.
      return;
    }

    const { container, moreBtn } = resolved;
    if (!container || !moreBtn) return;

    ensureHeaderObserverFor(container);

    let btn = document.getElementById(UI.profileBtnId);

    if (!btn) {
      btn = document.createElement('button');
      btn.id = UI.profileBtnId;
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Bookmark user');
      btn.title = 'Bookmark this user';

      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();

        const link = canonicalProfileUrlFromLocation();
        const userName = getProfileDisplayNameOrHandleFallback();

        if (!link || !userName) return;

        const bookmarks = await loadBookmarks();
        const existing = bookmarks.find(b => b && b.link === link);

        await openAddDialog({
          link,
          userName,
          existingNotes: existing ? (existing.notes || '') : undefined
        });
      });
    }

    // Match the styling of the real profile header "More" button
    btn.className = moreBtn.className || '';
    const moreStyle = moreBtn.getAttribute('style');
    if (moreStyle) btn.setAttribute('style', moreStyle);
    else btn.removeAttribute('style');

    const sig = getMoreBtnSignature(moreBtn);
    const mustSyncInner = !btn.firstElementChild || btn.dataset.tmDfMoreSig !== sig;
    if (mustSyncInner) {
      syncProfileButtonInner(btn, moreBtn);
      btn.dataset.tmDfMoreSig = sig;
    }

    // Insert as FIRST from the left in the actions row container (your requirement)
    if (btn.parentElement !== container) {
      container.insertBefore(btn, container.firstElementChild);
    }
    enforceProfileButtonPlacement(container, btn);
  }

  /******************************************************************
   * SPA resilience: burst observer + poller + History hooks
   ******************************************************************/
  let historyPatched = false;

  let burstMo = null;
  let burstPoll = null;
  let burstDeadlineMs = 0;

  function disconnectBurst() {
    if (burstMo) {
      try { burstMo.disconnect(); } catch (_) {}
      burstMo = null;
    }
    if (burstPoll) {
      clearInterval(burstPoll);
      burstPoll = null;
    }
    burstDeadlineMs = 0;
  }

  function runEnsures() {
    ensureSidebarButton();
    ensureProfileButton();
  }

  const scheduleEnsures = throttleRAF(() => {
    try { runEnsures(); } catch (e) { console.warn('[DiscreteFollow] ensure cycle failed:', e); }

    // If nothing urgent remains, end burst early.
    try {
      if (!computeNeedsCheap()) disconnectBurst();
    } catch (_) {}
  });

  function computeNeedsCheap() {
    const needSidebar = !document.getElementById(UI.sidebarBtnId);

    let needProfile = false;
    if (isLikelyProfilePage()) {
      const resolved = resolveProfileActionsRow();
      const btn = document.getElementById(UI.profileBtnId);

      if (!resolved) {
        // Interstitial / not-ready profile header: not a "hard failure" by itself.
        // We keep trying during burst windows.
        needProfile = true;
      } else {
        const { container } = resolved;

        if (!btn) {
          needProfile = true;
        } else if (isInPrimaryNav(btn)) {
          needProfile = true;
        } else if (btn.parentElement !== container) {
          needProfile = true;
        } else if (container.firstElementChild !== btn) {
          needProfile = true;
        }
      }
    }

    return needSidebar || needProfile;
  }

  function startBurst(reason) {
    const now = Date.now();
    const duration = (reason === 'init') ? BURST.initMs : BURST.navMs;
    const newDeadline = now + duration;
    burstDeadlineMs = Math.max(burstDeadlineMs || 0, newDeadline);

    if (!burstMo) {
      burstMo = new MutationObserver(() => {
        scheduleEnsures();
      });

      try {
        burstMo.observe(document.documentElement, { childList: true, subtree: true });
      } catch (e) {
        console.warn('[DiscreteFollow] burst observer failed:', e);
        disconnectBurst();
        return;
      }
    }

    if (!burstPoll) {
      burstPoll = setInterval(() => {
        const t = Date.now();
        if (burstDeadlineMs && t > burstDeadlineMs) {
          disconnectBurst();
          return;
        }

        if (!computeNeedsCheap()) {
          disconnectBurst();
          return;
        }

        scheduleEnsures();
      }, BURST.pollEveryMs);
    }

    scheduleEnsures();
  }

  function installSpaGuards() {
    const onNav = () => {
      closeAddModal();

      startBurst('nav');

      setTimeout(() => scheduleEnsures(), 50);
      setTimeout(() => scheduleEnsures(), 250);
      setTimeout(() => scheduleEnsures(), 750);
    };

    patchHistory(onNav);
    window.addEventListener('popstate', onNav);

    // Clicking through interstitials (e.g., “Yes, view profile”) remounts the header.
    // Trigger a new burst on likely interstitial acceptance clicks.
    document.addEventListener('click', (e) => {
      if (!isLikelyProfilePage()) return;

      const t = e.target;
      if (!t || !t.closest) return;

      const btn = t.closest('button');
      if (!btn) return;

      const txt = (btn.textContent || '').trim().toLowerCase();
      const aria = ((btn.getAttribute && btn.getAttribute('aria-label')) || '').trim().toLowerCase();

      // Heuristic: matches the common interstitial confirmation label
      if (txt.includes('view profile') || aria.includes('view profile')) {
        startBurst('nav');
      }
    }, true);

    startBurst('init');
  }

  function patchHistory(onNav) {
    if (historyPatched) return;
    historyPatched = true;

    const wrap = (obj, key) => {
      const original = obj[key];
      if (typeof original !== 'function') return;
      obj[key] = function (...args) {
        const ret = original.apply(this, args);
        try { onNav(); } catch (_) {}
        return ret;
      };
    };
    wrap(history, 'pushState');
    wrap(history, 'replaceState');
  }

  function throttleRAF(fn) {
    let scheduled = false;
    return () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        try { fn(); } catch (e) { console.warn('[DiscreteFollow] throttled fn failed:', e); }
      });
    };
  }

  /******************************************************************
   * Init
   ******************************************************************/
  async function init() {
    addStyles();
    ensureListModal();
    ensureAddModal();

    runEnsures();
    installSidebarRecovery();
    installSpaGuards();

    setTimeout(() => scheduleEnsures(), 1500);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    init().catch(e => console.warn('[DiscreteFollow] init failed:', e));
  } else {
    window.addEventListener('DOMContentLoaded', () => {
      init().catch(e => console.warn('[DiscreteFollow] init failed:', e));
    }, { once: true });
  }
})();
