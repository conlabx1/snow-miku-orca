import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { HostCallOptions, HostResult } from 'orca/host'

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
type Item = NonNullable<ReturnType<typeof normalizeAgent>>
type WorkerState = {
  disposables: Disposable[]
  timer?: ReturnType<typeof setTimeout>
  refresh?: AbortController
  disposed: boolean
  epoch: number
}

let active: WorkerState | undefined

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
  const workspaces: Workspace[] = list?.workspaces ?? []
  const contextId = trimmed(context?.workspaceId)
  const name = trimmed(context?.displayName)
  const branch = trimmed(context?.branch)
  let current = contextId ? workspaces.find(ws => ws.id === contextId) : undefined
  if (!current && name) {
    current = workspaces.find(ws =>
      (trimmed(ws.name) === name || trimmed(ws.displayName) === name) && trimmed(ws.branch) === branch)
  }

  const candidates: Target[] = []
  for (const ws of workspaces) {
    if (ws === current || !ws.status || statusRank(ws) < 4 || ws.status.terminalCount > 0) {
      candidates.push({ ...ws, isCurrentWorkspace: ws === current })
    }
  }
  if (context && !current) {
    candidates.push({ id: contextId ?? undefined, displayName: name ?? undefined, branch, isCurrentWorkspace: true })
  }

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
    currentWorkspace,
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

export async function buildRosterSnapshot(orca: OrcaWorkerApi, signal?: AbortSignal) {
  checkAbort(signal)
  const options = signal ? { signal } : undefined
  const [context, list] = await Promise.all([
    readContext(orca, options).catch(() => null),
    listWorkspaces(orca, options).catch(() => null)
  ])
  checkAbort(signal)
  const { currentWorkspace, targets, truncated } = selectTargets(context, list)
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
  if (orca.host.has('agents.list')) {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, collect))
  }
  checkAbort(signal)
  const items = [...byId.values()].sort(compareItems)
  const counts = { allTotal: items.length, allActive: 0, hereTotal: 0, hereActive: 0 }
  for (const item of items) {
    const isActive = item.state !== 'done'
    if (isActive) counts.allActive++
    if (item.isCurrentWorkspace) {
      counts.hereTotal++
      if (isActive) counts.hereActive++
    }
  }
  const degraded = targets.length > 0 && failedTargets === targets.length
  return { updatedAt: Date.now(), currentWorkspace, items, counts, truncated, degraded }
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  const state: WorkerState = { disposables: [], disposed: false, epoch: 0 }
  active = state
  function scheduleRefresh() {
    if (state.disposed) return
    const epoch = ++state.epoch
    clearTimeout(state.timer)
    state.refresh?.abort()
    state.timer = setTimeout(async () => {
      state.timer = undefined
      const controller = new AbortController()
      state.refresh = controller
      try {
        const snapshot = await buildRosterSnapshot(orca, controller.signal)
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
    buildRosterSnapshot(orca, context?.signal)))
  for (const event of events) state.disposables.push(orca.events.on(event, scheduleRefresh))
}

export function deactivate(): void {
  if (!active) return
  const state = active
  active = undefined
  state.disposed = true
  clearTimeout(state.timer)
  state.refresh?.abort()
  for (const disposable of state.disposables) {
    try {
      disposable.dispose()
    } catch {}
  }
}
