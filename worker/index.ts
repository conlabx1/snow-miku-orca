import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { HostCallOptions, HostParams, HostResult, JsonValue } from 'orca/host'
import { EPOCH_MS_THRESHOLD, STATUS_RANK, cleanWorkflowText, compareText, formatElapsed, normalizeState, sanitizeModel, trimmed, type Status } from '../shared/roster.js'
import { scanLocalDelegatedWorkers, type DelegatedScanner, type DelegatedWorker } from './delegated.ts'
import {
  STALE_MS, isPartialWorkflowScan, normalizeWorkspacePath, scanLocalWorkflows, workflowSessionId,
  type WorkflowScanner, type WorkflowSummary
} from './workflows.ts'

const MAX_WORKSPACES = 16
const CONCURRENCY = 4
const MAX_STATUS_TEXT = 64, MAX_STATUS_TOOLTIP = 256
const events = ['workspace.created', 'workspace.removed', 'workspace.changed', 'agent.status.changed'] as const
const workspacePriority = { working: 0, permission: 1, active: 2, done: 3, inactive: 4 }
const prefsKey = 'snow-miku-stage-prefs'
const defaultSettings = {
  notificationsEnabled: true, notifyMinSeconds: 30, statusBarEnabled: true, parallaxEnabled: true
}
type Settings = typeof defaultSettings

type WorkspaceList = HostResult<'workspace.list'>
type Workspace = Partial<WorkspaceList['workspaces'][number]> & {
  displayName?: string
  parentWorkspaceId?: string
  isChildWorktree?: boolean
}
type Target = Workspace & { isCurrentWorkspace: boolean }
type HostWorkflowChild = {
  id?: string
  providerId?: string
  kind?: string
  description?: string
  state?: string
  operation?: { toolName?: string } | null
  observedAt?: number
}
type RawAgent = HostResult<'agents.list'>['agents'][number] & {
  model?: string | null
  modelId?: string | null
  modelName?: string | null
  isWorker?: boolean
  dispatched?: boolean
  parentSessionId?: string
  workingMode?: string | null
  children?: HostWorkflowChild[] | null
}
type State = Status
type Item = NonNullable<ReturnType<typeof normalizeAgent>> & {
  model?: string | null
  isDelegated?: boolean
  workerMode?: DelegatedWorker['mode']
  pid?: number
  workerModel?: DelegatedWorker['model']
  workerSource?: DelegatedWorker['source']
  shortPath?: DelegatedWorker['shortPath']
  workflow?: WorkflowSummary
}
type Snapshot = Awaited<ReturnType<typeof collectRoster>>['snapshot']
type PreviousItem = Pick<Item, 'state' | 'stateStartedAt' | 'workspaceName'> & {
  seenAt: number
  name: string
  isDelegated: boolean
}
type WorkerState = {
  disposables: Disposable[]
  timer?: ReturnType<typeof setTimeout>
  pollTimer?: ReturnType<typeof setTimeout>
  poll?: AbortController
  refresh?: AbortController
  disposed: boolean
  epoch: number
  settings: Settings
  settingsRead?: Promise<void>
  lastStatusBarKey?: string
  hasBaseline: boolean
  prevItems: Map<string, PreviousItem>
  notifiedAt: Map<string, number>
}

const defaultWorkflowScanner: WorkflowScanner = (paths, signal) =>
  scanLocalWorkflows(paths, signal ? { signal } : undefined)

let active: WorkerState | undefined
let delegatedScanner: DelegatedScanner = scanLocalDelegatedWorkers
let workflowScanner: WorkflowScanner = defaultWorkflowScanner
let pollIntervalMs = 3000
let idlePollIntervalMs: number | null = null

export function setDelegatedScanner(scanner?: DelegatedScanner | null): void {
  delegatedScanner = scanner ?? scanLocalDelegatedWorkers
}

export function setWorkflowScanner(scanner?: WorkflowScanner | null): void {
  workflowScanner = scanner ?? defaultWorkflowScanner
}

export function setPollIntervalMs(ms?: number | null): void {
  pollIntervalMs = ms != null && Number.isFinite(ms) && ms > 0 ? ms : 3000
}

export function setIdlePollIntervalMs(ms?: number | null): void {
  idlePollIntervalMs = ms != null && Number.isFinite(ms) && ms > 0 ? ms : null
}

function effectiveIdlePollMs(): number {
  return idlePollIntervalMs ?? (pollIntervalMs === 3000 ? 10000 : pollIntervalMs)
}

function supportsMinor(orca: OrcaWorkerApi, minor: number): boolean {
  return !orca.api || orca.api.major > 1 || orca.api.minor >= minor
}

function invalidParams(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'invalid_params'
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('Roster request cancelled'), { code: 'cancelled' })
}

async function readContext(orca: OrcaWorkerApi, options?: HostCallOptions) {
  if (!orca.host.has('workspace.readContext')) return null
  return orca.host.call('workspace.readContext', undefined, options)
}

async function listWorkspaces(orca: OrcaWorkerApi, options?: HostCallOptions) {
  if (!orca.host.has('workspace.list')) return null
  if (supportsMinor(orca, 7)) {
    try {
      return await orca.host.call('workspace.list', { includeStatus: true }, options)
    } catch (error) {
      if (!invalidParams(error)) throw error
      checkAbort(options?.signal)
    }
  }
  return orca.host.call('workspace.list', undefined, options)
}

function statusRank(ws: Workspace): number {
  return ws.status && Object.hasOwn(workspacePriority, ws.status.state)
    ? workspacePriority[ws.status.state] : 4
}

function selectTargets(context: HostResult<'workspace.readContext'>, list: WorkspaceList | null) {
  const workspaces: Workspace[] = [...(list?.workspaces ?? [])]
  const contextId = trimmed(context?.workspaceId)
  const contextPath = context && 'path' in context ? trimmed(context.path) : null
  const name = trimmed(context?.displayName)
  const branch = trimmed(context?.branch)
  let current = contextId ? workspaces.find(ws => ws.id === contextId) : undefined
  if (!current && contextPath) current = workspaces.find(ws => ws.path?.normalize('NFC') === contextPath.normalize('NFC'))
  if (!current && name) {
    current = workspaces.find(ws =>
      (trimmed(ws.name) === name || trimmed(ws.displayName) === name) && trimmed(ws.branch) === branch)
  }

  if (context && !current) {
    current = { id: contextId ?? undefined, displayName: name ?? undefined, branch, path: contextPath ?? undefined }
    workspaces.push(current)
  }
  const paths = new Map<string, Workspace>()
  const candidates: Target[] = []
  for (const ws of workspaces) {
    if (ws.path) paths.set(ws.path, ws)
    if (ws === current || !ws.status || statusRank(ws) < 4 || ws.status.terminalCount > 0) {
      candidates.push({ ...ws, isCurrentWorkspace: ws === current })
    }
  }
  if (contextPath && current) paths.set(contextPath, current)

  candidates.sort((a, b) =>
    Number(b.isCurrentWorkspace) - Number(a.isCurrentWorkspace) ||
    statusRank(a) - statusRank(b) ||
    (b.status?.terminalCount ?? 0) - (a.status?.terminalCount ?? 0) ||
    (b.status?.lastActivityAt ?? 0) - (a.status?.lastActivityAt ?? 0) ||
    compareText(a.name ?? '', b.name ?? '') || compareText(a.id ?? '', b.id ?? ''))

  const currentWorkspace = context ? {
    workspaceId: trimmed(current?.id) ?? contextId,
    displayName: name ?? trimmed(current?.displayName) ?? trimmed(current?.name),
    branch: branch ?? trimmed(current?.branch)
  } : null
  return {
    currentWorkspace, current, paths,
    targets: candidates.slice(0, MAX_WORKSPACES),
    truncated: Boolean(list?.truncated || list?.statusTruncated || candidates.length > MAX_WORKSPACES)
  }
}

async function listAgents(orca: OrcaWorkerApi, target: Target, options?: HostCallOptions): Promise<RawAgent[]> {
  if (target.id && supportsMinor(orca, 10)) {
    try {
      return (await orca.host.call('agents.list', { workspaceId: target.id }, options)).agents
    } catch (error) {
      if (!target.isCurrentWorkspace || !invalidParams(error)) throw error
      checkAbort(options?.signal)
    }
  }
  if (!target.isCurrentWorkspace) return []
  return (await orca.host.call('agents.list', {}, options)).agents
}

function normalizeAgent(raw: RawAgent, index: number, ws: Target) {
  const state = normalizeState(raw?.state)
  if (!state) return null
  const terminalId = trimmed(raw.terminalId)
  const sessionId = trimmed(raw.sessionId)
  const agent = trimmed(raw.agent)
  const title = trimmed(raw.title)
  const taskTitle = trimmed(raw.task?.title)
  const model = sanitizeModel(raw.model) ?? sanitizeModel(raw.modelId) ?? sanitizeModel(raw.modelName)
  const workspaceId = trimmed(ws.id)
  const rowId = terminalId ?? sessionId ?? `row:${index}:${agent ?? title ?? 'agent'}`
  const isWorker = Boolean(taskTitle || raw.isWorker || raw.dispatched || raw.parentSessionId ||
    ws.parentWorkspaceId || ws.isChildWorktree) || /\bworker\b/i.test(title ?? '') ||
    (ws.kind === 'worktree' && /(^|[/_-])worker([/_-]|$)/i.test(`${ws.name ?? ''} ${ws.branch ?? ''}`))
  return {
    id: `${workspaceId ?? 'current'}:${rowId}`, agent, title, state,
    stateStartedAt: Number.isFinite(raw.stateStartedAt) ? raw.stateStartedAt : 0,
    terminalId, sessionId, taskTitle, isWorker, workspaceId,
    ...(model ? { model } : {}),
    workspaceName: trimmed(ws.displayName) ?? trimmed(ws.name),
    project: trimmed(ws.project), branch: trimmed(ws.branch), isCurrentWorkspace: ws.isCurrentWorkspace
  }
}

function compareItems(a: Item, b: Item): number {
  return STATUS_RANK[a.state] - STATUS_RANK[b.state] ||
    Number(b.isCurrentWorkspace) - Number(a.isCurrentWorkspace) ||
    Number(b.isWorker) - Number(a.isWorker) ||
    b.stateStartedAt - a.stateStartedAt ||
    compareText(a.title ?? a.agent ?? a.id, b.title ?? b.agent ?? b.id) ||
    compareText(a.id, b.id)
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' &&
    (('name' in error && error.name === 'AbortError') ||
      ('code' in error && (error.code === 'cancelled' || error.code === 'ABORT_ERR'))))
}

async function scanDelegated(paths: string[], signal?: AbortSignal) {
  try {
    return await delegatedScanner(paths, signal)
  } catch (error) {
    checkAbort(signal)
    if (isAbortError(error)) throw error
    return null
  }
}

type WorkflowMap = Map<string, WorkflowSummary[]>

async function scanWorkflows(orca: OrcaWorkerApi, paths: string[], signal?: AbortSignal): Promise<WorkflowMap | null> {
  try {
    const result = await workflowScanner(paths, signal)
    return result instanceof Map ? result : new Map()
  } catch (error) {
    checkAbort(signal)
    if (isAbortError(error)) throw error
    orca.log?.(`Workflow scan failed: ${String(error)}`)
    return null
  }
}

function observedAt(child: HostWorkflowChild): number {
  const at = child.observedAt
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : 0
}

function hostWorkflowChild(raw: RawAgent): HostWorkflowChild | null {
  if (!Array.isArray(raw.children)) return null
  let best: HostWorkflowChild | null = null
  let bestAt = -1
  for (const child of raw.children) {
    if (!child || typeof child !== 'object' || child.kind !== 'workflow') continue
    const at = observedAt(child)
    if (!best || at >= bestAt) {
      best = child
      bestAt = at
    }
  }
  return best
}

function hostStatus(child: HostWorkflowChild): WorkflowSummary['status'] {
  const state = trimmed(child.state)?.toLowerCase()
  if (state === 'failed' || normalizeState(state) === 'done') return 'completed'
  return state === 'launched' ? 'launched' : 'running'
}

function finishWorkflow(local: WorkflowSummary): WorkflowSummary {
  return {
    ...local, status: 'completed', completedAgents: local.startedAgents, runningAgents: 0,
    agents: local.agents.map(a => a.status === 'running' ? { ...a, status: 'completed' } : a),
    phases: local.phases.map(p => p.status === 'running' ? { ...p, status: 'completed' } : p)
  }
}

function mergeWorkflow(local: WorkflowSummary | undefined, raw: RawAgent, now: number): WorkflowSummary | undefined {
  const child = hostWorkflowChild(raw)
  if (!child) return local
  const at = observedAt(child)
  const status = hostStatus(child)
  if (at > 0 && now - at > STALE_MS[status]) return local
  const description = cleanWorkflowText(child.description, 160)
  const lastTool = cleanWorkflowText(child.operation?.toolName, 48)
  if (local) {
    let merged = local
    if (at > local.lastActivityAt) {
      if (status === 'completed') merged = finishWorkflow(local)
      else if (local.status === 'completed') {
        const runningAgents = status === 'running' ? 1 : 0
        const startedAgents = Math.max(local.startedAgents, runningAgents)
        merged = { ...local, status, startedAgents, runningAgents, completedAgents: startedAgents - runningAgents }
      }
    }
    return {
      ...merged, description: local.description ?? description,
      lastActivityAt: Math.max(local.lastActivityAt, at),
      lastTool: lastTool && at >= local.lastActivityAt ? lastTool : (local.lastTool ?? lastTool)
    }
  }
  const idPart = trimmed(raw.sessionId) || trimmed(raw.terminalId) || 'workflow'
  return {
    workflowId: 'host:' + idPart, name: null, description, status, currentPhase: null, phases: [],
    startedAgents: status === 'launched' ? 0 : 1,
    completedAgents: status === 'completed' ? 1 : 0,
    runningAgents: status === 'running' ? 1 : 0,
    lastActivityAt: at, lastTool, agents: []
  }
}

function displayWorkflowSignature(items: Item[]): string {
  return JSON.stringify(items.filter(item => item.workflow)
    .sort((a, b) => compareText(a.id, b.id)).map(item => [item.id, item.workflow]))
}

function workflowMapSignature(map: WorkflowMap): string {
  return JSON.stringify([...map.keys()].sort(compareText).map(key =>
    [key, map.get(key)?.map(wf => [workflowSessionId(wf), wf])]))
}

function isActiveWorkflow(wf: WorkflowSummary): boolean {
  return wf.status === 'running' || wf.status === 'launched'
}

type AgentMeta = { raw: RawAgent; workspaceKey: string | null }
type WorkflowTarget = { item: Item; raw: RawAgent; workspaceKey: string }

function workflowKey(wf: WorkflowSummary): string {
  return `${workflowSessionId(wf) ?? ''}:${wf.workflowId}`
}

function pruneStaleWorkflows(map: WorkflowMap, now: number): WorkflowMap {
  const live: WorkflowMap = new Map()
  for (const [path, list] of map) {
    const kept = list.filter(wf => now - wf.lastActivityAt <= STALE_MS[wf.status])
    if (kept.length) live.set(path, kept)
  }
  return live
}

function mergePartialWorkflows(scanned: WorkflowMap, fallback: WorkflowMap | undefined, now: number): WorkflowMap {
  const merged = pruneStaleWorkflows(fallback ?? new Map(), now)
  for (const [path, list] of scanned) {
    const entries = new Map((merged.get(path) ?? []).map(wf => [workflowKey(wf), wf]))
    for (const wf of list) entries.set(workflowKey(wf), wf)
    if (entries.size) merged.set(path, [...entries.values()])
  }
  return merged
}

function resolveWorkflows(scanned: WorkflowMap | null, fallback: WorkflowMap | undefined, now: number) {
  if (scanned === null) return pruneStaleWorkflows(fallback ?? new Map(), now)
  return isPartialWorkflowScan(scanned) ? mergePartialWorkflows(scanned, fallback, now) : scanned
}

function attachWorkflows(byId: Map<string, Item>, agentMeta: Map<string, AgentMeta>, scanned: WorkflowMap, now: number) {
  const claimedSessionIds = new Set<string>(), globalConsumed = new Set<string>()
  const targets: WorkflowTarget[] = []
  const claude = new Map<Item, RawAgent>()
  const counts = new Map<string, number>()
  for (const [id, { raw, workspaceKey }] of agentMeta) {
    const item = byId.get(id)
    if (!item || item.isDelegated || !/claude/i.test(item.agent ?? '')) continue
    claude.set(item, raw)
    if (item.sessionId) claimedSessionIds.add(item.sessionId)
    if (!workspaceKey) continue
    targets.push({ item, raw, workspaceKey })
    counts.set(workspaceKey, (counts.get(workspaceKey) ?? 0) + 1)
  }

  function assign({ item, workspaceKey }: WorkflowTarget, exact = false) {
    if (item.workflow) return
    const candidates = scanned.get(workspaceKey)?.filter(wf => {
      if (globalConsumed.has(workflowKey(wf))) return false
      const sid = workflowSessionId(wf)
      if (exact) return !!sid && sid === item.sessionId
      return !sid || sid === item.sessionId || !claimedSessionIds.has(sid)
    })
    const match = candidates?.find(isActiveWorkflow) ?? candidates?.[0]
    if (!match) return
    globalConsumed.add(workflowKey(match))
    item.workflow = match
  }

  for (const t of targets) if (t.item.sessionId) assign(t, true)
  for (const t of targets) if (t.raw.workingMode === 'monitoring' || hostWorkflowChild(t.raw)) assign(t)
  for (const t of targets) if (t.item.state === 'working') assign(t)
  for (const t of targets) if (counts.get(t.workspaceKey) === 1) assign(t)
  return attachHostWorkflows(claude, now)
}

function attachHostWorkflows(claude: Map<Item, RawAgent>, now: number) {
  const hostItems = new Set<Item>(), localItems = new Set<Item>()
  const consumedHostIds = new Set<string>()
  const ordered = [...claude].sort(([a], [b]) => Number(!!b.workflow) - Number(!!a.workflow) || compareText(a.id, b.id))
  for (const [item, raw] of ordered) {
    const local = item.workflow
    if (local && isActiveWorkflow(local)) localItems.add(item)
    const child = hostWorkflowChild(raw)
    if (!child) continue
    const key = child.id || child.providerId || ('host:' + (trimmed(raw.sessionId) || trimmed(raw.terminalId) || item.id))
    if (!local && consumedHostIds.has(key)) continue
    const merged = mergeWorkflow(local, raw, now)
    if (!merged || merged === local) continue
    item.workflow = merged
    hostItems.add(item)
    consumedHostIds.add(key)
  }
  return { hostItems, localItems }
}

function delegatedSignature(workers: DelegatedWorker[]): string {
  return workers.map(w => `${w.id}:${w.engine}:${w.mode ?? ''}:${w.model ?? ''}:${w.folderName ?? ''}`).join('|')
}

type PollScan = { paths: string[]; workers: DelegatedWorker[]; workflows: WorkflowMap | null }

async function collectRoster(
  orca: OrcaWorkerApi, signal?: AbortSignal, fallbackWorkflows?: WorkflowMap, pollScan?: PollScan
) {
  checkAbort(signal)
  const options = signal ? { signal } : undefined
  const [context, list] = await Promise.all([
    readContext(orca, options).catch(() => null),
    listWorkspaces(orca, options).catch(() => null)
  ])
  checkAbort(signal)
  const { currentWorkspace, current, paths, targets, truncated } = selectTargets(context, list)
  const lastWorkspacePaths = [...paths.keys()]
  const byId = new Map<string, Item>()
  const agentMeta = new Map<string, AgentMeta>()
  let next = 0
  let failedTargets = 0
  async function collect() {
    while (next < targets.length) {
      const target = targets[next++]
      let failed = false
      const rows = await listAgents(orca, target, options).catch(() => {
        failed = true
        return []
      })
      if (failed) failedTargets++
      checkAbort(signal)
      const workspaceKey = target.path ? normalizeWorkspacePath(target.path) || null : null
      rows.forEach((raw, index) => {
        const item = normalizeAgent(raw, index, target)
        if (item && !byId.has(item.id)) {
          byId.set(item.id, item)
          agentMeta.set(item.id, { raw, workspaceKey })
        }
      })
    }
  }
  const reads = orca.host.has('agents.list') ? Math.min(CONCURRENCY, targets.length) : 0
  const reuse = pollScan && pollScan.paths.length === lastWorkspacePaths.length &&
    pollScan.paths.every((path, i) => path === lastWorkspacePaths[i])
  const [scannedWorkers, scannedWorkflows] = await Promise.all([
    reuse ? pollScan.workers : scanDelegated(lastWorkspacePaths, signal),
    reuse ? pollScan.workflows : scanWorkflows(orca, lastWorkspacePaths, signal),
    Promise.all(Array.from({ length: reads }, collect))
  ])
  checkAbort(signal)
  const now = Date.now()
  const lastWorkflowMap = resolveWorkflows(scannedWorkflows, fallbackWorkflows, now)
  const { hostItems, localItems } = attachWorkflows(byId, agentMeta, lastWorkflowMap, now)
  const workers = scannedWorkers ?? []
  const workspacesByPath = [...paths].map(([path, ws]) => ({
    path: path.normalize('NFC').replace(/\/+$/, '') || '/', ws
  })).sort((a, b) => b.path.length - a.path.length)
  for (const w of workers) {
    const workdir = w.workdir?.normalize('NFC')
    const matched = workspacesByPath.find(({ path }) =>
      workdir === path || workdir?.startsWith(path === '/' ? '/' : path + '/'))?.ws
    byId.set(w.id, {
      id: w.id, agent: w.engine, title: w.engine, state: 'working', stateStartedAt: w.startedAt,
      terminalId: null, sessionId: null, isWorker: true, isDelegated: true, workerMode: w.mode,
      pid: w.pid, workerModel: w.model, workerSource: w.source, shortPath: w.shortPath,
      taskTitle: w.mode ? `${w.mode} · ${formatElapsed(w.elapsedSec)}` : formatElapsed(w.elapsedSec),
      workspaceId: trimmed(matched?.id),
      workspaceName: matched ? trimmed(matched.displayName) ?? trimmed(matched.name) : w.folderName,
      project: trimmed(matched?.project), branch: trimmed(matched?.branch),
      isCurrentWorkspace: matched ? matched === current : !w.workdir
    })
  }
  const items = [...byId.values()].sort(compareItems)
  const counts = { allTotal: items.length, allActive: 0, hereTotal: 0, hereActive: 0,
    allWorkers: 0, hereWorkers: 0, allDelegated: 0, hereDelegated: 0 }
  for (const item of items) {
    if (item.isCurrentWorkspace) counts.hereTotal++
    if (item.state === 'done') continue
    counts.allActive++
    if (item.isWorker) counts.allWorkers++
    if (item.isDelegated) counts.allDelegated++
    if (item.isCurrentWorkspace) {
      counts.hereActive++
      if (item.isWorker) counts.hereWorkers++
      if (item.isDelegated) counts.hereDelegated++
    }
  }
  const degraded = scannedWorkers === null || (targets.length > 0 && failedTargets === targets.length)
  const activeItems = items.filter(item => item.workflow && isActiveWorkflow(item.workflow))
  const snapshot = { updatedAt: now, currentWorkspace, items, counts, truncated, degraded }
  return {
    snapshot, lastWorkspacePaths, lastWorkflowMap,
    lastDelegatedSignature: delegatedSignature(workers),
    lastWorkflowSignature: workflowMapSignature(lastWorkflowMap),
    lastDisplayWorkflowSignature: displayWorkflowSignature(items),
    hasActiveLocalWorkflow: activeItems.some(item => localItems.has(item)),
    hasActiveHostWorkflow: activeItems.some(item => hostItems.has(item)),
    delegatedScanFailed: scannedWorkers === null
  }
}

export async function buildRosterSnapshot(orca: OrcaWorkerApi, signal?: AbortSignal) {
  return (await collectRoster(orca, signal)).snapshot
}

function fields(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
}

export function normalizeSettings(raw: unknown): Settings {
  const { notificationsEnabled, notifyMinSeconds, statusBarEnabled, parallaxEnabled } = fields(raw)
  return {
    notificationsEnabled: typeof notificationsEnabled === 'boolean' ? notificationsEnabled : defaultSettings.notificationsEnabled,
    notifyMinSeconds: typeof notifyMinSeconds === 'number' && Number.isFinite(notifyMinSeconds)
      ? Math.max(0, Math.min(3600, Math.trunc(notifyMinSeconds))) : defaultSettings.notifyMinSeconds,
    statusBarEnabled: typeof statusBarEnabled === 'boolean' ? statusBarEnabled : defaultSettings.statusBarEnabled,
    parallaxEnabled: typeof parallaxEnabled === 'boolean' ? parallaxEnabled : defaultSettings.parallaxEnabled
  }
}

function ensureSettings(orca: OrcaWorkerApi, state: WorkerState): Promise<void> {
  if (state.settingsRead) return state.settingsRead
  async function load() {
    if (orca.settings?.get) return orca.settings.get()
    if (orca.host.has('settings.get')) return (await orca.host.call('settings.get', {})).settings
  }
  const read: Promise<void> = load().catch(() => state.settings).then(raw => {
    if (state.disposed) return
    // If Settings changed during the read, await the newer values.
    if (state.settingsRead !== read) return state.settingsRead
    state.settings = normalizeSettings(raw)
  })
  state.settingsRead = read
  return read
}

function isWaiting(state: State): boolean {
  return state === 'waiting' || state === 'blocked'
}

export function capStatusText(text: string, max: number): string {
  const safe = text.replace(/\p{Cs}/gu, '')
  if (safe.length <= max) return safe
  const end = safe.lastIndexOf(' ', max)
  return safe.slice(0, end > 0 ? end : max).replace(/\p{Cs}/gu, '').replace(/[\s·,(]+$/, '')
}

function summarizeWorkflows(items: Item[]) {
  const workflows = items.flatMap(item => item.workflow && isActiveWorkflow(item.workflow) ? [item.workflow] : [])
  if (!workflows.length) return null
  const completed = workflows.reduce((sum, wf) => sum + wf.completedAgents, 0)
  const started = workflows.reduce((sum, wf) => sum + wf.startedAgents, 0)
  const label = started > 0 ? `wf ${completed}/${started}` : `wf ${workflows.length}`
  const phase = cleanWorkflowText(workflows[0].currentPhase, 64)
  const detail = `${workflows.length} workflow${workflows.length === 1 ? '' : 's'} (${label}${phase ? `, ${phase}` : ''})`
  return { label, detail }
}

export function statusBarContent({ items, counts }: Pick<Snapshot, 'items' | 'counts'>) {
  const waiting = items.filter(item => isWaiting(item.state)).length
  const working = items.filter(item => item.state === 'working').length
  const { allWorkers: workers, allDelegated: delegated } = counts
  const workflow = summarizeWorkflows(items)
  let tone: 'warning' | 'accent' | 'neutral' = 'neutral'
  let text = 'Idle'
  if (waiting) {
    tone = 'warning'
    text = workers ? `${waiting} Wait · ${workers}W` : `${waiting} Waiting`
    if (workflow) {
      const full = `${text} · ${workflow.label}`
      text = workers && full.length <= MAX_STATUS_TEXT ? full : `${waiting} Wait · ${workflow.label}`
    }
  } else if (working) {
    tone = 'accent'
    text = `${workflow ? `${workflow.label} · ` : ''}${workers ? `${workers}W · ` : ''}${working} Active`
  } else if (workflow) {
    tone = 'accent'
    text = `${workflow.label} · Active`
  }
  let tooltip = `Snow Miku: ${waiting} waiting, ${working} working`
  if (workers) {
    const detail = delegated ? `, ${delegated} delegated` : ''
    tooltip += ` (${workers} worker${workers === 1 ? '' : 's'}${detail})`
  }
  if (workflow) tooltip += `, ${workflow.detail}`
  return { tone, text: capStatusText(text, MAX_STATUS_TEXT), tooltip: capStatusText(tooltip, MAX_STATUS_TOOLTIP) }
}

function updateStatusBar(orca: OrcaWorkerApi, state: WorkerState, snapshot: Snapshot): void {
  if (!orca.host.has('statusBar.update') || !supportsMinor(orca, 2)) return
  const visible = state.settings.statusBarEnabled
  const payload: HostParams<'statusBar.update'> = visible
    ? { id: 'snow-miku-status', visible, icon: 'star', ...statusBarContent(snapshot) }
    : { id: 'snow-miku-status', visible }
  const key = JSON.stringify(payload)
  if (state.lastStatusBarKey === key) return
  state.lastStatusBarKey = key
  void orca.host.call('statusBar.update', payload).catch(() => {})
}

function notificationLabel(item: PreviousItem): string {
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 100)
  const name = clean(item.name)
  return item.workspaceName ? `${name} (${clean(item.workspaceName)})` : name
}

function syncNotifications(orca: OrcaWorkerApi, state: WorkerState, snapshot: Snapshot): void {
  const now = Date.now()
  for (const [key, at] of state.notifiedAt) {
    if (now - at > 300_000) state.notifiedAt.delete(key)
  }
  const enabled = state.hasBaseline && state.settings.notificationsEnabled && orca.host.has('notifications.show')
  const current = new Map<string, PreviousItem>()
  const completions: { item: PreviousItem; durationSec: number }[] = []
  function takeCooldown(key: string): boolean {
    const lastAt = state.notifiedAt.get(key)
    if (lastAt !== undefined && now - lastAt < 60_000) return false
    state.notifiedAt.set(key, now)
    return true
  }
  function notify(title: string, body: string): void {
    void orca.host.call('notifications.show', { title, body }).catch(() => {})
  }
  for (const item of snapshot.items) {
    const prev = state.prevItems.get(item.id)
    const entry = {
      state: item.state, stateStartedAt: item.stateStartedAt,
      seenAt: prev?.state === item.state ? prev.seenAt : now,
      name: item.title ?? item.agent ?? 'Agent', workspaceName: item.workspaceName,
      isDelegated: Boolean(item.isDelegated)
    }
    current.set(item.id, entry)
    if (enabled && isWaiting(item.state) && !(prev && isWaiting(prev.state)) && takeCooldown(`wait:${item.id}`)) {
      notify('Snow Miku: Input Needed', notificationLabel(entry))
    }
  }
  for (const [id, prev] of state.prevItems) {
    const item = current.get(id)
    // An incomplete read cannot establish that a job has ended.
    if (!item && snapshot.degraded) {
      current.set(id, prev)
      continue
    }
    const finished = item ? item.state === 'done' : prev.isDelegated
    if (!enabled || prev.state !== 'working' || !finished) continue
    const startMs = prev.stateStartedAt > EPOCH_MS_THRESHOLD && prev.stateStartedAt <= now
      ? prev.stateStartedAt : prev.seenAt
    const durationSec = Math.max(0, Math.floor((now - startMs) / 1000))
    if (durationSec >= state.settings.notifyMinSeconds && takeCooldown(`done:${id}`)) {
      completions.push({ item: prev, durationSec })
    }
  }
  state.prevItems = current
  state.hasBaseline = true
  if (completions.length === 1) {
    const { item, durationSec } = completions[0]
    notify(item.isDelegated ? 'Snow Miku: Worker Finished' : 'Snow Miku: Task Complete',
      `${notificationLabel(item)} · ${formatElapsed(durationSec)}`)
  } else if (completions.length > 1) {
    notify('Snow Miku: Tasks Complete', `${completions.length} jobs finished`)
  }
}

async function focusRosterTarget(orca: OrcaWorkerApi, input: unknown) {
  const target = fields(input)
  const terminalId = trimmed(target.terminalId)
  const workspaceId = trimmed(target.workspaceId)
  if (terminalId && orca.host.has('terminal.focus') && supportsMinor(orca, 7)) {
    try {
      const res = await orca.host.call('terminal.focus', { terminalId })
      if (res?.focused) return { ok: true, target: 'terminal' }
    } catch {}
  }
  if (workspaceId && orca.host.has('workspace.open') && supportsMinor(orca, 3)) {
    try {
      await orca.host.call('workspace.open', { workspaceId })
      return { ok: true, target: 'workspace' }
    } catch {}
  }
  return { ok: false, target: null }
}

function pickWaitingItem(items: Item[]): Item | undefined {
  return items.filter(item => isWaiting(item.state)).sort((a, b) =>
    Number(b.isCurrentWorkspace) - Number(a.isCurrentWorkspace) || compareItems(a, b))[0]
}

async function readStorageJson(orca: OrcaWorkerApi, key: string): Promise<Record<string, JsonValue>> {
  let value: JsonValue
  if (orca.storage?.get) value = await orca.storage.get(key)
  else if (orca.host.has('storage.get')) value = (await orca.host.call('storage.get', { key })).value
  else throw new Error('Stage preferences unavailable')
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

async function writeStorageJson(orca: OrcaWorkerApi, key: string, value: JsonValue): Promise<void> {
  if (orca.storage?.set) await orca.storage.set(key, value)
  else if (orca.host.has('storage.set')) await orca.host.call('storage.set', { key, value })
  else throw new Error('Stage preferences unavailable')
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  const state: WorkerState = {
    disposables: [], disposed: false, epoch: 0, settings: defaultSettings,
    hasBaseline: false, prevItems: new Map(), notifiedAt: new Map()
  }
  active = state
  let last: Awaited<ReturnType<typeof collectRoster>> | undefined
  let pendingReads = 0
  let readSequence = 0
  let cachedSequence = 0
  let hasActiveDelegated = false
  let hasActiveLocalWorkflow = false
  let hasActiveHostWorkflow = false

  function needsActivePoll() {
    return hasActiveDelegated || hasActiveLocalWorkflow || hasActiveHostWorkflow
  }

  function syncStatusBarAndNotifications(snapshot: Snapshot) {
    updateStatusBar(orca, state, snapshot)
    syncNotifications(orca, state, snapshot)
  }

  function cacheRoster(result: Awaited<ReturnType<typeof collectRoster>>, sequence: number) {
    const prevActive = needsActivePoll()
    last = result
    cachedSequence = sequence
    if (!result.delegatedScanFailed) hasActiveDelegated = result.lastDelegatedSignature.length > 0
    hasActiveLocalWorkflow = result.hasActiveLocalWorkflow
    hasActiveHostWorkflow = result.hasActiveHostWorkflow
    if (needsActivePoll() !== prevActive && state.pollTimer) schedulePoll()
    syncStatusBarAndNotifications(result.snapshot)
  }

  async function readSnapshot(signal?: AbortSignal, fromPanel = false) {
    const epoch = state.epoch
    const sequence = ++readSequence
    pendingReads++
    state.poll?.abort()
    try {
      const result = await collectRoster(orca, signal, last?.lastWorkflowMap)
      if (!state.disposed && state.epoch === epoch) await ensureSettings(orca, state)
      checkAbort(signal)
      if (state.disposed || state.epoch !== epoch) return result.snapshot
      if (last && sequence < cachedSequence) return last.snapshot
      const changed = last && (last.lastDelegatedSignature !== result.lastDelegatedSignature ||
        last.lastWorkflowSignature !== result.lastWorkflowSignature ||
        last.lastDisplayWorkflowSignature !== result.lastDisplayWorkflowSignature)
      cacheRoster(result, sequence)
      // A panel read can discover a transition before the poll. Update the other frame too.
      if (fromPanel && changed) orca.panels.post('roster.updated', result.snapshot)
      return result.snapshot
    } finally {
      pendingReads--
    }
  }

  function scheduleRefresh() {
    if (state.disposed) return
    const epoch = ++state.epoch
    clearTimeout(state.timer)
    state.poll?.abort()
    state.refresh?.abort()
    state.timer = setTimeout(async () => {
      state.timer = undefined
      const controller = new AbortController()
      state.refresh = controller
      try {
        const snapshot = await readSnapshot(controller.signal)
        if (!state.disposed && state.epoch === epoch && !controller.signal.aborted) {
          orca.panels.post('roster.updated', snapshot)
        }
      } catch (error) {
        if (!controller.signal.aborted) orca.log(`Roster refresh failed: ${String(error)}`)
      } finally {
        if (state.refresh === controller) state.refresh = undefined
      }
    }, 250)
  }
  function schedulePoll() {
    clearTimeout(state.pollTimer)
    state.pollTimer = setTimeout(poll, needsActivePoll() ? pollIntervalMs : effectiveIdlePollMs())
    state.pollTimer.unref?.()
  }

  async function poll() {
    state.pollTimer = undefined
    try {
      if (state.disposed || state.timer || state.refresh || pendingReads) return
      const epoch = state.epoch
      const controller = new AbortController()
      state.poll = controller
      const baseline = cachedSequence
      const isCurrent = () => !state.disposed && !controller.signal.aborted &&
        state.epoch === epoch && cachedSequence === baseline
      const paths = last?.lastWorkspacePaths ?? []
      const [workers, workflows] = await Promise.all([
        delegatedScanner(paths, controller.signal),
        scanWorkflows(orca, paths, controller.signal)
      ])
      if (!isCurrent()) return
      const current = resolveWorkflows(workflows, last?.lastWorkflowMap, Date.now())
      if (!last || last.delegatedScanFailed || delegatedSignature(workers) !== last.lastDelegatedSignature ||
          workflowMapSignature(current) !== last.lastWorkflowSignature) {
        scheduleRefresh()
        return
      }
      if (!hasActiveHostWorkflow) return
      const prevDisplaySig = last.lastDisplayWorkflowSignature
      const prevDelegatedSig = last.lastDelegatedSignature
      const sequence = ++readSequence
      const result = await collectRoster(orca, controller.signal, last.lastWorkflowMap, { paths, workers, workflows })
      if (!isCurrent()) return
      cacheRoster(result, sequence)
      if (result.lastDisplayWorkflowSignature !== prevDisplaySig || result.lastDelegatedSignature !== prevDelegatedSig) {
        orca.panels.post('roster.updated', result.snapshot)
      }
    } catch {
      // The next poll retries. Keep the last displayed roster on a failed poll.
    } finally {
      state.poll = undefined
      if (!state.disposed) schedulePoll()
    }
  }

  const settingsListener = orca.settings?.onDidChange?.(async () => {
    if (state.disposed) return
    state.settingsRead = undefined
    await ensureSettings(orca, state)
    if (!state.disposed && last) updateStatusBar(orca, state, last.snapshot)
  })
  if (settingsListener) state.disposables.push(settingsListener)
  state.disposables.push(
    orca.panels.handle('roster.snapshot', async (_input, context) => readSnapshot(context?.signal, true)),
    orca.panels.handle('roster.focus', async input => focusRosterTarget(orca, input))
  )
  for (const event of events) state.disposables.push(orca.events.on(event, scheduleRefresh))

  if (orca.commands && typeof orca.commands.register === 'function') {
    async function focusWaiting(signal?: AbortSignal, toggleSidebar = false) {
      const snapshot = last?.snapshot ?? await readSnapshot(signal)
      checkAbort(signal)
      const item = pickWaitingItem(snapshot.items)
      if (item && (await focusRosterTarget(orca, item)).ok) return 'Focused waiting agent'
      checkAbort(signal)
      if (toggleSidebar && orca.host.has('commands.run') && supportsMinor(orca, 3)) {
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
        return 'Toggled right sidebar'
      }
      return item ? 'Unable to focus waiting agent' : 'No waiting agent'
    }
    // Commands share one preference record. Serialize edits so concurrent commands keep both changes.
    let preferenceWrite = Promise.resolve()
    function changePreference(edit: (prefs: Record<string, JsonValue>) => string, signal?: AbortSignal) {
      const write = preferenceWrite.then(async () => {
        await ensureSettings(orca, state)
        checkAbort(signal)
        const prefs = { ...await readStorageJson(orca, prefsKey) }
        checkAbort(signal)
        if (state.disposed) throw new Error('Worker stopped')
        const message = edit(prefs)
        await writeStorageJson(orca, prefsKey, prefs)
        return message
      })
      preferenceWrite = write.then(() => {}, () => {})
      return write
    }
    state.disposables.push(
      orca.commands.register('snow-miku.focusWaiting', (_args, context) => focusWaiting(context?.signal)),
      orca.commands.register('snow-miku.statusBarAction', (_args, context) => focusWaiting(context?.signal, true)),
      orca.commands.register('snow-miku.toggleSnow', (_args, context) => changePreference(prefs => {
        prefs.snowEnabled = prefs.snowEnabled === false
        return prefs.snowEnabled ? 'Snow On' : 'Snow Off'
      }, context?.signal)),
      orca.commands.register('snow-miku.cycleScene', (_args, context) => changePreference(prefs => {
        const modes = ['auto', 'night', 'day']
        const index = typeof prefs.backdropMode === 'string' ? modes.indexOf(prefs.backdropMode) : -1
        prefs.backdropMode = modes[(Math.max(0, index) + 1) % modes.length]
        return 'Scene: ' + prefs.backdropMode
      }, context?.signal))
    )
  }
  schedulePoll()
}

export function deactivate(): void {
  if (!active) return
  const state = active
  active = undefined
  state.disposed = true
  clearTimeout(state.timer)
  clearTimeout(state.pollTimer)
  state.poll?.abort()
  state.refresh?.abort()
  for (const disposable of state.disposables) {
    try {
      disposable.dispose()
    } catch {}
  }
}
