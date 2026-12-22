import { normalizeHudOpacity, normalizeRosterHeight } from '../editor/sync.js';
import {
  EPOCH_MS_THRESHOLD, MOOD_LABEL, agentKey, collectRows, computeMood, emptyMessage, finite,
  formatDelegatedDetailLabels, formatElapsedSince, formatWorkflowDetailEntries,
  formatWorkflowPillLabel, formatWorkflowSummary, listFrom, mergeDefined, mergeStatus,
  modelLabel, normStatus, statusPatch, str, subtitleDetailText, workspaceIdOf
} from './roster.js';

/** @typedef {import('./roster.js').Fields} Fields */
/** @typedef {import('./roster.js').RosterRow} RosterRow */
/** @typedef {() => void} Cleanup */
/** @typedef {GlobalEventHandlersEventMap & {visibilitychange: Event}} StageEvents */
/** @typedef {import('../editor/sync.js').StagePrefs} StagePrefs */
/**
 * @typedef {object} RowNodes
 * @property {RosterRow} row
 * @property {HTMLElement} li
 * @property {HTMLElement} main
 * @property {HTMLElement} name
 * @property {HTMLElement} status
 * @property {'none' | 'text' | 'parts'} subtitleMode
 * @property {Cleanup[]} cleanup
 * @property {HTMLElement} [worker]
 * @property {HTMLElement} [workspace]
 * @property {HTMLElement} [elapsed]
 * @property {HTMLElement} [subtitle]
 * @property {HTMLElement} [modelChip]
 * @property {HTMLElement} [taskText]
 * @property {HTMLElement} [workflowPill]
 * @property {HTMLButtonElement} [workflowBar]
 * @property {HTMLElement} [workflowText]
 * @property {HTMLElement} [workflowChevron]
 * @property {Cleanup[]} [workflowCleanup]
 * @property {{el: HTMLElement, chips: HTMLElement[], jump?: HTMLButtonElement, cleanup: Cleanup[]} | null} [detail]
 */
/** @typedef {{items: Fields[], currentWorkspace?: Fields | null, degraded?: boolean}} Snapshot */

/**
 * @param {Window & {orca?: import('orca/frame').OrcaFrameApi}} window
 * @param {Document} document
 * @param {{initial: StagePrefs, nightIds: string[], dayId: string, setPrefs: (patch: Partial<StagePrefs>) => void,
 *   deferAnimation?: boolean, maxRosterRatio?: number, defaultHudOpacity?: number, maxHudBlur?: number}} options
 */
export function mountStage(window, document, {
  initial, nightIds, dayId, setPrefs, deferAnimation = false, maxRosterRatio = 0.65,
  defaultHudOpacity = 85, maxHudBlur = 14
}) {
  var INTENSITY = { light: [14, 4], normal: [28, 8], heavy: [46, 14] };
  var GLYPHS = ['❄', '❅', '♪', '♫'];

  /** @type {import('orca/frame').OrcaFrameApi | null} */
  const orca = window.orca || null;
  var prefs = initial;
  var isDark = detectDark();
  /** @type {Fields | null} */
  var context = null;
  /** @type {Map<string, Fields>} */
  var agents = new Map();
  /** @type {Map<string, Fields>} */
  var workerItems = new Map();
  var usingWorker = false;
  /** @type {string | null} */
  var builtSnowKey = null;
  var syncTimer = 0;
  let disposed = false;
  /** @type {Cleanup | null} */
  let dragCleanup = null;
  /** @type {Cleanup[]} */
  const cleanups = [];
  /** @type {Map<string, RowNodes>} */
  const rowNodes = new Map();
  /** @type {Set<string>} */
  const expandedDelegated = new Set();
  /** @type {Set<string>} */
  const expandedWorkflows = new Set();
  /** @type {HTMLElement | undefined} */
  let emptyRow;
  /** @type {number | null} */
  let elapsedTimer = null;
  /** @type {number | null} */
  let celebrateTimer = null;
  let lastMood = 'idle';
  let lastScope = prefs.rosterScope;
  /** @type {number | null} */
  let sceneFrame = null;
  /** @type {number | null} */
  let rafId = null;
  let parallaxEnabled = true;
  let settingsVersion = 0;
  /** @type {number | null} */
  let pointerX = 0;
  /** @type {number | null} */
  let pointerY = 0;
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  var pendingRefresh = false;
  var contextEpoch = 0;
  // Identity marks the latest read. Replay events received since that read began.
  /** @type {Cleanup[] | null} */
  let pendingRoster = null;
  let replayingRoster = false;
  var expectedWsId = '';
  var agentsError = false;
  var wasHidden = isHidden();
  var scenePainted = false;

  /** @param {string} id */
  function $(id) { return /** @type {HTMLElement} */ (document.getElementById(id)); }
  var stage = $('stage');
  var hud = $('hud');
  const opacityInput = /** @type {HTMLInputElement} */ ($('hud-opacity'));
  const opacityValue = $('hud-opacity-value');
  const nightImages = nightIds.map($);
  const dayImage = $(dayId);
  var snowLayer = $('snow-layer');
  var agentList = $('agent-list');
  var resizeHandle = $('roster-resize');
  var moodBadge = $('mood-badge');
  var workerBadge = $('worker-badge');
  var rosterCount = $('roster-count');
  var nameEl = $('workspace-name');
  var branchEl = $('workspace-branch');
  var collapseBtn = $('hud-collapse');
  const controlsToggleBtn = /** @type {HTMLButtonElement} */ ($('controls-toggle'));
  var snowBtn = $('snow-toggle');
  var intensityBtns = document.querySelectorAll('[data-intensity]');
  var backdropBtns = document.querySelectorAll('[data-backdrop]');
  var scopeBtns = document.querySelectorAll('[data-scope]');

  function detectDark() {
    if (document.documentElement.classList.contains('dark')) return true;
    if (document.documentElement.classList.contains('light')) return false;
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return true; }
  }

  /** @template T @param {() => T | Promise<T>} fn @returns {Promise<T | undefined>} */
  function safe(fn) {
    try {
      var r = fn();
      const promise = /** @type {Promise<T> | undefined} */ (r);
      if (promise && typeof promise.then === 'function') return promise.catch(function () { return undefined; });
      return Promise.resolve(r);
    } catch (e) {
      return Promise.resolve(undefined);
    }
  }

  /**
   * @template {keyof StageEvents} K
   * @param {EventTarget | null | undefined} target
   * @param {K} event
   * @param {(payload: StageEvents[K]) => void} handler
   * @param {Cleanup[]} [cleanup]
   */
  function listen(target, event, handler, cleanup = cleanups) {
    if (typeof target?.addEventListener !== 'function') return;
    /** @param {Event} payload */
    const listener = payload => {
      if (!disposed) handler(/** @type {StageEvents[K]} */ (payload));
    };
    target.addEventListener(event, listener);
    cleanup.push(() => target.removeEventListener?.(event, listener));
  }

  /**
   * @template T
   * @param {(callback: (payload: T) => void) => Cleanup | {dispose(): void} | undefined} register
   * @param {(payload: T) => void} handler
   */
  function subscribe(register, handler) {
    try {
      const subscription = register(payload => { if (!disposed) handler(payload); });
      if (typeof subscription === 'function') cleanups.push(subscription);
      else if (subscription) cleanups.push(() => subscription.dispose?.());
    } catch {
      // Older frames may not expose this service.
    }
  }

  /**
   * @template {keyof import('orca/frame').FrameEvents} K
   * @param {K} event
   * @param {(payload: import('orca/frame').FrameEvents[K]) => void} handler
   */
  function on(event, handler) {
    subscribe(callback => orca?.on?.(event, callback), handler);
  }

  /** @param {'agents.list' | 'workspace.readContext'} method */
  function hostHas(method) {
    try { return !!(orca && orca.host && typeof orca.host.has === 'function' && orca.host.has(method)); } catch (e) { return false; }
  }

  /** @param {'workspace.readContext'} method */
  function hostCall(method) {
    if (!hostHas(method)) return Promise.resolve(undefined);
    return safe(function () { return orca?.host.call(method, {}); });
  }

  function hasWorkerBridge() {
    return !!(orca && orca.plugin && typeof orca.plugin.request === 'function');
  }

  /** @param {number} seed */
  function rng(seed) {
    var s = seed >>> 0;
    return function () {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function buildSnow() {
    /** @type {StagePrefs['snowIntensity'] | 'off'} */
    var key = prefs.snowEnabled ? prefs.snowIntensity : 'off';
    if (key === builtSnowKey) return;
    builtSnowKey = key;
    while (snowLayer.firstChild) snowLayer.removeChild(snowLayer.firstChild);
    if (key === 'off') return;
    var counts = INTENSITY[key];
    var rand = rng(39);
    var frag = document.createDocumentFragment();
    var total = counts[0] + counts[1];
    for (var i = 0; i < total; i++) {
      var isFlake = i < counts[0];
      var el = document.createElement('span');
      var duration = isFlake ? 9 + rand() * 10 : 12 + rand() * 10;
      el.style.left = (rand() * 100).toFixed(2) + '%';
      el.style.animationDuration = duration.toFixed(2) + 's';
      el.style.animationDelay = (-rand() * duration).toFixed(2) + 's';
      el.style.setProperty('--drift', ((rand() - 0.5) * 60).toFixed(1) + 'px');
      el.style.setProperty('--rest-y', (rand() * 92).toFixed(1) + '%');
      if (isFlake) {
        var size = 2 + rand() * 4;
        el.className = 'flake';
        el.style.width = el.style.height = size.toFixed(1) + 'px';
        el.style.opacity = (0.45 + rand() * 0.5).toFixed(2);
      } else {
        var glyph = GLYPHS[Math.floor(rand() * GLYPHS.length)];
        el.className = glyph === '♪' || glyph === '♫' ? 'glyph note' : 'glyph';
        el.textContent = glyph;
        el.style.fontSize = (10 + rand() * 8).toFixed(1) + 'px';
        el.style.opacity = (0.55 + rand() * 0.4).toFixed(2);
        el.style.setProperty('--spin', ((rand() - 0.5) * 360).toFixed(0) + 'deg');
      }
      frag.appendChild(el);
    }
    snowLayer.appendChild(frag);
  }

  function enableAnimation() {
    if (disposed || scenePainted) return;
    scenePainted = true;
    if (typeof window.requestAnimationFrame === 'function') {
      sceneFrame = window.requestAnimationFrame(function () {
        sceneFrame = null;
        if (disposed) return;
        sceneFrame = window.requestAnimationFrame(function () {
          sceneFrame = null;
          if (!disposed) stage.classList.add('is-animated');
        });
      });
    }
  }

  function applyScene() {
    var scene = prefs.scene === 'auto' ? (isDark ? 'night' : 'day') : prefs.scene;
    nightImages.forEach(function (img) {
      img.classList.toggle('is-visible', scene === 'night');
      img.setAttribute('aria-hidden', String(scene !== 'night'));
    });
    dayImage.classList.toggle('is-visible', scene === 'day');
    dayImage.setAttribute('aria-hidden', String(scene !== 'day'));
    stage.classList.toggle('scene-night', scene === 'night');
    stage.classList.toggle('scene-day', scene === 'day');
    document.body.classList.toggle('theme-light', !isDark);
    if (!deferAnimation) enableAnimation();
  }

  function applyPrefs() {
    snowBtn.setAttribute('aria-pressed', String(prefs.snowEnabled));
    snowBtn.textContent = prefs.snowEnabled ? 'Snow On' : 'Snow Off';
    intensityBtns.forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-intensity') === prefs.snowIntensity));
    });
    backdropBtns.forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-backdrop') === prefs.scene));
    });
    scopeBtns.forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-scope') === prefs.rosterScope));
    });
    hud.classList.toggle('is-collapsed', prefs.hudCollapsed);
    collapseBtn.setAttribute('aria-expanded', String(!prefs.hudCollapsed));
    collapseBtn.setAttribute('aria-label', prefs.hudCollapsed ? 'Expand agents and controls' : 'Collapse agents and controls');
    const controlsCollapsed = prefs.controlsCollapsed === true;
    hud.classList.toggle('is-controls-collapsed', controlsCollapsed);
    if (controlsToggleBtn) {
      const controlsLabel = controlsCollapsed ? 'Show stage controls' : 'Hide stage controls';
      controlsToggleBtn.setAttribute('aria-expanded', String(!controlsCollapsed));
      controlsToggleBtn.setAttribute('aria-label', controlsLabel);
      controlsToggleBtn.title = controlsLabel;
    }
    applyRosterHeight(prefs.rosterHeight);
    applyHudOpacity(prefs.hudOpacity);
    applyScene();
    buildSnow();
    renderAgents();
  }

  /** @param {unknown} value */
  function clampRosterHeight(value) {
    return normalizeRosterHeight(value) ?? null;
  }

  /** @param {unknown} value */
  function clampHudOpacity(value) {
    return normalizeHudOpacity(value) ?? null;
  }

  /** @param {unknown} value */
  function applyHudOpacity(value) {
    const custom = clampHudOpacity(value);
    const effective = custom ?? defaultHudOpacity;
    if (custom !== null) {
      hud.style.setProperty('--hud-alpha', String(Number((custom / 100).toFixed(2))));
      hud.style.setProperty('--hud-blur', Math.round(maxHudBlur * Math.min(1, custom / 60)) + 'px');
      hud.classList.add('has-custom-opacity');
    } else {
      if (typeof hud.style.removeProperty === 'function') {
        hud.style.removeProperty('--hud-alpha');
        hud.style.removeProperty('--hud-blur');
      } else {
        hud.style.setProperty('--hud-alpha', '');
        hud.style.setProperty('--hud-blur', '');
      }
      hud.classList.remove('has-custom-opacity');
    }
    hud.classList.toggle('is-hud-clear', effective < 45);
    hud.classList.toggle('is-hud-transparent', effective === 0);
    if (opacityInput) {
      opacityInput.value = String(effective);
      opacityInput.setAttribute?.('aria-valuetext', effective + '%');
    }
    if (opacityValue) opacityValue.textContent = effective + '%';
  }

  function maxRosterHeight() {
    return Math.max(48, Math.min(600, Math.round((window.innerHeight || 800) * maxRosterRatio)));
  }

  function currentRosterHeight() {
    const base = clampRosterHeight(prefs.rosterHeight);
    if (base !== null) return base;
    const measured = agentList.getBoundingClientRect?.()?.height;
    return finite(measured) && measured > 0 ? Math.round(measured) : 116;
  }

  /** @param {unknown} height @param {number} [maxH] */
  function applyRosterHeight(height, maxH = maxRosterHeight()) {
    const h = clampRosterHeight(height);
    resizeHandle?.setAttribute('aria-valuemax', String(maxH));
    if (h !== null) {
      hud.style.setProperty('--roster-height', h + 'px');
      hud.classList.add('has-custom-height');
      resizeHandle?.setAttribute('aria-valuenow', String(Math.min(h, maxH)));
    } else {
      if (typeof hud.style.removeProperty === 'function') hud.style.removeProperty('--roster-height');
      else hud.style.setProperty('--roster-height', '');
      hud.classList.remove('has-custom-height');
      resizeHandle?.removeAttribute?.('aria-valuenow');
    }
  }

  function isResizeDisabled() {
    return !resizeHandle || resizeHandle.getAttribute('aria-disabled') === 'true';
  }

  /** @param {PointerEvent} event */
  function startRosterResize(event) {
    if (disposed || isResizeDisabled() || (event?.button !== undefined && event.button !== 0)) return;
    event?.preventDefault?.();
    dragCleanup?.();
    const startY = finite(event?.clientY) ? event.clientY : 0;
    const maxH = maxRosterHeight();
    applyRosterHeight(prefs.rosterHeight, maxH);
    const startH = Math.max(48, Math.min(maxH, currentRosterHeight()));
    let currentH = startH;
    let moved = false;
    const pointerId = event?.pointerId;
    if (pointerId !== undefined) {
      try { resizeHandle.setPointerCapture?.(pointerId); } catch { /* Window listeners still track the drag. */ }
    }
    hud.classList.add('is-resizing');
    document.body.classList.add('is-resizing');

    /** @param {boolean} save */
    function endDrag(save) {
      if (dragCleanup !== onCancel) return;
      dragCleanup = null;
      window.removeEventListener?.('pointermove', onMove);
      window.removeEventListener?.('pointerup', onUp);
      window.removeEventListener?.('pointercancel', onCancel);
      window.removeEventListener?.('blur', onBlur);
      resizeHandle?.removeEventListener?.('lostpointercapture', onLostCapture);
      if (pointerId !== undefined) {
        try { resizeHandle.releasePointerCapture?.(pointerId); } catch { /* Capture may already be lost. */ }
      }
      hud.classList.remove('is-resizing');
      document.body.classList.remove('is-resizing');
      if (disposed) return;
      if (save && moved) setPrefs({ rosterHeight: currentH });
      else applyRosterHeight(prefs.rosterHeight);
    }

    /** @param {PointerEvent} [e] */
    function matchesPointer(e) {
      return e?.pointerId === undefined || pointerId === undefined || e.pointerId === pointerId;
    }
    /** @param {PointerEvent} e */
    function onMove(e) {
      if (dragCleanup !== onCancel || !matchesPointer(e)) return;
      if (disposed) return endDrag(false);
      if (typeof e?.buttons === 'number' && (e.buttons & 1) === 0) return endDrag(true);
      const dy = (finite(e?.clientY) ? e.clientY : startY) - startY;
      if (!moved && Math.abs(dy) < 3) return;
      moved = true;
      currentH = Math.max(48, Math.min(maxH, Math.round(startH + dy)));
      applyRosterHeight(currentH, maxH);
    }
    /** @param {PointerEvent} e */
    function onUp(e) { if (matchesPointer(e)) endDrag(true); }
    /** @param {PointerEvent} [e] */
    function onCancel(e) { if (matchesPointer(e)) endDrag(false); }
    /** @param {PointerEvent} e */
    function onLostCapture(e) { if (matchesPointer(e)) endDrag(true); }
    function onBlur() { endDrag(false); }
    dragCleanup = onCancel;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    resizeHandle?.addEventListener?.('lostpointercapture', onLostCapture);
  }

  /** @param {KeyboardEvent} event */
  function resizeRosterByKey(event) {
    if (disposed || isResizeDisabled()) return;
    if (event.key === 'Home' || event.key === '0') {
      event.preventDefault?.();
      setPrefs({ rosterHeight: null });
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault?.();
      const delta = event.key === 'ArrowDown' ? 16 : -16;
      const maxH = maxRosterHeight();
      const baseH = Math.min(maxH, currentRosterHeight());
      const nextH = Math.max(48, Math.min(maxH, baseH + delta));
      setPrefs({ rosterHeight: nextH });
    }
  }

  function renderContext() {
    var c = context || {};
    var name = str(c.displayName) || str(c.name) || str(c.worktreeName) || str(c.repoName) || 'Snow Miku';
    var branch = str(c.branch) || str(c.branchName);
    nameEl.textContent = name;
    nameEl.title = name;
    branchEl.textContent = branch;
    branchEl.title = branch;
    branchEl.hidden = !branch;
  }

  /** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} className */
  function element(tag, className) {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  }

  /** @param {HTMLElement} node @param {string} text */
  function label(node, text) {
    if (node.textContent !== text) {
      node.textContent = text;
      node.title = text;
    }
  }

  /** @param {HTMLElement} parent @param {Element[]} nodes */
  function reconcileChildren(parent, nodes) {
    if (nodes.length === parent.children.length && nodes.every((node, i) => node === parent.children[i])) return;
    const wanted = new Set(nodes);
    for (const child of Array.from(parent.children)) {
      if (!wanted.has(child)) parent.removeChild(child);
    }
    for (const [i, node] of nodes.entries()) {
      if (parent.children[i] === node) continue;
      if (typeof parent.insertBefore === 'function') {
        parent.insertBefore(node, parent.children[i] || null);
      } else {
        // An append-only host can retain the ordered prefix.
        for (const remaining of nodes.slice(i)) {
          if (Array.from(parent.children).includes(remaining)) parent.removeChild(remaining);
          parent.appendChild(remaining);
        }
        break;
      }
    }
  }

  /** @param {RosterRow} r @returns {RowNodes} */
  function createRow(r) {
    /** @type {RowNodes} */
    const rec = {
      row: r, li: element('li', 'agent-row'), main: element('div', 'agent-main'),
      name: element('span', 'agent-name'), status: element('span', 'pill'), subtitleMode: 'none', cleanup: []
    };
    const activate = () => {
      if (disposed) return;
      const row = rec.row;
      if (row.isDelegated) {
        if (expandedDelegated.has(row.id)) expandedDelegated.delete(row.id);
        else expandedDelegated.add(row.id);
        updateRow(rec, row, Date.now());
      } else if (hasWorkerBridge() && (row.terminalId || row.workspaceId)) {
        safe(() => orca?.plugin.request('roster.focus', {
          ...(row.terminalId && { terminalId: row.terminalId }), ...(row.workspaceId && { workspaceId: row.workspaceId })
        }));
      }
    };
    listen(rec.li, 'click', activate, rec.cleanup);
    listen(rec.li, 'keydown', event => {
      if (event.target && event.target !== rec.li) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault?.();
        activate();
      }
    }, rec.cleanup);
    return rec;
  }

  /** @param {RowNodes} rec */
  function clearDetail(rec) {
    if (!rec.detail) return;
    for (const cleanup of rec.detail.cleanup) cleanup();
    rec.detail = null;
  }

  /** @param {RowNodes} rec */
  function clearWorkflowBar(rec) {
    if (rec.workflowCleanup) {
      for (const cleanup of rec.workflowCleanup) cleanup();
      rec.workflowCleanup = undefined;
    }
    rec.workflowBar = undefined;
    rec.workflowText = undefined;
    rec.workflowChevron = undefined;
  }

  /** @param {RowNodes} rec @param {RosterRow} r @param {number} now @param {boolean} showDelegated @param {boolean} showWorkflow */
  function updateDetail(rec, r, now, showDelegated, showWorkflow) {
    if (!rec.detail) rec.detail = { el: element('div', 'agent-detail'), chips: [], cleanup: [] };
    const detail = rec.detail;
    /** @type {Element[]} */
    const nodes = [];
    let chipIdx = 0;
    if (showDelegated) {
      for (const text of formatDelegatedDetailLabels(r)) {
        const chip = detail.chips[chipIdx++] ||= element('span', 'detail-chip');
        chip.className = 'detail-chip';
        label(chip, text);
        nodes.push(chip);
      }
      if (r.workspaceId && hasWorkerBridge()) {
        if (!detail.jump) {
          detail.jump = element('button', 'detail-jump');
          detail.jump.type = 'button';
          detail.jump.textContent = 'Open workspace';
          listen(detail.jump, 'click', event => {
            event?.stopPropagation?.();
            if (!disposed && rec.row.workspaceId) {
              safe(() => orca?.plugin.request('roster.focus', { workspaceId: rec.row.workspaceId }));
            }
          }, detail.cleanup);
        }
        nodes.push(detail.jump);
      }
    }
    if (showWorkflow && r.workflow) {
      for (const entry of formatWorkflowDetailEntries(r.workflow, now)) {
        const chip = detail.chips[chipIdx++] ||= element('span', 'detail-chip');
        chip.className = entry.kind === 'meta'
          ? 'detail-chip wf-meta'
          : entry.kind === 'phase'
            ? 'detail-chip wf-phase-' + (entry.status || 'pending')
            : 'detail-chip wf-agent-' + (entry.status || 'completed');
        label(chip, entry.text);
        nodes.push(chip);
      }
    }
    reconcileChildren(detail.el, nodes);
    return detail.el;
  }

  /** @param {RowNodes} rec @param {number} now */
  function updateElapsed(rec, now) {
    const r = rec.row;
    if (r.stateStartedAt > EPOCH_MS_THRESHOLD) {
      if (r.isDelegated) {
        const text = subtitleDetailText(r, now);
        if (rec.subtitleMode === 'parts' && rec.taskText) label(rec.taskText, text);
        else if (rec.subtitle) label(rec.subtitle, text);
      } else if (r.status !== 'done' && rec.elapsed) label(rec.elapsed, formatElapsedSince(r.stateStartedAt, now));
    }
    if (r.workflow && rec.workflowBar && rec.workflowText) {
      const summary = formatWorkflowSummary(r.workflow, now);
      label(rec.workflowText, summary);
      rec.workflowBar.title = summary;
      if (expandedWorkflows.has(r.id) && rec.detail) {
        updateDetail(rec, r, now, expandedDelegated.has(r.id), true);
      }
    }
  }

  /** @param {RowNodes} rec @param {RosterRow} r @param {number} now */
  function updateRow(rec, r, now) {
    if (rec.row.workflow?.workflowId !== r.workflow?.workflowId) expandedWorkflows.delete(r.id);
    rec.row = r;
    const actionable = r.isDelegated || Boolean(hasWorkerBridge() && (r.terminalId || r.workspaceId));
    const mode = r.workerMode === 'write' || r.workerMode === 'readonly' ? ' mode-' + r.workerMode : '';
    if (!r.isDelegated) expandedDelegated.delete(r.id);
    if (!r.workflow) {
      expandedWorkflows.delete(r.id);
      clearWorkflowBar(rec);
    }
    const delegatedExpanded = expandedDelegated.has(r.id);
    const wfExpanded = Boolean(r.workflow && expandedWorkflows.has(r.id));
    const expanded = delegatedExpanded || wfExpanded;
    rec.li.className = 'agent-row' + (r.isWorker ? ' is-worker' : '') +
      (r.isDelegated ? ' is-delegated' : '') + (r.isCurrentWorkspace ? '' : ' is-remote') + mode +
      (actionable ? ' is-actionable' : '') + (expanded ? ' is-expanded' : '');
    rec.li.tabIndex = actionable ? 0 : -1;
    if (actionable) rec.li.setAttribute('role', 'button');
    else rec.li.removeAttribute?.('role');
    if (r.isDelegated) rec.li.setAttribute('aria-expanded', String(delegatedExpanded));
    else rec.li.removeAttribute?.('aria-expanded');
    label(rec.name, r.name);
    const chips = [rec.name];
    if (r.isWorker) {
      rec.worker ||= element('span', 'pill');
      rec.worker.className = 'pill pill-worker' + (r.isDelegated ? ' pill-delegated' + mode : '');
      label(rec.worker, r.isDelegated ? 'delegated' : 'worker');
      chips.push(rec.worker);
    }
    if (!r.isCurrentWorkspace && r.workspaceName) {
      rec.workspace ||= element('span', 'pill pill-ws');
      label(rec.workspace, r.workspaceName);
      chips.push(rec.workspace);
    }
    if (r.workflow) {
      rec.workflowPill ||= element('span', 'pill pill-workflow');
      rec.workflowPill.className = 'pill pill-workflow' + (r.workflow.status === 'running' ? ' is-wf-running' : '');
      label(rec.workflowPill, formatWorkflowPillLabel(r.workflow));
      chips.push(rec.workflowPill);
    }
    rec.status.className = 'pill status-' + r.status;
    label(rec.status, r.status);
    chips.push(rec.status);
    const live = r.stateStartedAt > EPOCH_MS_THRESHOLD;
    if (live && !r.isDelegated && r.status !== 'done') {
      rec.elapsed ||= element('span', 'pill pill-elapsed');
      chips.push(rec.elapsed);
    }
    reconcileChildren(rec.main, chips);
    const children = [rec.main];
    const model = modelLabel(r.workerModel);
    const detailText = subtitleDetailText(r, now);
    if (model || detailText) {
      rec.subtitle ||= element('div', 'agent-task');
      if (model) {
        if (rec.subtitleMode === 'text') {
          rec.subtitle.textContent = '';
          rec.subtitle.title = '';
        }
        rec.subtitleMode = 'parts';
        rec.subtitle.className = 'agent-task has-model';
        rec.modelChip ||= element('span', 'pill pill-model');
        label(rec.modelChip, model);
        const subNodes = [rec.modelChip];
        if (detailText) {
          rec.taskText ||= element('span', 'agent-task-text');
          label(rec.taskText, detailText);
          subNodes.push(rec.taskText);
        }
        reconcileChildren(rec.subtitle, subNodes);
      } else {
        if (rec.subtitle.children.length) reconcileChildren(rec.subtitle, []);
        rec.subtitleMode = 'text';
        rec.subtitle.className = 'agent-task';
        label(rec.subtitle, detailText);
      }
      children.push(rec.subtitle);
    } else {
      if (rec.subtitle) {
        if (rec.subtitle.children.length) reconcileChildren(rec.subtitle, []);
        rec.subtitle.textContent = '';
        rec.subtitle.title = '';
      }
      rec.subtitleMode = 'none';
    }
    if (r.workflow) {
      if (!rec.workflowBar) {
        rec.workflowBar = element('button', 'agent-workflow');
        rec.workflowBar.type = 'button';
        rec.workflowText = element('span', 'agent-workflow-text');
        rec.workflowChevron = element('span', 'agent-workflow-chevron');
        rec.workflowChevron.setAttribute('aria-hidden', 'true');
        rec.workflowChevron.textContent = '▾';
        reconcileChildren(rec.workflowBar, [rec.workflowText, rec.workflowChevron]);
        rec.workflowCleanup = [];
        listen(rec.workflowBar, 'click', event => {
          event?.stopPropagation?.();
          if (disposed || !rec.row.workflow) return;
          if (expandedWorkflows.has(rec.row.id)) expandedWorkflows.delete(rec.row.id);
          else expandedWorkflows.add(rec.row.id);
          updateRow(rec, rec.row, Date.now());
        }, rec.workflowCleanup);
      }
      rec.workflowBar.setAttribute('aria-expanded', String(wfExpanded));
      const summary = formatWorkflowSummary(r.workflow, now);
      if (rec.workflowText) label(rec.workflowText, summary);
      rec.workflowBar.title = summary;
      children.push(rec.workflowBar);
    }
    updateElapsed(rec, now);
    if (delegatedExpanded || wfExpanded) children.push(updateDetail(rec, r, now, delegatedExpanded, wfExpanded));
    else clearDetail(rec);
    reconcileChildren(rec.li, children);
  }

  /** @param {RowNodes} rec */
  function discardRow(rec) {
    clearDetail(rec);
    clearWorkflowBar(rec);
    for (const cleanup of rec.cleanup) cleanup();
    expandedDelegated.delete(rec.row.id);
    expandedWorkflows.delete(rec.row.id);
    rowNodes.delete(rec.row.id);
  }

  function renderAgents() {
    if (disposed || replayingRoster) return;
    if (isHidden()) { pendingRefresh = true; return; }
    const scopeChanged = lastScope !== prefs.rosterScope;
    lastScope = prefs.rosterScope;
    const collected = collectRows(usingWorker ? workerItems : agents, prefs.rosterScope, workspaceIdOf(context));
    const rows = collected.rows;
    const nodes = [];
    const liveIds = new Set();
    const now = Date.now();
    for (const row of rows) {
      liveIds.add(row.id);
      const rec = rowNodes.get(row.id) || createRow(row);
      rowNodes.set(row.id, rec);
      updateRow(rec, row, now);
      nodes.push(rec.li);
    }
    for (const [id, rec] of rowNodes) {
      if (!liveIds.has(id)) discardRow(rec);
    }
    if (!rows.length) {
      emptyRow ||= element('li', 'agent-empty');
      emptyRow.textContent = emptyMessage(collected, prefs.rosterScope, agentsError);
      nodes.push(emptyRow);
    }
    const focused = /** @type {HTMLElement | null} */ (document.activeElement);
    reconcileChildren(agentList, nodes);
    if (focused && document.activeElement !== focused && agentList.contains?.(focused)) {
      focused.focus?.({ preventScroll: true });
    }
    var active = 0;
    var activeWorkers = 0;
    var activeDelegated = 0;
    rows.forEach(function (r) {
      if (r.status === 'done') return;
      active += 1;
      if (r.isWorker) activeWorkers += 1;
      if (r.isDelegated) activeDelegated += 1;
    });
    if (workerBadge) {
      workerBadge.hidden = activeWorkers === 0;
      workerBadge.textContent = activeWorkers ? activeWorkers + 'W' : '';
      workerBadge.setAttribute('data-workers', String(activeWorkers));
      workerBadge.setAttribute('data-delegated', String(activeDelegated));
      workerBadge.title = activeWorkers ? activeWorkers + ' active worker' + (activeWorkers === 1 ? '' : 's') +
        ' (' + activeDelegated + ' delegated)' : '';
    }
    rosterCount.textContent = active + '/' + rows.length;
    rosterCount.setAttribute('data-active', String(active));
    rosterCount.setAttribute('data-total', String(rows.length));
    rosterCount.title = active + ' active of ' + rows.length + ' agents';
    var mood = computeMood(rows);
    moodBadge.textContent = MOOD_LABEL[mood];
    moodBadge.setAttribute('data-mood', mood);
    ['idle', 'working', 'waiting', 'done'].forEach(function (m) {
      stage.classList.toggle('mood-' + m, m === mood);
    });
    if (!scopeChanged && lastMood === 'working' && mood === 'done') {
      window.clearTimeout(celebrateTimer ?? undefined);
      stage.classList.add('is-celebrating');
      celebrateTimer = window.setTimeout(() => {
        celebrateTimer = null;
        if (!disposed) stage.classList.remove('is-celebrating');
      }, 2000);
    } else if (celebrateTimer !== null && (mood === 'working' || mood === 'waiting')) {
      window.clearTimeout(celebrateTimer ?? undefined);
      celebrateTimer = null;
      stage.classList.remove('is-celebrating');
    }
    lastMood = mood;
  }

  /** @param {Cleanup[]} updates */
  function replayRoster(updates) {
    // Reconcile the DOM once, after a stale read and the newer events form one roster.
    replayingRoster = true;
    try { updates.forEach(apply => apply()); }
    finally { replayingRoster = false; }
  }

  function reconcileContextAgents() {
    var wsCurrent = workspaceIdOf(context);
    if (!wsCurrent || usingWorker) return;
    var changed = false;
    var next = new Map();
    agents.forEach(function (entry, key) {
      if (entry && Array.isArray(entry._wsCandidates) && entry._wsCandidates.length) {
        changed = true;
        var copy = Object.assign({}, entry);
        var cands = entry._wsCandidates;
        delete copy._wsCandidates;
        if (cands.indexOf(wsCurrent) !== -1) {
          copy.isCurrentWorkspace = true;
          delete copy._wsName;
          next.set(key, copy);
        } else {
          var rws = cands[0];
          copy.isCurrentWorkspace = false;
          copy.workspaceId = rws;
          copy.workspaceName = copy._wsName || str(copy.workspaceName) || rws;
          delete copy._wsName;
          next.set(rws + ':' + key, copy);
        }
      } else {
        next.set(key, entry);
      }
    });
    if (changed) {
      agents = next;
      pruneRemoteDone();
      renderAgents();
    }
  }

  function refreshContext() {
    var reqEpoch = ++contextEpoch;
    return hostCall('workspace.readContext').then(function (r) {
      if (disposed || reqEpoch !== contextEpoch || r === undefined) return;
      const nested = r && typeof r === 'object' && 'context' in r ? r.context : null;
      context = nested && typeof nested === 'object' ? /** @type {Fields} */ (nested) :
        r && typeof r === 'object' ? r : null;
      expectedWsId = '';
      renderContext();
      reconcileContextAgents();
    });
  }

  function pruneRemoteDone() {
    const cutoff = Date.now() - 30 * 60_000;
    /** @type {[string, number][]} */
    const completed = [];
    for (const [id, a] of agents) {
      if (a.isCurrentWorkspace !== false || normStatus(a) !== 'done') continue;
      const at = Number(a.stateStartedAt || a.receivedAt || 0);
      if (at > EPOCH_MS_THRESHOLD && at < cutoff) agents.delete(id);
      else completed.push([id, at]);
    }
    if (completed.length > 50) {
      completed.sort((a, b) => a[1] - b[1]);
      for (const [id] of completed.slice(0, -50)) agents.delete(id);
    }
  }

  function refreshAgents() {
    /** @type {Cleanup[]} */
    const updates = [];
    pendingRoster = updates;
    if (!hostHas('agents.list')) {
      pendingRoster = null;
      agentsError = true;
      renderAgents();
      return Promise.resolve(undefined);
    }
    var failed = false;
    var req;
    try {
      req = Promise.resolve(orca?.host.call('agents.list', {}));
    } catch (e) {
      failed = true;
      req = Promise.resolve(undefined);
    }
    return req.catch(function () {
      failed = true;
      return undefined;
    }).then(function (r) {
      if (disposed || pendingRoster !== updates) return;
      pendingRoster = null;
      if (failed || r === undefined) {
        agentsError = true;
        renderAgents();
        return;
      }
      agentsError = false;
      var next = new Map();
      agents.forEach(function (a, k) { if (a.isCurrentWorkspace === false) next.set(k, a); });
      listFrom(r).forEach(function (a, idx) {
        var k = agentKey(a, idx);
        if (k) next.set(k, a);
      });
      agents = next;
      replayRoster(updates);
      pruneRemoteDone();
      renderAgents();
    });
  }

  /** @param {Fields | null | undefined} cw */
  function syncContextFrom(cw) {
    if (cw === null) {
      context = null;
      expectedWsId = '';
      renderContext();
      return;
    }
    if (!cw || typeof cw !== 'object') return;
    /** @type {Fields} */
    var next = {};
    if (str(cw.workspaceId)) next.workspaceId = str(cw.workspaceId);
    if (str(cw.displayName)) next.displayName = str(cw.displayName);
    next.branch = str(cw.branch);
    var current = workspaceIdOf(context);
    context = !context || (next.workspaceId && current && current !== next.workspaceId) ? next : mergeDefined(context, next);
    renderContext();
  }

  /** @param {Snapshot} snap @param {Cleanup[]} [updates] */
  function acceptSnapshot(snap, updates) {
    usingWorker = true;
    agents.clear();
    agentsError = Boolean(snap.degraded && !snap.items.length);
    contextEpoch += 1;
    pendingRoster = null;
    window.clearTimeout(syncTimer);
    syncTimer = 0;
    if (Object.prototype.hasOwnProperty.call(snap, 'currentWorkspace')) {
      syncContextFrom(snap.currentWorkspace);
    }
    workerItems = new Map();
    snap.items.forEach(function (it, idx) {
      if (!it || typeof it !== 'object') return;
      var id = str(it.id) || agentKey(it, idx);
      if (id) workerItems.set(id, it);
    });
    if (updates?.length) replayRoster(updates);
    renderAgents();
  }

  /** @param {unknown} snap @returns {snap is Snapshot} */
  function validSnapshot(snap) {
    return !!(snap && typeof snap === 'object' && 'items' in snap && Array.isArray(snap.items));
  }

  /** @param {unknown} snap */
  function applyWorkerSnapshot(snap) {
    if (!validSnapshot(snap)) return;
    var snapWs = snap.currentWorkspace && workspaceIdOf(snap.currentWorkspace);
    if (expectedWsId && snapWs && snapWs !== expectedWsId) return;
    if (!expectedWsId || snapWs === expectedWsId) expectedWsId = '';
    acceptSnapshot(snap);
  }

  function refreshFallback() {
    if (isHidden()) { pendingRefresh = true; return; }
    usingWorker = false;
    refreshContext();
    refreshAgents();
  }

  function requestSnapshot() {
    /** @type {Cleanup[]} */
    const updates = [];
    pendingRoster = updates;
    return safe(function () { return orca?.plugin.request('roster.snapshot'); }).then(function (snap) {
      if (disposed || pendingRoster !== updates) return;
      pendingRoster = null;
      if (validSnapshot(snap)) {
        var snapWs = snap.currentWorkspace && workspaceIdOf(snap.currentWorkspace);
        if (expectedWsId && snapWs && snapWs !== expectedWsId) return;
        expectedWsId = '';
        acceptSnapshot(snap, updates);
      } else {
        refreshFallback();
      }
    });
  }

  function refreshAll() {
    if (hasWorkerBridge()) requestSnapshot();
    else refreshFallback();
  }

  function isHidden() {
    return document.visibilityState === 'hidden';
  }

  function resetParallax() {
    if (rafId !== null) window.cancelAnimationFrame?.(rafId);
    rafId = null;
    pointerX = pointerY = null;
    stage.style.setProperty('--px', '0px');
    stage.style.setProperty('--py', '0px');
    stage.classList.remove('has-parallax');
  }

  function motionAllowed() {
    return !disposed && parallaxEnabled && !isHidden() && !motionQuery?.matches;
  }

  function paintParallax() {
    rafId = null;
    if (!motionAllowed() || pointerX === null || pointerY === null) return;
    const rect = stage.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return;
    const x = Math.max(-0.5, Math.min(0.5, (pointerX - rect.left) / rect.width - 0.5));
    const y = Math.max(-0.5, Math.min(0.5, (pointerY - rect.top) / rect.height - 0.5));
    stage.style.setProperty('--px', Number((x * 6).toFixed(2)) + 'px');
    stage.style.setProperty('--py', Number((y * 6).toFixed(2)) + 'px');
    stage.classList.add('has-parallax');
  }

  /** @param {PointerEvent} event */
  function pointerMove(event) {
    if (!motionAllowed() || !finite(event?.clientX) || !finite(event.clientY)) return;
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (rafId !== null) return;
    if (typeof window.requestAnimationFrame === 'function') rafId = window.requestAnimationFrame(paintParallax);
    else paintParallax();
  }

  /** @param {{key?: string}} [event] */
  function readParallaxSetting(event) {
    if (event?.key && event.key !== 'parallaxEnabled') return;
    const version = ++settingsVersion;
    safe(() => orca?.settings?.get?.('parallaxEnabled')).then(value => {
      if (disposed || version !== settingsVersion) return;
      if (typeof value === 'boolean') parallaxEnabled = value;
      if (!parallaxEnabled) resetParallax();
    });
  }

  function elapsedTick() {
    if (disposed || isHidden()) return;
    const now = Date.now();
    for (const rec of rowNodes.values()) updateElapsed(rec, now);
  }

  function scheduleAgentSync() {
    if (isHidden()) { pendingRefresh = true; return; }
    window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(function () {
      syncTimer = 0;
      if (!disposed && !pendingRoster && !usingWorker) refreshAgents();
    }, 400);
  }

  function syncVisibility() {
    var hidden = isHidden();
    stage.classList.toggle('is-paused', hidden);
    if (hidden) {
      wasHidden = true;
      resetParallax();
      window.clearInterval?.(elapsedTimer ?? undefined);
      elapsedTimer = null;
      if (syncTimer) pendingRefresh = true;
      window.clearTimeout(syncTimer);
      syncTimer = 0;
      return;
    }
    var returning = wasHidden;
    wasHidden = false;
    if (elapsedTimer === null && typeof window.setInterval === 'function' && typeof window.clearInterval === 'function') {
      elapsedTimer = window.setInterval(elapsedTick, 30_000);
    }
    if (returning && pendingRefresh) {
      pendingRefresh = false;
      renderAgents();
      refreshAll();
    } else if (returning) {
      elapsedTick();
    }
  }

  /** @param {Fields} payload */
  function onWorkspaceChanged(payload) {
    var prevWs = workspaceIdOf(context);
    contextEpoch += 1;
    pendingRoster = null;
    if (payload && Object.prototype.hasOwnProperty.call(payload, 'context')) {
      context = payload.context && typeof payload.context === 'object' ? /** @type {Fields} */ (payload.context) : null;
      renderContext();
    }
    var nextWs = workspaceIdOf(context);
    if (prevWs !== nextWs) {
      expectedWsId = nextWs;
      agents = new Map();
      workerItems = new Map();
      agentsError = false;
      renderAgents();
    }
    reconcileContextAgents();
    if (isHidden()) { pendingRefresh = true; return; }
    if (hasWorkerBridge()) requestSnapshot();
    else refreshAgents();
  }

  /** @param {Fields} payload */
  function onWorkspaceRemoved(payload) {
    var ids = [
      str(payload && payload.workspaceListId),
      str(payload && payload.workspaceId)
    ].filter(Boolean);
    if (!ids.length) return;
    if (pendingRoster && pendingRoster.length < 100) pendingRoster.push(() => onWorkspaceRemoved(payload));
    var removed = false;
    agents.forEach(function (a, key) {
      var wsId = str(a && a.workspaceId);
      if (a && a.isCurrentWorkspace === false && wsId && ids.indexOf(wsId) !== -1) {
        agents.delete(key);
        removed = true;
      }
    });
    workerItems.forEach(function (it, key) {
      var wsId = str(it && it.workspaceId);
      if (it && it.isCurrentWorkspace === false && wsId && ids.indexOf(wsId) !== -1) {
        workerItems.delete(key);
        removed = true;
      }
    });
    if (removed) {
      if (isHidden()) pendingRefresh = true;
      else renderAgents();
    }
  }

  /** @param {Fields} a @param {string} k @param {string} remoteWs */
  function findWorkerItem(a, k, remoteWs) {
    var tid = str(a && a.terminalId);
    var sid = str(a && a.sessionId);
    var pk = str(a && a.paneKey);
    var found = '';
    workerItems.forEach(function (it, id) {
      if (found) return;
      var sameWs = remoteWs ? str(it.workspaceId) === remoteWs : it.isCurrentWorkspace !== false;
      if (!sameWs) return;
      if (
        (tid && str(it.terminalId) === tid) ||
        (sid && str(it.sessionId) === sid) ||
        (pk && str(it.paneKey) === pk) ||
        str(it.terminalId) === k ||
        str(it.paneKey) === k ||
        str(it.sessionId) === k
      ) {
        found = id;
      }
    });
    return found;
  }

  /** @param {string} k */
  function inContextTerminals(k) {
    return !!(context && Array.isArray(context.terminals) && context.terminals.some(function (t) {
      return t && t.id === k;
    }));
  }

  /** @param {Fields} payload */
  function onAgentStatus(payload) {
    var a = payload && (payload.agent && typeof payload.agent === 'object' ? /** @type {Fields} */ (payload.agent) : payload);
    var k = agentKey(a);
    if (!k) return;
    if (pendingRoster && pendingRoster.length < 100) pendingRoster.push(() => onAgentStatus(payload));
    var wsCurrent = workspaceIdOf(context);
    var wsCandidates = [str(a.workspaceListId), str(a.workspaceId), str(a.worktreeId)].filter(Boolean);
    var remoteWs = '';
    if (wsCurrent) {
      if (wsCandidates.length > 0) {
        if (wsCandidates.indexOf(wsCurrent) === -1) remoteWs = wsCandidates[0];
      } else {
        var known = usingWorker ? !!findWorkerItem(a, k, '') : agents.has(k);
        if (!known && !inContextTerminals(k)) return;
      }
    }
    /** @type {Fields} */
    var patch = statusPatch(a);
    patch.isCurrentWorkspace = !remoteWs;
    patch.workspaceId = remoteWs || wsCurrent || undefined;
    if (!wsCurrent && wsCandidates.length > 0) {
      patch._wsCandidates = wsCandidates;
      patch._wsName = str(a.workspaceName) || str(a.project) || wsCandidates[0];
    }
    if (remoteWs) {
      patch.workspaceName = str(a.workspaceName) || str(a.project) || remoteWs;
    }
    if (usingWorker) {
      var id = findWorkerItem(a, k, remoteWs) || (remoteWs || wsCurrent || 'current') + ':' + k;
      workerItems.set(id, mergeStatus(workerItems.get(id), patch));
      if (isHidden()) { pendingRefresh = true; return; }
      renderAgents();
      return;
    }
    var key = remoteWs ? remoteWs + ':' + k : k;
    var isKnown = agents.has(key);
    agentsError = false;
    agents.set(key, mergeStatus(agents.get(key), patch));
    pruneRemoteDone();
    if (isHidden()) {
      pendingRefresh = true;
      return;
    }
    renderAgents();
    if (!isKnown && !remoteWs) scheduleAgentSync();
  }

  /** @param {Fields} payload */
  function onTheme(payload) {
    var scheme = payload && payload.colorScheme;
    isDark = scheme === 'dark' ? true : scheme === 'light' ? false : detectDark();
    applyScene();
  }

  listen(snowBtn, 'click', function () { setPrefs({ snowEnabled: !prefs.snowEnabled }); });
  listen(collapseBtn, 'click', function () { setPrefs({ hudCollapsed: !prefs.hudCollapsed }); });
  listen(controlsToggleBtn, 'click', function () {
    if (controlsToggleBtn?.disabled) return;
    setPrefs({ controlsCollapsed: prefs.controlsCollapsed !== true });
  });
  listen(opacityInput, 'input', () => {
    if (opacityInput.disabled) return;
    const next = clampHudOpacity(Number(opacityInput.value));
    if (next !== null) applyHudOpacity(next);
  });
  listen(opacityInput, 'change', () => {
    if (opacityInput.disabled) return;
    const next = clampHudOpacity(Number(opacityInput.value));
    if (next !== null && next !== clampHudOpacity(prefs.hudOpacity)) setPrefs({ hudOpacity: next });
  });
  function resetHudOpacity() {
    if (!disposed && !opacityInput?.disabled && prefs.hudOpacity != null) setPrefs({ hudOpacity: null });
  }
  listen(opacityInput, 'dblclick', resetHudOpacity);
  listen(opacityInput, 'keydown', event => {
    if ((event.key === 'Backspace' || event.key === 'Delete') && !opacityInput.disabled) {
      event.preventDefault?.();
      resetHudOpacity();
    }
  });
  listen(opacityValue, 'dblclick', resetHudOpacity);
  listen(resizeHandle, 'pointerdown', startRosterResize);
  listen(resizeHandle, 'dblclick', () => {
    if (!disposed && !isResizeDisabled() && prefs.rosterHeight != null) setPrefs({ rosterHeight: null });
  });
  listen(resizeHandle, 'keydown', resizeRosterByKey);
  intensityBtns.forEach(function (b) {
    listen(b, 'click', function () { setPrefs({ snowIntensity: /** @type {StagePrefs['snowIntensity']} */ (b.getAttribute('data-intensity')), snowEnabled: true }); });
  });
  backdropBtns.forEach(function (b) {
    listen(b, 'click', function () { setPrefs({ scene: /** @type {StagePrefs['scene']} */ (b.getAttribute('data-backdrop')) }); });
  });
  scopeBtns.forEach(function (b) {
    listen(b, 'click', function () { setPrefs({ rosterScope: /** @type {StagePrefs['rosterScope']} */ (b.getAttribute('data-scope')) }); });
  });

  resetParallax();
  listen(stage, 'pointermove', pointerMove);
  listen(stage, 'pointerleave', resetParallax);
  listen(motionQuery, 'change', () => { if (motionQuery?.matches) resetParallax(); });
  subscribe(callback => orca?.settings?.onDidChange?.(callback), readParallaxSetting);
  readParallaxSetting();
  listen(document, 'visibilitychange', syncVisibility);
  listen(window, 'resize', () => applyRosterHeight(prefs.rosterHeight));
  syncVisibility();
  applyPrefs();
  renderContext();

  on('theme', onTheme);
  on('workspace.changed', onWorkspaceChanged);
  on('workspace.removed', onWorkspaceRemoved);
  on('agent.status.changed', onAgentStatus);
  subscribe(callback => orca?.plugin?.on?.('roster.updated', callback), applyWorkerSnapshot);

  if (isHidden()) pendingRefresh = true;
  else refreshAll();

  return {
    /** @param {StagePrefs} next */
    replace(next) {
      if (disposed) return;
      const changedScope = prefs.rosterScope !== next.rosterScope;
      const changedVisuals = prefs.scene !== next.scene || prefs.hudCollapsed !== next.hudCollapsed ||
        Boolean(prefs.controlsCollapsed) !== Boolean(next.controlsCollapsed) ||
        prefs.snowEnabled !== next.snowEnabled || prefs.snowIntensity !== next.snowIntensity ||
        prefs.rosterHeight !== next.rosterHeight || prefs.hudOpacity !== next.hudOpacity;
      prefs = next;
      if (changedVisuals || changedScope) applyPrefs();
    },
    dispose() {
      if (disposed) return;
      dragCleanup?.();
      disposed = true;
      window.clearTimeout(syncTimer);
      window.clearTimeout(celebrateTimer ?? undefined);
      window.clearInterval?.(elapsedTimer ?? undefined);
      if (sceneFrame !== null) window.cancelAnimationFrame?.(sceneFrame);
      resetParallax();
      stage.classList.remove('is-celebrating');
      if (pendingRoster) pendingRoster.length = 0;
      pendingRoster = null;
      for (const rec of rowNodes.values()) discardRow(rec);
      for (const cleanup of cleanups.splice(0)) safe(cleanup);
      agents.clear();
      workerItems.clear();
    },
    enableAnimation,
    cancelControlPreviews() {
      dragCleanup?.();
      applyHudOpacity(prefs.hudOpacity);
    }
  };
}
