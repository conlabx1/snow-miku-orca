import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { HostCallOptions, HostParams, HostResult, JsonValue } from 'orca/host'
import { formatElapsed, sanitizeModel, scanLocalDelegatedWorkers, type DelegatedScanner, type DelegatedWorker } from './delegated.ts'

const MAX_WORKSPACES = 16
const CONCURRENCY = 4
const events = ['workspace.created', 'workspace.removed', 'workspace.changed', 'agent.status.changed'] as const
const workspacePriority = { working: 0, permission: 1, active: 2, done: 3, inactive: 4 }
const statePriority = { working: 0, waiting: 1, blocked: 1, done: 2 }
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
type RawAgent = HostResult<'agents.list'>['agents'][number] & {
  model?: string | null
  modelId?: string | null
  modelName?: string | null
  isWorker?: boolean
  dispatched?: boolean
  parentSessionId?: string
}
type State = keyof typeof statePriority
type Item = NonNullable<ReturnType<typeof normalizeAgent>> & {
  model?: string | null
  isDelegated?: boolean
  workerMode?: DelegatedWorker['mode']
  pid?: number
  workerModel?: DelegatedWorker['model']
  workerSource?: DelegatedWorker['source']
  shortPath?: DelegatedWorker['shortPath']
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

let active: WorkerState | undefined
let delegatedScanner: DelegatedScanner = scanLocalDelegatedWorkers
let pollIntervalMs = 3000
let idlePollIntervalMs: number | null = null

export function setDelegatedScanner(scanner?: DelegatedScanner | null): void {
  delegatedScanner = scanner ?? scanLocalDelegatedWorkers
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

function trimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeModel(raw: unknown): string | null {
  return typeof raw === 'string' ? sanitizeModel(raw) : null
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
  const model = normalizeModel(raw.model) ?? normalizeModel(raw.modelId) ?? normalizeModel(raw.modelName)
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
    return null
  }
}

function delegatedSignature(workers: DelegatedWorker[]): string {
  return workers.map(w => `${w.id}:${w.engine}:${w.mode ?? ''}:${w.model ?? ''}:${w.folderName ?? ''}`).join('|')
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
  const [scannedWorkers] = await Promise.all([
    scanDelegated(lastWorkspacePaths, signal),
    Promise.all(Array.from({ length: reads }, collect))
  ])
  checkAbort(signal)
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
  const snapshot = { updatedAt: Date.now(), currentWorkspace, items, counts, truncated, degraded }
  return { snapshot, lastWorkspacePaths, lastDelegatedSignature: delegatedSignature(workers),
    delegatedScanFailed: scannedWorkers === null }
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

function updateStatusBar(orca: OrcaWorkerApi, state: WorkerState, snapshot: Snapshot): void {
  if (!orca.host.has('statusBar.update') || !supportsMinor(orca, 2)) return
  const payload: HostParams<'statusBar.update'> = { id: 'snow-miku-status', visible: state.settings.statusBarEnabled }
  if (payload.visible) {
    const waiting = snapshot.items.filter(item => isWaiting(item.state)).length
    const working = snapshot.items.filter(item => item.state === 'working').length
    const { allWorkers: workers, allDelegated: delegated } = snapshot.counts
    payload.icon = 'star'
    if (waiting) {
      payload.tone = 'warning'
      payload.text = workers ? `${waiting} Wait · ${workers}W` : `${waiting} Waiting`
    } else if (working) {
      payload.tone = 'accent'
      payload.text = workers ? `${workers}W · ${working} Active` : `${working} Active`
    } else {
      payload.tone = 'neutral'
      payload.text = 'Idle'
    }
    payload.tooltip = `Snow Miku: ${waiting} waiting, ${working} working`
    if (workers) {
      const detail = delegated ? `, ${delegated} delegated` : ''
      payload.tooltip += ` (${workers} worker${workers === 1 ? '' : 's'}${detail})`
    }
  }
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
    const startMs = prev.stateStartedAt > 1_000_000_000_000 && prev.stateStartedAt <= now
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

  function syncStatusBarAndNotifications(snapshot: Snapshot) {
    updateStatusBar(orca, state, snapshot)
    syncNotifications(orca, state, snapshot)
  }

  async function readSnapshot(signal?: AbortSignal, fromPanel = false) {
    const epoch = state.epoch
    const sequence = ++readSequence
    pendingReads++
    state.poll?.abort()
    try {
      const result = await collectRoster(orca, signal)
      if (!state.disposed && state.epoch === epoch) await ensureSettings(orca, state)
      checkAbort(signal)
      if (state.disposed || state.epoch !== epoch) return result.snapshot
      if (last && sequence < cachedSequence) return last.snapshot
      const changed = last && last.lastDelegatedSignature !== result.lastDelegatedSignature
      last = result
      cachedSequence = sequence
      const running = result.lastDelegatedSignature.length > 0
      if (!result.delegatedScanFailed && running !== hasActiveDelegated) {
        hasActiveDelegated = running
        if (state.pollTimer) schedulePoll()
      }
      syncStatusBarAndNotifications(result.snapshot)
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
    state.pollTimer = setTimeout(poll, hasActiveDelegated ? pollIntervalMs : effectiveIdlePollMs())
    state.pollTimer.unref?.()
  }

  async function poll() {
    state.pollTimer = undefined
    try {
      if (state.disposed || state.timer || state.refresh || pendingReads) return
      const epoch = state.epoch
      const controller = new AbortController()
      state.poll = controller
      const workers = await delegatedScanner(last?.lastWorkspacePaths ?? [], controller.signal)
      if (state.disposed || controller.signal.aborted || state.epoch !== epoch) return
      const signature = delegatedSignature(workers)
      hasActiveDelegated = signature.length > 0
      if (!last || last.delegatedScanFailed || signature !== last.lastDelegatedSignature) scheduleRefresh()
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
