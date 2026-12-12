// ==UserScript==
// @name        Twitch Lurker
// @description Automatically lurk on Twitch channels you prefer to follow. Based on Twitching Lurkist userscript by Xspeed.
// @author      Xen
// @namespace   https://github.com/Xenfernal
// @version     3.0.1
// @icon        https://static.twitchcdn.net/assets/favicon-32-e29e246c157142c94346.png
// @match       *://www.twitch.tv/*
// @grant       GM.getValue
// @grant       GM.setValue
// @grant       GM.xmlHttpRequest
// @grant       unsafeWindow
// @noframes
// @connect     gql.twitch.tv
// @homepageURL https://github.com/Xenfernal/Personal-QoL-Stuff/tree/main/Userscripts
// @downloadURL https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/TWL.user.js
// @updateURL   https://github.com/Xenfernal/Personal-QoL-Stuff/raw/refs/heads/main/Userscripts/TWL.user.js
// @run-at      document-start
// @license     MIT
// ==/UserScript==

'use strict';

const activationPath = '/directory/following/autolurk';
const MAX_FRAMES = 5;
const ACQUISITION_IFRAME_LIMIT = 2;
const ACQUISITION_DURATION_MS = 6 * 60 * 1000;
const FINAL_REOPEN_STAGGER_MS = 30000;
const STEADY_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
const CHANNEL_NAME_RE = /^[a-z0-9_]{1,25}$/;
const NON_CHANNEL_ROOTS = new Set([
  'directory', 'videos', 'settings', 'downloads', 'jobs', 'p', 'popout',
  'inventory', 'subscriptions', 'turbo', 'wallet', 'moderator',
  'creator-dashboard', 'dashboard', 'u', 'login', 'signup'
]);
const THEATRE_BTN_SEL = [
  'button[data-a-target="player-theatre-mode-button"]',
  'button[aria-label*="Theatre Mode"]',
  'button[aria-label*="Theater Mode"]',
  'button[aria-label*="Exit Theatre Mode"]',
  'button[aria-label*="Exit Theater Mode"]'
].join(',');
const ROUTE_CHANGE_EVENT = 'xen:twitch-route-change';
const ROUTE_BUS_KEY = '__xen_twitch_route_bus_v1';

const SCRIPT_NAME = (GM && GM.info && GM.info.script && GM.info.script.name) || 'Twitch Lurker';

const FORBIDDEN_HEADERS = new Set([
  'accept-encoding', 'accept-charset', 'access-control-request-headers', 'access-control-request-method',
  'connection', 'content-length', 'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive',
  'origin', 'referer', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via',
  'user-agent', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'
]);

const TAB_MARK_ATTR = 'data-tl-autolurk';
const TAB_MARK_VAL = '1';

const OVERLAY_ID = 'tl-overlay';
const STREAMS_ID = 'tl-streams';
const STYLE_ID = 'tl-style';
const HIDE_STYLE_ID = 'tl-hide-twitch';

const DETECT_SOON_MIN_MS = 3000;
const OPENING_TTL_MS = 45000;
const REOPEN_COOLDOWN_MS = 30000;
const RAID_REOPEN_COOLDOWN_MS = 120000;
const DEPARTURE_CONFIRM_MS = 10000;
const THEATRE_SYNC_INTERVAL_MS = 1500;

let refreshJob = -1;
let detectTimer = null;
let detectIntervalMs = 10000;
let consecutiveErrors = 0;

let fetchOpts = {};
let streamFrames = [];
let detectBusy = false;
let detectionEpoch = 0;
let detectSoonAfterBusy = false;
let detectTimerDueAt = 0;
let openingPaths = new Map();
let reopenCooldowns = new Map();
let lurkCycle = {
  mode: 'idle', generation: 0, selectedPaths: [], queue: [], channelStates: new Map(),
  latestLivePaths: [], latestLiveSet: new Set(), latestDetectedLiveCount: null, latestLiveCoverage: null,
  settingsDirty: false, finaliseTimer: 0, openingTimer: 0, batchTimer: 0,
  batchCooldownTimer: 0, clockTimer: 0, batch: null, specialCompanionHandoff: null, manualExclusions: new Set(),
  cycleCompleted: false, awaitingResumeSnapshot: false, lastTimerBeat: null,
  lastFinalOpenAt: null, finalRetainedPaths: [],
  steadyRecoveryTimer: 0, priorityObservationCounter: 0, priorityLastObservation: 0,
  priorityObservations: new Map(), priorityPendingPaths: new Set(),
  cleanupTimer: 0, cleanupToken: 0, lastAutomaticClosureAt: null, restartAfterObservationId: 0
};

let tabInjectTimer = 0;
let tabsObserver = null;
let tabsObservedRoot = null;
let tabsWatchdogJob = -1;

let routeHookInstalled = false;
let routeWatchdogJob = -1;
let lastPathname = location.pathname;

let activationEpoch = 0;
let activationActive = false;
let activationInFlight = null;
let activationRetryTimer = 0;
let activationReady = false;
let captureWaitTimer = 0;
let captureUnavailable = false;

let overlayRoot = null;
let streamsHostEl = null;

/* =========================
   Performance controls
   ========================= */
const CAPTURE_TTL_MS = 60 * 60 * 1000;
const CAPTURE_REARM_MS = 2 * 60 * 1000;

let pendingTabInjectContainer = null;
let cachedTabsContainer = null;
let detectFailStreak = 0;

// ---- Debug mode ----
function isDebugEnabled() {
  try {
    return localStorage.getItem('tl_debug') === 'true';
  } catch {
    return false;
  }
}

// Diagnostic styling is deliberately console-only; all timestamps/categories
// remain plain text when a browser strips DevTools CSS during export.
const DEBUG_STYLES = Object.freeze({
  lifecycle: 'color:#3B82F6;font-weight:bold',
  success: 'color:#22C55E;font-weight:bold',
  warning: 'color:#F59E0B;font-weight:bold',
  error: 'color:#EF4444;font-weight:bold',
  info: 'color:#94A3B8'
});
function diagnosticNowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now() : Date.now();
}
function log(txt, category = 'info') {
  if (!isDebugEnabled()) return;
  const type = Object.prototype.hasOwnProperty.call(DEBUG_STYLES, category) ? category : 'info';
  const stamp = new Date(Date.now()).toISOString();
  // Keep message as a separate argument so Twitch-supplied %s/%c tokens
  // cannot be interpreted as formatting directives by the browser console.
  console.log(`%c[${stamp}] [${SCRIPT_NAME}] [${type.toUpperCase()}]`, DEBUG_STYLES[type], txt);
}
let diagnosticCleanupStartedAt = null;
let diagnosticLastClosureAt = null;
let diagnosticSnapshotWaitStartedAt = null;
let diagnosticCycleStartedAt = null;

// ---- Preferences ----
const DEFAULTS = {
  autoCinema: true,
  autoClose: true,
  autoRefresh: false,
  detectPause: false,
  frameScale: 1,
  lowLatDisable: true,
  whitelist: [],
  panelAutoOpen: false,
  priorityChannels: []
};

let prefs = { ...DEFAULTS };
let whitelistSet = new Set();

async function loadPrefs(sessionToken) {
  const results = await Promise.all([
    GM.getValue('autoCinema', DEFAULTS.autoCinema),
    GM.getValue('autoClose', DEFAULTS.autoClose),
    GM.getValue('autoRefresh', DEFAULTS.autoRefresh),
    GM.getValue('detectPause', DEFAULTS.detectPause),
    GM.getValue('frameScale', DEFAULTS.frameScale),
    GM.getValue('lowLatDisable', DEFAULTS.lowLatDisable),
    GM.getValue('whitelist', DEFAULTS.whitelist.join(',')),
    GM.getValue('panelAutoOpen', DEFAULTS.panelAutoOpen),
    GM.getValue('priorityChannels', DEFAULTS.priorityChannels.join(','))
  ]);

  if (sessionToken !== undefined && (sessionToken !== activationEpoch || !isActivationPath())) return false;
  const [autoCinema, autoClose, autoRefresh, detectPause, frameScale, lowLatDisable, whitelistCsv, panelAutoOpen, priorityCsv] = results;

  const rawWhitelist = String(whitelistCsv).split(',');
  const rawPriority = String(priorityCsv).split(',');
  const wlArr = normalizeChannelList(rawWhitelist);
  const priorityArr = normalizeChannelList(rawPriority);

  prefs = { autoCinema, autoClose, autoRefresh, detectPause, frameScale, lowLatDisable, whitelist: wlArr, panelAutoOpen, priorityChannels: priorityArr };

  let whitelistChanged = wlArr.join(',') !== rawWhitelist.map(s => String(s).trim().toLowerCase()).filter(Boolean).join(',');
  const priorityChanged = priorityArr.join(',') !== rawPriority.map(s => String(s).trim().toLowerCase()).filter(Boolean).join(',');
  for (const p of prefs.priorityChannels) {
    if (!wlArr.includes(p)) {
      prefs.whitelist.push(p);
      whitelistChanged = true;
    }
  }
  if (whitelistChanged) {
    await GM.setValue('whitelist', prefs.whitelist.join(','));
  }
  if (priorityChanged) {
    await GM.setValue('priorityChannels', prefs.priorityChannels.join(','));
  }

  whitelistSet = new Set(prefs.whitelist);
  return true;
}

// ---- Utilities ----
function safeRemoveNode(node) {
  try {
    if (!node) return;
    if (typeof node.remove === 'function') {
      if (node.isConnected) node.remove();
      return;
    }
    if (node.parentElement) node.parentElement.removeChild(node);
  } catch { /* noop */ }
}

function safeFrameDoc(sf) {
  try {
    return sf?.frame?.contentDocument || null;
  } catch {
    return null;
  }
}

function normalizeChannelName(value) {
  try {
    let s = String(value || '').trim().toLowerCase();
    s = s.replace(/^https?:\/\/(?:www\.)?twitch\.tv\//, '');
    s = s.replace(/^\/+/, '');
    s = s.split(/[/?#]/)[0].trim();
    if (!CHANNEL_NAME_RE.test(s)) return '';
    if (NON_CHANNEL_ROOTS.has(s)) return '';
    return s;
  } catch {
    return '';
  }
}

function normalizeChannelList(values) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    const name = normalizeChannelName(value);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function channelPathFromName(value) {
  const name = normalizeChannelName(value);
  return name ? `/${name}` : '';
}

function channelNameFromPath(path) {
  return normalizeChannelName(path);
}

function channelPathFromLocation(urlLike) {
  try {
    const u = new URL(String(urlLike || ''), location.origin);
    if (u.protocol && !/^https?:$/.test(u.protocol)) return '';
    const seg = (u.pathname || '').split('/').filter(Boolean)[0] || '';
    const name = normalizeChannelName(seg);
    return name ? `/${name}` : '';
  } catch {
    return '';
  }
}

function getFrameChannelPath(sf) {
  const doc = safeFrameDoc(sf);
  try {
    return channelPathFromLocation(doc?.location?.href || '');
  } catch {
    return '';
  }
}

function getFrameAssignedPath(sf) {
  if (!sf) return '';
  const assigned = channelPathFromName(sf.assignedPath);
  if (assigned) {
    sf.assignedPath = assigned;
    return assigned;
  }
  const current = getFrameChannelPath(sf);
  if (current) {
    sf.assignedPath = current;
  }
  return current;
}

function getFrameCurrentPath(sf) {
  if (!sf) return '';
  const current = getFrameChannelPath(sf);
  if (current) sf.currentPath = current;
  return current || sf.currentPath || '';
}

// C-02: positive observation of a readable Twitch page that is not a channel
// (root or a known non-channel section). Everything else is a channel or unknown.
function observeFrameLocation(sf) {
  const doc = safeFrameDoc(sf);
  if (!doc) return { kind: 'unknown' };
  try {
    const href = String(doc.location?.href || '');
    const u = new URL(href);
    if (!/^https?:$/.test(u.protocol) || u.origin !== location.origin) return { kind: 'unknown' };
    const seg = ((u.pathname || '').split('/').filter(Boolean)[0] || '').toLowerCase();
    if (!seg || NON_CHANNEL_ROOTS.has(seg)) {
      // A document without a standard load state cannot be characterised: ambiguous.
      if (!['loading', 'interactive', 'complete'].includes(doc.readyState)) return { kind: 'unknown' };
      return { kind: 'non-channel', loaded: doc.readyState === 'complete' };
    }
    const path = channelPathFromLocation(href);
    return path ? { kind: 'channel', path } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}
function frameShowsNonChannel(sf) {
  return !!sf && observeFrameLocation(sf).kind === 'non-channel';
}
// Evidence is scoped to the frame's current assignment. Departure is confirmed
// only by a loaded observation at least DEPARTURE_CONFIRM_MS after the first;
// any channel or unknown observation clears it. Returns none|pending|confirmed.
function noteFrameDeparture(sf) {
  const obs = observeFrameLocation(sf);
  const assigned = getFrameAssignedPath(sf);
  if (obs.kind !== 'non-channel' || !assigned) {
    if (sf) sf.departure = null;
    return 'none';
  }
  const now = nowMs();
  const d = sf.departure;
  if (!d || d.path !== assigned) {
    sf.departure = { path: assigned, firstAt: now, dueAt: now + DEPARTURE_CONFIRM_MS };
    return 'pending';
  }
  if (obs.loaded && now - d.firstAt >= DEPARTURE_CONFIRM_MS) return 'confirmed';
  d.dueAt = now < d.firstAt + DEPARTURE_CONFIRM_MS ? d.firstAt + DEPARTURE_CONFIRM_MS : now + DEPARTURE_CONFIRM_MS;
  return 'pending';
}
function departureWaitMs(sf) {
  return Math.max(0, (sf?.departure?.dueAt || 0) - nowMs());
}

function markPathOpening(path) {
  const p = channelPathFromName(path);
  if (p) openingPaths.set(p, nowMs() + OPENING_TTL_MS);
}

function clearPathOpening(path) {
  const p = channelPathFromName(path);
  if (p) openingPaths.delete(p);
}

function clearPathCooldown(path) {
  const p = channelPathFromName(path);
  if (p) reopenCooldowns.delete(p);
}

function isPathOpening(path) {
  const p = channelPathFromName(path);
  if (!p) return false;
  const until = Number(openingPaths.get(p) || 0);
  if (until > nowMs()) return true;
  openingPaths.delete(p);
  return false;
}

function markReopenCooldown(path, ms = REOPEN_COOLDOWN_MS) {
  const p = channelPathFromName(path);
  if (!p) return;
  const until = nowMs() + Math.max(0, Number(ms) || 0);
  reopenCooldowns.set(p, Math.max(Number(reopenCooldowns.get(p) || 0), until));
}

function isPathCoolingDown(path) {
  const p = channelPathFromName(path);
  if (!p) return false;
  const until = Number(reopenCooldowns.get(p) || 0);
  if (until > nowMs()) return true;
  reopenCooldowns.delete(p);
  return false;
}

function clearExpiredPathState(liveSet) {
  const now = nowMs();
  for (const [path, until] of [...openingPaths]) {
    if (until <= now || (liveSet && !liveSet.has(path))) openingPaths.delete(path);
  }
  for (const [path, until] of [...reopenCooldowns]) {
    if (until <= now || (liveSet && !liveSet.has(path))) reopenCooldowns.delete(path);
  }
}

// ---- Acquisition cycle scheduler ----
function getPriorityRank(path) {
  const name = channelNameFromPath(path);
  const rank = prefs.priorityChannels.indexOf(name);
  return rank === -1 ? null : rank;
}

function buildLiveWhitelistPaths(itemsSet) {
  const whitelistPaths = [];
  const seen = new Set();

  for (const name of prefs.whitelist) {
    const path = channelPathFromName(name);
    if (!path || seen.has(path) || !itemsSet.has(path) || isSessionExcluded(path)) continue;
    seen.add(path);
    whitelistPaths.push(path);
  }

  const priorityPaths = [];
  const prioritySet = new Set();
  for (const name of prefs.priorityChannels) {
    const path = channelPathFromName(name);
    if (!path || prioritySet.has(path) || !seen.has(path)) continue;
    prioritySet.add(path);
    priorityPaths.push(path);
  }

  return priorityPaths.concat(whitelistPaths.filter(path => !prioritySet.has(path)));
}

function orderEligiblePaths(paths) {
  const order = new Map(prefs.whitelist.map((n,i) => ['/' + n,i]));
  const rank = new Map(prefs.priorityChannels.map((n,i) => ['/' + n,i]));
  return [...new Set(paths)].filter(p => !isSessionExcluded(p) && whitelistSet.has(channelNameFromPath(p)))
    .sort((a,b) => {
      const aPriority = rank.has(a), bPriority = rank.has(b);
      if (aPriority !== bPriority) return aPriority ? -1 : 1;
      return aPriority ? rank.get(a) - rank.get(b) : (order.get(a) ?? 10000) - (order.get(b) ?? 10000);
    });
}

function buildSelectedSet(liveWhitelistPaths) {
  return Array.from(liveWhitelistPaths || []).filter(p => !isSessionExcluded(p)).slice(0, MAX_FRAMES);
}

function isSessionExcluded(path) {
  return !!lurkCycle.manualExclusions?.has(channelPathFromName(path));
}

function createChannelCycleState(path) {
  return {
    path, state: 'pending', selected: true,
    acquisitionStartedAt: null, completedAt: null,
    timerId: 0, frame: null, lastKnownLive: true, skipReason: null,
    attemptCount: 0,
    observedLoad: false, steadyRetryAfter: null
  };
}

function clearChannelAcquisitionTimer(state) {
  if (state?.timerId) clearTimeout(state.timerId);
  if (state) state.timerId = 0;
}
function clearAllAcquisitionTimers() {
  for (const s of lurkCycle.channelStates.values()) clearChannelAcquisitionTimer(s);
}
function clearFinaliseTimer() {
  if (lurkCycle.finaliseTimer) clearTimeout(lurkCycle.finaliseTimer);
  lurkCycle.finaliseTimer = 0;
}
function clearSteadyRecoveryTimer() {
  if (lurkCycle.steadyRecoveryTimer) clearTimeout(lurkCycle.steadyRecoveryTimer);
  lurkCycle.steadyRecoveryTimer = 0;
}
function clearBatchTimers() {
  for (const id of [lurkCycle.openingTimer, lurkCycle.batchTimer, lurkCycle.batchCooldownTimer, lurkCycle.clockTimer]) {
    if (id) clearTimeout(id);
  }
  lurkCycle.openingTimer = 0;
  lurkCycle.batchTimer = 0;
  lurkCycle.batchCooldownTimer = 0;
  lurkCycle.clockTimer = 0;
}
function logSchedulerState(event, extra = '') {
  if (!isDebugEnabled()) return;
  const category = event === 'Window finished' ?
    (extra.includes('result=completed') ? 'success' : 'warning') :
    (event === 'Entering steady mode' || event.startsWith('Controlled cleanup complete')
      ? 'success' : 'lifecycle');
  log(`${event} | mode=${lurkCycle.mode} generation=${lurkCycle.generation}`
    + ` selected=${JSON.stringify(lurkCycle.selectedPaths)}`
    + ` open=${JSON.stringify(streamFrames.map(getFrameAssignedPath))} ${extra}`, category);
}
function resetLurkCycle() {
  if (lurkCycle.cleanupTimer) clearTimeout(lurkCycle.cleanupTimer);
  clearAllAcquisitionTimers();
  clearBatchTimers();
  clearFinaliseTimer();
  clearSteadyRecoveryTimer();
  diagnosticCleanupStartedAt = null;
  diagnosticLastClosureAt = null;
  diagnosticSnapshotWaitStartedAt = null;
  diagnosticCycleStartedAt = null;
  lurkCycle = {
    mode: 'idle', generation: lurkCycle.generation + 1, selectedPaths: [], queue: [],
    channelStates: new Map(), latestLivePaths: [], latestLiveSet: new Set(),
    latestDetectedLiveCount: null, latestLiveCoverage: null, settingsDirty: false, finaliseTimer: 0,
    openingTimer: 0, batchTimer: 0, batchCooldownTimer: 0, clockTimer: 0,
    batch: null, specialCompanionHandoff: null, manualExclusions: new Set(), cycleCompleted: false,
    awaitingResumeSnapshot: false, lastTimerBeat: null,
    lastFinalOpenAt: null, finalRetainedPaths: [],
    steadyRecoveryTimer: 0, priorityObservationCounter: 0, priorityLastObservation: 0,
    priorityObservations: new Map(), priorityPendingPaths: new Set(),
    cleanupTimer: 0, cleanupToken: 0, lastAutomaticClosureAt: null, restartAfterObservationId: 0
  };
}
function findStreamFrameByPath(path) {
  const wanted = channelPathFromName(path);
  return wanted ? streamFrames.find(sf => getFrameAssignedPath(sf) === wanted) || null : null;
}
// A channel's state pointer is actionable only while it names a live registered
// frame still assigned to that channel; otherwise use the live lookup (C-01).
function resolveOwnedFrame(path, preferredFrame = null) {
  if (preferredFrame && preferredFrame.frame && streamFrames.includes(preferredFrame) &&
      getFrameAssignedPath(preferredFrame) === path) return preferredFrame;
  return findStreamFrameByPath(path);
}
function orderSelectedPaths(paths) {
  return orderEligiblePaths(paths);
}
function rebuildAcquisitionQueue() {
  lurkCycle.selectedPaths = orderSelectedPaths(lurkCycle.selectedPaths);
  lurkCycle.queue = lurkCycle.selectedPaths.filter(path => {
    const state = lurkCycle.channelStates.get(path);
    return state?.selected && state.state === 'pending';
  });
}
function setChannelPending(path) {
  let state = lurkCycle.channelStates.get(path);
  if (!state) {
    state = createChannelCycleState(path);
    lurkCycle.channelStates.set(path, state);
  }
  clearChannelAcquisitionTimer(state);
  state.state = 'pending'; state.selected = true;
  state.acquisitionStartedAt = null; state.frame = null;
  state.lastKnownLive = lurkCycle.latestLiveSet.has(path);
  state.skipReason = null;
  return state;
}
function countPendingChannels() { return lurkCycle.selectedPaths.filter(p => lurkCycle.channelStates.get(p)?.state === 'pending').length; }
function choosePassiveFillerPath() {
  return lurkCycle.selectedPaths.find(path => {
    const s = lurkCycle.channelStates.get(path);
    return s?.state === 'completed' && s.lastKnownLive && !isSessionExcluded(path);
  }) || '';
}
// Only the two newly completed frames in an intact three-channel batch may
// start this handoff. A completed frame is never treated as a new acquisition.
function prepareThreeChannelCompanionHandoff(previous) {
  if (!canTransitionAutomatically() || lurkCycle.selectedPaths.length !== 3 ||
      streamFrames.length !== 2 || previous.newPaths.length !== 2 ||
      new Set(previous.newPaths).size !== 2) return null;
  const completed = previous.newPaths;
  const states = completed.map(path => lurkCycle.channelStates.get(path));
  const retained = orderEligiblePaths(completed)[0];
  if (completed.some((path, i) => {
    const s = states[i];
    return !lurkCycle.selectedPaths.includes(path) || !lurkCycle.latestLiveSet.has(path) ||
      isSessionExcluded(path) || !s?.selected || s.state !== 'completed' ||
      typeof s.completedAt !== 'number' || s.timerId || !s.frame ||
      !streamFrames.includes(s.frame) || getFrameAssignedPath(s.frame) !== path ||
      (getFrameCurrentPath(s.frame) && getFrameCurrentPath(s.frame) !== path) ||
      (path !== retained && frameShowsNonChannel(s.frame)) || s.frame.container?.isConnected === false;
  }) || states[0].frame === states[1].frame) return null;
  const pending = lurkCycle.selectedPaths.filter(path => lurkCycle.channelStates.get(path)?.state === 'pending');
  if (pending.length !== 1 || lurkCycle.selectedPaths.some(path => lurkCycle.channelStates.get(path)?.state === 'active')) return null;
  const pendingState = lurkCycle.channelStates.get(pending[0]);
  if (!lurkCycle.latestLiveSet.has(pending[0]) || !pendingState?.selected ||
      isSessionExcluded(pending[0]) || isPathCoolingDown(pending[0]) ||
      (pendingState.retryAfter || 0) > nowMs() || pendingState.attemptCount >= 3) return null;
  // R-03: unresolved departure evidence on the preferred companion preserves its
  // frame only provisionally, for revalidation at the existing appointment; it
  // is not healthy retention. Confirmed departure keeps the existing rejection.
  const frame = lurkCycle.channelStates.get(retained)?.frame;
  if (frameShowsNonChannel(frame) && noteFrameDeparture(frame) === 'confirmed') return null;
  return { retained, completed: [...completed], pending: pending[0], frame };
}

// The roster can change during the existing 30-second inter-batch cooldown.
// Revalidate *all* selected paths, not merely the currently runnable queue.
function validThreeChannelCompanionHandoff(handoff) {
  if (lurkCycle.mode !== 'acquiring' || !canTransitionAutomatically() ||
      lurkCycle.selectedPaths.length !== 3 || lurkCycle.batch ||
      !handoff || lurkCycle.selectedPaths.filter(p => lurkCycle.channelStates.get(p)?.state === 'pending').length !== 1 ||
      lurkCycle.selectedPaths.some(p => lurkCycle.channelStates.get(p)?.state === 'active') ||
      lurkCycle.channelStates.get(handoff.pending)?.state !== 'pending' ||
      !lurkCycle.latestLiveSet.has(handoff.pending) || isSessionExcluded(handoff.pending) ||
      isPathCoolingDown(handoff.pending) ||
      (lurkCycle.channelStates.get(handoff.pending)?.retryAfter || 0) > nowMs()) return false;
  if (orderEligiblePaths(handoff.completed)[0] !== handoff.retained ||
      handoff.completed.some(path => {
        const s = lurkCycle.channelStates.get(path);
        return !lurkCycle.selectedPaths.includes(path) || !lurkCycle.latestLiveSet.has(path) ||
          isSessionExcluded(path) || s?.state !== 'completed' || !s.selected;
      })) return false;
  const s = lurkCycle.channelStates.get(handoff.retained);
  // R-03: revalidate the same frame object at the appointment. A channel or
  // unknown (unreadable) observation clears stale departure evidence and stays
  // tolerated as before, but unknown is not proof of recovery; a known
  // non-channel page fails, so the existing fallback runs.
  return streamFrames.length === 1 && s?.frame === streamFrames[0] &&
    (!handoff.frame || handoff.frame === streamFrames[0]) &&
    getFrameAssignedPath(streamFrames[0]) === handoff.retained &&
    (!getFrameCurrentPath(streamFrames[0]) || getFrameCurrentPath(streamFrames[0]) === handoff.retained) &&
    noteFrameDeparture(streamFrames[0]) === 'none' && streamFrames[0].container?.isConnected !== false;
}

function cancelThreeChannelCompanionHandoff() {
  const handoff = lurkCycle.specialCompanionHandoff;
  lurkCycle.specialCompanionHandoff = null;
  if (!handoff) return;
  const s = lurkCycle.channelStates.get(handoff.retained);
  const sf = s?.frame;
  if (sf && streamFrames.includes(sf) && getFrameAssignedPath(sf) === handoff.retained &&
      s.state === 'completed') {
    removeStreamFrame(sf, 'Cancelling three-channel companion retention', false, 0);
    s.frame = null;
  }
}

function trimFramesForAcquisition(specialKeep = '') {
  // Called only at a safe boundary. A lone completed filler may be retained
  // if another channel came online after its original window.
  const pending = countPendingChannels();
  // R-03: a known non-channel page is not kept as a companion at a boundary.
  const keep = specialKeep || (pending === 1 && streamFrames.length === 1
    && lurkCycle.channelStates.get(getFrameAssignedPath(streamFrames[0]))?.state === 'completed'
    && !frameShowsNonChannel(streamFrames[0])
    ? getFrameAssignedPath(streamFrames[0]) : '');
  for (const sf of [...streamFrames]) {
    const path = getFrameAssignedPath(sf);
    if (path === keep || lurkCycle.channelStates.get(path)?.state === 'active') continue;
    removeStreamFrame(sf, `Releasing ${path} for next acquisition batch`, false, 0);
  }
}
function beginAcquisitionSelection(selectedPaths, newCycle = true) {
  // Only the idle/scanning entry is permitted to call this function as a new cycle.
  if (lurkCycle.cycleCompleted || !['idle','scanning'].includes(lurkCycle.mode)) return;
  const selected = buildSelectedSet(selectedPaths);
  if (!selected.length) { lurkCycle.mode = 'scanning'; return; }
  if (newCycle) lurkCycle.generation += 1;
  if (isDebugEnabled()) diagnosticCycleStartedAt = diagnosticNowMs();
  lurkCycle.selectedPaths = selected;
  for (const path of selected) setChannelPending(path);
  rebuildAcquisitionQueue();
  lurkCycle.mode = 'acquiring';
  pumpAcquisitionQueue();
}
function removePathFromSelection(path) {
  const s = lurkCycle.channelStates.get(path);
  if (s) s.selected = false;
  lurkCycle.selectedPaths = lurkCycle.selectedPaths.filter(p => p !== path);
  lurkCycle.queue = lurkCycle.queue.filter(p => p !== path);
}
function markChannelTerminal(path, stateName, reason, cooldownMs = 0) {
  if (lurkCycle.specialCompanionHandoff?.retained === path ||
      lurkCycle.specialCompanionHandoff?.pending === path ||
      lurkCycle.specialCompanionHandoff?.completed.includes(path)) {
    lurkCycle.specialCompanionHandoff = null;
  }
  const state = lurkCycle.channelStates.get(path);
  if (!state) return;
  // An actual early end of a new window interrupts its batch (B-01).
  if (state.state === 'active' && lurkCycle.batch?.newPaths.includes(path)) lurkCycle.batch.interrupted = true;
  if (state.state === 'active' && typeof state.diagnosticWindowStartedAt === 'number' && isDebugEnabled()) {
    const elapsed = Math.round(diagnosticNowMs() - state.diagnosticWindowStartedAt);
    log(`Window interrupted | channel=${path} elapsed=${elapsed}ms reason=${reason} result=${stateName}`, 'warning');
  }
  clearChannelAcquisitionTimer(state);
  const sf = resolveOwnedFrame(path, state.frame);
  if (sf) removeStreamFrame(sf, `Removing ${path}: ${reason}`, false, cooldownMs);
  state.frame = null;
  state.state = stateName; state.skipReason = reason; state.lastKnownLive = lurkCycle.latestLiveSet.has(path);
  state.acquisitionStartedAt = null;
  if (stateName === 'deferred') {
    state.selected = true;
    state.steadyRetryAfter = nowMs() + STEADY_RECOVERY_COOLDOWN_MS;
  }
  else removePathFromSelection(path);
}
function maybeAddReplacementChannels() {
  // A failed top-five frame is not license to promote the sixth-ranked.
  if (lurkCycle.mode === 'acquiring' && !lurkCycle.batch) refreshSelectionAtSafePoint();
}
function requestSettingsReconcileSoon(reason) {
  lurkCycle.settingsDirty = true;
  log(`Settings changed; scheduling scheduler reconcile${reason ? ` (${reason})` : ''}`);
  requestDetectSoon();
  if (lurkCycle.mode === 'steady' && !prefs.detectPause) reconcileSteadyIframes();
}
function reconcileAcquisitionSelectionAfterSettingsChange() {
  if (lurkCycle.mode !== 'acquiring' || lurkCycle.batch) return;
  refreshSelectionAtSafePoint();
}
function refreshSelectionAtSafePoint() {
  if (lurkCycle.cycleCompleted || lurkCycle.batch) return false;
  const desired = buildSelectedSet(lurkCycle.latestLivePaths.filter(p => !isSessionExcluded(p) && !isPathCoolingDown(p)));
  const desiredSet = new Set(desired);
  for (const [path,state] of lurkCycle.channelStates) {
    state.selected = desiredSet.has(path);
    const owned = state.frame && resolveOwnedFrame(path, state.frame);
    if (!state.selected && owned && state.state !== 'active') {
      removeStreamFrame(owned, 'No longer selected at batch boundary', false, 0);
      state.frame = null;
    }
  }
  for (const path of desired) {
    const s = lurkCycle.channelStates.get(path);
    if (!s) setChannelPending(path);
    else {
      s.selected = true;
      // A confirmed-offline channel that returns before acquisition ends
      // must receive its own window; previously completed history survives.
      if (['offline', 'skipped'].includes(s.state) &&
          ['offline-before-acquisition-complete', 'offline-during-acquisition-cycle'].includes(s.skipReason)) {
        if (s.completedAt !== null) { s.state = 'completed'; s.skipReason = null; }
        else if (s.attemptCount < 3) setChannelPending(path);
        else {
          s.state = 'deferred';
          s.steadyRetryAfter = nowMs() + STEADY_RECOVERY_COOLDOWN_MS;
        }
      }
    }
  }
  lurkCycle.selectedPaths = desired;
  lurkCycle.settingsDirty = false;
  rebuildAcquisitionQueue();
}
function canTransitionAutomatically() {
  return isActivationPath() && !prefs.detectPause && !lurkCycle.awaitingResumeSnapshot;
}
function recordAcquisitionFailure(path, reason) {
  const s = lurkCycle.channelStates.get(path);
  if (!s || !s.selected || lurkCycle.mode !== 'acquiring') return;
  // Within a batch this is the failure of its active window or of its scheduled second opening.
  if (lurkCycle.batch) lurkCycle.batch.interrupted = true;
  clearChannelAcquisitionTimer(s);
  // An active window already created its frame, even if teardown has since cleared the pointer.
  const hadCreatedFrame = s.state === 'active' || !!s.frame;
  const owned = s.frame && resolveOwnedFrame(path, s.frame);
  if (owned) removeStreamFrame(owned, `Invalid ${path}: ${reason}`, false, 0);
  s.frame = null; s.acquisitionStartedAt = null;
  // A frame's creation already consumed one attempt in scheduleChannelWindow.
  // Only failed creation needs an increment here.
  if (!hadCreatedFrame) s.attemptCount += 1;
  s.skipReason = reason;
  if (s.attemptCount >= 3) {
    s.state = 'deferred';
    s.steadyRetryAfter = nowMs() + STEADY_RECOVERY_COOLDOWN_MS;
  } else {
    s.state = 'pending';
    s.retryAfter = nowMs() + 30000;
  }
  rebuildAcquisitionQueue();
  if (!lurkCycle.batch && !lurkCycle.batchCooldownTimer) {
    const gen = lurkCycle.generation;
    lurkCycle.batchCooldownTimer = setTimeout(() => {
      lurkCycle.batchCooldownTimer = 0;
      if (gen === lurkCycle.generation && canTransitionAutomatically()) pumpAcquisitionQueue();
    }, 30000);
  }
  if (s.state === 'deferred' && !lurkCycle.batch && !countPendingChannels()) finaliseSteadyIframes();
}
function startAcquisitionClock() {
  if (lurkCycle.clockTimer || lurkCycle.mode !== 'acquiring') return;
  lurkCycle.lastTimerBeat = nowMs();
  const gen = lurkCycle.generation;
  const beat = () => {
    lurkCycle.clockTimer = 0;
    if (gen !== lurkCycle.generation || lurkCycle.mode !== 'acquiring') return;
    const now = nowMs(), gap = Math.max(0, now - (lurkCycle.lastTimerBeat ?? now));
    if (gap > 90000) {
      const estimatedGap = gap - 30000;
      for (const state of lurkCycle.channelStates.values()) {
        if (state.state === 'active') {
          state.suspensionDeductionMs = (state.suspensionDeductionMs || 0) + estimatedGap;
        }
      }
      log(`Suspected browser/PC suspension: ${estimatedGap} ms excluded from active windows`, 'warning');
    }
    lurkCycle.lastTimerBeat = now;
    lurkCycle.clockTimer = setTimeout(beat, 30000);
  };
  lurkCycle.clockTimer = setTimeout(beat, 30000);
}

function resumeAcquisitionAfterSnapshot() {
  if (lurkCycle.mode !== 'acquiring' || prefs.detectPause) return;
  if (!lurkCycle.batch) { pumpAcquisitionQueue(); return; }
  const batch = lurkCycle.batch;
  // Re-arm or settle every surviving active window, including when the second
  // opening is still pending: a window timer that fired while paused is dead.
  for (const path of batch.newPaths) {
    const state = lurkCycle.channelStates.get(path);
    if (state?.state !== 'active') continue;
    clearChannelAcquisitionTimer(state);
    const remaining = Math.max(0, ACQUISITION_DURATION_MS - (nowMs()-state.acquisitionStartedAt-(state.suspensionDeductionMs||0)));
    const gen = lurkCycle.generation;
    state.timerId = setTimeout(() => completeChannelAcquisition(path,gen),remaining);
  }
  if (batch.pendingSecond && !batch.openedPaths.includes(batch.pendingSecond)) {
    // Resume a deferred opening no earlier than 60 seconds after the first.
    const remaining = Math.max(0,60000-(nowMs()-batch.startedAt));
    if (lurkCycle.openingTimer) clearTimeout(lurkCycle.openingTimer);
    const gen = lurkCycle.generation;
    lurkCycle.openingTimer = setTimeout(() => {
      lurkCycle.openingTimer = 0;
      if (gen !== lurkCycle.generation || !canTransitionAutomatically() || lurkCycle.batch !== batch) return;
      openSecondBatchFrame(batch,batch.pendingSecond);
    },remaining);
    return;
  }
  const remainingEnd = Math.max(0,...batch.newPaths.map(path => {
    const state = lurkCycle.channelStates.get(path);
    return state?.state === 'active' ? ACQUISITION_DURATION_MS - (nowMs()-state.acquisitionStartedAt-(state.suspensionDeductionMs||0)) : 0;
  }));
  if (remainingEnd > 0) { scheduleBatchEnd(remainingEnd); return; }
  // R-01: pause does not cancel the batch-bound boundary timer. While it is
  // still pending, an interrupted batch keeps that actual deadline; the
  // reconcile that follows applies the B-01 early-boundary rule instead.
  if (batch.interrupted && lurkCycle.batchTimer) return;
  finishAcquisitionBatch();
}

function scheduleChannelWindow(path, frame) {
  const s = lurkCycle.channelStates.get(path);
  if (!s) return;
  s.state = 'active'; s.frame = frame;
  s.acquisitionStartedAt = nowMs();
  s.observedLoad = false; s.suspensionDeductionMs = 0;
  s.attemptCount += 1;
  s.diagnosticWindowStartedAt = isDebugEnabled() ? diagnosticNowMs() : null;
  const gen = lurkCycle.generation;
  s.timerId = setTimeout(() => completeChannelAcquisition(path,gen), ACQUISITION_DURATION_MS);
  log(`Window started | channel=${path} generation=${gen} expected=${ACQUISITION_DURATION_MS}ms`, 'lifecycle');
}
function completeChannelAcquisition(path, generation) {
  if (generation !== lurkCycle.generation || lurkCycle.mode !== 'acquiring' || !canTransitionAutomatically()) return;
  const s = lurkCycle.channelStates.get(path);
  if (!s || s.state !== 'active') return;
  const frame = s.frame || findStreamFrameByPath(path);
  if (!frame || !streamFrames.includes(frame) || getFrameAssignedPath(frame) !== path || !s.lastKnownLive) {
    markChannelTerminal(path,'deferred','invalid-frame-or-live-state');
    return;
  }
  const elapsed = nowMs() - s.acquisitionStartedAt;
  const progress = Math.max(0, elapsed - (s.suspensionDeductionMs || 0));
  if (progress < ACQUISITION_DURATION_MS) {
    s.timerId = setTimeout(() => completeChannelAcquisition(path,generation), ACQUISITION_DURATION_MS - progress);
    return;
  }
  // C-02: a known non-channel page blocks credit until the observation resolves;
  // wait for the next eligible confirmation instead of retrying every second.
  const departure = noteFrameDeparture(frame);
  if (departure === 'confirmed') {
    frame.departure = null;
    recordAcquisitionFailure(path, 'navigated-away-during-acquisition:non-channel');
    return;
  }
  if (departure === 'pending') {
    clearChannelAcquisitionTimer(s);
    s.timerId = setTimeout(() => completeChannelAcquisition(path,generation), departureWaitMs(frame));
    return;
  }
  // An inaccessible cross-origin document is not a proven failure. Completion
  // needs observed load evidence (a same-channel or unreadable-document load of
  // this frame); it is not verification of playback.
  if (!s.observedLoad) {
    s.state = 'indeterminate'; s.skipReason = 'load-unobservable';
    s.steadyRetryAfter = nowMs() + STEADY_RECOVERY_COOLDOWN_MS;
    if (frame) { removeStreamFrame(frame, 'Unconfirmed iframe observation budget', false, 0); s.frame = null; }
  } else {
    s.state = 'completed'; s.completedAt = nowMs();
  }
  clearChannelAcquisitionTimer(s);
  const diagnosticElapsed = typeof s.diagnosticWindowStartedAt !== 'number' ? null :
    Math.round(diagnosticNowMs() - s.diagnosticWindowStartedAt);
  const delta = diagnosticElapsed === null ? null : diagnosticElapsed - ACQUISITION_DURATION_MS;
  const durationText = diagnosticElapsed === null ? 'actual=unavailable' :
    `actual=${diagnosticElapsed}ms deviation=${delta >= 0 ? '+' : ''}${delta}ms`;
  logSchedulerState('Window finished',
    `${path} expected=${ACQUISITION_DURATION_MS}ms ${durationText} active=${Math.round(progress)}ms result=${s.state}`);
}
function scheduleBatchEnd(delay) {
  if (lurkCycle.batchTimer) clearTimeout(lurkCycle.batchTimer);
  const gen = lurkCycle.generation;
  const batch = lurkCycle.batch;
  // Bound to its batch: an obsolete callback can neither finish a newer batch
  // nor clear a newer timer ID.
  const id = setTimeout(() => {
    if (lurkCycle.batchTimer === id) lurkCycle.batchTimer = 0;
    if (gen !== lurkCycle.generation || lurkCycle.batch !== batch || !canTransitionAutomatically()) return;
    finishAcquisitionBatch();
  }, delay);
  lurkCycle.batchTimer = id;
}
// B-01: an interrupted batch (a new window ended early or its scheduled
// second failed) may retire at a safe boundary once nothing legitimate remains
// in it, instead of idling until its planned end. Called only after roster,
// exclusion and frame mutations have settled; never from finishAcquisitionBatch.
function pendingSecondMayStillOpen(batch) {
  const second = batch.pendingSecond;
  if (!second || batch.pendingSecondRole !== 'acquisition' || isSessionExcluded(second) ||
      !whitelistSet.has(channelNameFromPath(second))) return false;
  const s = lurkCycle.channelStates.get(second);
  if (!s || s.attemptCount >= 3) return false;
  if (s.state === 'pending') return !!s.selected;
  // A temporarily offline original candidate may return before its appointment.
  return isTemporarilyOffline(s) && s.completedAt === null;
}
function maybeFinishInterruptedBatch() {
  const batch = lurkCycle.batch;
  if (!batch?.interrupted || lurkCycle.mode !== 'acquiring' || !canTransitionAutomatically()) return false;
  if (batch.newPaths.some(p => lurkCycle.channelStates.get(p)?.state === 'active')) return false;
  if (pendingSecondMayStillOpen(batch)) return false;
  if (batch.pendingSecond) {
    // An appointment that can no longer legally open, or a passive filler,
    // cannot hold an interrupted batch; keep the first-window boundary.
    if (lurkCycle.openingTimer) clearTimeout(lurkCycle.openingTimer);
    lurkCycle.openingTimer = 0;
    batch.pendingSecond = null;
    batch.pendingSecondRole = null;
    scheduleBatchEnd(Math.max(0, batch.startedAt + ACQUISITION_DURATION_MS - nowMs()));
  }
  // With no eligible roster, the original boundary is preserved.
  if (!lurkCycle.latestLivePaths.some(p => !isSessionExcluded(p))) return false;
  if (lurkCycle.batchTimer) clearTimeout(lurkCycle.batchTimer);
  lurkCycle.batchTimer = 0;
  logSchedulerState('Interrupted batch reached an early safe boundary');
  finishAcquisitionBatch();
  return true;
}
function finishAcquisitionBatch() {
  if (lurkCycle.mode !== 'acquiring' || !lurkCycle.batch || !canTransitionAutomatically()) return;
  // Let per-window timers settle first if they share a due timestamp.
  for (const path of lurkCycle.batch.newPaths) {
    const s = lurkCycle.channelStates.get(path);
    if (s?.state === 'active') completeChannelAcquisition(path,lurkCycle.generation);
  }
  if (lurkCycle.batch.newPaths.some(path => lurkCycle.channelStates.get(path)?.state === 'active')) {
    const remaining = Math.max(1000,...lurkCycle.batch.newPaths.map(p => {
      const s=lurkCycle.channelStates.get(p);
      return s?.state === 'active' ? Math.max(departureWaitMs(s.frame),
        ACQUISITION_DURATION_MS-(nowMs()-s.acquisitionStartedAt-(s.suspensionDeductionMs||0))) : 0;
    }));
    scheduleBatchEnd(remaining); return;
  }
  const previous = lurkCycle.batch;
  lurkCycle.batch = null;
  lurkCycle.openingTimer = 0;
  refreshSelectionAtSafePoint();
  if (!countPendingChannels()) { finaliseSteadyIframes(); return; }
  const special = prepareThreeChannelCompanionHandoff(previous);
  lurkCycle.specialCompanionHandoff = special;
  const keepFiller = previous.newPaths.length === 1 && streamFrames.length === 1 &&
    lurkCycle.channelStates.get(getFrameAssignedPath(streamFrames[0]))?.state === 'completed';
  if (!keepFiller) {
    trimFramesForAcquisition(special?.retained || '');
    lurkCycle.batchCooldownTimer = setTimeout(() => {
      lurkCycle.batchCooldownTimer = 0;
      if (canTransitionAutomatically() && lurkCycle.mode === 'acquiring') pumpAcquisitionQueue();
    }, 30000);
  } else pumpAcquisitionQueue();
}
function isTemporarilyOffline(s) {
  return ['offline', 'skipped'].includes(s?.state) &&
    ['offline-before-acquisition-complete', 'offline-during-acquisition-cycle'].includes(s.skipReason);
}
// Revalidate the original scheduled second path in its original role at its
// appointment. A temporarily offline/skipped original candidate may be
// restored; no other path is substituted and nothing opens untracked.
function restoreScheduledSecond(batch, second) {
  const s = lurkCycle.channelStates.get(second);
  if (!s || !lurkCycle.latestLiveSet.has(second) || isSessionExcluded(second) ||
      !whitelistSet.has(channelNameFromPath(second)) || findStreamFrameByPath(second) ||
      isPathCoolingDown(second) || (s.retryAfter || 0) > nowMs()) return false;
  const returned = isTemporarilyOffline(s);
  const role = batch.pendingSecondRole;
  if (role === 'acquisition') {
    if (s.attemptCount >= 3) return false;
    if (s.state === 'pending') return s.selected;
    if (!returned || s.completedAt !== null) return false;
  } else if (role === 'filler') {
    if (typeof s.completedAt !== 'number') return false;
    if (s.state === 'completed') return s.selected;
    if (!returned) return false;
  } else return false;
  if (!lurkCycle.selectedPaths.includes(second)) {
    if (lurkCycle.selectedPaths.length >= MAX_FRAMES) return false;
    lurkCycle.selectedPaths = orderSelectedPaths([...lurkCycle.selectedPaths, second]);
  }
  if (role === 'acquisition') setChannelPending(second);
  else { s.state = 'completed'; s.skipReason = null; s.selected = true; }
  rebuildAcquisitionQueue();
  return true;
}
function openSecondBatchFrame(batch, second) {
  if (lurkCycle.batch !== batch || !canTransitionAutomatically()) return;
  batch.pendingSecond = null;
  const eligible = restoreScheduledSecond(batch, second);
  batch.pendingSecondRole = null;
  if (!eligible) {
    scheduleBatchEnd(Math.max(0,batch.startedAt+ACQUISITION_DURATION_MS-nowMs()));
    maybeFinishInterruptedBatch();
    return;
  }
  const frame = setupFrame(second);
  if (!frame) {
    if (lurkCycle.channelStates.get(second)?.state === 'pending') recordAcquisitionFailure(second,'iframe-open-failed');
    scheduleBatchEnd(Math.max(0,batch.startedAt+ACQUISITION_DURATION_MS-nowMs()));
    maybeFinishInterruptedBatch();
    return;
  }
  batch.openedPaths.push(second);
  if (lurkCycle.channelStates.get(second)?.state === 'pending') {
    batch.newPaths.push(second);
    scheduleChannelWindow(second,frame);
  }
  scheduleBatchEnd(ACQUISITION_DURATION_MS);
}

function pumpAcquisitionQueue() {
  if (lurkCycle.mode !== 'acquiring' || !canTransitionAutomatically()) return;
  if (lurkCycle.batch || lurkCycle.batchCooldownTimer) return;
  refreshSelectionAtSafePoint();
  const handoff = lurkCycle.specialCompanionHandoff;
  if (handoff && !validThreeChannelCompanionHandoff(handoff)) cancelThreeChannelCompanionHandoff();
  const available = lurkCycle.queue.filter(path => lurkCycle.latestLiveSet.has(path)
    && (lurkCycle.channelStates.get(path)?.retryAfter || 0) <= nowMs());
  if (!available.length) {
    if (!countPendingChannels()) finaliseSteadyIframes();
    else {
      const nextRetry = Math.min(...lurkCycle.queue.map(p => lurkCycle.channelStates.get(p)?.retryAfter || nowMs()+30000));
      const gen = lurkCycle.generation;
      lurkCycle.batchCooldownTimer = setTimeout(() => {
        lurkCycle.batchCooldownTimer = 0;
        if (gen === lurkCycle.generation && canTransitionAutomatically()) pumpAcquisitionQueue();
      }, Math.max(1000,nextRetry-nowMs()));
    }
    return;
  }
  const newPaths = available.slice(0, 2);
  // Do not keep old completed pair while starting a fresh one. Retain one
  // single completed frame for a late-arriving second channel.
  const retained = streamFrames.length === 1 && newPaths.length === 1
    && lurkCycle.channelStates.get(getFrameAssignedPath(streamFrames[0]))?.state === 'completed'
    && !frameShowsNonChannel(streamFrames[0])
    && (!lurkCycle.specialCompanionHandoff ||
        (lurkCycle.specialCompanionHandoff.pending === newPaths[0] &&
         validThreeChannelCompanionHandoff(lurkCycle.specialCompanionHandoff)));
  if (!retained) trimFramesForAcquisition();
  const first = newPaths[0];
  if (streamFrames.length >= ACQUISITION_IFRAME_LIMIT) return;
  const f = setupFrame(first);
  if (!f) { recordAcquisitionFailure(first,'iframe-open-failed'); return; }
  lurkCycle.specialCompanionHandoff = null;
  const batch = {newPaths: [first], startedAt:nowMs(), openedPaths:[first], pendingSecond:null};
  if (retained) batch.openedPaths.unshift(getFrameAssignedPath(streamFrames.find(sf => sf !== f)));
  lurkCycle.batch = batch;
  scheduleChannelWindow(first,f);
  startAcquisitionClock();
  const second = newPaths.length > 1 ? newPaths[1] : (!retained && lurkCycle.selectedPaths.length === MAX_FRAMES ? choosePassiveFillerPath() : '');
  if (second && streamFrames.length < ACQUISITION_IFRAME_LIMIT) {
    const gen = lurkCycle.generation;
    batch.pendingSecond = second;
    batch.pendingSecondRole = newPaths.length > 1 ? 'acquisition' : 'filler';
    lurkCycle.openingTimer = setTimeout(() => {
      lurkCycle.openingTimer = 0;
      if (gen !== lurkCycle.generation || !canTransitionAutomatically() || lurkCycle.batch !== batch) return;
      openSecondBatchFrame(batch, second);
    }, 60000);
  } else scheduleBatchEnd(ACQUISITION_DURATION_MS);
  logSchedulerState('Started batch');
}

function getFinalSelectedPaths() {
  const eligible = orderEligiblePaths(lurkCycle.latestLivePaths.filter(p => !isSessionExcluded(p)
    && !['deferred','indeterminate'].includes(lurkCycle.channelStates.get(p)?.state)));
  // The final batch is protected until steady entry (except explicit revocation/offline).
  const kept = (lurkCycle.finalRetainedPaths || []).filter(p =>
    eligible.includes(p) && !!findStreamFrameByPath(p));
  return [...kept, ...eligible.filter(p => !kept.includes(p))].slice(0,MAX_FRAMES);
}

function enterSteadyMode(finalPaths) {
  if (finalPaths.some(path => !findStreamFrameByPath(path))) return false;
  clearFinaliseTimer();
  lurkCycle.mode = 'steady';
  lurkCycle.cycleCompleted = true;
  lurkCycle.finalRetainedPaths = [];
  lurkCycle.queue = [];
  for (const state of lurkCycle.channelStates.values()) {
    state.selected = finalPaths.includes(state.path);
  }
  lurkCycle.selectedPaths = [...finalPaths];
  reconcileSteadyIframes();
  setStreamsBadge(streamFrames.length, lurkCycle.latestDetectedLiveCount);
  const duration = diagnosticCycleStartedAt === null ? 'unavailable' :
    `${Math.round(diagnosticNowMs() - diagnosticCycleStartedAt)}ms`;
  logSchedulerState('Entering steady mode', `cycleElapsed=${duration}`);
  diagnosticCycleStartedAt = null;
  return true;
}

function continueFinalisation(generation) {
  if (lurkCycle.mode !== 'finalising' || generation !== lurkCycle.generation || !canTransitionAutomatically()) return;
  const wanted = getFinalSelectedPaths();
  const wantedSet = new Set(wanted);
  const seen = new Set();
  for (const sf of [...streamFrames]) {
    const p = getFrameAssignedPath(sf);
    if (p && wantedSet.has(p) && !seen.has(p)) { seen.add(p); continue; }
    removeStreamFrame(sf, 'Removing ineligible finalisation frame', false, 0);
  }
  // C-02: a slot showing a known non-channel page is not yet healthy; the raid
  // check observes it and removes it once the departure is confirmed.
  for (const sf of [...streamFrames]) if (frameShowsNonChannel(sf)) checkAndHandleRaid(sf);
  const missing = wanted.filter(path => !findStreamFrameByPath(path));
  const unresolved = streamFrames.filter(frameShowsNonChannel);
  if (!missing.length && !unresolved.length) { enterSteadyMode(wanted); return; }
  if (lurkCycle.finaliseTimer) return;
  if (!missing.length) {
    lurkCycle.finaliseTimer = setTimeout(() => {
      lurkCycle.finaliseTimer = 0;
      continueFinalisation(generation);
    }, Math.max(1000, Math.min(...unresolved.map(departureWaitMs))));
    return;
  }
  const remaining = lurkCycle.lastFinalOpenAt === null ? 0 :
    Math.max(0, FINAL_REOPEN_STAGGER_MS - (nowMs()-lurkCycle.lastFinalOpenAt));
  if (remaining > 0) {
    lurkCycle.finaliseTimer = setTimeout(() => {
      lurkCycle.finaliseTimer = 0;
      continueFinalisation(generation);
    },remaining);
    return;
  }
  const path = missing[0];
  const frame = setupFrame(path);
  if (frame) {
    let state = lurkCycle.channelStates.get(path);
    if (!state) {
      state = createChannelCycleState(path);
      state.state = 'unacquired';
      lurkCycle.channelStates.set(path,state);
    }
    state.frame = frame;
    state.selected = true;
    lurkCycle.lastFinalOpenAt = nowMs();
  }
  const remainingPaths = getFinalSelectedPaths().filter(p => !findStreamFrameByPath(p));
  const stillUnresolved = streamFrames.filter(frameShowsNonChannel);
  if (!remainingPaths.length && !stillUnresolved.length) enterSteadyMode(getFinalSelectedPaths());
  else {
    lurkCycle.finaliseTimer = setTimeout(() => {
      lurkCycle.finaliseTimer = 0;
      continueFinalisation(generation);
    }, remainingPaths.length ? (frame ? FINAL_REOPEN_STAGGER_MS : DETECT_SOON_MIN_MS) :
      Math.max(1000, Math.min(...stillUnresolved.map(departureWaitMs))));
  }
}

function finaliseSteadyIframes() {
  if (!canTransitionAutomatically() || lurkCycle.cycleCompleted) return;
  if (lurkCycle.mode !== 'finalising') {
    lurkCycle.specialCompanionHandoff = null;
    clearBatchTimers();
    clearAllAcquisitionTimers();
    lurkCycle.mode = 'finalising';
    lurkCycle.finalRetainedPaths = streamFrames.map(getFrameAssignedPath)
      .filter(p => lurkCycle.channelStates.get(p)?.state === 'completed' && !isSessionExcluded(p));
    lurkCycle.lastFinalOpenAt = null;
    logSchedulerState('Entering finalisation');
  }
  continueFinalisation(lurkCycle.generation);
}

function reorderSteadyFrames(paths) {
  // Moving connected iframes can reload their browsing contexts. Use flex
  // order for presentation; only reattach frames already orphaned by a lost
  // overlay, whose browsing contexts cannot be preserved by reparenting.
  const order = new Map(paths.map((path, index) => [path, index]));
  const host = getStreamsHost();
  for (const sf of streamFrames) {
    if (!sf.container) continue;
    if (host && !sf.container.isConnected) host.appendChild(sf.container);
    sf.container.style.order = String(order.get(getFrameAssignedPath(sf)) ?? MAX_FRAMES);
  }
  streamFrames.sort((a, b) => {
    const aRank = order.get(getFrameAssignedPath(a)) ?? Number.MAX_SAFE_INTEGER;
    const bRank = order.get(getFrameAssignedPath(b)) ?? Number.MAX_SAFE_INTEGER;
    return aRank - bRank;
  });
}

function finishPriorityRestartCleanup(token) {
  if (lurkCycle.mode !== 'restartCleanup' || token !== lurkCycle.cleanupToken) return;
  if (lurkCycle.cleanupTimer) clearTimeout(lurkCycle.cleanupTimer);
  lurkCycle.cleanupTimer = 0;
  lurkCycle.mode = 'restartAwaitingSnapshot';
  lurkCycle.restartAfterObservationId = lurkCycle.priorityLastObservation;
  const elapsed = diagnosticCleanupStartedAt === null ? 'unavailable' :
    `${Math.round(diagnosticNowMs() - diagnosticCleanupStartedAt)}ms`;
  logSchedulerState('Controlled cleanup complete; waiting for fresh live snapshot', `elapsed=${elapsed}`);
  diagnosticSnapshotWaitStartedAt = isDebugEnabled() ? diagnosticNowMs() : null;
  diagnosticCleanupStartedAt = null;
  diagnosticLastClosureAt = null;
  requestDetectSoon();
}

function advancePriorityRestartCleanup(token) {
  if (lurkCycle.mode !== 'restartCleanup' || token !== lurkCycle.cleanupToken || !isActivationPath()) return;
  if (prefs.detectPause || lurkCycle.awaitingResumeSnapshot) return;
  if (diagnosticCleanupStartedAt === null && isDebugEnabled()) {
    diagnosticCleanupStartedAt = diagnosticNowMs();
    log(`Controlled cleanup started | generation=${lurkCycle.generation} frames=${streamFrames.length}`, 'lifecycle');
  }
  if (lurkCycle.cleanupTimer) { clearTimeout(lurkCycle.cleanupTimer); lurkCycle.cleanupTimer = 0; }
  if (!streamFrames.length) {
    finishPriorityRestartCleanup(token);
    return;
  }
  const elapsed = lurkCycle.lastAutomaticClosureAt === null ? Infinity :
    nowMs() - lurkCycle.lastAutomaticClosureAt;
  if (elapsed < FINAL_REOPEN_STAGGER_MS) {
    const generation = lurkCycle.generation;
    lurkCycle.cleanupTimer = setTimeout(() => {
      lurkCycle.cleanupTimer = 0;
      if (lurkCycle.generation === generation) advancePriorityRestartCleanup(token);
    }, FINAL_REOPEN_STAGGER_MS - elapsed);
    return;
  }
  // Only count actual automatic closures for spacing. An externally removed
  // or manually closed frame is never restored just to close it again.
  const frame = streamFrames[0];
  const closedPath = getFrameAssignedPath(frame);
  if (removeStreamFrame(frame, 'Controlled priority reacquisition cleanup', false, 0)) {
    lurkCycle.lastAutomaticClosureAt = nowMs();
    if (isDebugEnabled()) {
      const closedAt = diagnosticNowMs();
      const gap = diagnosticLastClosureAt === null ? 'first closure' :
        `gap=${Math.round(closedAt - diagnosticLastClosureAt)}ms`;
      diagnosticLastClosureAt = closedAt;
      log(`Closed ${closedPath} | ${gap} remaining=${streamFrames.length}`, 'lifecycle');
    }
  }
  if (!streamFrames.length) {
    finishPriorityRestartCleanup(token);
  } else {
    advancePriorityRestartCleanup(token);
  }
}

function commitPriorityRestart(triggerPath, observationId) {
  if (lurkCycle.mode !== 'steady' || prefs.detectPause || !prefs.autoClose ||
      observationId !== lurkCycle.priorityLastObservation ||
      !lurkCycle.latestLiveSet.has(triggerPath) ||
      !selectQualifyingPriorityEdges(new Set([triggerPath]),
        lurkCycle.latestLivePaths, lurkCycle.latestLiveCoverage).length) return false;
  clearSteadyRecoveryTimer();
  clearFinaliseTimer();
  clearBatchTimers();
  clearAllAcquisitionTimers();
  lurkCycle.specialCompanionHandoff = null;
  lurkCycle.mode = 'restartCleanup';
  lurkCycle.generation += 1;
  lurkCycle.cleanupToken += 1;
  lurkCycle.lastAutomaticClosureAt = null;
  diagnosticCleanupStartedAt = null;
  diagnosticLastClosureAt = null;
  lurkCycle.restartAfterObservationId = observationId ?? lurkCycle.priorityLastObservation;
  logSchedulerState('Priority live edge committed; beginning controlled restart', `trigger=${triggerPath}`);
  advancePriorityRestartCleanup(lurkCycle.cleanupToken);
  return true;
}

function beginCommittedReacquisition(livePaths, coverage, observationId) {
  if (lurkCycle.mode !== 'restartAwaitingSnapshot' || coverage !== 'established' ||
      observationId <= lurkCycle.restartAfterObservationId ||
      lurkCycle.priorityLastObservation !== observationId || prefs.detectPause ||
      !isActivationPath() || streamFrames.length) return false;
  // This is deliberately NOT resetLurkCycle(): the current route session and
  // its manual exclusions and live-transition baselines must survive.
  clearAllAcquisitionTimers();
  clearBatchTimers();
  clearFinaliseTimer();
  clearSteadyRecoveryTimer();
  lurkCycle.channelStates = new Map();
  lurkCycle.selectedPaths = [];
  lurkCycle.queue = [];
  lurkCycle.batch = null;
  lurkCycle.specialCompanionHandoff = null;
  lurkCycle.finalRetainedPaths = [];
  lurkCycle.lastFinalOpenAt = null;
  lurkCycle.lastTimerBeat = null;
  lurkCycle.settingsDirty = false;
  lurkCycle.cycleCompleted = false;
  lurkCycle.generation += 1;
  lurkCycle.mode = 'scanning';
  lurkCycle.restartAfterObservationId = observationId;
  const candidates = buildSelectedSet(orderEligiblePaths(livePaths).filter(p => !isPathCoolingDown(p)));
  beginAcquisitionSelection(candidates, true);
  const wait = diagnosticSnapshotWaitStartedAt === null ? 'unavailable' :
    `${Math.round(diagnosticNowMs() - diagnosticSnapshotWaitStartedAt)}ms`;
  logSchedulerState('Fresh acquisition cycle after priority restart', `snapshotWait=${wait}`);
  diagnosticSnapshotWaitStartedAt = null;
  return true;
}

function selectQualifyingPriorityEdges(edges, livePaths, coverage) {
  if (coverage !== 'established') return [];
  const selected = new Set(buildSelectedSet(orderEligiblePaths(livePaths)));
  return orderEligiblePaths([...edges]).filter(p =>
    getPriorityRank(p) !== null && selected.has(p) && !isSessionExcluded(p));
}

function reconcileSteadyIframes(heldPriorityPaths = lurkCycle.priorityPendingPaths) {
  if (lurkCycle.mode !== 'steady' || !canTransitionAutomatically()) return;
  const candidatePaths = lurkCycle.latestLivePaths.filter(p => {
    if (isSessionExcluded(p)) return false;
    const state = lurkCycle.channelStates.get(p);
    return !(['deferred','indeterminate'].includes(state?.state) &&
      nowMs() < (state.steadyRetryAfter ?? Infinity));
  });
  // Hold a first-live priority candidate only when it would displace an
  // existing playing frame; ordinary offline cleanup and empty-slot fill continue.
  const capacityIsFullAndLive = streamFrames.length >= MAX_FRAMES && streamFrames.every(sf =>
    lurkCycle.latestLiveSet.has(getFrameAssignedPath(sf)));
  const desired = buildSelectedSet((prefs.autoClose && capacityIsFullAndLive && heldPriorityPaths?.size)
    ? candidatePaths.filter(p => !heldPriorityPaths.has(p) || !!findStreamFrameByPath(p)) : candidatePaths);
  // With auto-management disabled, preserve existing user-allowed frames.
  const preserve = !prefs.autoClose;
  const desiredSet = new Set(desired);
  for (const sf of [...streamFrames]) {
    const p = getFrameAssignedPath(sf);
    if (isSessionExcluded(p) || !whitelistSet.has(channelNameFromPath(p)) ||
        (!preserve && (!desiredSet.has(p) || !lurkCycle.latestLiveSet.has(p)))) {
      removeStreamFrame(sf, 'Steady eligibility/priority reconcile', false, 0);
    }
  }
  // A routine single vacant slot remains immediate. When several slots are
  // vacant, recover one at a time so expensive Twitch players do not start in
  // the same tick. A pending timer also guards against 10-second detect polls
  // bypassing the 30-second spacing.
  const missingCount = desired.filter(p => !findStreamFrameByPath(p)).length;
  const multiSlotRecovery = missingCount > 1;
  let opened = false;
  if (!lurkCycle.steadyRecoveryTimer) {
    for (const p of desired) {
      if (streamFrames.length >= MAX_FRAMES) break;
      if (findStreamFrameByPath(p) || isPathCoolingDown(p) || isSessionExcluded(p)) continue;
      const frame = setupFrame(p);
      if (!frame) continue;
      let state = lurkCycle.channelStates.get(p);
      if (!state) {
        state = createChannelCycleState(p);
        state.state = 'unacquired';
        lurkCycle.channelStates.set(p,state);
      }
      state.frame = frame;
      state.selected = true;
      // Steady recovery is a new unacquired frame, never a points/window claim.
      if (['deferred','indeterminate'].includes(state.state)) {
        state.state = 'unacquired';
        state.steadyRetryAfter = null;
      }
      opened = true;
      if (multiSlotRecovery) break;
    }
    if (opened && multiSlotRecovery && desired.some(p => !findStreamFrameByPath(p))) {
      const generation = lurkCycle.generation;
      lurkCycle.steadyRecoveryTimer = setTimeout(() => {
        lurkCycle.steadyRecoveryTimer = 0;
        if (lurkCycle.generation === generation && lurkCycle.mode === 'steady' && canTransitionAutomatically()) {
          reconcileSteadyIframes();
        }
      }, FINAL_REOPEN_STAGGER_MS);
    }
  }
  lurkCycle.selectedPaths = orderSelectedPaths(streamFrames.map(getFrameAssignedPath));
  lurkCycle.settingsDirty = false;
  reorderSteadyFrames(lurkCycle.selectedPaths);
}

function isNewPriorityObservation(observationId) {
  const id = observationId === undefined ? ++lurkCycle.priorityObservationCounter : observationId;
  if (!Number.isSafeInteger(id) || id <= lurkCycle.priorityLastObservation) return false;
  lurkCycle.priorityObservationCounter = Math.max(lurkCycle.priorityObservationCounter, id);
  lurkCycle.priorityLastObservation = id;
  return true;
}

function observePriorityTransitions(observationId, livePaths, coverage) {
  const pendingPaths = new Set();
  const edges = new Set();
  if (!isNewPriorityObservation(observationId)) return { pendingPaths, edges };
  const reported = new Set(livePaths);
  // Follow all whitelisted channels, including those not currently prioritised:
  // promoting an already-live channel must not fabricate a new live edge.
  for (const name of prefs.whitelist) {
    const path = channelPathFromName(name);
    if (!path) continue;
    const live = reported.has(path);
    if (!live && coverage !== 'established') continue;
    let s = lurkCycle.priorityObservations.get(path);
    if (!s) {
      s = { status: 'unknown', offlineCount: 0, liveCount: 0, priorityAtLiveStart: false };
      lurkCycle.priorityObservations.set(path, s);
    }
    if (!live) {
      s.liveCount = 0;
      s.priorityAtLiveStart = false;
      s.offlineCount += 1;
      if (s.offlineCount >= 2) {
        if (s.status !== 'offline' && getPriorityRank(path) !== null) {
          log(`Priority offline confirmed | channel=${path} observation=${lurkCycle.priorityLastObservation}`, 'info');
        }
        s.status = 'offline';
      }
    } else {
      s.offlineCount = 0;
      s.liveCount += 1;
      if (s.liveCount === 1) s.priorityAtLiveStart = getPriorityRank(path) !== null;
      if (s.status === 'offline' && s.liveCount === 1 && s.priorityAtLiveStart) {
        pendingPaths.add(path);
        log(`Priority live candidate | channel=${path} observation=${lurkCycle.priorityLastObservation}`, 'lifecycle');
      }
      if (s.liveCount >= 2) {
        if (s.status === 'offline' && s.priorityAtLiveStart && getPriorityRank(path) !== null) {
          edges.add(path);
          log(`Priority live confirmed | channel=${path} observation=${lurkCycle.priorityLastObservation}`, 'success');
        }
        s.status = 'live';
      }
    }
  }
  lurkCycle.priorityPendingPaths = pendingPaths;
  return { pendingPaths, edges };
}

function clearPriorityTransitionBaseline() {
  lurkCycle.priorityObservations.clear();
  lurkCycle.priorityPendingPaths.clear();
}

function reconcileLurkCycle(liveWhitelistPaths, detectedLiveCount, coverage = 'established', observationId) {
  if (prefs.detectPause) return;
  const resuming = lurkCycle.awaitingResumeSnapshot;
  if (resuming) {
    lurkCycle.awaitingResumeSnapshot = false;
    clearPriorityTransitionBaseline();
  }
  const reported = Array.from(liveWhitelistPaths || []);
  const priorityTransitions = observePriorityTransitions(observationId, reported, coverage);
  // With uncertain coverage (the 50-edge limit, a malformed entry or a relevant
  // or ambiguous GraphQL error), omission cannot establish offline status.
  if (coverage === 'uncertain') {
    for (const p of lurkCycle.latestLivePaths) {
      if (!reported.includes(p) && !isSessionExcluded(p) && whitelistSet.has(channelNameFromPath(p))) reported.push(p);
    }
  }
  lurkCycle.latestLivePaths = orderEligiblePaths(reported);
  lurkCycle.latestLiveSet = new Set(lurkCycle.latestLivePaths);
  lurkCycle.latestDetectedLiveCount = detectedLiveCount;
  lurkCycle.latestLiveCoverage = coverage;

  for (const state of lurkCycle.channelStates.values()) {
    state.lastKnownLive = lurkCycle.latestLiveSet.has(state.path);
  }

  if (lurkCycle.mode === 'idle' || lurkCycle.mode === 'scanning') {
    const eligible = lurkCycle.latestLivePaths.filter(path => !isPathCoolingDown(path));
    beginAcquisitionSelection(buildSelectedSet(eligible), true);
    return;
  }

  if (lurkCycle.mode === 'restartCleanup') {
    // A committed cleanup survives changes to Auto-manage and live roster.
    if (coverage === 'established') advancePriorityRestartCleanup(lurkCycle.cleanupToken);
    return;
  }
  if (lurkCycle.mode === 'restartAwaitingSnapshot') {
    // Only an independent, complete post-cleanup observation authorises re-entry.
    if (lurkCycle.priorityLastObservation > lurkCycle.restartAfterObservationId &&
        (observationId === undefined || observationId === lurkCycle.priorityLastObservation)) {
      beginCommittedReacquisition(lurkCycle.latestLivePaths, coverage, lurkCycle.priorityLastObservation);
    }
    return;
  }

  if (lurkCycle.mode === 'steady') {
    const qualified = selectQualifyingPriorityEdges(priorityTransitions.edges, lurkCycle.latestLivePaths, coverage);
    if (qualified.length && prefs.autoClose &&
        commitPriorityRestart(qualified[0], lurkCycle.priorityLastObservation)) return;
    reconcileSteadyIframes();
    return;
  }

  if (lurkCycle.mode === 'finalising') {
    lurkCycle.settingsDirty = false;
    continueFinalisation(lurkCycle.generation);
    return;
  }

  if (lurkCycle.mode !== 'acquiring') return;

  let lostSelectedChannels = 0;
  for (const path of [...lurkCycle.selectedPaths]) {
    if (lurkCycle.latestLiveSet.has(path)) continue;
    const state = lurkCycle.channelStates.get(path);
    if (!state) continue;

    if (state.state === 'active') {
      markChannelTerminal(path, 'skipped', 'offline-before-acquisition-complete');
    } else {
      markChannelTerminal(path, 'offline', 'offline-during-acquisition-cycle');
    }
    lostSelectedChannels += 1;
  }

  if (lostSelectedChannels) maybeAddReplacementChannels();
  if (lurkCycle.settingsDirty) reconcileAcquisitionSelectionAfterSettingsChange();
  // Resume only after the resumed roster's offline/exclusion mutations have
  // settled, so an absent channel is never credited for an expired window.
  if (resuming) resumeAcquisitionAfterSnapshot();
  maybeFinishInterruptedBatch();
  pumpAcquisitionQueue();
}

function isActiveAcquisitionFrame(sf) {
  if (lurkCycle.mode !== 'acquiring') return false;
  const path = getFrameAssignedPath(sf);
  const state = lurkCycle.channelStates.get(path);
  return !!(state?.selected && state.state === 'active' && state.frame === sf);
}

function handleAcquisitionFrameFailure(sf, reason) {
  const path = getFrameAssignedPath(sf);
  if (!path || !isActiveAcquisitionFrame(sf)) return false;
  recordAcquisitionFailure(path, reason);
  return true;
}

function handleManualStreamClose(sf) {
  const path = getFrameAssignedPath(sf);
  if (!path) return;
  // Explicit manual closure wins over every automatic phase and persists only
  // for this route session, including when autoClose or detection is disabled.
  lurkCycle.manualExclusions.add(path);
  const state = lurkCycle.channelStates.get(path);
  if (state) markChannelTerminal(path, 'skipped', 'closed-by-user', 0);
  // The clicked frame itself closes even when a state pointer is stale (C-01).
  if (streamFrames.includes(sf)) removeStreamFrame(sf, 'Closed manually', false, 0);
  removePathFromSelection(path);
  lurkCycle.latestLivePaths = lurkCycle.latestLivePaths.filter(p => p !== path);
  lurkCycle.latestLiveSet.delete(path);
  lurkCycle.finalRetainedPaths = lurkCycle.finalRetainedPaths.filter(p => p !== path);
  setStreamsBadge(streamFrames.length, lurkCycle.latestDetectedLiveCount);
  maybeFinishInterruptedBatch();
  if (!prefs.detectPause) requestDetectSoon();
}

function revokeWhitelistPath(path) {
  const p = channelPathFromName(path);
  if (!p) return;
  const state = lurkCycle.channelStates.get(p);
  if (state) markChannelTerminal(p, 'skipped', 'removed-from-whitelist', 0);
  else {
    const sf = findStreamFrameByPath(p);
    if (sf) removeStreamFrame(sf, 'Removed from whitelist', false, 0);
  }
  removePathFromSelection(p);
  lurkCycle.latestLivePaths = lurkCycle.latestLivePaths.filter(x => x !== p);
  lurkCycle.latestLiveSet.delete(p);
  lurkCycle.finalRetainedPaths = lurkCycle.finalRetainedPaths.filter(x => x !== p);
  clearPathOpening(p);
  clearPathCooldown(p);
  setStreamsBadge(streamFrames.length, lurkCycle.latestDetectedLiveCount);
  maybeFinishInterruptedBatch();
}

function findOtherFrameForPath(path, exclude) {
  const wanted = channelPathFromName(path);
  if (!wanted) return null;
  for (const sf of streamFrames) {
    if (!sf || sf === exclude || sf.frame === exclude?.frame) continue;
    if (getFrameAssignedPath(sf) === wanted || getFrameCurrentPath(sf) === wanted) return sf;
  }
  return null;
}

function removeStreamFrame(sf, reason, updateBadge = true, cooldownMs = REOPEN_COOLDOWN_MS) {
  if (!sf) return false;
  if (reason) log(reason, String(reason).startsWith('Controlled priority') ? 'lifecycle' : 'warning');
  const frame = sf.frame;
  const assignedPath = getFrameAssignedPath(sf);
  if (assignedPath && cooldownMs > 0) markReopenCooldown(assignedPath, cooldownMs);
  safeTearDownStream(sf);
  // A removed frame is no channel's frame any more; other associations stay (C-01).
  for (const s of lurkCycle.channelStates.values()) if (s.frame === sf) s.frame = null;
  const before = streamFrames.length;
  streamFrames = streamFrames.filter(x => x !== sf && x.frame !== frame);
  if (updateBadge && before !== streamFrames.length) setStreamsBadge(streamFrames.length, null);
  return before !== streamFrames.length;
}

// ---- Raid detection (respects autoClose) ----
function checkAndHandleRaid(sf) {
  if (prefs.detectPause) return false;
  const acquisitionFrame = isActiveAcquisitionFrame(sf);
  if (!prefs.autoClose && !acquisitionFrame && lurkCycle.mode !== 'finalising') return false;

  try {
    // C-02: route a confirmed non-channel departure by phase, through the
    // existing failure, finalisation and removal policies.
    const departure = noteFrameDeparture(sf);
    if (departure !== 'none') {
      // R-02: controlled priority cleanup keeps sole authority over its frames
      // (spaced closures, no cooldown, no reopening before a fresh snapshot).
      if (departure === 'pending' || lurkCycle.awaitingResumeSnapshot ||
          lurkCycle.mode === 'restartCleanup' || lurkCycle.mode === 'restartAwaitingSnapshot') return false;
      const departed = getFrameAssignedPath(sf);
      sf.departure = null;
      if (acquisitionFrame) return handleAcquisitionFrameFailure(sf, 'navigated-away-during-acquisition:non-channel');
      if (lurkCycle.mode === 'finalising') {
        removeStreamFrame(sf, 'Finalisation frame navigated away', false, 0);
        requestDetectSoon();
        return true;
      }
      markReopenCooldown(departed, RAID_REOPEN_COOLDOWN_MS);
      removeStreamFrame(sf, `Frame ${departed} left for a non-channel page. Closing and allowing it to reopen if still live.`);
      requestDetectSoon();
      return true;
    }

    const doc = safeFrameDoc(sf);
    if (!doc) return false;

    const url = doc.location.href;
    const assignedPath = getFrameAssignedPath(sf);
    const currentPath = getFrameCurrentPath(sf);
    if (!assignedPath || !currentPath) return false;

    const hasRaidReferrer = url.includes('?referrer=raid') || url.includes('&referrer=raid');
    const navigatedAway = currentPath !== assignedPath;
    if (!hasRaidReferrer && !navigatedAway) return false;

    if (navigatedAway && acquisitionFrame) {
      return handleAcquisitionFrameFailure(sf, `navigated-away-during-acquisition:${currentPath}`);
    }
    if (navigatedAway && lurkCycle.mode === 'finalising') {
      removeStreamFrame(sf, 'Finalisation frame navigated away', false, 0);
      requestDetectSoon();
      return true;
    }

    if (navigatedAway) markReopenCooldown(assignedPath, RAID_REOPEN_COOLDOWN_MS);

    const newChannel = channelNameFromPath(currentPath);
    if (!newChannel) return false;

    const duplicate = findOtherFrameForPath(currentPath, sf);
    if (duplicate) {
      removeStreamFrame(sf, `Frame ${assignedPath} navigated to ${currentPath}, but that channel is already open. Closing duplicate frame.`, true, 0);
      requestDetectSoon();
      return true;
    }

    const isAllowed = whitelistSet.has(newChannel) || prefs.priorityChannels.includes(newChannel);
    if (!isAllowed) {
      removeStreamFrame(sf, `Frame ${assignedPath} navigated to non-allowed ${currentPath}. Closing and allowing source to reopen if still live.`);
      requestDetectSoon();
      return true;
    }

    if (navigatedAway) {
      log(`Frame ${assignedPath} navigated to allowed ${currentPath}. Reassigning frame.`);
      // Detach the source only; destination history and credit are untouched (C-01).
      const source = lurkCycle.channelStates.get(assignedPath);
      if (source?.frame === sf) source.frame = null;
      sf.assignedPath = currentPath;
      sf.currentPath = currentPath;
      requestDetectSoon();
    }
  } catch (e) {
    log(`Raid check error: ${e.message || String(e)}`, 'error');
  }
  return false;
}

function isActivationPath() {
  return location.pathname.startsWith(activationPath);
}

function isFollowingArea() {
  return location.pathname.startsWith('/directory/following');
}

function isUiPresent() {
  return !!(document.getElementById('tl-panel') && document.getElementById('tl-toggle'));
}

function nowMs() {
  return Date.now();
}

// ---- Refresh timer ----
function armRefreshTimer() {
  if (!prefs.autoRefresh) return;
  if (refreshJob !== -1) return;
  refreshJob = setTimeout(() => {
    logSchedulerState('Reloading parent page', 'reason=scheduled-4-hour-auto-refresh');
    location.reload();
  }, (4 * 3600000) + Math.floor(Math.random() * 10000));
}

function disarmRefreshTimer() {
  if (refreshJob === -1) return;
  clearTimeout(refreshJob);
  refreshJob = -1;
}

// ---- Player preferences ----
function applyPlayerPrefs() {
  try {
    const wantMuted = '{"default":false,"carousel":false}';
    if (localStorage.getItem('video-muted') !== wantMuted) localStorage.setItem('video-muted', wantMuted);
    if (localStorage.getItem('mature') !== 'true') localStorage.setItem('mature', 'true');
    if (prefs.lowLatDisable) {
      if (localStorage.getItem('lowLatencyModeEnabled') !== 'false') localStorage.setItem('lowLatencyModeEnabled', 'false');
    }
  } catch { /* noop */ }
}

// ---- Overlay mount/unmount ----
function ensureStylesInstalled() {
  if (!document.head) return false;

  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
#${OVERLAY_ID}{
  position:fixed; inset:0; z-index:2147483647;
  background:#0e0e10; color:#e5e7eb;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial, "Noto Sans", "Helvetica Neue", "Segoe UI Emoji";
}
#${OVERLAY_ID} *{ box-sizing:border-box; }
#${STREAMS_ID}{
  position:absolute; inset:12px 392px 12px 12px;
  overflow:auto; display:flex; flex-wrap:wrap; gap:12px; align-content:flex-start;
  padding:0;
}
#${STREAMS_ID} > div{
  display:grid; place-items:start;
}

#${OVERLAY_ID} .tl-panel{
  position:fixed; right:12px; bottom:12px; width:360px; max-height:80vh; overflow:auto;
  background:#18181b; border:1px solid #2a2a2e; border-radius:14px;
  box-shadow:0 10px 25px rgba(0,0,0,.45);
  transform:translateX(0); transition:transform .18s ease-in-out;
}
#${OVERLAY_ID} .tl-panel.is-closed{ transform:translateX(calc(100% + 12px)); }

#${OVERLAY_ID} .tl-header{
  display:flex; align-items:center; gap:8px; padding:12px 14px;
  border-bottom:1px solid #2a2a2e; position:sticky; top:0; background:#18181b; z-index:2;
}
#${OVERLAY_ID} .tl-title{ font-weight:700; letter-spacing:.2px; }
#${OVERLAY_ID} .tl-badge{
  margin-left:auto; font-size:12px; padding:2px 8px; border-radius:999px;
  background:rgba(145,70,255,.12); color:#c9b6ff; border:1px solid rgba(145,70,255,.35);
}

#${OVERLAY_ID} .tl-section{ padding:12px 14px; border-bottom:1px solid #2a2a2e; }
#${OVERLAY_ID} .tl-section-title{
  font-size:12px; text-transform:uppercase; letter-spacing:.14em; color:#a1a1aa; margin-bottom:8px;
}
#${OVERLAY_ID} .tl-row{ display:flex; gap:8px; align-items:center; }
#${OVERLAY_ID} .tl-input{
  flex:1; background:#0f0f12; color:#e5e7eb; border:1px solid #2a2a2e; border-radius:10px;
  padding:8px 10px; outline:none;
}
#${OVERLAY_ID} .tl-input::placeholder{ color:#8b8b92; }
#${OVERLAY_ID} .tl-btn{
  border:1px solid #2a2a2e; background:#121216; color:#e5e7eb;
  padding:8px 10px; border-radius:10px; cursor:pointer;
}
#${OVERLAY_ID} .tl-btn:hover{ border-color:#37373d; }
#${OVERLAY_ID} .tl-btn-primary{
  background:linear-gradient(180deg, #9146ff, #772ce8); border-color:transparent; color:white;
}

#${OVERLAY_ID} .tl-chiplist{ display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
#${OVERLAY_ID} .tl-chip{
  display:inline-flex; align-items:center; gap:8px;
  background:#101014; border:1px solid #2a2a2e; padding:6px 9px; border-radius:999px; font-size:12px;
}
#${OVERLAY_ID} .tl-chip button{ all:unset; cursor:pointer; font-weight:700; color:#bbb; }
#${OVERLAY_ID} .tl-chip button:hover{ color:#fff; }

#${OVERLAY_ID} .tl-grid{ display:grid; grid-template-columns: 1fr; gap:10px; }
#${OVERLAY_ID} .tl-switch{
  display:flex; align-items:center; justify-content:space-between;
  background:#101014; border:1px solid #2a2a2e; border-radius:10px; padding:10px 12px;
}
#${OVERLAY_ID} .tl-switch input[type="checkbox"]{
  width:38px; height:22px; appearance:none; background:#2b2b31; border-radius:999px;
  position:relative; outline:none; border:1px solid #3a3a41; cursor:pointer;
  flex-shrink: 0;
}
#${OVERLAY_ID} .tl-switch input[type="checkbox"]::after{
  content:''; width:18px; height:18px; border-radius:50%; background:#c9cad2;
  position:absolute; top:1px; left:1px; transition:left .15s ease;
}
#${OVERLAY_ID} .tl-switch input[type="checkbox"]:checked{ background:#9146ff; border-color:transparent; }
#${OVERLAY_ID} .tl-switch input[type="checkbox"]:checked::after{ left:calc(100% - 19px); background:white; }
#${OVERLAY_ID} .tl-switch small{ color:#a1a1aa; display:block; margin-top:2px; }

#${OVERLAY_ID} .tl-slider{ display:flex; align-items:center; gap:10px; }
#${OVERLAY_ID} .tl-slider input[type="range"]{ width:100%; accent-color:#9146ff; }

#${OVERLAY_ID} .tl-fab{
  position:fixed; right:12px; bottom:12px; z-index:2147483647;
  width:44px; height:44px; border-radius:50%;
  border:none; background:linear-gradient(180deg, #9146ff, #772ce8);
  color:#fff; cursor:pointer; box-shadow:0 10px 25px rgba(0,0,0,.45);
  display:flex; align-items:center; justify-content:center; padding:0;
}
#${OVERLAY_ID} .tl-fab-icon{
  width:18px; height:12px; display:block;
  background:
    linear-gradient(currentColor 0 0) 0 0 / 100% 2px no-repeat,
    linear-gradient(currentColor 0 0) 0 50% / 100% 2px no-repeat,
    linear-gradient(currentColor 0 0) 0 100% / 100% 2px no-repeat;
}
    `;
    document.head.appendChild(style);
  }

  if (!document.getElementById(HIDE_STYLE_ID)) {
    const hide = document.createElement('style');
    hide.id = HIDE_STYLE_ID;
    hide.textContent = `
html.tl-autolurk, body.tl-autolurk { overflow:hidden !important; }
body.tl-autolurk > :not(#${OVERLAY_ID}) { display:none !important; }
    `;
    document.head.appendChild(hide);
  }

  return true;
}

function mountOverlay() {
  if (!document.body || !document.head) return false;
  ensureStylesInstalled();

  if (!overlayRoot || !overlayRoot.isConnected) {
    overlayRoot = document.getElementById(OVERLAY_ID);
    if (!overlayRoot) {
      overlayRoot = document.createElement('div');
      overlayRoot.id = OVERLAY_ID;
      document.body.appendChild(overlayRoot);
    }
  }

  streamsHostEl = overlayRoot.querySelector(`#${STREAMS_ID}`);
  if (!streamsHostEl) {
    streamsHostEl = document.createElement('div');
    streamsHostEl.id = STREAMS_ID;
    overlayRoot.appendChild(streamsHostEl);
  }

  try {
    document.documentElement.classList.add('tl-autolurk');
    document.body.classList.add('tl-autolurk');
  } catch { /* noop */ }

  return true;
}

function unmountOverlay() {
  try {
    document.documentElement.classList.remove('tl-autolurk');
    document.body.classList.remove('tl-autolurk');
  } catch { /* noop */ }

  const existing = document.getElementById(OVERLAY_ID);
  if (existing) safeRemoveNode(existing);

  overlayRoot = null;
  streamsHostEl = null;

  safeRemoveNode(document.getElementById(STYLE_ID));
  safeRemoveNode(document.getElementById(HIDE_STYLE_ID));
}

function getStreamsHost() {
  const el = streamsHostEl || document.getElementById(STREAMS_ID);
  return el || document.body;
}

// ---- Theatre Mode helpers ----
function getTheatreButton(doc) {
  try {
    return doc.querySelector(THEATRE_BTN_SEL);
  } catch {
    return null;
  }
}

function isTheatreOn(btn) {
  if (!btn) return false;
  const pressed = btn.getAttribute('aria-pressed');
  if (pressed !== null) return pressed === 'true';
  const label = (btn.getAttribute('aria-label') || '').toLowerCase();
  return label.includes('exit theatre') || label.includes('exit theater');
}

function stopTheatreSync(sf) {
  if (!sf) return;

  if (sf.theatreInterval) {
    clearInterval(sf.theatreInterval);
  }
  if (sf.theatreStopTimer) {
    clearTimeout(sf.theatreStopTimer);
  }

  sf.theatreInterval = 0;
  sf.theatreStopTimer = 0;
  sf.theatreDoc = null;
  sf.theatreStartedAt = 0;
  sf.theatreTries = 0;
}

function ensureTheatreMode(sf) {
  if (!sf) return;

  if (!prefs.autoCinema) {
    stopTheatreSync(sf);
    return;
  }

  const curDoc = safeFrameDoc(sf);
  if (!curDoc) return;

  if (!sf.theatreDoc) sf.theatreDoc = curDoc;
  if (sf.theatreDoc && sf.theatreDoc !== curDoc) {
    stopTheatreSync(sf);
    sf.theatreDoc = curDoc;
  }

  const MAX_MS = 20000;
  const MAX_TRIES = 25;

  if (!sf.theatreStartedAt) sf.theatreStartedAt = nowMs();

  const attempt = () => {
    const doc = safeFrameDoc(sf);
    if (!prefs.autoCinema || !doc) return false;

    const elapsed = nowMs() - (sf.theatreStartedAt || 0);
    if (elapsed > MAX_MS || (sf.theatreTries || 0) >= MAX_TRIES) {
      stopTheatreSync(sf);
      return true;
    }

    sf.theatreTries = (sf.theatreTries || 0) + 1;

    const btn = getTheatreButton(doc);
    if (!btn) return false;
    if (!isTheatreOn(btn)) {
      btn.click();
      return false;
    }
    return true;
  };

  if (attempt()) {
    stopTheatreSync(sf);
    return;
  }

  if (!sf.theatreInterval) {
    sf.theatreInterval = setInterval(() => {
      const doc = safeFrameDoc(sf);
      if (!prefs.autoCinema || !doc) {
        stopTheatreSync(sf);
        return;
      }
      if (sf.theatreDoc && sf.theatreDoc !== doc) {
        stopTheatreSync(sf);
        sf.theatreDoc = doc;
        sf.theatreStartedAt = nowMs();
        sf.theatreTries = 0;
      }
      if (attempt()) stopTheatreSync(sf);
    }, THEATRE_SYNC_INTERVAL_MS);
  }

  if (!sf.theatreStopTimer) {
    sf.theatreStopTimer = setTimeout(() => stopTheatreSync(sf), MAX_MS + 500);
  }
}

// ---- Frame helpers ----
function onFrameLoaded(e) {
  const obj = streamFrames.find(x => x.frame === e.target);
  if (!obj) return;
  clearPathOpening(getFrameAssignedPath(obj));
  const path = getFrameAssignedPath(obj);
  const state = lurkCycle.channelStates.get(path);
  const observedPath = getFrameChannelPath(obj);
  const accessibleDoc = safeFrameDoc(obj);
  if (state && state.frame === obj && !isSessionExcluded(path) &&
      (observedPath === path || (!accessibleDoc && !observedPath))) {
    state.observedLoad = true;
    // A cross-origin load is unverified evidence, not confirmation of playback.
  }

  try {
    ['pushState', 'replaceState'].forEach(fn => {
      const h = e.target?.contentWindow?.history;
      if (!h || typeof h[fn] !== 'function') return;
      if (h[fn] && h[fn]._tl_wrapped) return;

      const prox = new Proxy(h[fn], {
        apply(target, thisArg, argList) {
          ensureTheatreMode(obj);
          return target.apply(thisArg, argList);
        }
      });

      prox._tl_wrapped = true;
      h[fn] = prox;
    });
  } catch { /* noop */ }

  if (prefs.detectPause) return;
  stopTheatreSync(obj);
  ensureTheatreMode(obj);
  checkAndHandleRaid(obj);
  // A load event is a safe event boundary for a failure it caused (B-01).
  maybeFinishInterruptedBatch();
}

function setFrameSize(item) {
  item.frame.style.transform = `scale(${prefs.frameScale})`;
  item.container.style.width = `${Math.round(1100 * prefs.frameScale)}px`;
  item.container.style.height = `${Math.round(480 * prefs.frameScale)}px`;
}

function safeTearDownStream(sf) {
  try { stopTheatreSync(sf); } catch { /* noop */ }
  try { clearPathOpening(getFrameAssignedPath(sf)); } catch { /* noop */ }
  try {
    const frame = sf?.frame;
    if (frame) {
      frame.removeEventListener('load', onFrameLoaded);
      frame.src = 'about:blank';
      frame.removeAttribute('srcdoc');
    }
  } catch { /* noop */ }
  try {
    if (sf?.container && typeof sf.container.replaceChildren === 'function') sf.container.replaceChildren();
  } catch { /* noop */ }
  safeRemoveNode(sf?.container);
  try {
    sf.frame = null;
    sf.container = null;
  } catch { /* noop */ }
}

function teardownAllStreams() {
  try {
    for (const sf of streamFrames) safeTearDownStream(sf);
  } catch { /* noop */ }
  streamFrames.length = 0;
}

function setupFrame(url) {
  const assignedPath = channelPathFromName(url);
  if (!assignedPath || isSessionExcluded(assignedPath) || !whitelistSet.has(channelNameFromPath(assignedPath))) return null;
  if (streamFrames.length >= MAX_FRAMES) return null;
  if (lurkCycle.mode === 'acquiring' && streamFrames.length >= ACQUISITION_IFRAME_LIMIT) return null;
  if (isPathOpening(assignedPath) || isPathCoolingDown(assignedPath)) return null;

  log(`Setting up new frame for ${assignedPath}`);
  markPathOpening(assignedPath);

  const elem = document.createElement('iframe');
  elem.src = assignedPath;
  elem.style.width = '1100px';
  elem.style.height = '480px';
  elem.style.gridColumnStart = '1';
  elem.style.gridRowStart = '1';
  elem.style.transformOrigin = '0 0';
  elem.addEventListener('load', onFrameLoaded);

  const container = document.createElement('div');
  container.style.position = 'relative';
  container.style.display = 'grid';
  container.style.placeItems = 'start';

  const result = {
    container,
    frame: elem,
    assignedPath,
    currentPath: assignedPath,
    theatreInterval: 0,
    theatreStopTimer: 0,
    theatreDoc: null,
    theatreStartedAt: 0,
    theatreTries: 0
  };
  setFrameSize(result);

  const closeBtn = document.createElement('button');
  closeBtn.innerText = 'Close stream';
  closeBtn.style.gridColumnStart = '1';
  closeBtn.style.gridRowStart = '1';
  closeBtn.style.zIndex = '666';
  closeBtn.addEventListener('click', () => {
    handleManualStreamClose(result);
  });

  const channelName = channelNameFromPath(assignedPath);
  if (prefs.priorityChannels.includes(channelName)) {
    const starSpan = document.createElement('span');
    starSpan.textContent = '⭐ ';
    starSpan.style.marginRight = '4px';
    starSpan.title = 'Priority channel – preferred when slots are full';
    closeBtn.prepend(starSpan);
  }

  container.append(elem, closeBtn);

  const host = getStreamsHost();
  if (host) host.appendChild(container);
  else if (document.body) document.body.appendChild(container);

  streamFrames.push(result);
  ensureTheatreMode(result);

  setStreamsBadge(streamFrames.length, null);
  return result;
}

// ---- Request helpers ----
function headersToPlain(hLike) {
  const out = {};
  try {
    if (hLike && typeof hLike.forEach === 'function') {
      hLike.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
    } else if (hLike && typeof hLike === 'object') {
      for (const [k, v] of Object.entries(hLike)) out[String(k).toLowerCase()] = String(v);
    }
  } catch { /* noop */ }

  for (const k of Object.keys(out)) {
    if (FORBIDDEN_HEADERS.has(k)) delete out[k];
  }
  return out;
}

function gmPostJSON(url, { headers, body, method = 'POST' }, anonymous = true) {
  return new Promise((resolve, reject) => {
    GM.xmlHttpRequest({
      url,
      method,
      data: body,
      headers: Object.assign({ 'content-type': 'application/json' }, headers || {}),
      timeout: 15000,
      anonymous: !!anonymous,
      onload: r => {
        if (r.status >= 200 && r.status < 400) {
          resolve(r.responseText);
          return;
        }
        const err = new Error(`HTTP ${r.status}`);
        try { err.status = r.status; } catch { /* noop */ }
        try { err.responseText = r.responseText; } catch { /* noop */ }
        reject(err);
      },
      onerror: e => reject(new Error(e?.error || 'Network error')),
      ontimeout: () => reject(new Error('Timeout'))
    });
  });
}

function responseLooksUnauthed(root) {
  try {
    if (!root) return false;

    const cu = root?.data?.currentUser;
    if (cu === null) return true;

    const errs = root?.errors;
    if (Array.isArray(errs)) {
      for (const er of errs) {
        const code = er?.extensions?.code;
        const msg = String(er?.message || '').toLowerCase();
        if (String(code || '').toUpperCase().includes('UNAUTH')) return true;
        if (msg.includes('unauth')) return true;
        if (msg.includes('login')) return true;
        if (msg.includes('authentication')) return true;
      }
    }
  } catch { /* noop */ }
  return false;
}

function shouldFlipAnonymousOnHttpError(err) {
  const s = Number(err?.status || 0);
  return s === 401 || s === 403;
}

function canFlipAnonymous() {
  const last = Number(fetchOpts?._anonLastFlip || 0);
  const now = nowMs();
  return (now - last) >= 60000;
}

function summariseErrors(root) {
  try {
    const errs = root?.errors;
    if (!Array.isArray(errs) || !errs.length) return '';
    const top = errs.slice(0, 3).map(e => {
      const code = e?.extensions?.code ? String(e.extensions.code) : '';
      const msg = e?.message ? String(e.message) : '';
      return code ? `${code}: ${msg}` : msg;
    }).filter(Boolean);
    return top.length ? top.join(' | ') : '';
  } catch {
    return '';
  }
}

// Classify one accepted live-list response. Returns null for an unusable list
// (existing failure path), otherwise usable positive paths and coverage. Only a
// valid bare login yields a positive; malformed entries, the 50-edge limit or a
// relevant/ambiguous GraphQL error make omission uncertain rather than offline.
const LIVE_LIST_PATH = ['currentUser', 'followedLiveUsers', 'edges'];
function liveListErrorIsRelevant(err) {
  const raw = err?.path;
  if (!Array.isArray(raw) || !raw.length) return true;
  const p = raw[0] === 'data' ? raw.slice(1) : raw;
  if (!p.length) return true;
  for (let i = 0; i < Math.min(p.length, LIVE_LIST_PATH.length); i++) {
    if (typeof p[i] !== 'string') return true;
    if (p[i] !== LIVE_LIST_PATH[i]) return false;
  }
  return true;
}
function classifyLiveList(root) {
  const edges = root?.data?.currentUser?.followedLiveUsers?.edges;
  if (!Array.isArray(edges)) return null;
  let uncertain = edges.length >= 50;
  const items = [];
  for (const e of edges) {
    const login = e?.node?.login;
    const name = typeof login === 'string' ? login.toLowerCase() : '';
    if (!CHANNEL_NAME_RE.test(name)) { uncertain = true; continue; }
    if (NON_CHANNEL_ROOTS.has(name)) continue;
    items.push(`/${name}`);
  }
  const errs = root?.errors;
  if (errs !== undefined && errs !== null &&
      (!Array.isArray(errs) || errs.some(liveListErrorIsRelevant))) uncertain = true;
  return { items, coverage: uncertain ? 'uncertain' : 'established' };
}

// ---- Detection loop with exponential backoff ----
async function detect() {
  if (!isActivationPath()) return;
  if (prefs.detectPause) {
    stopDetectLoop();
    return;
  }
  if (detectBusy) {
    detectSoonAfterBusy = true;
    return;
  }
  if (!fetchOpts?.url || !fetchOpts?.opts) return;

  detectBusy = true;
  const detectGeneration = lurkCycle.generation;
  const requestEpoch = detectionEpoch;
  const beganAwaitingResume = lurkCycle.awaitingResumeSnapshot;
  // Request-start provenance for a priority restart: only a pass that began
  // after cleanup completed may authorise re-entry (including its auth retry).
  const beganAwaitingRestart = lurkCycle.mode === 'restartAwaitingSnapshot';
  const responseIsStale = () => requestEpoch !== detectionEpoch ||
    (lurkCycle.awaitingResumeSnapshot && !beganAwaitingResume);
  let requestSuccess = false;
  try {
    let items = null;
    let coverage = 'established';

    let text = null;
    let parsed = null;
    let usedAnonymous = !!fetchOpts.anonymous;
    let flippedThisPass = false;

    const doRequest = async (anon) => gmPostJSON(fetchOpts.url, fetchOpts.opts, anon);

    try {
      text = await doRequest(usedAnonymous);
    } catch (err) {
      if (shouldFlipAnonymousOnHttpError(err) && canFlipAnonymous()) {
        const nextAnon = !usedAnonymous;
        fetchOpts._anonLastFlip = nowMs();
        flippedThisPass = true;
        usedAnonymous = nextAnon;
        log(`detect() HTTP auth error; retrying with anonymous=${String(nextAnon)}`, 'warning');
        try {
          text = await doRequest(nextAnon);
          fetchOpts.anonymous = nextAnon;
        } catch (err2) {
          log(`detect() request failed: ${err2?.message || String(err2)}`, 'error');
          text = null;
        }
      } else {
        log(`detect() request failed: ${err?.message || String(err)}`, 'error');
        text = null;
      }
    }

    if (typeof text === 'string') {
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        log(`detect() JSON parse failed: ${e?.message || String(e)}`, 'error');
        parsed = null;
      }
    }

    if (parsed) {
      const root = Array.isArray(parsed) ? parsed[0] : parsed;
      const edges = root?.data?.currentUser?.followedLiveUsers?.edges;

      if (!Array.isArray(edges) && responseLooksUnauthed(root) && !flippedThisPass && canFlipAnonymous()) {
        const nextAnon = !usedAnonymous;
        fetchOpts._anonLastFlip = nowMs();
        log(`detect() payload looks unauthenticated; retrying with anonymous=${String(nextAnon)}`, 'warning');
        try {
          const t2 = await doRequest(nextAnon);
          const p2 = JSON.parse(t2);
          const r2 = Array.isArray(p2) ? p2[0] : p2;
          const listing2 = classifyLiveList(r2);
          if (listing2) {
            fetchOpts.anonymous = nextAnon;
            items = listing2.items;
            coverage = listing2.coverage;
          } else {
            const summary = summariseErrors(r2);
            log(`Live list missing after retry.${summary ? ` Errors: ${summary}` : ''}`, 'warning');
            items = null;
          }
        } catch (e) {
          log(`detect() retry failed: ${e?.message || String(e)}`, 'error');
          items = null;
        }
      } else if (Array.isArray(edges)) {
        const listing = classifyLiveList(root);
        items = listing.items;
        coverage = listing.coverage;
      } else {
        const summary = summariseErrors(root);
        log(`Live list missing or unexpected.${summary ? ` Errors: ${summary}` : ''}`, 'warning');
        items = null;
      }
    } else {
      items = null;
    }

    // Neither a pre-pause request nor a pre-resume request is fresh evidence.
    if (responseIsStale()) return;
    const itemsSet = Array.isArray(items) ? new Set(items) : null;

    if (itemsSet) {
      detectFailStreak = 0;
      if (fetchOpts) fetchOpts._forceCaptureUntil = 0;
      requestSuccess = true;
    } else {
      detectFailStreak += 1;
      if (detectFailStreak >= 3) {
        fetchOpts._forceCaptureUntil = nowMs() + CAPTURE_REARM_MS;
      }
      requestSuccess = false;
    }

    if (!isActivationPath() || prefs.detectPause || detectGeneration !== lurkCycle.generation) return;

    for (const sf of [...streamFrames]) {
      checkAndHandleRaid(sf);
    }

    if (!itemsSet) {
      setStreamsBadge(streamFrames.length, null);
      return;
    }
    // A pass already in flight when cleanup completed is not a post-cleanup
    // snapshot; requestDetectSoon()/serial detection obtains the next pass.
    if (lurkCycle.mode === 'restartAwaitingSnapshot' && !beganAwaitingRestart) return;

    clearExpiredPathState(coverage === 'established' ? itemsSet : null);
    const liveWhitelistPaths = buildLiveWhitelistPaths(itemsSet);
    reconcileLurkCycle(liveWhitelistPaths, items.length, coverage, ++lurkCycle.priorityObservationCounter);

    if (prefs.autoCinema) {
      for (const sf of streamFrames) {
        const doc = safeFrameDoc(sf);
        if (!doc) continue;

        const isSyncing = !!sf.theatreInterval;
        const docChanged = !!(sf.theatreDoc && sf.theatreDoc !== doc);

        if (!isSyncing || docChanged) ensureTheatreMode(sf);
      }
    }

    setStreamsBadge(streamFrames.length, items.length);
  } finally {
    detectBusy = false;
    const stale = responseIsStale() || detectGeneration !== lurkCycle.generation;
    if (!stale) {
      if (requestSuccess) {
        consecutiveErrors = 0;
        detectIntervalMs = 10000;
      } else {
        consecutiveErrors++;
        detectIntervalMs = Math.min(300000, 10000 * Math.pow(2, consecutiveErrors));
        log(`Detection failed (${consecutiveErrors} consecutive). Next retry in ${detectIntervalMs/1000}s`, 'warning');
      }
    }
    const nextDelay = stale || detectSoonAfterBusy ? DETECT_SOON_MIN_MS : detectIntervalMs;
    detectSoonAfterBusy = false;
    scheduleDetect(nextDelay);
  }
}

function scheduleDetect(delayMs = detectIntervalMs) {
  if (detectTimer) clearTimeout(detectTimer);
  detectTimer = null;
  detectTimerDueAt = 0;
  if (!isActivationPath() || prefs.detectPause) return;
  const delay = Math.max(0, Number(delayMs) || 0);
  detectTimerDueAt = nowMs() + delay;
  detectTimer = setTimeout(() => {
    detectTimer = null;
    detectTimerDueAt = 0;
    detect();
  }, delay);
}

function requestDetectSoon(delayMs = DETECT_SOON_MIN_MS) {
  if (!isActivationPath() || prefs.detectPause) return;
  if (detectBusy) {
    detectSoonAfterBusy = true;
    return;
  }
  const delay = Math.max(DETECT_SOON_MIN_MS, Number(delayMs) || 0);
  const dueAt = nowMs() + delay;
  if (detectTimer && detectTimerDueAt && detectTimerDueAt <= dueAt) return;
  scheduleDetect(delay);
}

function startDetectLoop() {
  if (prefs.detectPause || detectTimer) return;
  scheduleDetect();
}

function stopDetectLoop() {
  if (detectTimer) {
    clearTimeout(detectTimer);
    detectTimer = null;
  }
  detectTimerDueAt = 0;
}

// ---- Settings UI ----
function setRefresh(value) {
  prefs.autoRefresh = value;
  if (value) armRefreshTimer();
  else disarmRefreshTimer();
}

function setStreamsBadge(openCount, liveCount) {
  const el = document.getElementById('tl-stats');
  if (!el) return;
  const hasLive = (liveCount !== null && liveCount !== undefined);
  el.textContent = hasLive ? `${openCount} / ${liveCount} streams` : `${openCount} streams`;
}

function makeSwitch(id, label, hint, init, onChange) {
  const wrap = document.createElement('div');
  wrap.className = 'tl-switch';

  const left = document.createElement('div');
  const title = document.createElement('div');
  title.textContent = label;
  const small = document.createElement('small');
  small.textContent = hint || '';
  left.append(title, small);

  const togg = document.createElement('input');
  togg.type = 'checkbox';
  togg.id = id;
  togg.checked = init;
  togg.addEventListener('change', () => onChange(togg.checked));

  wrap.append(left, togg);
  return wrap;
}

function renderWhitelistChips(container) {
  container.replaceChildren();
  prefs.whitelist.forEach(name => {
    const chip = document.createElement('span');
    chip.className = 'tl-chip';
    chip.textContent = `${name} `;
    const x = document.createElement('button');
    x.setAttribute('aria-label', 'Remove');
    x.textContent = '×';
    x.addEventListener('click', e => {
      e.preventDefault();
      const idx = prefs.whitelist.indexOf(name);
      if (idx > -1) prefs.whitelist.splice(idx, 1);
      whitelistSet = new Set(prefs.whitelist);
      GM.setValue('whitelist', prefs.whitelist.join(','));

      const priorityIdx = prefs.priorityChannels.indexOf(name);
      if (priorityIdx !== -1) {
        prefs.priorityChannels.splice(priorityIdx, 1);
        GM.setValue('priorityChannels', prefs.priorityChannels.join(','));
        const priorityChipsContainer = document.getElementById('tl-priority-chips');
        if (priorityChipsContainer) renderPriorityChips(priorityChipsContainer);
        log(`Removed ${name} from priority list due to whitelist removal`);
      }

      revokeWhitelistPath(name);
      renderWhitelistChips(container);
      requestSettingsReconcileSoon('whitelist removal');
    });
    chip.append(x);
    container.append(chip);
  });
}

function renderPriorityChips(container) {
  container.replaceChildren();
  prefs.priorityChannels.forEach((name, idx) => {
    const chip = document.createElement('span');
    chip.className = 'tl-chip';
    chip.appendChild(document.createTextNode(`${name} `));

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.dataset.up = 'true';
    upBtn.textContent = '▲';
    upBtn.disabled = idx === 0;
    upBtn.setAttribute('aria-label', `Move ${name} up`);

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.dataset.down = 'true';
    downBtn.textContent = '▼';
    downBtn.disabled = idx === prefs.priorityChannels.length - 1;
    downBtn.setAttribute('aria-label', `Move ${name} down`);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.dataset.remove = 'true';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', `Remove ${name}`);

    upBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (idx === 0) return;
      const newOrder = [...prefs.priorityChannels];
      [newOrder[idx - 1], newOrder[idx]] = [newOrder[idx], newOrder[idx - 1]];
      updatePriorityOrder(newOrder);
    });
    downBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (idx === prefs.priorityChannels.length - 1) return;
      const newOrder = [...prefs.priorityChannels];
      [newOrder[idx], newOrder[idx + 1]] = [newOrder[idx + 1], newOrder[idx]];
      updatePriorityOrder(newOrder);
    });
    removeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const newOrder = prefs.priorityChannels.filter((_, i) => i !== idx);
      updatePriorityOrder(newOrder);
    });

    chip.append(upBtn, downBtn, removeBtn);
    container.appendChild(chip);
  });
}

function updatePriorityOrder(newOrder) {
  prefs.priorityChannels = normalizeChannelList(newOrder);
  GM.setValue('priorityChannels', prefs.priorityChannels.join(','));
  const chipsContainer = document.getElementById('tl-priority-chips');
  if (chipsContainer) renderPriorityChips(chipsContainer);
  requestSettingsReconcileSoon('priority order');
}

function restoreStreamContainers(host) {
  if (!host) return;
  for (const sf of streamFrames) {
    if (sf?.container && sf.container.parentElement !== host) host.appendChild(sf.container);
  }
}

async function setupControls(sessionToken = activationEpoch) {
  if (!(await loadPrefs(sessionToken))) return;
  if (!isActivationPath() || sessionToken !== activationEpoch) return;
  setRefresh(prefs.autoRefresh);

  applyPlayerPrefs();

  if (!mountOverlay()) return;

  overlayRoot = document.getElementById(OVERLAY_ID) || overlayRoot;
  if (!overlayRoot) return;

  streamsHostEl = overlayRoot.querySelector(`#${STREAMS_ID}`) || streamsHostEl;
  restoreStreamContainers(streamsHostEl);
  for (const child of Array.from(overlayRoot.children)) {
    if (child && child.id !== STREAMS_ID) safeRemoveNode(child);
  }

  const panel = document.createElement('div');
  panel.className = 'tl-panel is-closed';
  panel.id = 'tl-panel';

  const header = document.createElement('div');
  header.className = 'tl-header';
  const title = document.createElement('div');
  title.className = 'tl-title';
  title.textContent = 'Auto-lurk Settings';
  const badge = document.createElement('div');
  badge.className = 'tl-badge';
  badge.id = 'tl-stats';
  badge.textContent = '0 streams';
  header.append(title, badge);

  // Whitelist section
  const sWL = document.createElement('div');
  sWL.className = 'tl-section';
  const sWLTitle = document.createElement('div');
  sWLTitle.className = 'tl-section-title';
  sWLTitle.textContent = 'Whitelist';

  const wlRow = document.createElement('form');
  wlRow.className = 'tl-row';
  wlRow.autocomplete = 'off';

  const wlInput = document.createElement('input');
  wlInput.className = 'tl-input';
  wlInput.placeholder = 'Add channel (username)';
  wlInput.spellcheck = false;

  const wlAdd = document.createElement('button');
  wlAdd.className = 'tl-btn tl-btn-primary';
  wlAdd.type = 'submit';
  wlAdd.textContent = 'Add';

  wlRow.append(wlInput, wlAdd);

  const chips = document.createElement('div');
  chips.className = 'tl-chiplist';
  chips.id = 'tl-chips';

  wlRow.addEventListener('submit', e => {
    e.preventDefault();
    const v = normalizeChannelName(wlInput.value);
    if (!v) return;
    clearPathCooldown(v);
    if (prefs.whitelist.includes(v)) {
      wlInput.value = '';
      requestDetectSoon();
      return;
    }
    prefs.whitelist.push(v);
    prefs.whitelist.sort();
    whitelistSet = new Set(prefs.whitelist);
    GM.setValue('whitelist', prefs.whitelist.join(','));
    wlInput.value = '';
    renderWhitelistChips(chips);
    requestSettingsReconcileSoon('whitelist addition');
  });

  renderWhitelistChips(chips);
  sWL.append(sWLTitle, wlRow, chips);

  // Priority channels section
  const sPriority = document.createElement('div');
  sPriority.className = 'tl-section';
  const sPriorityTitle = document.createElement('div');
  sPriorityTitle.className = 'tl-section-title';
  sPriorityTitle.textContent = 'Priority channels (5-slot preference order)';

  const priorityRow = document.createElement('form');
  priorityRow.className = 'tl-row';
  priorityRow.autocomplete = 'off';

  const priorityInput = document.createElement('input');
  priorityInput.className = 'tl-input';
  priorityInput.placeholder = 'Add priority channel';
  priorityInput.spellcheck = false;

  const priorityAdd = document.createElement('button');
  priorityAdd.className = 'tl-btn tl-btn-primary';
  priorityAdd.type = 'submit';
  priorityAdd.textContent = 'Add';

  priorityRow.append(priorityInput, priorityAdd);

  const priorityChips = document.createElement('div');
  priorityChips.className = 'tl-chiplist';
  priorityChips.id = 'tl-priority-chips';

  function addPriorityChannel(name) {
    name = normalizeChannelName(name);
    if (!name) return;
    clearPathCooldown(name);
    if (prefs.priorityChannels.includes(name)) {
      requestDetectSoon();
      return;
    }
    prefs.priorityChannels.push(name);
    if (!whitelistSet.has(name)) {
      prefs.whitelist.push(name);
      whitelistSet.add(name);
      GM.setValue('whitelist', prefs.whitelist.join(','));
      renderWhitelistChips(chips);
    }
    GM.setValue('priorityChannels', prefs.priorityChannels.join(','));
    renderPriorityChips(priorityChips);
    requestSettingsReconcileSoon('priority addition');
  }

  priorityRow.addEventListener('submit', e => {
    e.preventDefault();
    const val = normalizeChannelName(priorityInput.value);
    if (val) addPriorityChannel(val);
    priorityInput.value = '';
  });

  renderPriorityChips(priorityChips);
  sPriority.append(sPriorityTitle, priorityRow, priorityChips);

  // Behaviour switches
  const sSW = document.createElement('div');
  sSW.className = 'tl-section';
  const sSWTitle = document.createElement('div');
  sSWTitle.className = 'tl-section-title';
  sSWTitle.textContent = 'Behaviour';

  const grid = document.createElement('div');
  grid.className = 'tl-grid';
  grid.append(
    makeSwitch('sw-autoclose', 'Auto-manage open streams', 'Close raids, duplicates, offline streams, and streams outside your selected set', prefs.autoClose, v => {
      prefs.autoClose = v;
      GM.setValue('autoClose', v);
    }),
    makeSwitch('sw-cinema', 'Auto enable Theatre Mode', 'Apply inside each frame when possible', prefs.autoCinema, v => {
      prefs.autoCinema = v;
      GM.setValue('autoCinema', v);
      if (v) streamFrames.forEach(ensureTheatreMode);
      else streamFrames.forEach(stopTheatreSync);
    }),
    makeSwitch('sw-refresh', 'Refresh page every 4 hours', 'Only while on the Auto-lurk page', prefs.autoRefresh, v => {
      setRefresh(v);
      GM.setValue('autoRefresh', v);
    }),
    makeSwitch('sw-lowlat', 'Disable low-latency mode', 'Reduce bandwidth/CPU usage', prefs.lowLatDisable, v => {
      prefs.lowLatDisable = v;
      GM.setValue('lowLatDisable', v);
      applyPlayerPrefs();
    }),
    makeSwitch('sw-pause', 'Pause streams detection', 'Stops polling & frame changes', prefs.detectPause, v => {
      prefs.detectPause = v;
      detectionEpoch += 1; // Invalidate requests started before either pause boundary.
      GM.setValue('detectPause', v);
      if (v) {
        clearPriorityTransitionBaseline();
        stopDetectLoop();
        // Pause only detection/transitions; the current acquisition session survives.
      } else if (isActivationPath()) {
        lurkCycle.awaitingResumeSnapshot = true;
        consecutiveErrors = 0;
        detectIntervalMs = 10000;
        startDetectLoop();
        requestDetectSoon();
      }
    }),
    makeSwitch('sw-panelopen', 'Open panel on load', 'Show settings drawer automatically on this page', prefs.panelAutoOpen, v => {
      prefs.panelAutoOpen = v;
      GM.setValue('panelAutoOpen', v);
    }),
    makeSwitch('sw-debug', 'Debug mode (console logs)', 'Show detailed script logs', isDebugEnabled(), v => {
      try {
        if (v) localStorage.setItem('tl_debug', 'true');
        else localStorage.removeItem('tl_debug');
        log('Debug mode ' + (v ? 'enabled' : 'disabled'));
      } catch { /* noop */ }
    })
  );
  sSW.append(sSWTitle, grid);

  // Frame scale slider
  const sSL = document.createElement('div');
  sSL.className = 'tl-section';
  const sSLTitle = document.createElement('div');
  sSLTitle.className = 'tl-section-title';
  sSLTitle.textContent = 'Frame scale';

  const sliderRow = document.createElement('div');
  sliderRow.className = 'tl-slider';

  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0.1';
  range.max = '1';
  range.step = '0.05';
  range.value = String(prefs.frameScale);

  const out = document.createElement('div');
  out.style.minWidth = '48px';
  out.textContent = `${Math.round(prefs.frameScale * 100)}%`;

  range.addEventListener('input', () => { out.textContent = `${Math.round(Number(range.value) * 100)}%`; });
  range.addEventListener('change', () => {
    prefs.frameScale = Number(range.value);
    GM.setValue('frameScale', prefs.frameScale);
    out.textContent = `${Math.round(prefs.frameScale * 100)}%`;
    streamFrames.forEach(setFrameSize);
  });

  sliderRow.append(range, out);
  sSL.append(sSLTitle, sliderRow);

  panel.append(header, sWL, sPriority, sSW, sSL);

  const fab = document.createElement('button');
  fab.type = 'button';
  fab.className = 'tl-fab';
  fab.id = 'tl-toggle';
  fab.setAttribute('aria-expanded', 'false');
  fab.title = 'Settings panel';

  const fabIcon = document.createElement('span');
  fabIcon.className = 'tl-fab-icon';
  fabIcon.setAttribute('aria-hidden', 'true');
  fab.appendChild(fabIcon);

  fab.addEventListener('click', () => {
    const closed = panel.classList.toggle('is-closed');
    fab.setAttribute('aria-expanded', String(!closed));
  });

  overlayRoot.append(panel, fab);

  if (prefs.panelAutoOpen) {
    panel.classList.remove('is-closed');
    fab.setAttribute('aria-expanded', 'true');
  }
}

// ---- Tab injection ----
function markTabNode(node) {
  try { if (node) node.setAttribute(TAB_MARK_ATTR, TAB_MARK_VAL); } catch { /* noop */ }
}

function findMarkedAutoLurkTabNode(within) {
  try {
    const scope = within && within.querySelector ? within : document;
    return scope.querySelector(`[${TAB_MARK_ATTR}="${TAB_MARK_VAL}"]`);
  } catch { return null; }
}

function pruneDuplicateAutoLurkTabs(preferredContainer) {
  try {
    const nodes = Array.from(document.querySelectorAll(`[${TAB_MARK_ATTR}="${TAB_MARK_VAL}"]`));
    if (nodes.length <= 1) return;
    const keep = (preferredContainer && nodes.find(n => preferredContainer.contains(n))) || nodes[0];
    for (const n of nodes) if (n !== keep) safeRemoveNode(n);
  } catch { /* noop */ }
}

function isFollowingLinkAnchor(a) {
  try {
    if (!a) return false;
    const hrefAttr = a.getAttribute('href') || '';
    if (hrefAttr.startsWith('/directory/following')) return true;
    const p = a.pathname;
    return typeof p === 'string' && p.startsWith('/directory/following');
  } catch { return false; }
}

function isActivationLinkAnchor(a) {
  try {
    if (!a) return false;
    const hrefAttr = a.getAttribute('href') || '';
    if (hrefAttr === activationPath || hrefAttr.endsWith(activationPath)) return true;
    const p = a.pathname;
    return typeof p === 'string' && p === activationPath;
  } catch { return false; }
}

function resolveTabNodeForAnchor(a) {
  try {
    if (!a) return null;
    return a.closest('li[role="presentation"], li[role="tab"], [role="tab"]') || a.closest('li') || null;
  } catch { return null; }
}

function adoptLegacyAutoLurkTabInContainer(container) {
  try {
    if (!container || !container.querySelectorAll) return false;
    const anchors = Array.from(container.querySelectorAll('a'));
    const a = anchors.find(isActivationLinkAnchor);
    if (!a) return false;
    const tabNode = resolveTabNodeForAnchor(a);
    if (!tabNode || !container.contains(tabNode)) return false;
    markTabNode(tabNode);
    return true;
  } catch { return false; }
}

function scoreFromTabsMetrics({ distinctCount, liCount, hasTablist }) {
  if (distinctCount >= 2 && liCount >= 2) return (distinctCount * 10) + liCount + (hasTablist ? 5 : 0);
  if (hasTablist && distinctCount >= 1 && liCount >= 2) return 19;
  return -1;
}

function computeTabsContainerMetrics(container) {
  try {
    if (!container || !container.isConnected) return { score: -1, tablistRank: 0, distinctCount: 0, anchorCount: 0, liCount: 0 };
    const liCount = container.querySelectorAll('li[role="presentation"], li[role="tab"], [role="tab"]').length;
    const anchors = Array.from(container.querySelectorAll('a')).filter(isFollowingLinkAnchor);
    const anchorCount = anchors.length;
    const distinct = new Set();
    for (const a of anchors) {
      const hrefAttr = a.getAttribute('href') || '';
      const key = hrefAttr.startsWith('/directory/following') ? hrefAttr : (a.pathname || '');
      if (key) distinct.add(key);
    }
    const distinctCount = distinct.size;
    const isRoleTablist = container.getAttribute('role') === 'tablist';
    const withinTablist = !!container.closest('[role="tablist"]');
    const hasTablist = isRoleTablist || withinTablist;
    const tablistRank = isRoleTablist ? 2 : (withinTablist ? 1 : 0);
    const score = scoreFromTabsMetrics({ distinctCount, liCount, hasTablist });
    return { score, tablistRank, distinctCount, anchorCount, liCount };
  } catch { return { score: -1, tablistRank: 0, distinctCount: 0, anchorCount: 0, liCount: 0 }; }
}

function compareDocumentOrder(a, b) {
  try {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  } catch { return 0; }
}

function findBestTabsContainer() {
  try {
    if (!document.body) return null;
    if (cachedTabsContainer && cachedTabsContainer.isConnected) {
      const m = computeTabsContainerMetrics(cachedTabsContainer);
      if (m.score >= 19) return cachedTabsContainer;
    }
    const anchors = Array.from(document.querySelectorAll('a')).filter(isFollowingLinkAnchor);
    if (!anchors.length) return null;
    const candidatesSet = new Set();
    for (const a of anchors) {
      const li = a.closest('li[role="presentation"], li[role="tab"], [role="tab"]');
      if (li && li.parentElement) candidatesSet.add(li.parentElement);
      const ul = a.closest('ul');
      if (ul) candidatesSet.add(ul);
      const tablist = a.closest('[role="tablist"]');
      if (tablist) candidatesSet.add(tablist);
    }
    const candidates = Array.from(candidatesSet);
    if (!candidates.length) return null;
    let best = null, bestM = null;
    for (const c of candidates) {
      const m = computeTabsContainerMetrics(c);
      if (m.score < 0) continue;
      if (!best) { best = c; bestM = m; continue; }
      if (m.score > bestM.score) { best = c; bestM = m; continue; }
      if (m.score < bestM.score) continue;
      if (m.tablistRank > bestM.tablistRank) { best = c; bestM = m; continue; }
      if (m.tablistRank < bestM.tablistRank) continue;
      if (m.distinctCount > bestM.distinctCount) { best = c; bestM = m; continue; }
      if (m.distinctCount < bestM.distinctCount) continue;
      if (m.anchorCount > bestM.anchorCount) { best = c; bestM = m; continue; }
      if (m.anchorCount < bestM.anchorCount) continue;
      if (m.liCount > bestM.liCount) { best = c; bestM = m; continue; }
      if (m.liCount < bestM.liCount) continue;
      if (compareDocumentOrder(c, best) < 0) { best = c; bestM = m; }
    }
    cachedTabsContainer = best;
    return best;
  } catch { return null; }
}

function scheduleTabInjection(containerHint) {
  if (containerHint && containerHint.isConnected) pendingTabInjectContainer = containerHint;
  if (tabInjectTimer) return;
  tabInjectTimer = setTimeout(() => {
    tabInjectTimer = 0;
    maybeInjectTab(pendingTabInjectContainer);
    pendingTabInjectContainer = null;
    ensureTabsObserverAttached();
  }, 200);
}

function maybeInjectTab(containerOverride) {
  if (!isFollowingArea() || isActivationPath()) return false;
  if (!document.body) return false;
  const container = (containerOverride && containerOverride.isConnected) ? containerOverride : findBestTabsContainer();
  if (!container) return false;
  const existingInContainer = findMarkedAutoLurkTabNode(container);
  if (existingInContainer) { pruneDuplicateAutoLurkTabs(container); return true; }
  if (adoptLegacyAutoLurkTabInContainer(container)) { pruneDuplicateAutoLurkTabs(container); return true; }
  const existingGlobal = findMarkedAutoLurkTabNode(null);
  if (existingGlobal && !container.contains(existingGlobal)) safeRemoveNode(existingGlobal);
  const tabItems = container.querySelectorAll('li[role="presentation"], li[role="tab"], [role="tab"]');
  if (!tabItems.length) return false;
  const lastTab = tabItems[tabItems.length - 1];
  if (findMarkedAutoLurkTabNode(container)) { pruneDuplicateAutoLurkTabs(container); return true; }
  let tag = 'li';
  try { const t = lastTab?.tagName; if (t && typeof t === 'string') tag = t.toLowerCase(); } catch { /* noop */ }
  const newTab = document.createElement(tag);
  newTab.className = lastTab.className || '';
  for (const child of Array.from(lastTab.childNodes || [])) {
    newTab.appendChild(child.cloneNode(true));
  }
  markTabNode(newTab);
  const link = newTab.querySelector('a');
  if (!link) return false;
  try { link.setAttribute('href', activationPath); } catch { link.href = activationPath; }
  const tNode = link.querySelector("[class^='ScTitle']");
  if (tNode) tNode.innerText = 'Auto-lurk';
  if (findMarkedAutoLurkTabNode(container)) { pruneDuplicateAutoLurkTabs(container); return true; }
  container.appendChild(newTab);
  log('Auto-lurk navigation tab injected');
  return true;
}

function disconnectTabsObserver() {
  if (!tabsObserver) return;
  try { tabsObserver.disconnect(); } catch { /* noop */ }
  tabsObserver = null;
  tabsObservedRoot = null;
}

function clearTabsCaches() {
  pendingTabInjectContainer = null;
  cachedTabsContainer = null;
  tabsObservedRoot = null;
}

function ensureTabsObserverAttached() {
  if (!isFollowingArea() || isActivationPath()) { disconnectTabsObserver(); clearTabsCaches(); return; }
  const container = findBestTabsContainer();
  if (!container) { disconnectTabsObserver(); return; }
  if (tabsObserver && tabsObservedRoot === container) return;
  disconnectTabsObserver();
  tabsObservedRoot = container;
  tabsObserver = new MutationObserver(() => scheduleTabInjection(tabsObservedRoot));
  try { tabsObserver.observe(container, { childList: true, subtree: false }); } catch { disconnectTabsObserver(); }
}

function startTabsWatchdog() {
  if (tabsWatchdogJob !== -1) return;
  tabsWatchdogJob = setInterval(() => {
    if (!isFollowingArea() || isActivationPath()) { stopTabsWatchdog(); disconnectTabsObserver(); clearTabsCaches(); return; }
    maybeInjectTab(tabsObservedRoot || cachedTabsContainer);
    ensureTabsObserverAttached();
  }, 5000);
}

function stopTabsWatchdog() {
  if (tabsWatchdogJob === -1) return;
  clearInterval(tabsWatchdogJob);
  tabsWatchdogJob = -1;
}

function ensureTabsWatchState() {
  if (!isFollowingArea() || isActivationPath()) { stopTabsWatchdog(); disconnectTabsObserver(); clearTabsCaches(); return; }
  startTabsWatchdog();
  ensureTabsObserverAttached();
  scheduleTabInjection(tabsObservedRoot || cachedTabsContainer);
}

// ---- Activation initialisation ----
function showBootstrapStatus() {
  if (!isActivationPath() || !activationReady) return;
  const badge = document.getElementById('tl-stats');
  if (!badge) return;
  if (!fetchOpts?.url || !fetchOpts?.opts) {
    badge.textContent = captureUnavailable
      ? 'Capture unavailable — visit Following, then return or reload'
      : 'Awaiting Twitch live-list capture';
  } else if (lurkCycle.mode === 'idle') {
    badge.textContent = 'Waiting for live detection';
  }
}

function cancelActivationRetry() {
  if (activationRetryTimer) clearTimeout(activationRetryTimer);
  activationRetryTimer = 0;
  if (captureWaitTimer) clearTimeout(captureWaitTimer);
  captureWaitTimer = 0;
}

function maybeInitActivation() {
  if (!isActivationPath()) {
    if (!activationActive && !activationInFlight) return;
    activationActive = false;
    activationReady = false;
    captureUnavailable = false;
    activationEpoch += 1;
    cancelActivationRetry();
    activationInFlight = null;
    stopDetectLoop();
    resetLurkCycle();
    teardownAllStreams();
    openingPaths.clear();
    reopenCooldowns.clear();
    detectSoonAfterBusy = false;
    unmountOverlay();
    disarmRefreshTimer();
    return;
  }
  if (!activationActive) {
    activationActive = true;
    captureUnavailable = false;
    activationEpoch += 1;
    captureWaitTimer = setTimeout(() => {
      captureWaitTimer = 0;
      if (activationActive && (!fetchOpts?.url || !fetchOpts?.opts)) {
        log('Still awaiting first FollowingLive_CurrentUser request; visit Following and return, or reload');
        captureUnavailable = true;
        showBootstrapStatus();
      }
    }, 30000);
  }
  const token = activationEpoch;
  if (activationReady && !isUiPresent()) {
    // Twitch may replace our overlay during an SPA rerender. Rebuild only
    // the controls; never reset this route session or its acquisition history.
    activationReady = false;
  }
  if (isUiPresent()) {
    activationReady = true;
    mountOverlay();
    armRefreshTimer();
    if (fetchOpts?.url && fetchOpts?.opts && !prefs.detectPause) {
      startDetectLoop();
      requestDetectSoon();
    } else showBootstrapStatus();
    return;
  }
  if (activationInFlight) return;
  if (!document.body || !document.head) {
    if (!activationRetryTimer) activationRetryTimer = setTimeout(() => {
      activationRetryTimer = 0;
      if (token === activationEpoch) maybeInitActivation();
    }, 50);
    return;
  }
  // Assign the promise synchronously, so repeated route/capture callbacks cannot overlap setup.
  activationInFlight = Promise.resolve().then(() => setupControls(token))
    .then(() => {
      if (token !== activationEpoch || !isActivationPath()) return;
      activationReady = isUiPresent();
      if (activationReady) {
        showBootstrapStatus();
        if (fetchOpts?.url && fetchOpts?.opts && !prefs.detectPause) {
          startDetectLoop();
          requestDetectSoon();
        }
      }
    })
    .catch(e => log(`setupControls() failed: ${e?.message || String(e)}`, 'error'))
    .finally(() => {
      if (token !== activationEpoch) return;
      activationInFlight = null;
    });
}

// ---- Fetch interception ----
const MAX_CAPTURE_BODY_CHARS = 250000;
const FETCH_PROXY_STATE_KEY = '__tl_autolurk_fetch_proxy_state_v15';
let localFetchProxyRef = null;

function getFetchProxyState(uw) {
  try { return uw ? uw[FETCH_PROXY_STATE_KEY] : null; } catch { return null; }
}

function setFetchProxyState(uw, state) {
  try { if (uw) uw[FETCH_PROXY_STATE_KEY] = state; } catch { /* noop */ }
}

function captureAllowed() {
  const now = nowMs();
  if (!fetchOpts?.url || !fetchOpts?.opts) return true;
  if (fetchOpts._forceCaptureUntil && now < fetchOpts._forceCaptureUntil) return true;
  const age = now - Number(fetchOpts.capturedAt || 0);
  return age >= CAPTURE_TTL_MS;
}

function tryCaptureLiveList({ pathOk, reqUrl, method, headersLike, bodyStr }) {
  try {
    if (!pathOk) return;
    if (!captureAllowed()) return;
    if (!reqUrl || !reqUrl.includes('gql.twitch.tv')) return;
    if (method && String(method).toUpperCase() !== 'POST') return;
    if (typeof bodyStr !== 'string') return;
    if (bodyStr.length > MAX_CAPTURE_BODY_CHARS) return;
    if (!bodyStr.includes('FollowingLive_CurrentUser')) return;

    log('Intercepted live list request');

    let opBody = null;
    try {
      const parsed = JSON.parse(bodyStr);
      opBody = Array.isArray(parsed)
        ? parsed.find(x => x?.operationName === 'FollowingLive_CurrentUser')
        : (parsed?.operationName === 'FollowingLive_CurrentUser' ? parsed : null);
    } catch (e) { log(`Body parse error: ${e?.message || String(e)}`, 'error'); }

    if (!opBody) return;

    const plainHeaders = headersToPlain(headersLike || {});
    const forwardedVars = Object.assign({}, opBody.variables || {}, { limit: 50, includeIsDJ: false });

    fetchOpts.url = reqUrl;
    fetchOpts.opts = {
      method: 'POST',
      headers: plainHeaders,
      body: JSON.stringify([{ operationName: opBody.operationName, variables: forwardedVars, extensions: opBody.extensions }])
    };

    const hasAuth = !!plainHeaders.authorization;
    fetchOpts.anonymous = hasAuth;
    if (!fetchOpts._anonLastFlip) fetchOpts._anonLastFlip = 0;

    fetchOpts.capturedAt = nowMs();
    fetchOpts._forceCaptureUntil = 0;
    detectFailStreak = 0;

    setTimeout(maybeInitActivation, 0);
  } catch (e) { log(`Capture error: ${e?.message || String(e)}`, 'error'); }
}

function ensureFetchProxy() {
  const uw = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  let curFetch = null;
  try { curFetch = uw?.fetch; } catch { return; }
  if (typeof curFetch !== 'function') return;
  if (localFetchProxyRef && curFetch === localFetchProxyRef) return;

  const st = getFetchProxyState(uw);
  if (st && st.version === 15 && st.proxy && st.proxy === curFetch) {
    localFetchProxyRef = st.proxy;
    return;
  }

  const originalFetch = curFetch;
  try {
    const prox = new Proxy(originalFetch, {
      apply(target, thisArg, argList) {
        try {
          const [input, opts = {}] = argList;
          const pathOk = isFollowingArea();
          if (!pathOk) return target.apply(thisArg, argList);
          const reqUrl = (typeof input === 'string') ? input : (input && typeof input.url === 'string' ? input.url : '');
          if (!reqUrl || !reqUrl.includes('gql.twitch.tv')) return target.apply(thisArg, argList);
          if (!captureAllowed()) return target.apply(thisArg, argList);
          const method = opts?.method || (input && input.method) || 'GET';
          const headersLike = opts?.headers || (input && input.headers) || {};

          if (typeof opts?.body === 'string') {
            if (opts._meta !== SCRIPT_NAME) {
              tryCaptureLiveList({ pathOk, reqUrl, method, headersLike, bodyStr: opts.body });
            }
            return target.apply(thisArg, argList);
          }

          const isCloneable = input && typeof input === 'object' && typeof input.clone === 'function';
          if (isCloneable && opts._meta !== SCRIPT_NAME) {
            try {
              const cloned = input.clone();
              if (cloned && typeof cloned.text === 'function') {
                cloned.text().then(bodyStr => {
                  tryCaptureLiveList({ pathOk, reqUrl, method, headersLike, bodyStr });
                }).catch(() => {});
              }
            } catch {}
          }
        } catch (e) { log(`Fetch proxy error: ${e?.message || String(e)}`, 'error'); }
        return target.apply(thisArg, argList);
      }
    });

    localFetchProxyRef = prox;
    setFetchProxyState(uw, { version: 15, proxy: prox, original: originalFetch });
    uw.fetch = prox;
  } catch (e) { log(`Failed to install fetch proxy: ${e?.message || String(e)}`, 'error'); }
}

// ---- Shared route events ----
function getRouteWindow() {
  try {
    return (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  } catch {
    return window;
  }
}

function installSharedRouteBus() {
  const target = getRouteWindow();
  if (!target) return null;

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
      } catch { /* noop */ }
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
    } catch { /* noop */ }
  }

  try {
    target.addEventListener('popstate', emitRouteChange, true);
  } catch { /* noop */ }

  return target;
}

// ---- Route watchdog ----
function startRouteWatchdog() {
  if (routeWatchdogJob !== -1) return;
  lastPathname = location.pathname;
  routeWatchdogJob = setInterval(() => {
    const p = location.pathname;
    if (p !== lastPathname) {
      lastPathname = p;
      handleRouteChange();
    }
  }, 500);
}

function stopRouteWatchdog() {
  if (routeWatchdogJob === -1) return;
  clearInterval(routeWatchdogJob);
  routeWatchdogJob = -1;
}

// ---- SPA navigation hooks ----
function ensureNavHooks() {
  let routeWindow = null;
  try {
    routeWindow = installSharedRouteBus();
    if (routeWindow && !routeHookInstalled) {
      routeWindow.addEventListener(ROUTE_CHANGE_EVENT, () => setTimeout(handleRouteChange, 0), true);
      routeHookInstalled = true;
    }
  } catch {
    routeWindow = null;
  }

  if (routeWindow) stopRouteWatchdog();
  else { startRouteWatchdog(); setTimeout(ensureNavHooks, 500); }
}

// ---- Bootstrap ----
function handleRouteChange() {
  ensureFetchProxy();
  ensureTabsWatchState();
  maybeInitActivation();
}

log(`Script loaded on path ${location.pathname}`);
ensureFetchProxy();
ensureTabsWatchState();
ensureNavHooks();
handleRouteChange();
