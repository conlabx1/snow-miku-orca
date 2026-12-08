import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { HostCallOptions, HostResult } from 'orca/host'
import { formatElapsed, scanLocalDelegatedWorkers, type DelegatedScanner, type DelegatedWorker } from './delegated.ts'

const MAX_WORKSPACES = 16
const CONCURRENCY = 4
const events = ['workspace.created', 'workspace.removed', 'workspace.changed', 'agent.status.changed'] as const
const workspacePriority = { working: 0, permission: 1, active: 2, done: 3, inactive: 4 }
const statePriority = { working: 0, waiting: 1, blocked: 1, done: 2 }

type WorkspaceList = HostResult<'workspace.list'>
type Workspace = Partial<WorkspaceList['workspaces'][number]> & {
  displayName?: string
  parentWorkspaceId?: string
  isChildWorktree?: boolean
}
type Target = Workspace & { isCurrentWorkspace: boolean }
type RawAgent = HostResult<'agents.list'>['agents'][number] & {
  isWorker?: boolean
  dispatched?: boolean
  parentSessionId?: string
}
type State = keyof typeof statePriority
type Item = NonNullable<ReturnType<typeof normalizeAgent>> & {
  isDelegated?: boolean
  workerMode?: DelegatedWorker['mode']
}
type WorkerState = {
  disposables: Disposable[]
  timer?: ReturnType<typeof setTimeout>
  interval?: ReturnType<typeof setInterval>
  poll?: AbortController
  refresh?: AbortController
  disposed: boolean
  epoch: number
}

let active: WorkerState | undefined
let delegatedScanner: DelegatedScanner = scanLocalDelegatedWorkers
let pollIntervalMs = 3000

export function setDelegatedScanner(scanner?: DelegatedScanner | null): void {
  delegatedScanner = scanner ?? scanLocalDelegatedWorkers
}

export function setPollIntervalMs(ms?: number | null): void {
  pollIntervalMs = ms != null && Number.isFinite(ms) && ms > 0 ? ms : 3000
}

function trimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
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

function normalizeState(value: unknown): State | null {
  switch (trimmed(value)?.toLowerCase()) {
    case 'working':
    case 'running':
    case 'busy':
    case 'thinking': return 'working'
    case 'blocked': return 'blocked'
    case 'waiting':
    case 'needs-input':
    case 'permission':
    case 'awaiting-input': return 'waiting'
    case 'done':
    case 'complete':
    case 'completed':
    case 'finished': return 'done'
    default: return null
  }
}

function normalizeAgent(raw: RawAgent, index: number, ws: Target) {
  const state = normalizeState(raw?.state)
  if (!state) return null
  const terminalId = trimmed(raw.terminalId)
  const sessionId = trimmed(raw.sessionId)
  const agent = trimmed(raw.agent)
  const title = trimmed(raw.title)
  const taskTitle = trimmed(raw.task?.title)
  const workspaceId = trimmed(ws.id)
  const rowId = terminalId ?? sessionId ?? `row:${index}:${agent ?? title ?? 'agent'}`
  const isWorker = Boolean(taskTitle || raw.isWorker || raw.dispatched || raw.parentSessionId ||
    ws.parentWorkspaceId || ws.isChildWorktree) || /\bworker\b/i.test(title ?? '') ||
    (ws.kind === 'worktree' && /(^|[/_-])worker([/_-]|$)/i.test(`${ws.name ?? ''} ${ws.branch ?? ''}`))
  return {
    id: `${workspaceId ?? 'current'}:${rowId}`, agent, title, state,
    stateStartedAt: Number.isFinite(raw.stateStartedAt) ? raw.stateStartedAt : 0,
    terminalId, sessionId, taskTitle, isWorker, workspaceId,
    workspaceName: trimmed(ws.displayName) ?? trimmed(ws.name),
    project: trimmed(ws.project), branch: trimmed(ws.branch), isCurrentWorkspace: ws.isCurrentWorkspace
  }
}

function compareItems(a: Item, b: Item): number {
  return statePriority[a.state] - statePriority[b.state] ||
    Number(b.isCurrentWorkspace) - Number(a.isCurrentWorkspace) ||
    Number(b.isWorker) - Number(a.isWorker) ||
    b.stateStartedAt - a.stateStartedAt ||
    compareText(a.title ?? a.agent ?? a.id, b.title ?? b.agent ?? b.id) ||
    compareText(a.id, b.id)
}

async function scanDelegated(paths: string[], signal?: AbortSignal) {
  try {
    return await delegatedScanner(paths, signal)
  } catch (error) {
    checkAbort(signal)
    if (error && typeof error === 'object' &&
      (('name' in error && error.name === 'AbortError') ||
        ('code' in error && (error.code === 'cancelled' || error.code === 'ABORT_ERR')))) throw error
    return []
  }
}

function delegatedSignature(workers: DelegatedWorker[]): string {
  return workers.map(w => `${w.id}:${w.engine}:${w.mode ?? ''}:${w.folderName ?? ''}:${Math.floor(w.elapsedSec / 60)}`).join('|')
}

async function collectRoster(orca: OrcaWorkerApi, signal?: AbortSignal) {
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
      rows.forEach((raw, index) => {
        const item = normalizeAgent(raw, index, target)
        if (item && !byId.has(item.id)) byId.set(item.id, item)
      })
    }
  }
  const reads = orca.host.has('agents.list') ? Math.min(CONCURRENCY, targets.length) : 0
  const [workers] = await Promise.all([
    scanDelegated(lastWorkspacePaths, signal),
    Promise.all(Array.from({ length: reads }, collect))
  ])
  checkAbort(signal)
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
  const degraded = targets.length > 0 && failedTargets === targets.length
  const snapshot = { updatedAt: Date.now(), currentWorkspace, items, counts, truncated, degraded }
  return { snapshot, lastWorkspacePaths, lastDelegatedSignature: delegatedSignature(workers) }
}

export async function buildRosterSnapshot(orca: OrcaWorkerApi, signal?: AbortSignal) {
  return (await collectRoster(orca, signal)).snapshot
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  const state: WorkerState = { disposables: [], disposed: false, epoch: 0 }
  active = state
  let last: Awaited<ReturnType<typeof collectRoster>> | undefined
  let pendingReads = 0
  let readSequence = 0
  let cachedSequence = 0

  async function readSnapshot(signal?: AbortSignal, fromPanel = false) {
    const epoch = state.epoch
    const sequence = ++readSequence
    pendingReads++
    state.poll?.abort()
    try {
      const result = await collectRoster(orca, signal)
      if (state.disposed || state.epoch !== epoch) return result.snapshot
      if (last && sequence < cachedSequence) return last.snapshot
      const changed = last && last.lastDelegatedSignature !== result.lastDelegatedSignature
      last = result
      cachedSequence = sequence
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
  state.disposables.push(orca.panels.handle('roster.snapshot', async (_input, context) =>
    readSnapshot(context?.signal, true)))
  for (const event of events) state.disposables.push(orca.events.on(event, scheduleRefresh))
  state.interval = setInterval(async () => {
    if (state.disposed || state.timer || state.refresh || state.poll || pendingReads) return
    const epoch = state.epoch
    const controller = new AbortController()
    state.poll = controller
    try {
      const workers = await delegatedScanner(last?.lastWorkspacePaths ?? [], controller.signal)
      if (!state.disposed && !controller.signal.aborted && state.epoch === epoch &&
        delegatedSignature(workers) !== (last?.lastDelegatedSignature ?? '')) scheduleRefresh()
    } catch {
      // The next poll retries. Keep the last displayed roster on a failed poll.
    } finally {
      state.poll = undefined
    }
  }, pollIntervalMs)
  state.interval.unref?.()
}

export function deactivate(): void {
  if (!active) return
  const state = active
  active = undefined
  state.disposed = true
  clearTimeout(state.timer)
  clearInterval(state.interval)
  state.poll?.abort()
  state.refresh?.abort()
  for (const disposable of state.disposables) {
    try {
      disposable.dispose()
    } catch {}
  }
}
