/** @typedef {Record<string, unknown>} Fields */
/** @typedef {typeof STATUS_SET[number]} Status */
/** @typedef {NonNullable<ReturnType<typeof toRow>>} RosterRow */

export const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
export const STATUS_SET = /** @type {const} */ (['working', 'waiting', 'blocked', 'done']);
export const STATUS_RANK = { working: 0, waiting: 1, blocked: 1, done: 2 };
export const MOOD_LABEL = { working: 'Working', waiting: 'Waiting', done: 'Done', idle: 'Idle' };

/** @param {unknown} v */
export function str(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

/** @param {unknown} v */
export function trimmed(v) {
  return str(v) || null;
}

/** @param {unknown} v @returns {v is number} */
export function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** @param {string} a @param {string} b */
export function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @param {Fields | null | undefined} prev @param {Fields | null | undefined} next @returns {Fields} */
export function mergeDefined(prev, next) {
  const out = { ...prev };
  for (const [key, value] of Object.entries(next || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** @param {unknown} value @returns {Status | null} */
export function normalizeState(value) {
  switch (str(value).toLowerCase()) {
    case 'working':
    case 'running':
    case 'busy':
    case 'thinking': return 'working';
    case 'blocked': return 'blocked';
    case 'waiting':
    case 'needs-input':
    case 'permission':
    case 'awaiting-input': return 'waiting';
    case 'done':
    case 'complete':
    case 'completed':
    case 'finished': return 'done';
    default: return null;
  }
}

/** @param {Fields | null | undefined} agent */
export function normStatus(agent) {
  return normalizeState(agent && (agent.status || agent.state)) ?? '';
}

/** @param {string} model */
export function isSafeModelName(model) {
  return !/[\p{Cc}\p{Cf}]/u.test(model) && !model.includes('\\') &&
    (!model.includes('/') || /^[\w-][\w.-]*\/[\w-][\w.:[\]-]*$/.test(model));
}

/** @param {unknown} raw */
export function sanitizeModel(raw) {
  if (typeof raw !== 'string') return null;
  const model = raw.trim().replace(/\s+/g, ' ');
  const display = model.slice(0, 64);
  return display && isSafeModelName(model) && isSafeModelName(display) ? display : null;
}

/** @param {unknown} model */
export function modelLabel(model) {
  if (!model) return '';
  return sanitizeModel(String(model)) ?? '';
}

/** @param {number} elapsedSec */
export function formatElapsed(elapsedSec) {
  const minutes = Math.floor(elapsedSec / 60);
  if (!Number.isFinite(minutes) || minutes < 1) return '<1m';
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm';
}

/** @param {number} startedAt @param {number} now */
export function formatElapsedSince(startedAt, now) {
  return formatElapsed(Math.max(0, Math.floor((now - startedAt) / 1000)));
}

/** @param {unknown} value */
export function shortFolderLabel(value) {
  const parts = str(value).split(/[\\/]/);
  if (parts.length > 2 || parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) return '';
  if (/^(?:users|home|~)$/i.test(parts[0]) || /\.(?:md|txt|prompt|jsonl?)$/i.test(parts[parts.length - 1])) return '';
  return parts.join('/');
}

/** @param {Fields | null | undefined} obj */
export function workspaceIdOf(obj) {
  return obj ? str(obj.worktreeId) || str(obj.workspaceId) || str(obj.id) : '';
}

/** @param {Fields | null | undefined} agent @param {number} [fallbackIdx] */
export function agentKey(agent, fallbackIdx) {
  if (!agent) return '';
  const primary = str(agent.terminalId) || str(agent.paneKey) || str(agent.sessionId);
  if (primary) return primary;
  return fallbackIdx === undefined ? '' : 'row:' + fallbackIdx + ':' + (str(agent.title) || str(agent.agent) || 'agent');
}

/** @param {Fields} agent @param {string} id @param {string} [currentWorkspaceId] */
export function toRow(agent, id, currentWorkspaceId = '') {
  const status = normStatus(agent);
  if (!status) return null;
  const task = agent.task;
  const taskTitle = str(agent.taskTitle) || (task && typeof task === 'object' && 'title' in task ? str(task.title) : '');
  const isDelegated = agent.isDelegated === true;
  return {
    id,
    name: str(agent.title) || str(agent.name) || str(agent.agentType) || str(agent.agent) || 'Agent',
    status,
    taskTitle,
    isWorker: agent.isWorker === true || isDelegated || !!taskTitle,
    isDelegated,
    terminalId: str(agent.terminalId),
    workspaceId: str(agent.workspaceId) || (agent.isCurrentWorkspace !== false ? currentWorkspaceId : ''),
    pid: agent.pid,
    workerModel: str(agent.workerModel) || str(agent.model) || str(agent.modelId) || str(agent.modelName),
    workerSource: str(agent.workerSource),
    shortPath: shortFolderLabel(agent.shortPath),
    workerMode: str(agent.workerMode),
    isCurrentWorkspace: agent.isCurrentWorkspace !== false,
    workspaceName: str(agent.workspaceName),
    stateStartedAt: finite(agent.stateStartedAt) ? agent.stateStartedAt : 0,
    sortTime: finite(agent.stateStartedAt) ? agent.stateStartedAt : finite(agent.receivedAt) ? agent.receivedAt : 0
  };
}

/** @param {RosterRow} a @param {RosterRow} b */
export function compareRows(a, b) {
  return STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
    Number(b.isCurrentWorkspace) - Number(a.isCurrentWorkspace) ||
    Number(b.isWorker) - Number(a.isWorker) ||
    b.sortTime - a.sortTime ||
    compareText(a.name, b.name) ||
    compareText(a.id, b.id);
}

/** @param {ReadonlyMap<string, Fields | null>} sourceMap @param {string} scope @param {string} [currentWorkspaceId] */
export function collectRows(sourceMap, scope, currentWorkspaceId = '') {
  const all = [];
  let remoteActive = 0;
  for (const [id, agent] of sourceMap) {
    const row = agent && typeof agent === 'object' ? toRow(agent, id, currentWorkspaceId) : null;
    if (!row) continue;
    all.push(row);
    if (!row.isCurrentWorkspace && row.status !== 'done') remoteActive++;
  }
  let rows = all;
  if (scope === 'here') rows = all.filter(row => row.isCurrentWorkspace);
  if (scope === 'workers') rows = all.filter(row => row.isWorker);
  rows.sort(compareRows);
  return { total: all.length, remoteActive, rows };
}

/** @param {ReadonlyArray<Pick<RosterRow, 'status'>>} rows @returns {keyof typeof MOOD_LABEL} */
export function computeMood(rows) {
  const seen = new Set(rows.map(row => row.status));
  if (seen.has('working')) return 'working';
  if (seen.has('waiting') || seen.has('blocked')) return 'waiting';
  return seen.has('done') ? 'done' : 'idle';
}

/** @param {RosterRow} row @param {number} now */
export function subtitleDetailText(row, now) {
  if (row.isDelegated && row.stateStartedAt > EPOCH_MS_THRESHOLD) {
    const elapsed = formatElapsedSince(row.stateStartedAt, now);
    return row.workerMode ? row.workerMode + ' · ' + elapsed : elapsed;
  }
  return row.taskTitle;
}

/** @param {RosterRow} row */
export function formatDelegatedDetailLabels(row) {
  return [
    finite(row.pid) && row.pid > 0 ? 'PID ' + row.pid : '', modelLabel(row.workerModel),
    row.workerMode && 'mode: ' + row.workerMode, row.workerSource && 'source: ' + row.workerSource, row.shortPath
  ].filter(Boolean);
}

/** @param {{total: number, remoteActive: number}} collected @param {string} scope @param {boolean} agentsError */
export function emptyMessage(collected, scope, agentsError) {
  if (agentsError) return 'Agent status unavailable.';
  if (scope === 'workers') return collected.total ? 'No workers running. Other agents are active.' : 'No active workers.';
  if (scope === 'here' && collected.total) return collected.remoteActive ?
    'Quiet here. Active in other workspaces.' : 'Quiet here. Finished agents in other workspaces.';
  return 'All quiet. No agents active.';
}

/** @param {unknown} result @returns {Fields[]} */
export function listFrom(result) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && 'agents' in result && Array.isArray(result.agents)) return result.agents;
  return [];
}

/** @param {Fields} agent */
export function statusPatch(agent) {
  const status = normStatus(agent);
  const task = agent.task && typeof agent.task === 'object' ? agent.task : undefined;
  const main = agent.mainAgent && typeof agent.mainAgent === 'object' ? /** @type {Fields} */ (agent.mainAgent) : null;
  const start = finite(agent.stateStartedAt) ? agent.stateStartedAt :
    normStatus(main) === status ? main?.stateStartedAt : undefined;
  return {
    terminalId: str(agent.terminalId) || undefined,
    paneKey: str(agent.paneKey) || undefined,
    sessionId: str(agent.sessionId) || undefined,
    title: str(agent.title) || undefined,
    agent: str(agent.agent) || undefined,
    model: str(agent.model) || str(agent.modelId) || str(agent.modelName) || str(main?.model) || undefined,
    state: status || undefined,
    status: status || undefined,
    stateStartedAt: finite(start) ? start : undefined,
    receivedAt: finite(agent.receivedAt) ? agent.receivedAt : undefined,
    isWorker: typeof agent.isWorker === 'boolean' ? agent.isWorker : undefined,
    task,
    taskTitle: str(agent.taskTitle) || (task && 'title' in task && str(task.title)) || undefined
  };
}

/** @param {Fields | null | undefined} previous @param {Fields} patch */
export function mergeStatus(previous, patch) {
  const next = mergeDefined(previous, patch);
  // Synthetic timestamps only determine legacy sort order. A real start belongs to one state.
  if (Number(previous?.stateStartedAt) > EPOCH_MS_THRESHOLD && patch.state &&
      patch.state !== normStatus(previous) && patch.stateStartedAt === undefined) {
    delete next.stateStartedAt;
  }
  return next;
}
