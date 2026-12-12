// ==UserScript==
// @name         Kick Auto-Claim
// @namespace    https://github.com/Xenfernal
// @version      1.3
// @icon         https://kick.com/favicon.ico
// @description  Claim Daily, Weekly, Event and Drops hands-free.
// @author       Xen
// @match        https://kick.com/*
// @grant        none
// @noframes
// @homepageURL  https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL  https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/KAC.user.js
// @updateURL    https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/KAC.user.js
// @run-at       document-end
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    // =================================================================
    // Internal endpoints documented by the upstream script; not a verified public API contract.
    //
    // DAILY, WEEKLY AND EVENT REWARDS:
    //   GET  https://web.kick.com/api/v1/gamification/challenges
    //        → { data:[ {recurrence, status, condition, window, ...} ], message }
    //        status: "in_progress" | "claimable" | "claimed"
    //        Recurring events can appear in this list; flags alone do not identify a claim target.
    //   POST https://web.kick.com/api/v1/gamification/challenges/{id}/claim
    //
    // DROPS:
    //   GET  https://web.kick.com/api/v1/drops/progress
    //        → { data:[ {id, name, status, progress_units, rewards:[{id, name, claimed, required_units}]} ], message }
    //        campaign status: "active"/"in_progress" ... | "expired"
    //   POST https://web.kick.com/api/v1/drops/claim  body {reward_id, campaign_id}
    //
    // =================================================================
    const API = 'https://web.kick.com/api/v1';
    const EP_CHALLENGES  = API + '/gamification/challenges';
    const EP_CH_CLAIM    = (id) => `${API}/gamification/challenges/${encodeURIComponent(id)}/claim`;
    const EP_DROPS       = API + '/drops/progress';
    const EP_DROPS_CLAIM = API + '/drops/claim';

    const LOG = '[Kick Reward+]';
    const log = (...a) => console.log(LOG, ...a);
    const TAB_ID = Math.random().toString(36).slice(2);
    const REQUEST_TIMEOUT_MS = 20_000;
    const SERVICE_ERROR_BACKOFF_MS = 30 * 60_000;
    let currentSessionToken = null;
    let currentSessionKey = null;

    // -----------------------------------------------------------------
    // Shared session and HTTP transport
    // -----------------------------------------------------------------
    function sessionToken() {
        const m = document.cookie.match(/(?:^|;\s*)session_token=([^;]+)/);
        try { return m ? decodeURIComponent(m[1]) : null; }
        catch (e) { return null; }
    }
    async function prepareSession() {
        const token = sessionToken();
        if (!token) { currentSessionToken = null; currentSessionKey = null; return null; }
        if (token !== currentSessionToken) {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
            if (sessionToken() !== token) return null;
            currentSessionKey = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            currentSessionToken = token;
        }
        return token;
    }
    function apiHeaders(extra, tok) {
        const h = Object.assign({ 'Accept': 'application/json', 'x-app-platform': 'web' }, extra || {});
        if (tok) h['Authorization'] = 'Bearer ' + tok;
        return h;
    }
    function retryAfterMs(response) {
        const value = response.headers && response.headers.get('Retry-After');
        if (!value) return null;
        const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        return Number.isFinite(ms) ? Math.max(1000, ms) : null;
    }

    async function apiRequest(url, method, body) {
        const token = sessionToken();
        if (!token || token !== currentSessionToken) throw new Error('No current Kick session');
        if (serviceDelay()) throw new Error('Kick API temporarily paused');
        const sessionKey = currentSessionKey;
        const controller = new AbortController();
        let timeout;
        try {
            return await Promise.race([
                (async () => {
                    const r = await fetch(url, {
                        method, credentials: 'include', signal: controller.signal,
                        headers: apiHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {}, token),
                        ...(method === 'POST' ? { body: body ? JSON.stringify(body) : null } : {}),
                    });
                    if (sessionToken() !== token) throw new Error('The Kick session changed during the request');
                    if (!r.ok) {
                        const retry = retryAfterMs(r);
                        if (retry !== null || [401, 403, 429].includes(r.status) || r.status >= 500) {
                            rememberServicePause(sessionKey, retry ?? SERVICE_ERROR_BACKOFF_MS);
                            throw new Error('Kick API paused after HTTP ' + r.status);
                        }
                    }
                    let data = null;
                    try { data = await r.json(); }
                    catch (e) { if (r.ok && method === 'GET') throw new Error('Invalid JSON response'); }
                    if (sessionToken() !== token) throw new Error('The Kick session changed during the request');
                    return { ok: r.ok, status: r.status, json: async () => data };
                })(),
                new Promise((_, reject) => {
                    timeout = setTimeout(() => {
                        controller.abort();
                        reject(new Error('The API did not respond within 20 seconds'));
                    }, REQUEST_TIMEOUT_MS);
                }),
            ]);
        } finally { clearTimeout(timeout); }
    }
    const apiGet = (url) => apiRequest(url, 'GET');
    const apiPost = (url, body) => apiRequest(url, 'POST', body);

    // -----------------------------------------------------------------
    // Shared persisted state and service pauses
    // -----------------------------------------------------------------
    const readState = (key) => {
        try {
            const s = JSON.parse(localStorage.getItem(key));
            return s && !Array.isArray(s) && currentSessionKey && sessionToken() === currentSessionToken && s.sessionKey === currentSessionKey ? s : {};
        }
        catch (e) { return {}; }
    };
    const writeState = (key, patch) => {
        const next = Object.assign({}, readState(key), patch, { sessionKey: currentSessionKey });
        try { localStorage.setItem(key, JSON.stringify(next)); }
        catch (e) { log('Unable to save state to localStorage.'); }
    };
    const inBackoff  = (key) => { const s = readState(key); return typeof s.backoffUntil === 'number' && Date.now() < s.backoffUntil; };
    const setBackoff = (key, ms) => writeState(key, { backoffUntil: Date.now() + ms });
    const SERVICE_PAUSE = 'psKickServicePause';
    const PAUSE_PREFIX = SERVICE_PAUSE + ':';
    const memoryPauses = new Map();

    function serviceDelay() {
        if (!currentSessionKey || sessionToken() !== currentSessionToken) return 0;
        const now = Date.now();
        let until = memoryPauses.get(currentSessionKey) || 0;
        try {
            // Keep an outstanding beta.1 pause when upgrading the offline candidate.
            const raw = localStorage.getItem(SERVICE_PAUSE);
            let legacy;
            try { legacy = JSON.parse(raw); } catch (e) { legacy = null; }
            if (legacy?.sessionKey === currentSessionKey && Number.isFinite(legacy.backoffUntil)) {
                until = Math.max(until, legacy.backoffUntil);
            }
            const prefix = PAUSE_PREFIX + currentSessionKey + ':';
            for (const name of Object.keys(localStorage)) {
                if (!name.startsWith(prefix)) continue;
                const deadline = Number(name.slice(prefix.length));
                if (Number.isSafeInteger(deadline)) until = Math.max(until, deadline);
            }
        } catch (e) {
            // If shared storage cannot be observed, do not start a service request.
            return Math.max(SERVICE_ERROR_BACKOFF_MS, until - now);
        }
        return Math.max(0, until - now);
    }
    function rememberServicePause(key, delay) {
        if (key !== currentSessionKey || sessionToken() !== currentSessionToken) return;
        const now = Date.now();
        const until = Math.min(8.64e15, Math.ceil(now + delay));
        for (const [session, expires] of memoryPauses) if (expires <= now) memoryPauses.delete(session);
        memoryPauses.set(key, Math.max(until, memoryPauses.get(key) || 0));
        try {
            // Each deadline has its own immutable key. Competing writes cannot shorten it.
            localStorage.setItem(PAUSE_PREFIX + key + ':' + until, '1');
            for (const name of Object.keys(localStorage)) {
                if (!name.startsWith(PAUSE_PREFIX)) continue;
                const deadline = Number(name.slice(name.lastIndexOf(':') + 1));
                if (Number.isSafeInteger(deadline) && deadline > 0 && deadline <= now) localStorage.removeItem(name);
            }
        } catch (e) { log('Kick service pause could not be shared reliably; local pause retained.'); }
    }

    // -----------------------------------------------------------------
    // Shared per-module locks; refresh and release only the owned lease.
    // -----------------------------------------------------------------
    const LOCK_TTL_MS = 60_000;
    const readLock = (key) => { try { return JSON.parse(localStorage.getItem(key)) || null; } catch (e) { return null; } };
    const ownsLock = (key) => { const l = readLock(key); return !!l && l.tab === TAB_ID && Date.now() - l.ts < LOCK_TTL_MS; };
    function acquireLock(key) {
        const now = Date.now();
        const held = readLock(key);
        if (held && held.tab !== TAB_ID && now - held.ts < LOCK_TTL_MS) return false;
        try { localStorage.setItem(key, JSON.stringify({ ts: now, tab: TAB_ID })); } catch (e) { return false; }
        return ownsLock(key);
    }
    const refreshLock = (key) => { if (ownsLock(key)) { try { localStorage.setItem(key, JSON.stringify({ ts: Date.now(), tab: TAB_ID })); } catch (e) {} } };
    const releaseLock = (key) => { const l = readLock(key); if (l && l.tab === TAB_ID) { try { localStorage.removeItem(key); } catch (e) {} } };

    async function withModuleLock(key, run, retry) {
        try {
            if (navigator.locks && typeof navigator.locks.request === 'function') {
                return await navigator.locks.request(key, { ifAvailable: true }, lock => lock ? run() : retry());
            }
            return await run();
        } catch (e) { log('Module lock error:', e.message); retry(); }
    }

    // One bounded timer per module.
    const timers = {};
    const nextChecks = {};
    function scheduleNext(name, fn, ms, minMs, maxMs) {
        const delay = Math.max(minMs, Math.min(Number.isFinite(ms) ? ms : maxMs, maxMs));
        if (timers[name]) clearTimeout(timers[name]);
        nextChecks[name] = Date.now() + delay;
        timers[name] = setTimeout(() => { delete timers[name]; delete nextChecks[name]; void fn(); }, delay);
    }

    // -----------------------------------------------------------------
    // Optional reward indicator refresh through the page's React Query client.
    // Query discovery depends on internal React fields and is separate from claim decisions.
    // -----------------------------------------------------------------
    function findKickQueryClient() {
        try {
            const seen = new Set();
            for (const el of document.querySelectorAll('body *')) {
                const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$') || x.startsWith('__reactInternalInstance$'));
                let f = k ? el[k] : null, d = 0;
                while (f && d < 80) {
                    if (seen.has(f)) break;
                    seen.add(f);
                    const mp = f.memoizedProps;
                    if (mp && mp.client && typeof mp.client.getQueryCache === 'function' && typeof mp.client.invalidateQueries === 'function') return mp.client;
                    f = f.return; d++;
                }
            }
        } catch (e) {}
        return null;
    }
    // One optional UI invalidation at a time. Changes arriving during it share one trailing refresh.
    let uiPending = null;
    let uiRunning = false;
    let uiTimer = null;
    function scheduleUI(delay) {
        uiTimer = setTimeout(() => {
            uiTimer = null;
            void drainUI();
        }, Math.min(delay, 6 * 60 * 60_000));
    }
    function refreshRewardUI() {
        const token = currentSessionToken;
        if (!token || sessionToken() !== token) return Promise.resolve(false);
        if (uiPending?.token !== token) {
            uiPending?.finish(false);
            const job = { token, attempts: 0 };
            job.done = new Promise(resolve => { job.finish = resolve; });
            uiPending = job;
            if (uiTimer !== null) { clearTimeout(uiTimer); uiTimer = null; }
        }
        const done = uiPending.done;
        if (uiTimer === null) void drainUI();
        return done;
    }
    async function drainUI() {
        if (uiRunning || !uiPending) return;
        const job = uiPending;
        if (job.token !== currentSessionToken || sessionToken() !== job.token) {
            uiPending = null;
            job.finish(false);
            return;
        }
        const delay = serviceDelay();
        if (delay) { scheduleUI(delay); return; }
        uiPending = null;
        uiRunning = true;
        job.attempts++;
        let refreshed = false, timeout, timedOut = false, invalidation;
        try {
            const qc = findKickQueryClient();
            if (qc) {
                invalidation = Promise.resolve(qc.invalidateQueries({ queryKey: ['Gamification', 'getChallenges'] }, { throwOnError: true }));
                await Promise.race([
                    invalidation,
                    new Promise((_, reject) => {
                        timeout = setTimeout(() => { timedOut = true; reject(new Error('UI refresh still pending')); }, REQUEST_TIMEOUT_MS);
                    }),
                ]);
                refreshed = true;
            }
        } catch (e) {
            log('[UI] Refresh did not complete:', e.message);
            // React Query may continue after our timeout. Do not start a second invalidation
            // until this one actually settles; optional UI must not affect claim processing.
            if (timedOut) {
                try { await invalidation; refreshed = true; } catch (ignored) {}
            }
        } finally { clearTimeout(timeout); uiRunning = false; }
        if (!refreshed && !uiPending && job.attempts < 3
            && job.token === currentSessionToken && sessionToken() === job.token) {
            uiPending = job;
            scheduleUI(5000);
            return;
        }
        job.finish(refreshed);
        if (uiPending && uiTimer === null) void drainUI();
    }

    // =================================================================
    // Shared challenge input and window helpers (Daily, Events and Weekly)
    // =================================================================
    const challengeList = (j) => {
        const list = Array.isArray(j) ? j : j && (j.data || j.challenges);
        return Array.isArray(list) ? list : null;
    };
    const rewardWindowEnd = ch => Date.parse(ch && ch.window && ch.window.ends_at);
    const sameRewardWindow = (a, b) => !!a && !!b && a.id === b.id
        && Number.isFinite(rewardWindowEnd(a)) && rewardWindowEnd(a) === rewardWindowEnd(b);

    // Conservative shapes based on upstream observations, not a verified Kick API contract.
    // Daily and Events never substitute Weekly, an unknown row, or the first row in the list.
    const dailyShape = ch => ch?.recurrence === 'daily' && (ch.featured == null || ch.featured === false)
        && ch.active_period == null;
    const eventShape = ch => ch?.recurrence === 'daily' && ch.featured === true
        && ch.active_period !== null && typeof ch.active_period === 'object'
        && !Array.isArray(ch.active_period) && Object.keys(ch.active_period).length > 0;
    const eligibleChallenge = (list, ch) => typeof ch.id === 'string' && ch.id.trim().length > 0
        && ['in_progress', 'claimable', 'claimed'].includes(ch.status)
        && typeof ch.window?.ends_at === 'string' && Number.isFinite(rewardWindowEnd(ch))
        && list.filter(other => other?.id === ch.id).length === 1;
    function pickDaily(list) {
        const matches = list.filter(dailyShape);
        return matches.length === 1 && eligibleChallenge(list, matches[0]) ? matches[0] : null;
    }
    const pickEvents = list => list.filter(ch => eventShape(ch) && eligibleChallenge(list, ch));
    const CLAIM_CLASSIFICATION = 'conservative-shape-v1';
    const RESET_GRACE_MS = 60_000;
    const rewardResetMs = ch => rewardWindowEnd(ch) + RESET_GRACE_MS;
    const currentClaimRecord = (record, now = Date.now()) => record?.classification === CLAIM_CLASSIFICATION
        && Number.isFinite(record.windowEnd) && record.claimedUntil === record.windowEnd + RESET_GRACE_MS
        && record.claimedUntil > now;

    async function getChallengeList() {
        const r = await apiGet(EP_CHALLENGES);
        if (!r.ok) throw new Error('challenges HTTP ' + r.status);
        const list = challengeList(await r.json());
        if (!list) throw new Error('Unexpected challenge list format');
        return list;
    }

    // =================================================================
    // Module 1: Daily rewards
    // =================================================================
    const D_STATE = 'psKickDailyReward';   // { claimedUntil, backoffUntil, lastReward, lastClaimAt }
    const D_LOCK  = 'psKickDailyRewardLock';
    const D_POLL_IDLE_MS   = 15 * 60_000;
    const D_POLL_NEAR_MS   = 30_000;
    let dailyRunning = false;

    const dailyClaimedNow = () => currentClaimRecord(readState(D_STATE));
    const dailySchedule = (ms) => scheduleNext('daily', dailyCycle, ms, 1000, 6 * 60 * 60_000);

    const dailyRewardName = (o) => {
        try {
            const w = o && (o.winner || o.reward || (o.data && (o.data.winner || o.data.reward)));
            if (!w) return null;
            const name = w.name || w.title || w.emote_name || w.label;
            if (typeof name === 'string' && name.trim()) return name.trim();
            const match = String(w.card_url || '').match(/\/cards\/([^/?#]+?)_[A-Za-z]+_card_/);
            return match ? decodeURIComponent(match[1]).replace(/_/g, ' ') : null;
        }
        catch (e) { return null; }
    };

    let dailyUIObservation = null;
    function recordDailyClaim(ch, claimedAt) {
        const reset = rewardResetMs(ch);
        const prior = readState(D_STATE);
        const windowEnd = rewardWindowEnd(ch);
        const sameChallenge = prior.classification === CLAIM_CLASSIFICATION && prior.challengeId === ch.id && Number.isFinite(windowEnd) && prior.windowEnd === windowEnd;
        const winner = ch.winner || (sameChallenge ? prior.lastWinner : null) || null;
        const patch = {
            classification: CLAIM_CLASSIFICATION, challengeId: ch.id, windowEnd, claimedUntil: reset, backoffUntil: 0,
            lastReward: dailyRewardName({ winner }), lastRewardRarity: winner && winner.rarity || null,
            lastWinner: winner,
            lastClaimAt: claimedAt || (sameChallenge ? prior.lastClaimAt : null) || null,
        };
        const unchanged = Object.keys(patch).every(key => key === 'lastWinner'
            ? JSON.stringify(prior[key]) === JSON.stringify(patch[key])
            : prior[key] === patch[key]);
        if (!unchanged) writeState(D_STATE, patch);
        const identity = JSON.stringify([currentSessionKey, patch]);
        if (dailyUIObservation?.identity !== identity) {
            const observation = { identity };
            dailyUIObservation = observation;
            void refreshRewardUI().then(refreshed => {
                // A refresh that never succeeds must not suppress a later observation.
                if (!refreshed && dailyUIObservation === observation) dailyUIObservation = null;
            });
        }
    }

    const dailyResetDelay = ch => {
        const left = rewardResetMs(ch) - Date.now();
        return left > 0 ? left : D_POLL_NEAR_MS;
    };

    async function getDailyChallenge() {
        return pickDaily(await getChallengeList());
    }

    async function dailyCycle() {
        return withModuleLock(D_LOCK, runDailyCycle, () => dailySchedule(D_POLL_NEAR_MS));
    }
    async function runDailyCycle() {
        if (dailyRunning) return;
        dailyRunning = true;
        let token = sessionToken();
        try {
            token = await prepareSession();
            if (!token) return dailySchedule(D_POLL_IDLE_MS);
            if (serviceDelay()) return dailySchedule(serviceDelay());
            watchRewardCache();
            if (dailyClaimedNow()) return dailySchedule(readState(D_STATE).claimedUntil - Date.now());
            if (inBackoff(D_STATE)) return dailySchedule(readState(D_STATE).backoffUntil - Date.now());
            if (!acquireLock(D_LOCK)) return dailySchedule(D_POLL_NEAR_MS);
            const ch = await getDailyChallenge();
            if (sessionToken() !== token) return dailySchedule(3000);

            if (!ch) { log('[daily] No unambiguous daily reward in the API response. Checking again in 15 minutes.'); return dailySchedule(D_POLL_IDLE_MS); }
            const reset = rewardResetMs(ch);

            if (ch.status === 'claimed') {
                if (Number.isFinite(rewardWindowEnd(ch))) recordDailyClaim(ch);
                log('[daily] Already claimed today. Resets at:', new Date(reset).toLocaleString());
                return dailySchedule(dailyResetDelay(ch));
            }
            if (ch.status === 'claimable') {
                const expires = Date.parse(ch.window && ch.window.ends_at);
                if (!ch.id || !Number.isFinite(expires) || expires <= Date.now()) return dailySchedule(D_POLL_NEAR_MS);
                if (dailyClaimedNow()) return dailySchedule(readState(D_STATE).claimedUntil - Date.now());
                if (!ownsLock(D_LOCK)) return dailySchedule(D_POLL_NEAR_MS);
                if (sessionToken() !== token) return dailySchedule(3000);
                if (serviceDelay()) return dailySchedule(serviceDelay());
                refreshLock(D_LOCK);
                log('[daily] Reward ready. Claiming now.');
                try {
                    const cr = await apiPost(EP_CH_CLAIM(ch.id));
                    if (!cr.ok) {
                        const latest = await getDailyChallenge();
                        if (sessionToken() !== token) return dailySchedule(3000);
                        if (serviceDelay()) return dailySchedule(serviceDelay());
                        if (sameRewardWindow(ch, latest) && latest.status === 'claimed') {
                            recordDailyClaim(latest);
                            return dailySchedule(dailyResetDelay(latest));
                        }
                        throw new Error('claim HTTP ' + cr.status);
                    }
                    const claimedAt = Date.now();
                    recordDailyClaim(ch, claimedAt);
                    try {
                        const ch2 = await getDailyChallenge();
                        if (sameRewardWindow(ch, ch2) && ch2.status === 'claimed' && sessionToken() === token) {
                            recordDailyClaim(ch2, claimedAt);
                        }
                    } catch (e) { log('[daily] Claim recorded, but reward details could not be read.'); }
                    if (sessionToken() !== token) return dailySchedule(3000);
                    if (serviceDelay()) return dailySchedule(serviceDelay());
                    const s = readState(D_STATE);
                    log('[daily] Claimed!', s.lastReward ? `Reward: ${s.lastReward}` : 'Reward name unavailable.', s.lastRewardRarity || '', '— reset:', new Date(reset).toLocaleString());
                    return dailySchedule(dailyResetDelay(ch));
                } catch (e) {
                    if (sessionToken() !== token) return dailySchedule(3000);
                    if (serviceDelay()) return dailySchedule(serviceDelay());
                    log('[daily] Claim failed (', e.message, ') — retrying in 30 minutes.');
                    setBackoff(D_STATE, SERVICE_ERROR_BACKOFF_MS);
                    return dailySchedule(SERVICE_ERROR_BACKOFF_MS);
                }
            }
            if (ch.status !== 'in_progress') throw new Error('Unexpected daily reward status');
            const cond = ch.condition || {};
            if (!Number.isFinite(cond.threshold) || !Number.isFinite(cond.progress)) throw new Error('Daily reward progress unavailable');
            const remaining = Math.max(0, (cond.threshold || 0) - (cond.progress || 0));
            log(`[daily] Locked — about ${remaining} minutes of watch time remaining.`);
            return dailySchedule(Math.min(D_POLL_IDLE_MS, Math.max(D_POLL_NEAR_MS, remaining * 60_000)));
        } catch (e) {
            if (sessionToken() !== token) return dailySchedule(3000);
            if (serviceDelay()) return dailySchedule(serviceDelay());
            log('[daily] API unavailable (', e.message, ') — retrying in 30 minutes.');
            setBackoff(D_STATE, SERVICE_ERROR_BACKOFF_MS);
            return dailySchedule(SERVICE_ERROR_BACKOFF_MS);
        } finally {
            dailyRunning = false;
            releaseLock(D_LOCK);
        }
    }

    // =================================================================
    // Module 2: Drops
    // =================================================================
    const DR_STATE = 'psKickDrops';        // { backoffUntil }
    const DR_LOCK  = 'psKickDropsLock';
    const DR_POLL_ACTIVE_MS = 8 * 60_000;
    const DR_POLL_IDLE_MS   = 60 * 60_000;
    const DR_ERROR_BACKOFF_MS = 30 * 60_000;
    let dropsRunning = false;

    const dropsSchedule = (ms) => scheduleNext('drops', dropsCycle, ms, 1000, 6 * 60 * 60_000);
    const isActiveCampaign = (c) => {
        if (!c || !c.id || typeof c.status !== 'string') return false;
        const status = c.status.trim().toLowerCase();
        if (!status || ['expired', 'ended', 'cancelled', 'canceled'].includes(status)) return false;
        const start = Date.parse(c.starts_at), end = Date.parse(c.ends_at), now = Date.now();
        // Do not assume an omitted bound is required by the undocumented schema.
        if ((c.starts_at != null && (typeof c.starts_at !== 'string' || !Number.isFinite(start)))
            || (c.ends_at != null && (typeof c.ends_at !== 'string' || !Number.isFinite(end)))) return false;
        if (start > now || end <= now || (Number.isFinite(start) && Number.isFinite(end) && start >= end)) return false;
        return !(c.connect_url && c.user_app_connected !== true);
    };
    const rewardEarned = (c, rw) => {
        if (!rw || !rw.id || rw.claimed !== false) return false;
        if (Number.isFinite(rw.required_units) && Number.isFinite(c.progress_units)) {
            return rw.required_units >= 0 && c.progress_units >= rw.required_units;
        }
        return typeof rw.progress === 'number' && rw.progress >= 1;
    };
    async function dropsCycle() {
        return withModuleLock(DR_LOCK, runDropsCycle, () => dropsSchedule(D_POLL_NEAR_MS));
    }
    async function runDropsCycle() {
        if (dropsRunning) return;
        dropsRunning = true;
        let token = sessionToken();
        try {
            token = await prepareSession();
            if (!token) return dropsSchedule(DR_POLL_IDLE_MS);
            if (serviceDelay()) return dropsSchedule(serviceDelay());
            if (inBackoff(DR_STATE)) return dropsSchedule(readState(DR_STATE).backoffUntil - Date.now());
            if (!acquireLock(DR_LOCK)) return dropsSchedule(D_POLL_NEAR_MS);
            const r = await apiGet(EP_DROPS);
            if (!r.ok) throw new Error('drops HTTP ' + r.status);
            const j = await r.json();
            const campaigns = j && j.data;
            if (!Array.isArray(campaigns)) throw new Error('Unexpected Drops list format');
            const active = campaigns.filter(isActiveCampaign);

            let anyClaimed = false;

            for (const c of active) {
                for (const rw of (Array.isArray(c.rewards) ? c.rewards : [])) {
                    if (!rewardEarned(c, rw) || !isActiveCampaign(c)) continue;
                    if (!ownsLock(DR_LOCK)) return dropsSchedule(D_POLL_NEAR_MS);
                    if (sessionToken() !== token) return dropsSchedule(3000);
                    if (serviceDelay()) return dropsSchedule(serviceDelay());
                    refreshLock(DR_LOCK);
                    try {
                        const cr = await apiPost(EP_DROPS_CLAIM, { reward_id: rw.id, campaign_id: c.id });
                        if (cr.ok) { anyClaimed = true; log(`[drops] Claimed "${rw.name}" from campaign "${c.name}".`); }
                        else {
                            log(`[drops] Claim rejected (${cr.status}) for "${rw.name}" (${c.name}).`);
                        }
                    } catch (e) {
                        log('[drops] Claim error (', e.message, ') for', rw.name);
                        if (sessionToken() !== token) return dropsSchedule(3000);
                        if (serviceDelay()) return dropsSchedule(serviceDelay());
                        setBackoff(DR_STATE, DR_ERROR_BACKOFF_MS);
                        return dropsSchedule(DR_ERROR_BACKOFF_MS);
                    }
                }
            }

            if (anyClaimed) writeState(DR_STATE, { backoffUntil: 0 });
            return dropsSchedule(active.length ? DR_POLL_ACTIVE_MS : DR_POLL_IDLE_MS);
        } catch (e) {
            if (sessionToken() !== token) return dropsSchedule(3000);
            if (serviceDelay()) return dropsSchedule(serviceDelay());
            log('[drops] API unavailable (', e.message, ') — retrying in 30 minutes.');
            setBackoff(DR_STATE, DR_ERROR_BACKOFF_MS);
            return dropsSchedule(DR_ERROR_BACKOFF_MS);
        } finally {
            dropsRunning = false;
            releaseLock(DR_LOCK);
        }
    }

    // =================================================================
    // Module 3: Event challenges
    // Claims and per-event failures are tracked by verified reward window.
    // =================================================================
    const E_STATE = 'psKickEventRewards';   // { backoffUntil, failUntil:{[id]:{windowEnd,until}}, claims:{[id]:{...}} }
    const E_LOCK  = 'psKickEventRewardsLock';
    const E_POLL_ACTIVE_MS = 15 * 60_000;
    const E_POLL_QUIET_MS  = 60 * 60_000;
    const E_KEEP_MS = 7 * 24 * 60 * 60_000;
    let eventsRunning = false;
    let lastEventCacheWake = 0;

    const eventsSchedule = (ms) => scheduleNext('events', eventsCycle, ms, 1000, 6 * 60 * 60_000);
    const eventLabel = (ch) => `"${ch.name || ch.id}"`;
    const eventClaims = () => readState(E_STATE).claims || {};
    function eventFailUntil(ch) {
        const entry = (readState(E_STATE).failUntil || {})[ch.id];
        return entry && entry.windowEnd === rewardWindowEnd(ch) && Number.isFinite(entry.until) ? entry.until : 0;
    }
    function setEventFail(ch) {
        const now = Date.now();
        const failUntil = Object.fromEntries(Object.entries(readState(E_STATE).failUntil || {})
            .filter(([, entry]) => entry && Number.isFinite(entry.until) && entry.until > now));
        writeState(E_STATE, { failUntil: { ...failUntil, [ch.id]: { windowEnd: rewardWindowEnd(ch), until: now + SERVICE_ERROR_BACKOFF_MS } } });
    }
    function recordEventClaim(ch, claimedAt) {
        const prior = eventClaims();
        const before = prior[ch.id];
        const windowEnd = rewardWindowEnd(ch);
        const sameWindow = before?.classification === CLAIM_CLASSIFICATION && Number.isFinite(windowEnd) && before.windowEnd === windowEnd;
        const winner = ch.winner || (sameWindow ? before.winner : null) || null;
        const entry = {
            classification: CLAIM_CLASSIFICATION, name: ch.name || null, windowEnd, claimedUntil: rewardResetMs(ch),
            reward: dailyRewardName({ winner }), rarity: winner && winner.rarity || null, winner,
            claimedAt: claimedAt || (sameWindow ? before.claimedAt : null) || null,
        };
        if (before && JSON.stringify(before) === JSON.stringify(entry)) return;
        const claims = {};
        for (const [key, value] of Object.entries(prior)) {
            if (value && value.claimedUntil > Date.now() - E_KEEP_MS) claims[key] = value;
        }
        claims[ch.id] = entry;
        writeState(E_STATE, { claims });
        void refreshRewardUI();
    }

    async function eventsCycle() {
        return withModuleLock(E_LOCK, runEventsCycle, () => eventsSchedule(D_POLL_NEAR_MS));
    }
    async function runEventsCycle() {
        if (eventsRunning) return;
        eventsRunning = true;
        let token = sessionToken();
        try {
            token = await prepareSession();
            if (!token) return eventsSchedule(E_POLL_QUIET_MS);
            if (serviceDelay()) return eventsSchedule(serviceDelay());
            if (inBackoff(E_STATE)) return eventsSchedule(readState(E_STATE).backoffUntil - Date.now());
            if (!acquireLock(E_LOCK)) return eventsSchedule(D_POLL_NEAR_MS);
            const list = await getChallengeList();
            if (sessionToken() !== token) return eventsSchedule(3000);
            if (serviceDelay()) return eventsSchedule(serviceDelay());
            let next = E_POLL_QUIET_MS;
            for (const ch of pickEvents(list)) {
                if (ch.status === 'claimed') { if (Number.isFinite(rewardWindowEnd(ch))) recordEventClaim(ch); continue; }
                if (ch.status === 'in_progress') {
                    const cond = ch.condition || {};
                    const known = Number.isFinite(cond.threshold) && Number.isFinite(cond.progress);
                    const remaining = known ? Math.max(0, cond.threshold - cond.progress) : null;
                    if (known) log(`[event] ${eventLabel(ch)} — about ${remaining} minutes of watch time remaining.`);
                    next = Math.min(next, known ? Math.min(E_POLL_ACTIVE_MS, Math.max(D_POLL_NEAR_MS, remaining * 60_000)) : E_POLL_ACTIVE_MS);
                    continue;
                }
                if (ch.status !== 'claimable') continue;
                const expires = Date.parse(ch.window && ch.window.ends_at);
                if (!Number.isFinite(expires) || expires <= Date.now()) continue;
                const recorded = eventClaims()[ch.id];
                if (currentClaimRecord(recorded) && recorded.windowEnd === expires) continue;
                const failUntil = eventFailUntil(ch);
                if (failUntil > Date.now()) { next = Math.min(next, failUntil - Date.now()); continue; }
                if (!ownsLock(E_LOCK)) return eventsSchedule(D_POLL_NEAR_MS);
                if (sessionToken() !== token) return eventsSchedule(3000);
                if (serviceDelay()) return eventsSchedule(serviceDelay());
                refreshLock(E_LOCK);
                log(`[event] ${eventLabel(ch)} is ready. Claiming now.`);
                let claimed = false, failure = '';
                try {
                    const cr = await apiPost(EP_CH_CLAIM(ch.id));
                    claimed = cr.ok;
                    failure = 'HTTP ' + cr.status;
                } catch (e) { failure = e.message; }
                if (sessionToken() !== token) return eventsSchedule(3000);
                if (!claimed) {
                    if (serviceDelay()) return eventsSchedule(serviceDelay());
                    let latest = null;
                    try { latest = pickEvents(await getChallengeList()).find(c => sameRewardWindow(ch, c)) || null; }
                    catch (e) { latest = null; }
                    if (sessionToken() !== token) return eventsSchedule(3000);
                    if (serviceDelay()) return eventsSchedule(serviceDelay());
                    if (latest && latest.status === 'claimed') { recordEventClaim(latest); continue; }
                    log(`[event] Claim for ${eventLabel(ch)} failed (${failure}) — retrying in 30 minutes.`);
                    setEventFail(ch);
                    next = Math.min(next, SERVICE_ERROR_BACKOFF_MS);
                    continue;
                }
                const claimedAt = Date.now();
                const pause = serviceDelay();
                recordEventClaim(ch, claimedAt); // UI demand waits independently if paused.
                if (pause) return eventsSchedule(pause);
                try {
                    const after = pickEvents(await getChallengeList()).find(c => sameRewardWindow(ch, c));
                    if (after && after.status === 'claimed' && sessionToken() === token) recordEventClaim(after, claimedAt);
                } catch (e) { log('[event] Claim recorded, but reward details could not be read.'); }
                if (sessionToken() !== token) return eventsSchedule(3000);
                if (serviceDelay()) return eventsSchedule(serviceDelay());
                const entry = eventClaims()[ch.id] || {};
                log(`[event] Claimed ${eventLabel(ch)}!`, entry.reward ? `Reward: ${entry.reward}` : 'Reward name unavailable.', entry.rarity || '');
            }
            return eventsSchedule(next);
        } catch (e) {
            if (sessionToken() !== token) return eventsSchedule(3000);
            if (serviceDelay()) return eventsSchedule(serviceDelay());
            log('[event] API unavailable (', e.message, ') — retrying in 30 minutes.');
            setBackoff(E_STATE, SERVICE_ERROR_BACKOFF_MS);
            return eventsSchedule(SERVICE_ERROR_BACKOFF_MS);
        } finally {
            eventsRunning = false;
            releaseLock(E_LOCK);
        }
    }

    // =================================================================
    // Module 4: Weekly rewards
    // =================================================================
    const W_STATE = 'psKickWeeklyReward';
    const W_LOCK = 'psKickWeeklyRewardLock';
    const W_POLL_MS = 15 * 60_000;
    let weeklyRunning = false;

    const weeklySchedule = ms => scheduleNext('weekly', weeklyCycle, ms, 1000, 6 * 60 * 60_000);
    const weeklyWindowStart = ch => typeof ch?.window?.starts_at === 'string' ? Date.parse(ch.window.starts_at) : NaN;

    function pickWeekly(list) {
        const matches = list.filter(ch => ch?.recurrence === 'weekly');
        if (matches.length !== 1) return null;
        const ch = matches[0];
        const now = Date.now();
        return ch.featured === false && ch.active_period == null && eligibleChallenge(list, ch)
            && weeklyWindowStart(ch) <= now && now < rewardWindowEnd(ch) ? ch : null;
    }

    function recordWeeklyClaim(ch, claimedAt) {
        writeState(W_STATE, {
            classification: CLAIM_CLASSIFICATION, challengeId: ch.id, windowEnd: rewardWindowEnd(ch),
            claimedUntil: rewardResetMs(ch), lastClaimAt: claimedAt, backoffUntil: 0,
        });
    }

    async function weeklyCycle() {
        return withModuleLock(W_LOCK, runWeeklyCycle, () => weeklySchedule(D_POLL_NEAR_MS));
    }

    async function runWeeklyCycle() {
        if (weeklyRunning) return;
        weeklyRunning = true;
        let token = sessionToken();
        try {
            token = await prepareSession();
            if (!token) return weeklySchedule(W_POLL_MS);
            const pause = serviceDelay();
            if (pause) return weeklySchedule(pause);
            const saved = readState(W_STATE);
            if (currentClaimRecord(saved)) return weeklySchedule(saved.claimedUntil - Date.now());
            if (saved.backoffUntil > Date.now()) return weeklySchedule(saved.backoffUntil - Date.now());
            if (!acquireLock(W_LOCK)) return weeklySchedule(D_POLL_NEAR_MS);

            const ch = pickWeekly(await getChallengeList());
            if (sessionToken() !== token) return weeklySchedule(3000);
            if (serviceDelay()) return weeklySchedule(serviceDelay());
            if (!ch) return weeklySchedule(W_POLL_MS);
            const untilReset = () => weeklySchedule(rewardResetMs(ch) - Date.now());
            if (ch.status === 'claimed') {
                const claimedAt = Date.parse(ch.claimed_at);
                recordWeeklyClaim(ch, Number.isFinite(claimedAt) ? claimedAt : null);
                return untilReset();
            }

            const { type, progress, threshold } = ch.condition || {};
            if (ch.status !== 'claimable' || type !== 'watch_time_minutes'
                || !Number.isFinite(progress) || !Number.isFinite(threshold)
                || threshold <= 0 || progress < threshold) return weeklySchedule(W_POLL_MS);
            if (Date.now() >= rewardWindowEnd(ch) || !ownsLock(W_LOCK)) return weeklySchedule(D_POLL_NEAR_MS);
            const current = readState(W_STATE);
            if (currentClaimRecord(current)) return weeklySchedule(current.claimedUntil - Date.now());
            refreshLock(W_LOCK);

            // The list format is observed on Kick. Weekly POST compatibility is offline-only.
            const response = await apiPost(EP_CH_CLAIM(ch.id));
            if (sessionToken() !== token) return weeklySchedule(3000);
            if (response.ok) {
                recordWeeklyClaim(ch, Date.now());
                void refreshRewardUI(); // Shared queue observes any pause published during the request.
                log('[weekly] Claim accepted.');
                return untilReset();
            }

            if (serviceDelay()) return weeklySchedule(serviceDelay());
            const latest = pickWeekly(await getChallengeList());
            if (sessionToken() !== token) return weeklySchedule(3000);
            if (serviceDelay()) return weeklySchedule(serviceDelay());
            if (sameRewardWindow(ch, latest) && weeklyWindowStart(ch) === weeklyWindowStart(latest)
                && latest.status === 'claimed') {
                const claimedAt = Date.parse(latest.claimed_at);
                recordWeeklyClaim(latest, Number.isFinite(claimedAt) ? claimedAt : null);
                return untilReset();
            }
            throw new Error('claim HTTP ' + response.status);
        } catch (e) {
            if (sessionToken() !== token) return weeklySchedule(3000);
            if (serviceDelay()) return weeklySchedule(serviceDelay());
            log('[weekly] Request failed; retrying in 30 minutes:', e.message);
            setBackoff(W_STATE, SERVICE_ERROR_BACKOFF_MS);
            return weeklySchedule(SERVICE_ERROR_BACKOFF_MS);
        } finally {
            weeklyRunning = false;
            releaseLock(W_LOCK);
        }
    }

    // -----------------------------------------------------------------
    // Cross-tab Daily indicator sync and shared cache observation.
    // -----------------------------------------------------------------
    window.addEventListener('storage', (ev) => {
        if (ev.key === D_STATE && ev.newValue) {
            try {
                const s = readState(D_STATE);
                if (!serviceDelay() && dailyClaimedNow()) {
                    dailySchedule(s.claimedUntil - Date.now());
                    void refreshRewardUI();
                }
            }
            catch (e) {}
        }
    });

    let watchedClient = null;
    let unsubscribeQueryCache = null;
    let lastCacheWake = 0;
    function watchRewardCache() {
        const client = findKickQueryClient();
        if (!client || client === watchedClient) return;
        try {
            const cache = client.getQueryCache();
            if (typeof cache.subscribe !== 'function') return;
            if (unsubscribeQueryCache) unsubscribeQueryCache();
            watchedClient = client;
            dailyUIObservation = null;
            unsubscribeQueryCache = cache.subscribe(event => {
                const q = event && event.query;
                const key = q && q.queryKey;
                if (!Array.isArray(key) || key[0] !== 'Gamification' || key[1] !== 'getChallenges') return;
                if (event.type !== 'updated' || !event.action || event.action.type !== 'success') return;
                const list = challengeList(q.state && q.state.data);
                if (!list || serviceDelay()) return;
                const daily = pickDaily(list);
                if (pickEvents(list).some(c => c.status === 'claimable') && !eventsRunning
                    && !inBackoff(E_STATE) && Date.now() - lastEventCacheWake >= D_POLL_NEAR_MS) {
                    lastEventCacheWake = Date.now();
                    eventsSchedule(1000);
                }
                if (!daily || !['claimable', 'claimed'].includes(daily.status)) return;
                if (dailyRunning || dailyClaimedNow() || inBackoff(D_STATE) || Date.now() - lastCacheWake < D_POLL_NEAR_MS) return;
                lastCacheWake = Date.now();
                dailySchedule(1000);
            });
        } catch (e) { log('[daily] Unable to watch the Kick query cache:', e.message); }
    }

    window.psKickRewardStatus = () => {
        const sameSession = sessionToken() === currentSessionToken;
        const now = Date.now();
        const storedDaily = sameSession ? readState(D_STATE) : {};
        const currentDaily = currentClaimRecord(storedDaily, now);
        const s = currentDaily ? storedDaily : {};
        const storedWeekly = sameSession ? readState(W_STATE) : {};
        const currentWeekly = currentClaimRecord(storedWeekly, now);
        const ev = sameSession ? readState(E_STATE) : {};
        const date = value => Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : null;
        return {
            version: '1.3', servicePausedUntil: serviceDelay() ? date(Date.now() + serviceDelay()) : null, loggedIn: !!sessionToken(), dailyRunning, dropsRunning, eventsRunning,
            daily: { classification: CLAIM_CLASSIFICATION, claimed: currentDaily, nextCheck: date(nextChecks.daily),
                claimedUntil: date(s.claimedUntil), lastClaimAt: date(s.lastClaimAt),
                reward: s.lastReward || null, rarity: s.lastRewardRarity || null },
            events: { classification: CLAIM_CLASSIFICATION, nextCheck: date(nextChecks.events),
                claims: Object.entries(ev.claims || {})
                    .filter(([, c]) => currentClaimRecord(c, now))
                    .map(([, c]) => ({
                        name: c.name || null, claimed: true, claimedUntil: date(c.claimedUntil),
                        lastClaimAt: date(c.claimedAt), reward: c.reward || null, rarity: c.rarity || null,
                    })) },
            weekly: { classification: CLAIM_CLASSIFICATION, claimed: currentWeekly, running: weeklyRunning,
                nextCheck: date(nextChecks.weekly), claimedUntil: currentWeekly ? date(storedWeekly.claimedUntil) : null,
                lastClaimAt: currentWeekly ? date(storedWeekly.lastClaimAt) : null },
            drops: { nextCheck: date(nextChecks.drops) },
        };
    };

    function wakeAfterResume() {
        if (document.visibilityState === 'hidden') return;
        watchRewardCache();
        if (!dailyRunning) dailySchedule(1000);
        if (!dropsRunning) dropsSchedule(3000);
        if (!eventsRunning) eventsSchedule(5000);
        if (!weeklyRunning) weeklySchedule(7000);
    }
    document.addEventListener('visibilitychange', wakeAfterResume);
    window.addEventListener('online', wakeAfterResume);
    window.addEventListener('pageshow', wakeAfterResume);

    // -----------------------------------------------------------------
    // Startup and independent staggered module scheduling.
    // -----------------------------------------------------------------
    let started = false;
    async function start() {
        if (started) return;
        started = true;
        try { await prepareSession(); }
        catch (e) { log('Unable to read the Kick session:', e.message); }
        watchRewardCache();
        const s = readState(D_STATE);
        if (dailyClaimedNow()) {
            log(`Startup: daily reward already claimed${s.lastReward ? ' (' + s.lastReward + ')' : ''}. Next check after ${new Date(s.claimedUntil).toLocaleString()}.`);
            void refreshRewardUI();
            dailySchedule(s.claimedUntil - Date.now());
        } else {
            log('Startup: checking daily rewards...');
            dailySchedule(3000 + Math.floor(Math.random() * 3000));
        }
        dropsSchedule(6000 + Math.floor(Math.random() * 4000));
        eventsSchedule(9000 + Math.floor(Math.random() * 4000));
        weeklySchedule(13_000 + Math.floor(Math.random() * 4000));
        log('Console status: psKickRewardStatus()');
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else void start();
})();
