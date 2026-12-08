(function () {
  'use strict';

  var PREFS_KEY = 'snow-miku-stage-prefs';
  var DEFAULTS = { snowEnabled: true, snowIntensity: 'normal', backdropMode: 'auto', hudCollapsed: false };
  var INTENSITY = { light: [14, 4], normal: [28, 8], heavy: [46, 14] };
  var BACKDROPS = ['auto', 'night', 'day'];
  var MOOD_LABEL = { working: 'Working', waiting: 'Waiting', done: 'Done', idle: 'Idle' };
  var STATUS_SET = ['working', 'waiting', 'blocked', 'done'];
  var GLYPHS = ['❄', '❅', '♪', '♫'];

  var orca = window.orca || null;
  var prefs = Object.assign({}, DEFAULTS);
  var isDark = detectDark();
  var context = null;
  var agents = new Map();
  var builtSnowKey = null;
  var syncTimer = 0;
  var pendingRefresh = false;
  var contextEpoch = 0;
  var agentsEpoch = 0;
  var prefsEpoch = 0;
  var agentsError = false;
  var wasHidden = isHidden();
  var scenePainted = false;

  var $ = function (id) { return document.getElementById(id); };
  var stage = $('stage');
  var hud = $('hud');
  var nightImg = $('backdrop-night');
  var dayImg = $('backdrop-day');
  var snowLayer = $('snow-layer');
  var agentList = $('agent-list');
  var moodBadge = $('mood-badge');
  var nameEl = $('workspace-name');
  var branchEl = $('workspace-branch');
  var collapseBtn = $('hud-collapse');
  var snowBtn = $('snow-toggle');
  var intensityBtns = document.querySelectorAll('[data-intensity]');
  var backdropBtns = document.querySelectorAll('[data-backdrop]');

  function detectDark() {
    if (document.documentElement.classList.contains('dark')) return true;
    if (document.documentElement.classList.contains('light')) return false;
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return true; }
  }

  function safe(fn) {
    try {
      var r = fn();
      if (r && typeof r.then === 'function') return r.catch(function () { return undefined; });
      return Promise.resolve(r);
    } catch (e) {
      return Promise.resolve(undefined);
    }
  }

  function on(event, handler) {
    if (orca && typeof orca.on === 'function') safe(function () { return orca.on(event, handler); });
  }

  function hostHas(method) {
    try { return !!(orca && orca.host && typeof orca.host.has === 'function' && orca.host.has(method)); } catch (e) { return false; }
  }

  function hostCall(method) {
    if (!hostHas(method)) return Promise.resolve(undefined);
    return safe(function () { return orca.host.call(method, {}); });
  }

  function validPrefs(v) {
    var out = Object.assign({}, DEFAULTS);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
    if (typeof v.snowEnabled === 'boolean') out.snowEnabled = v.snowEnabled;
    if (typeof v.snowIntensity === 'string' && Object.prototype.hasOwnProperty.call(INTENSITY, v.snowIntensity)) {
      out.snowIntensity = v.snowIntensity;
    }
    if (typeof v.backdropMode === 'string' && BACKDROPS.indexOf(v.backdropMode) !== -1) {
      out.backdropMode = v.backdropMode;
    }
    if (typeof v.hudCollapsed === 'boolean') out.hudCollapsed = v.hudCollapsed;
    return out;
  }

  function hasStorage() {
    return !!(orca && orca.storage && typeof orca.storage.get === 'function');
  }

  function savePrefs() {
    if (orca && orca.storage && typeof orca.storage.set === 'function') {
      safe(function () { return orca.storage.set(PREFS_KEY, Object.assign({}, prefs)); });
    }
  }

  function setPrefs(patch) {
    prefsEpoch += 1;
    prefs = validPrefs(Object.assign({}, prefs, patch));
    applyPrefs();
    savePrefs();
  }

  function rng(seed) {
    var s = seed >>> 0;
    return function () {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function buildSnow() {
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

  function applyScene() {
    var scene = prefs.backdropMode === 'auto' ? (isDark ? 'night' : 'day') : prefs.backdropMode;
    nightImg.classList.toggle('is-visible', scene === 'night');
    dayImg.classList.toggle('is-visible', scene === 'day');
    nightImg.setAttribute('aria-hidden', String(scene !== 'night'));
    dayImg.setAttribute('aria-hidden', String(scene !== 'day'));
    stage.classList.toggle('scene-night', scene === 'night');
    stage.classList.toggle('scene-day', scene === 'day');
    document.body.classList.toggle('theme-light', !isDark);
    if (!scenePainted) {
      scenePainted = true;
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(function () { stage.classList.add('is-animated'); });
      }
    }
  }

  function applyPrefs() {
    snowBtn.setAttribute('aria-pressed', String(prefs.snowEnabled));
    snowBtn.textContent = prefs.snowEnabled ? 'Snow On' : 'Snow Off';
    intensityBtns.forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-intensity') === prefs.snowIntensity));
    });
    backdropBtns.forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-backdrop') === prefs.backdropMode));
    });
    hud.classList.toggle('is-collapsed', prefs.hudCollapsed);
    collapseBtn.setAttribute('aria-expanded', String(!prefs.hudCollapsed));
    collapseBtn.setAttribute('aria-label', prefs.hudCollapsed ? 'Expand agents and controls' : 'Collapse agents and controls');
    applyScene();
    buildSnow();
  }

  function str(v) {
    return typeof v === 'string' && v.trim() ? v.trim() : '';
  }

  function workspaceIdOf(obj) {
    if (!obj) return '';
    return str(obj.worktreeId) || str(obj.workspaceId) || str(obj.id);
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

  function agentKey(a, fallbackIdx) {
    if (!a) return '';
    var primary = str(a.terminalId) || str(a.paneKey) || str(a.sessionId);
    if (primary) return primary;
    if (fallbackIdx !== undefined) {
      return 'row:' + fallbackIdx + ':' + (str(a.title) || str(a.agent) || 'agent');
    }
    return '';
  }

  function normStatus(a) {
    var s = str(a && (a.status || a.state)).toLowerCase();
    if (STATUS_SET.indexOf(s) !== -1) return s;
    if (s === 'running' || s === 'busy' || s === 'thinking') return 'working';
    if (s === 'complete' || s === 'completed' || s === 'finished') return 'done';
    if (s === 'needs-input' || s === 'permission' || s === 'awaiting-input') return 'waiting';
    return '';
  }

  function computeMood() {
    var seen = {};
    agents.forEach(function (a) { seen[normStatus(a)] = true; });
    if (seen.working) return 'working';
    if (seen.waiting || seen.blocked) return 'waiting';
    if (seen.done) return 'done';
    return 'idle';
  }

  function renderAgents() {
    while (agentList.firstChild) agentList.removeChild(agentList.firstChild);
    var rows = [];
    agents.forEach(function (a) { if (normStatus(a)) rows.push(a); });
    if (!rows.length) {
      var empty = document.createElement('li');
      empty.className = 'agent-empty';
      empty.textContent = agentsError ? 'Agent status unavailable.' : 'All quiet. No agents active.';
      agentList.appendChild(empty);
    }
    rows.forEach(function (a) {
      var status = normStatus(a);
      var li = document.createElement('li');
      li.className = 'agent-row';
      var name = document.createElement('span');
      name.className = 'agent-name';
      name.textContent = str(a.title) || str(a.name) || str(a.agentType) || str(a.agent) || 'Agent';
      name.title = name.textContent;
      var pill = document.createElement('span');
      pill.className = 'pill status-' + status;
      pill.textContent = status;
      li.appendChild(name);
      li.appendChild(pill);
      agentList.appendChild(li);
    });
    var mood = computeMood();
    moodBadge.textContent = MOOD_LABEL[mood];
    moodBadge.setAttribute('data-mood', mood);
    ['idle', 'working', 'waiting', 'done'].forEach(function (m) {
      stage.classList.toggle('mood-' + m, m === mood);
    });
  }

  function listFrom(result) {
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.agents)) return result.agents;
    return [];
  }

  function refreshContext() {
    var reqEpoch = ++contextEpoch;
    return hostCall('workspace.readContext').then(function (r) {
      if (reqEpoch !== contextEpoch || r === undefined) return;
      context = r && typeof r === 'object' ? (r.context && typeof r.context === 'object' ? r.context : r) : null;
      renderContext();
    });
  }

  function refreshAgents() {
    var reqEpoch = ++agentsEpoch;
    if (!hostHas('agents.list')) {
      agentsError = true;
      renderAgents();
      return Promise.resolve(undefined);
    }
    var failed = false;
    var req;
    try {
      req = Promise.resolve(orca.host.call('agents.list', {}));
    } catch (e) {
      failed = true;
      req = Promise.resolve(undefined);
    }
    return req.catch(function () {
      failed = true;
      return undefined;
    }).then(function (r) {
      if (reqEpoch !== agentsEpoch) return;
      if (failed || r === undefined) {
        agentsError = true;
        renderAgents();
        return;
      }
      agentsError = false;
      agents = new Map();
      listFrom(r).forEach(function (a, idx) {
        var k = agentKey(a, idx);
        if (k) agents.set(k, a);
      });
      renderAgents();
    });
  }

  function isHidden() {
    return document.visibilityState === 'hidden';
  }

  function scheduleAgentSync() {
    if (isHidden()) { pendingRefresh = true; return; }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncTimer = 0; refreshAgents(); }, 400);
  }

  function syncVisibility() {
    var hidden = isHidden();
    stage.classList.toggle('is-paused', hidden);
    if (hidden) {
      wasHidden = true;
      if (syncTimer) pendingRefresh = true;
      clearTimeout(syncTimer);
      syncTimer = 0;
      return;
    }
    var returning = wasHidden;
    wasHidden = false;
    if (returning && pendingRefresh) {
      pendingRefresh = false;
      refreshContext();
      refreshAgents();
    }
  }

  function mergeDefined(prev, next) {
    var out = Object.assign({}, prev || {});
    Object.keys(next || {}).forEach(function (key) {
      if (next[key] !== undefined) out[key] = next[key];
    });
    return out;
  }

  function onWorkspaceChanged(payload) {
    var prevWs = workspaceIdOf(context);
    contextEpoch += 1;
    agentsEpoch += 1;
    if (payload && Object.prototype.hasOwnProperty.call(payload, 'context')) {
      context = payload.context && typeof payload.context === 'object' ? payload.context : null;
      renderContext();
    }
    var nextWs = workspaceIdOf(context);
    if (prevWs !== nextWs) {
      agents = new Map();
      agentsError = false;
      renderAgents();
    }
    if (isHidden()) { pendingRefresh = true; return; }
    refreshAgents();
  }

  function onAgentStatus(payload) {
    var a = payload && (payload.agent && typeof payload.agent === 'object' ? payload.agent : payload);
    var k = agentKey(a);
    if (!k) return;
    var wsCurrent = workspaceIdOf(context);
    var wsCandidates = [str(a.workspaceListId), str(a.workspaceId), str(a.worktreeId)].filter(Boolean);
    if (wsCurrent) {
      if (wsCandidates.length > 0) {
        if (wsCandidates.indexOf(wsCurrent) === -1) return;
      } else {
        var inTerminals = !!(context && Array.isArray(context.terminals) && context.terminals.some(function (t) {
          return t && t.id === k;
        }));
        if (!agents.has(k) && !inTerminals) return;
      }
    }
    var known = agents.has(k);
    agentsEpoch += 1;
    agentsError = false;
    agents.set(k, mergeDefined(agents.get(k), a));
    if (isHidden()) {
      pendingRefresh = true;
      return;
    }
    renderAgents();
    if (!known) scheduleAgentSync();
  }

  function onTheme(payload) {
    var scheme = payload && payload.colorScheme;
    isDark = scheme === 'dark' ? true : scheme === 'light' ? false : detectDark();
    applyScene();
  }

  snowBtn.addEventListener('click', function () { setPrefs({ snowEnabled: !prefs.snowEnabled }); });
  collapseBtn.addEventListener('click', function () { setPrefs({ hudCollapsed: !prefs.hudCollapsed }); });
  intensityBtns.forEach(function (b) {
    b.addEventListener('click', function () { setPrefs({ snowIntensity: b.getAttribute('data-intensity'), snowEnabled: true }); });
  });
  backdropBtns.forEach(function (b) {
    b.addEventListener('click', function () { setPrefs({ backdropMode: b.getAttribute('data-backdrop') }); });
  });

  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();
  applyPrefs();
  renderContext();
  renderAgents();

  on('theme', onTheme);
  on('workspace.changed', onWorkspaceChanged);
  on('agent.status.changed', onAgentStatus);

  function loadPrefs(resetOnNull) {
    var reqEpoch = ++prefsEpoch;
    safe(function () { return orca.storage.get(PREFS_KEY); }).then(function (v) {
      if (reqEpoch !== prefsEpoch) return;
      if (v !== undefined && v !== null) {
        prefs = validPrefs(v);
        applyPrefs();
      } else if (resetOnNull && v === null) {
        prefs = Object.assign({}, DEFAULTS);
        applyPrefs();
      }
    });
  }

  if (hasStorage()) {
    loadPrefs(false);
    if (typeof orca.storage.onDidChange === 'function') {
      safe(function () {
        return orca.storage.onDidChange(function (e) {
          var key = typeof e === 'string' ? e : e && e.key;
          if (key !== undefined && key !== PREFS_KEY) return;
          loadPrefs(true);
        });
      });
    }
  }

  if (isHidden()) {
    pendingRefresh = true;
  } else {
    refreshContext();
    refreshAgents();
  }
})();
