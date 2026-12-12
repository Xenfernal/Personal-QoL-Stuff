// ==UserScript==
// @name         Twitch Auto Reload on Player Errors (God Mode)
// @namespace    https://github.com/Xenfernal
// @version      1.0.1
// @icon         https://static.twitchcdn.net/assets/favicon-32-e29e246c157142c94346.png
// @description  Reload Twitch stream if any player error appears. Full feature set: GUI, retry counter, audio, notifications, logs, dark mode, draggable panel, and error history tracking. Improved script made originally by SNOOKEE.
// @author       Xen
// @match        https://www.twitch.tv/*
// @grant        none
// @homepageURL  https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL  https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/TWARoPE.user.js
// @updateURL    https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/TWARoPE.user.js
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    const START = 1500, SCAN = 150, WAIT = 1200, STABLE = 120000, WINDOW = 600000;
    const MAX_ATTEMPTS = 6, MAX_PATHS = 64, MAX_NODES = 80, MAX_CHARS = 8000, MAX_SURFACES = 8;
    const ROUTE_EVENT = 'xen:twitch-route-change', ROUTE_KEY = '__xen_twitch_route_bus_v1';
    const LEGACY = 'twitchResettableErrorReloadState_v1', KEY = 'twitchResettableErrorReloadState_v2';
    // One lock for the whole map: distinct path updates must not overwrite one another.
    const LOCK = 'xen:twitch-player-reload:session-budget:v2';
    const ROOT = '[data-a-target="video-player"],[data-test-selector="video-player__video-layout"],.video-player';
    const CONTAINER = '[data-test-selector="video-player__video-container"],.video-player__container';
    const OVERLAY = '.content-overlay-gate,.video-player__overlay';
    const PLAYER = ROOT + ',' + CONTAINER;
    const ATTRS = ['class', 'data-a-target', 'data-test-selector'];
    const BLOCK_TEXT = 'script,style,template,button,[role="button"],[role="log"]';
    const UNKNOWN = Object.freeze({ kind: 'UNKNOWN' });
    const topLevel = window.top === window;
    const guard = Symbol.for('xen.twitch-player-reload.instance');
    if (window[guard]) return;
    window[guard] = true;

    let path = location.pathname, epoch = 0, active = false, suspended = false;
    let player = null, fence = null, pending = null, exhausted = null, stable = null;
    let scanTimer = null, startTimer = null, discovery = null, playerWatch = null;
    let lastMedia = null, warned = false;

    function excluded(route = location.pathname) { return topLevel && route.startsWith('/directory/following/autolurk'); }
    function cancel() { if (pending) clearTimeout(pending.timer); pending = null; }
    function breakStable() { if (stable) clearTimeout(stable.timer); stable = null; }

    function selectPlayer() {
        const matches = [...document.querySelectorAll(PLAYER)];
        const groups = matches.filter(node => !node.parentElement?.closest(PLAYER));
        if (groups.length !== 1) return null;
        const root = groups[0];
        // Nested selector aliases are one group, but two distinct containers
        // each containing media are not evidence of one active player.
        const mediaContainers = new Set([...root.querySelectorAll('video')].map(v => v.closest(CONTAINER)).filter(Boolean));
        return mediaContainers.size > 1 ? null : root;
    }

    function shown(node) {
        for (let el = node; el; el = el.parentElement) {
            if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
                style.contentVisibility === 'hidden' || style.opacity === '0') return false;
        }
        return true;
    }

    function inspect(root) {
        if (!root?.isConnected || !shown(root)) return UNKNOWN;
        const overlays = [...root.querySelectorAll(OVERLAY)].filter(el => !el.parentElement?.closest(OVERLAY) ||
            !root.contains(el.parentElement.closest(OVERLAY)));
        const surfaces = overlays.length ? overlays : [root.matches(CONTAINER) ? root : root.querySelector(CONTAINER) || root];
        if (surfaces.length > MAX_SURFACES) return UNKNOWN;
        let chars = 0, nodes = 0, found = null;
        for (const surface of surfaces) {
            if (!shown(surface)) continue;
            const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
            let joined = '';
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                if (++nodes > MAX_NODES) return UNKNOWN;
                const parent = node.parentElement;
                if (!parent || parent.closest(BLOCK_TEXT) || !shown(parent)) {
                    // An excluded run cannot complete an adjacent partial code.
                    if (joined && !joined.endsWith('\u0000')) joined += '\u0000';
                    continue;
                }
                const value = node.nodeValue || '';
                if (chars + value.length > MAX_CHARS) return UNKNOWN;
                chars += value.length;
                joined += value;
            }
            for (const match of joined.matchAll(/(?:\berror\s*#?\s*|#\s*|\(\s*)(1000|2000|3000)\b/gi)) {
                if (found && (found.code !== match[1] || found.surface !== surface)) return UNKNOWN;
                found = {kind: 'ERROR', root, surface, code: match[1]};
            }
        }
        return found || {kind: 'CLEAR', root};
    }

    function inspectOwned(root) {
        const result = inspect(root);
        if (!fence) return result;
        const proof = fence.proof;
        if (!proof || proof.root !== root || !root.contains(proof.video)) return UNKNOWN;
        if (result.kind === 'CLEAR') fence.retained = null;
        const retained = fence.retained;
        return result.kind === 'ERROR' && retained && result.code === retained.code &&
            (result.root === retained.root || result.surface === retained.surface) ? UNKNOWN : result;
    }

    function same(a, b) {
        return a?.kind === 'ERROR' && b?.kind === 'ERROR' &&
            a.root === b.root && a.surface === b.surface && a.code === b.code;
    }

    function mediaSource(video) { return video?.srcObject || video?.currentSrc || ''; }

    function detectRoute() {
        const next = location.pathname;
        if (next === path) return;
        // Before monitoring starts (or while excluded), there may be no observed player yet.
        const priorRoot = player ?? ((!active || excluded(path)) ? selectPlayer() : null);
        const prior = inspect(priorRoot);
        const previousVideo = lastMedia?.video || priorRoot?.querySelector('video');
        fence = {previousRoot: priorRoot, previousVideo, previousSrc: lastMedia?.source || mediaSource(previousVideo),
            emptied: null, proof: null, retained: prior.kind === 'ERROR' ? prior : fence?.retained ?? null};
        path = next;
        ++epoch;
        cancel();
        breakStable();
        exhausted = null;
        lastMedia = null;
        if (excluded()) stop(!active);
        else if (!discovery && active && !suspended) start();
        else queueScan();
    }

    function onMedia(event) {
        // Record ownership during startup, but queueScan still waits for activation.
        if (suspended || excluded()) return;
        detectRoute();
        const video = event.target;
        const root = selectPlayer();
        if (video?.localName !== 'video' || !root?.contains(video)) return;
        const source = mediaSource(video);
        if (!fence) {
            if (event.type !== 'emptied' && source) lastMedia = {video, source};
            return;
        }
        if (event.type === 'emptied') {
            fence.emptied = video;
            if (fence.proof?.video === video) {
                fence.proof = null;
                cancel();
                breakStable();
                queueScan();
            }
            return;
        }
        if (!source) return;
        const replacement = root !== fence.previousRoot && video !== fence.previousVideo &&
            !fence.previousRoot?.isConnected && !fence.previousVideo?.isConnected;
        const changed = source !== fence.previousSrc &&
            (video !== fence.previousVideo || fence.emptied === video);
        // A fresh lifecycle on a distinct mounted player can use the same
        // URL. A reused element needs a new object/URL and an emptied event.
        if (!replacement && !changed) return;
        fence.proof = {root, video};
        lastMedia = {video, source};
        queueScan();
    }

    function warn() {
        if (!warned) {
            warned = true;
            console.warn('[Twitch Auto Reload 1.0.1] Retry accounting unavailable; automatic reload suppressed.');
        }
    }

    function recordOK(entry, now) {
        return entry && Number.isInteger(entry.count) && entry.count >= 0 && entry.count <= MAX_ATTEMPTS &&
            Number.isFinite(entry.firstAt) && entry.firstAt >= 0 && entry.firstAt <= now;
    }

    function readBook(now) {
        const raw = sessionStorage.getItem(KEY);
        if (raw !== null) {
            const book = JSON.parse(raw);
            if (!book || book.version !== 2 || book.legacyDecided !== true || !book.paths ||
                typeof book.paths !== 'object' || Array.isArray(book.paths)) throw Error('Invalid stored budget');
            for (const [route, record] of Object.entries(book.paths)) {
                if (!route.startsWith('/') || !recordOK(record, now) || typeof record.shared !== 'boolean') throw Error('Invalid budget record');
                if (now - record.firstAt >= WINDOW) delete book.paths[route];
            }
            if (Object.keys(book.paths).length > MAX_PATHS) throw Error('Invalid budget size');
            return book;
        }
        const book = {version: 2, legacyDecided: true, paths: {}};
        const source = sessionStorage.getItem(LEGACY);
        if (source !== null) {
            const old = JSON.parse(source);
            if (!recordOK(old, now) || typeof old.path !== 'string' || !old.path.startsWith('/')) throw Error('Invalid legacy budget');
            // Legacy had no writer identity. Assume it might be shared unless
            // the current top-level document can conservatively prove exclusivity.
            if (now - old.firstAt < WINDOW) book.paths[old.path] = {count: old.count, firstAt: old.firstAt, shared: old.path !== path || !exclusive()};
        }
        return book;
    }

    function writeBook(book) {
        const value = JSON.stringify(book);
        sessionStorage.setItem(KEY, value);
        if (sessionStorage.getItem(KEY) !== value) throw Error('Retry budget did not persist');
    }

    function exclusive() { return topLevel && window.frames.length === 0; }

    function locked(fn) {
        try {
            if (typeof navigator.locks?.request !== 'function') { warn(); return; }
            Promise.resolve(navigator.locks.request(LOCK, () => {
                try { fn(); } catch { warn(); }
            })).catch(warn);
        } catch { warn(); }
    }

    function startStable(signal) {
        if (!exclusive()) {
            breakStable();
            return;
        }
        if (stable?.root === signal.root && stable.epoch === epoch) return;
        breakStable();
        const token = {root:signal.root, epoch, path, timer:null};
        stable = token;
        token.timer = setTimeout(() => {
            locked(() => {
                if (stable !== token || !active || suspended || excluded() || !exclusive() ||
                    epoch !== token.epoch || location.pathname !== token.path ||
                    selectPlayer() !== token.root || inspectOwned(token.root).kind !== 'CLEAR') {
                    if (stable === token) breakStable();
                    return;
                }
                const book = readBook(Date.now());
                if (!book.paths[path]?.shared) {
                    delete book.paths[path];
                    // Keep the legacy import receipt even after a healthy reset.
                    writeBook(book);
                }
            });
        }, STABLE);
    }

    function commit(token) {
        locked(() => {
            if (pending !== token || !active || suspended || excluded() ||
                epoch !== token.epoch || location.pathname !== token.path) return;
            let ownerActive = true;
            if (!topLevel) {
                try {
                    const host = window.frameElement;
                    if (host && (!host.isConnected || host.contentWindow !== window || host.contentDocument !== document)) ownerActive = false;
                } catch { ownerActive = false; }
            }
            const root = ownerActive ? selectPlayer() : null;
            const signal = inspectOwned(root);
            if (!same(signal, token.signal)) { cancel(); queueScan(); return; }
            const now = Date.now(), current = token.path;
            const book = readBook(now);
            const record = book.paths[current] || {count: 0, firstAt: now, shared: !exclusive()};
            if (record.count >= MAX_ATTEMPTS) { exhausted = signal; cancel(); return; }
            if (!book.paths[current] && Object.keys(book.paths).length >= MAX_PATHS) { cancel(); warn(); return; }
            book.paths[current] = {count: record.count + 1, firstAt: record.firstAt, shared: record.shared || !exclusive()};
            writeBook(book);
            cancel();
            stop();
            location.reload();
        });
    }

    function arm(signal) {
        if (same(exhausted, signal) || same(pending?.signal, signal)) return;
        cancel();
        const token = {signal, epoch, path, timer:null};
        pending = token;
        token.timer = setTimeout(() => commit(token), WAIT);
    }

    function queueScan() {
        if (!active || suspended || excluded() || scanTimer !== null) return;
        scanTimer = setTimeout(scan, SCAN);
    }

    function scan() {
        scanTimer = null;
        if (!active || suspended || excluded()) return;
        detectRoute();
        const root = selectPlayer();
        if (root !== player) {
            cancel();
            breakStable();
            playerWatch?.disconnect();
            player = root;
            if (root) {
                playerWatch = new MutationObserver(records => { invalidateRemoval(records); queueScan(); });
                playerWatch.observe(root, {subtree:true,childList:true,characterData:true,attributes:true,
                    attributeFilter:[...ATTRS,'style','hidden','aria-hidden']});
                for (let el = root.parentElement; el; el = el.parentElement) {
                    playerWatch.observe(el, {attributes:true,attributeFilter:['class','style','hidden','aria-hidden']});
                }
            }
        }
        if (!fence && root) {
            const v = root.querySelector('video');
            if (mediaSource(v)) lastMedia = {video:v,source:mediaSource(v)};
        }
        const result = inspectOwned(root);
        if (result.kind === 'CLEAR') {
            cancel();
            exhausted = null;
            startStable(result);
        } else {
            breakStable();
            if (result.kind === 'ERROR') arm(result);
            else cancel();
        }
    }

    function relevant(node) { return node.nodeType === Node.ELEMENT_NODE && (node.matches(PLAYER) || !!node.querySelector(PLAYER)); }
    function wasPlayerAttribute(record) {
        const value = record.oldValue || '';
        if (record.attributeName === 'class') return /(?:^|\s)(?:video-player|video-player__container)(?:\s|$)/.test(value);
        return record.attributeName === 'data-a-target' ? value === 'video-player'
            : value === 'video-player__video-layout' || value === 'video-player__video-container';
    }

    function invalidateRemoval(records) {
        const targets = [pending?.signal.root, pending?.signal.surface, stable?.root,
            fence?.proof?.root, fence?.proof?.video].filter(Boolean);
        if (!targets.length) return;
        for (const record of records) {
            if (record.type !== 'childList') continue;
            for (const removed of record.removedNodes) {
                const contains = target => target && (removed === target || removed.contains(target));
                if (contains(pending?.signal.root) || contains(pending?.signal.surface)) cancel();
                if (contains(stable?.root)) breakStable();
                if (contains(fence?.proof?.root) || contains(fence?.proof?.video)) {
                    fence.proof = null;
                    cancel();
                    breakStable();
                }
            }
        }
    }

    function discover(records) {
        invalidateRemoval(records);
        if (player && !player.isConnected) { queueScan(); return; }
        for (const r of records) {
            if (r.type === 'attributes' ? r.target === player || r.target.matches(PLAYER) || wasPlayerAttribute(r)
                : [...r.addedNodes,...r.removedNodes].some(relevant)) { queueScan(); return; }
        }
    }

    function stop(keepStartup = false) {
        clearTimeout(scanTimer); scanTimer = null;
        // Reaching the excluded page must not cancel initial activation for the document.
        if (!keepStartup) { clearTimeout(startTimer); startTimer = null; }
        cancel(); breakStable();
        playerWatch?.disconnect(); playerWatch = null;
        discovery?.disconnect(); discovery = null;
        player = null;
    }

    function start() {
        if (suspended || excluded() || discovery) return;
        if (!document.body) {
            if (startTimer === null) startTimer = setTimeout(() => { startTimer = null; start(); }, 250);
            return;
        }
        discovery = new MutationObserver(discover);
        discovery.observe(document.body,{childList:true,subtree:true,attributes:true,attributeOldValue:true,attributeFilter:ATTRS});
        scan();
    }

    function installSharedRouteBus() {
        const target = window;

        try {
            if (target[ROUTE_KEY]) return;
            target[ROUTE_KEY] = true;
        } catch {
            return;
        }

        let pending = false;
        const emitRouteChange = () => {
            if (pending) return;
            pending = true;

            const run = () => {
                pending = false;
                try {
                    const EventCtor = target.Event || Event;
                    target.dispatchEvent(new EventCtor(ROUTE_EVENT));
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
                    const result = original.apply(this, args);
                    emitRouteChange();
                    return result;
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
    }

    installSharedRouteBus();
    for (const method of ['pushState','replaceState']) {
        const previous = history[method];
        if (typeof previous !== 'function') continue;
        const wrapper = function (...args) {
            const result = previous.apply(this,args);
            detectRoute();
            return result;
        };
        try {
            if (previous.__xenRouteBusWrapped) Object.defineProperty(wrapper,'__xenRouteBusWrapped',{value:true});
            history[method] = wrapper;
        } catch { /* The route event and final pathname guard still apply. */ }
    }
    window.addEventListener('popstate',detectRoute,true);
    window.addEventListener(ROUTE_EVENT,detectRoute,true);
    document.addEventListener('emptied',onMedia,true);
    document.addEventListener('loadstart',onMedia,true);
    document.addEventListener('loadedmetadata',onMedia,true);
    window.addEventListener('pagehide',() => { suspended = true; ++epoch; stop(); });
    window.addEventListener('pageshow',event => {
        if (!event.persisted) return;
        suspended = false;
        if (location.pathname !== path) detectRoute();
        if (!active) scheduleStart();
        else start();
    });
    function scheduleStart() {
        if (startTimer === null) startTimer = setTimeout(() => { startTimer = null; active = true; start(); }, START);
    }
    scheduleStart();
})();
