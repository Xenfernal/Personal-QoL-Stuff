// ==UserScript==
// @name         Twitch - Skip Content Warnings
// @namespace    Xen
// @namespace    https://github.com/Xenfernal
// @version      1.5.1
// @icon         https://static.twitchcdn.net/assets/favicon-32-e29e246c157142c94346.png
// @description  Improved. Reduce repeat notices for selected ordinary Twitch content classifications without hiding player controls. Original by CommanderRoot.
// @author       Xen
// @match        https://www.twitch.tv/*
// @homepageURL  https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL  https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/TWSCW.user.js
// @updateURL    https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/TWSCW.user.js
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // Only routine classifications. Never add acknowledgements for the other labels.
    const labels = ['DebatedSocialIssuesAndPolitics', 'MatureGame', 'ProfanityVulgarity'];
    const key = 'content-classification-labels-acknowledged';
    const day = 24 * 60 * 60 * 1000;
    let timer = null;
    let warned = false;

    const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

    function getIdentity() {
        const entries = document.cookie.split(/;\s*/).filter(part => part.startsWith('twilight-user='));
        if (!entries.length) return null; // No account cookie.
        if (entries.length !== 1) return undefined; // Ambiguous: do not guess.
        try {
            const id = JSON.parse(decodeURIComponent(entries[0].slice('twilight-user='.length)))?.id;
            if (typeof id === 'number' && (!Number.isSafeInteger(id) || id < 1)) return undefined;
            if ((typeof id === 'string' || typeof id === 'number') && /^[1-9]\d{0,19}$/.test(String(id))) {
                return String(id);
            }
        } catch { /* Identity not usable yet. */ }
        return undefined;
    }

    function reconcile(identity) {
        const raw = localStorage.getItem(key);
        let state;
        try {
            state = raw === null ? {} : JSON.parse(raw);
        } catch {
            return true; // Unknown format: leave it unchanged; do not retry.
        }
        if (!isRecord(state)) return true;

        const section = identity === null ? 'loggedOut' : 'loggedIn';
        const records = Object.hasOwn(state, section) ? state[section] : {};
        if (!isRecord(records)) return true;

        if (identity === null) {
            const now = Date.now();
            const missing = labels.filter(label => {
                if (!Object.hasOwn(records, label)) return true;
                const expires = records[label];
                return Number.isFinite(expires) && expires < now + day;
            });
            if (!missing.length) return true;
            for (const label of missing) records[label] = now + 365 * day;
        } else {
            const previous = Object.hasOwn(records, identity) ? records[identity] : [];
            if (!Array.isArray(previous) || !previous.every(label => typeof label === 'string')) return true;
            const missing = labels.filter(label => !previous.includes(label));
            if (!missing.length) return true;
            records[identity] = [...previous, ...missing];
        }

        state[section] = records;
        // Best effort only: retry a visible conflict from fresh state.
        if (localStorage.getItem(key) !== raw) return false;
        localStorage.setItem(key, JSON.stringify(state));
        return true;
    }

    function stopChecking() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    }

    // Each refresh gets one short window, even if the first account looks valid.
    function checkIdentity(attempt = 0, previous = undefined, pending = true) {
        timer = null;
        let identity;
        try {
            identity = getIdentity();
            if (identity !== undefined && (pending || identity !== previous)) {
                pending = !reconcile(identity);
            }
        } catch {
            pending = true;
            if (!warned) {
                warned = true;
                console.warn('[Twitch - Skip content warnings 1.5] Local preferences could not be updated on this attempt. Twitch controls remain visible.');
            }
        }
        if (attempt < 8) {
            timer = setTimeout(() => checkIdentity(attempt + 1, identity, pending), 400);
        }
    }

    function refresh() {
        stopChecking();
        checkIdentity();
    }

    window.navigation?.addEventListener('currententrychange', refresh);
    window.addEventListener('popstate', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pagehide', stopChecking);
    window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
    refresh();
})();
