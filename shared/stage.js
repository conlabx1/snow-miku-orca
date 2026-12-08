export function mountStage(window, document, { initial, nightIds, dayId, setPrefs }) {
  var INTENSITY = { light: [14, 4], normal: [28, 8], heavy: [46, 14] };
  var MOOD_LABEL = { working: 'Working', waiting: 'Waiting', done: 'Done', idle: 'Idle' };
  var STATUS_SET = ['working', 'waiting', 'blocked', 'done'];
  var STATUS_RANK = { working: 0, waiting: 1, blocked: 1, done: 2 };
  var GLYPHS = ['❄', '❅', '♪', '♫'];

  var orca = window.orca || null;
  var prefs = initial;
  var isDark = detectDark();
  var context = null;
  var agents = new Map();
  var workerItems = new Map();
  var usingWorker = false;
  var builtSnowKey = null;
  var syncTimer = 0;
  var pendingRefresh = false;
  var contextEpoch = 0;
  // Identity marks the latest read. Replay events received since that read began.
  let pendingRoster = null;
  var expectedWsId = '';
  var agentsError = false;
  var wasHidden = isHidden();
  var scenePainted = false;

  var $ = function (id) { return document.getElementById(id); };
  var stage = $('stage');
  var hud = $('hud');
  const nightImages = nightIds.map($);
  const dayImage = $(dayId);
  var snowLayer = $('snow-layer');
  var agentList = $('agent-list');
  var moodBadge = $('mood-badge');
  var workerBadge = $('worker-badge');
  var rosterCount = $('roster-count');
  var nameEl = $('workspace-name');
  var branchEl = $('workspace-branch');
  var collapseBtn = $('hud-collapse');
  var snowBtn = $('snow-toggle');
  var intensityBtns = document.querySelectorAll('[data-intensity]');
  var backdropBtns = document.querySelectorAll('[data-backdrop]');
  var scopeBtns = document.querySelectorAll('[data-scope]');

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

  function hasWorkerBridge() {
    return !!(orca && orca.plugin && typeof orca.plugin.request === 'function');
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
      b.setAttribute('aria-pressed', String(b.getAttribute('data-backdrop') === prefs.scene));
    });
    scopeBtns.forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-scope') === prefs.rosterScope));
    });
    hud.classList.toggle('is-collapsed', prefs.hudCollapsed);
    collapseBtn.setAttribute('aria-expanded', String(!prefs.hudCollapsed));
    collapseBtn.setAttribute('aria-label', prefs.hudCollapsed ? 'Expand agents and controls' : 'Collapse agents and controls');
    applyScene();
    buildSnow();
    renderAgents();
  }

  function str(v) {
    return typeof v === 'string' && v.trim() ? v.trim() : '';
  }

  function finite(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function compareText(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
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

  function toRow(a, id) {
    var status = normStatus(a);
    if (!status) return null;
    var taskTitle = str(a.taskTitle) || (a.task && typeof a.task === 'object' ? str(a.task.title) : '');
    var isDelegated = a.isDelegated === true;
    return {
      id: id,
      name: str(a.title) || str(a.name) || str(a.agentType) || str(a.agent) || 'Agent',
      status: status,
      taskTitle: taskTitle,
      isWorker: a.isWorker === true || isDelegated || !!taskTitle,
      isDelegated: isDelegated,
      workerMode: str(a.workerMode),
      isCurrentWorkspace: a.isCurrentWorkspace !== false,
      workspaceName: str(a.workspaceName),
      stateStartedAt: finite(a.stateStartedAt) ? a.stateStartedAt : finite(a.receivedAt) ? a.receivedAt : 0
    };
  }

  function compareRows(a, b) {
    return STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      Number(b.isCurrentWorkspace) - Number(a.isCurrentWorkspace) ||
      Number(b.isWorker) - Number(a.isWorker) ||
      b.stateStartedAt - a.stateStartedAt ||
      compareText(a.name, b.name) ||
      compareText(a.id, b.id);
  }

  function collectRows() {
    var all = [];
    var remoteActive = 0;
    (usingWorker ? workerItems : agents).forEach(function (a, id) {
      var row = a && typeof a === 'object' ? toRow(a, id) : null;
      if (row) {
        all.push(row);
        if (!row.isCurrentWorkspace && row.status !== 'done') remoteActive += 1;
      }
    });
    var rows = prefs.rosterScope === 'here' ? all.filter(function (r) { return r.isCurrentWorkspace; }) : all;
    rows.sort(compareRows);
    return { total: all.length, remoteActive: remoteActive, rows: rows };
  }

  function computeMood(rows) {
    var seen = {};
    rows.forEach(function (r) { seen[r.status] = true; });
    if (seen.working) return 'working';
    if (seen.waiting || seen.blocked) return 'waiting';
    if (seen.done) return 'done';
    return 'idle';
  }

  function pill(className, text) {
    var el = document.createElement('span');
    el.className = 'pill ' + className;
    el.textContent = text;
    el.title = text;
    return el;
  }

  function renderRow(r) {
    var li = document.createElement('li');
    li.className = 'agent-row' + (r.isWorker ? ' is-worker' : '') +
      (r.isDelegated ? ' is-delegated' : '') + (r.isCurrentWorkspace ? '' : ' is-remote');
    var main = document.createElement('div');
    main.className = 'agent-main';
    var name = document.createElement('span');
    name.className = 'agent-name';
    name.textContent = r.name;
    name.title = r.name;
    main.appendChild(name);
    if (r.isDelegated) main.appendChild(pill('pill-worker pill-delegated', 'delegated'));
    else if (r.isWorker) main.appendChild(pill('pill-worker', 'worker'));
    if (!r.isCurrentWorkspace && r.workspaceName) main.appendChild(pill('pill-ws', r.workspaceName));
    main.appendChild(pill('status-' + r.status, r.status));
    li.appendChild(main);
    if (r.taskTitle) {
      var task = document.createElement('div');
      task.className = 'agent-task';
      task.textContent = r.taskTitle;
      task.title = r.taskTitle;
      li.appendChild(task);
    }
    return li;
  }

  function renderAgents() {
    if (isHidden()) { pendingRefresh = true; return; }
    while (agentList.firstChild) agentList.removeChild(agentList.firstChild);
    var collected = collectRows();
    var rows = collected.rows;
    if (!rows.length) {
      var empty = document.createElement('li');
      empty.className = 'agent-empty';
      empty.textContent = agentsError ? 'Agent status unavailable.'
        : prefs.rosterScope === 'here' && collected.remoteActive > 0 ? 'Quiet here. Active in other workspaces.'
          : prefs.rosterScope === 'here' && collected.total > 0 ? 'Quiet here. Finished agents in other workspaces.'
            : 'All quiet. No agents active.';
      agentList.appendChild(empty);
    }
    var active = 0;
    var activeWorkers = 0;
    var activeDelegated = 0;
    rows.forEach(function (r) {
      agentList.appendChild(renderRow(r));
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
  }

  function listFrom(result) {
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.agents)) return result.agents;
    return [];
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
        var cands = copy._wsCandidates;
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
      renderAgents();
    }
  }

  function refreshContext() {
    var reqEpoch = ++contextEpoch;
    return hostCall('workspace.readContext').then(function (r) {
      if (reqEpoch !== contextEpoch || r === undefined) return;
      context = r && typeof r === 'object' ? (r.context && typeof r.context === 'object' ? r.context : r) : null;
      expectedWsId = '';
      renderContext();
      reconcileContextAgents();
    });
  }

  function refreshAgents() {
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
      req = Promise.resolve(orca.host.call('agents.list', {}));
    } catch (e) {
      failed = true;
      req = Promise.resolve(undefined);
    }
    return req.catch(function () {
      failed = true;
      return undefined;
    }).then(function (r) {
      if (pendingRoster !== updates) return;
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
      updates.forEach(apply => apply());
      renderAgents();
    });
  }

  function syncContextFrom(cw) {
    if (cw === null) {
      context = null;
      expectedWsId = '';
      renderContext();
      return;
    }
    if (!cw || typeof cw !== 'object') return;
    var next = {};
    if (str(cw.workspaceId)) next.workspaceId = str(cw.workspaceId);
    if (str(cw.displayName)) next.displayName = str(cw.displayName);
    next.branch = str(cw.branch);
    var current = workspaceIdOf(context);
    context = !context || (next.workspaceId && current && current !== next.workspaceId) ? next : mergeDefined(context, next);
    renderContext();
  }

  function acceptSnapshot(snap) {
    usingWorker = true;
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
    if (isHidden()) {
      pendingRefresh = true;
      return;
    }
    renderAgents();
  }

  function validSnapshot(snap) {
    return !!(snap && Array.isArray(snap.items));
  }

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
    const updates = [];
    pendingRoster = updates;
    return safe(function () { return orca.plugin.request('roster.snapshot'); }).then(function (snap) {
      if (pendingRoster !== updates) return;
      pendingRoster = null;
      if (validSnapshot(snap)) {
        var snapWs = snap.currentWorkspace && workspaceIdOf(snap.currentWorkspace);
        if (expectedWsId && snapWs && snapWs !== expectedWsId) return;
        expectedWsId = '';
        acceptSnapshot(snap);
        updates.forEach(apply => apply());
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

  function scheduleAgentSync() {
    if (isHidden()) { pendingRefresh = true; return; }
    window.clearTimeout(syncTimer);
    syncTimer = window.setTimeout(function () {
      syncTimer = 0;
      if (!pendingRoster && !usingWorker) refreshAgents();
    }, 400);
  }

  function syncVisibility() {
    var hidden = isHidden();
    stage.classList.toggle('is-paused', hidden);
    if (hidden) {
      wasHidden = true;
      if (syncTimer) pendingRefresh = true;
      window.clearTimeout(syncTimer);
      syncTimer = 0;
      return;
    }
    var returning = wasHidden;
    wasHidden = false;
    if (returning && pendingRefresh) {
      pendingRefresh = false;
      renderAgents();
      refreshAll();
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
    pendingRoster = null;
    if (payload && Object.prototype.hasOwnProperty.call(payload, 'context')) {
      context = payload.context && typeof payload.context === 'object' ? payload.context : null;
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

  function onWorkspaceRemoved(payload) {
    var ids = [
      str(payload && payload.workspaceListId),
      str(payload && payload.workspaceId)
    ].filter(Boolean);
    if (!ids.length) return;
    if (pendingRoster) pendingRoster.push(() => onWorkspaceRemoved(payload));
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

  function inContextTerminals(k) {
    return !!(context && Array.isArray(context.terminals) && context.terminals.some(function (t) {
      return t && t.id === k;
    }));
  }

  function statusPatch(a) {
    var status = normStatus(a);
    var task = a.task && typeof a.task === 'object' ? a.task : undefined;
    return {
      terminalId: str(a.terminalId) || undefined,
      paneKey: str(a.paneKey) || undefined,
      sessionId: str(a.sessionId) || undefined,
      title: str(a.title) || undefined,
      agent: str(a.agent) || undefined,
      state: status || undefined,
      status: status || undefined,
      stateStartedAt: finite(a.stateStartedAt) ? a.stateStartedAt : undefined,
      receivedAt: finite(a.receivedAt) ? a.receivedAt : undefined,
      task: task,
      taskTitle: task && str(task.title) ? str(task.title) : undefined
    };
  }

  function onAgentStatus(payload) {
    var a = payload && (payload.agent && typeof payload.agent === 'object' ? payload.agent : payload);
    var k = agentKey(a);
    if (!k) return;
    if (pendingRoster) pendingRoster.push(() => onAgentStatus(payload));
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
    var patch = statusPatch(a);
    patch.isCurrentWorkspace = !remoteWs;
    if (!wsCurrent && wsCandidates.length > 0) {
      patch._wsCandidates = wsCandidates;
      patch._wsName = str(a.workspaceName) || str(a.project) || wsCandidates[0];
    }
    if (remoteWs) {
      patch.workspaceId = remoteWs;
      patch.workspaceName = str(a.workspaceName) || str(a.project) || remoteWs;
    }
    if (usingWorker) {
      var id = findWorkerItem(a, k, remoteWs) || (remoteWs || wsCurrent || 'current') + ':' + k;
      workerItems.set(id, mergeDefined(workerItems.get(id), patch));
      if (isHidden()) { pendingRefresh = true; return; }
      renderAgents();
      return;
    }
    var key = remoteWs ? remoteWs + ':' + k : k;
    var isKnown = agents.has(key);
    agentsError = false;
    agents.set(key, mergeDefined(agents.get(key), patch));
    if (isHidden()) {
      pendingRefresh = true;
      return;
    }
    renderAgents();
    if (!isKnown && !remoteWs) scheduleAgentSync();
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
    b.addEventListener('click', function () { setPrefs({ scene: b.getAttribute('data-backdrop') }); });
  });
  scopeBtns.forEach(function (b) {
    b.addEventListener('click', function () { setPrefs({ rosterScope: b.getAttribute('data-scope') }); });
  });

  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();
  applyPrefs();
  renderContext();

  on('theme', onTheme);
  on('workspace.changed', onWorkspaceChanged);
  on('workspace.removed', onWorkspaceRemoved);
  on('agent.status.changed', onAgentStatus);
  if (orca && orca.plugin && typeof orca.plugin.on === 'function') {
    safe(function () { return orca.plugin.on('roster.updated', applyWorkerSnapshot); });
  }

  if (isHidden()) pendingRefresh = true;
  else refreshAll();

  return {
    replace(next) {
      const changedScope = prefs.rosterScope !== next.rosterScope;
      const changedVisuals = prefs.scene !== next.scene || prefs.hudCollapsed !== next.hudCollapsed ||
        prefs.snowEnabled !== next.snowEnabled || prefs.snowIntensity !== next.snowIntensity;
      prefs = next;
      if (changedVisuals || changedScope) applyPrefs();
    }
  };
}
