import { mock } from 'node:test'
import { assert, hostError, mockHost, mountWorker, test as registerTest } from 'orca/testing'
import * as main from './index'
import type { DelegatedWorker } from './delegated.ts'
import type { WorkflowSummary } from './workflows.ts'

type Snapshot = Awaited<ReturnType<typeof main.buildRosterSnapshot>>
type Worker = Awaited<ReturnType<typeof mountWorker>>
type Api = Parameters<typeof main.buildRosterSnapshot>[0]
const context = { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] }
const demoWorkspace = '/Users/demo/Workspace'
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function test(name: string, run: () => Promise<void>) {
  return registerTest(name, async () => {
    main.setDelegatedScanner(() => [])
    main.setWorkflowScanner(() => new Map())
    try {
      await run()
    } finally {
      main.setDelegatedScanner(null)
      main.setWorkflowScanner(null)
      main.setPollIntervalMs(null)
    }
  })
}

function delegated(pid: number, workdir: string | null): DelegatedWorker {
  return { id: 'delegated:' + pid, pid, workdir, folderName: workdir?.split('/').pop() ?? null,
    model: 'claude-mythos', shortPath: workdir ? workdir.split('/').filter(Boolean).slice(-2).join('/') : null,
    engine: 'mythos', mode: 'readonly', source: 'wrapper', elapsedSec: 149, startedAt: 123 }
}

async function waitUntil(condition: () => boolean) {
  const end = Date.now() + 3000
  while (!condition() && Date.now() < end) await delay(10)
  assert.ok(condition(), 'expected worker update was not observed')
}

function workspace(id: string, state = 'working', terminalCount = 1, lastActivityAt = 0) {
  return {
    id, name: id, kind: 'worktree', path: demoWorkspace + '/' + id, project: 'Snow',
    branch: 'main', hostId: 'local', status: { state, terminalCount, lastActivityAt, unread: false }
  }
}

function agent(terminalId: string, state = 'working', stateStartedAt = 1) {
  return { terminalId, title: terminalId, agent: 'codex', state, stateStartedAt }
}

async function snapshot(worker: Worker) {
  return await worker.request('roster.snapshot') as Snapshot
}

test('snapshot identifies the current workspace, dispatched tasks and agents in child worktrees', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': { displayName: ' Here ', branch: ' main ', terminals: [] },
    'workspace.list': {
      workspaces: [
        { ...workspace('child'), branch: 'feature/worker/docs' },
        { ...workspace('here', 'inactive', 0), name: 'Here' }
      ],
      truncated: false
    },
    'agents.list': ({ workspaceId }: { workspaceId: string }) => ({ agents: workspaceId === 'here' ? [
      agent('finished', 'done', 99),
      agent('shared', 'working', 90),
      { ...agent('job'), task: { title: ' Review icons ' } },
      agent('job'),
      { ...agent('pending', 'waiting', 12), terminalId: null, sessionId: 'S1' }
    ] : [agent('shared', 'working', 98), agent('approval', 'blocked', 23)] })
  } })
  const worker = await mountWorker(main, { host })
  try {
    const result = await snapshot(worker)
    assert.ok(result.updatedAt > 0 && result.updatedAt <= Date.now())
    assert.equal(result.truncated, false)
    assert.deepEqual(result.currentWorkspace, { workspaceId: 'here', displayName: 'Here', branch: 'main' })
    assert.deepEqual(result.items.map(item => item.id), [
      'here:job', 'here:shared', 'child:shared', 'here:S1', 'child:approval', 'here:finished'
    ])
    assert.deepEqual(result.items[0], {
      id: 'here:job', terminalId: 'job', sessionId: null, state: 'working', stateStartedAt: 1,
      agent: 'codex', title: 'job', taskTitle: 'Review icons', isWorker: true,
      workspaceId: 'here', workspaceName: 'Here', branch: 'main', project: 'Snow', isCurrentWorkspace: true
    })
    assert.equal(result.items[1].isWorker, false)
    assert.equal(result.items[2].isWorker, true)
    assert.equal(result.items[2].isCurrentWorkspace, false)
    assert.equal(result.items[2].taskTitle, null)
    assert.deepEqual(result.counts, { allTotal: 6, allActive: 5, hereTotal: 4, hereActive: 3,
      allWorkers: 3, hereWorkers: 1, allDelegated: 0, hereDelegated: 0 })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('normalizes optional host model fields in roster items and omits unsafe paths', async () => {
  const longModel = 'x'.repeat(80)
  const agents = [
    { ...agent('primary'), model: '  model   v2\nfast  ', modelId: 'other', modelName: 'fallback' },
    { ...agent('identifier'), model: '../local/file', modelId: 'group/model:tag[1m]', modelName: 'fallback' },
    { ...agent('name'), model: null, modelId: ' ', modelName: longModel },
    agent('missing'),
    { ...agent('absolute'), model: '/private/models/local.bin' },
    { ...agent('windows'), modelId: 'D:\\models\\local.bin' },
    { ...agent('longPath'), modelName: longModel + '/models/local.bin' }
  ]
  const worker = await mountWorker({ ...main, default: (orca: Api) => {
    // The current host schema drops future fields, so supply its extended agents.list response here.
    const call: Api['host']['call'] = async (method, ...args) => {
      const result = await orca.host.call(method, ...args)
      return method === 'agents.list' ? { ...result, agents } : result
    }
    main.default({ ...orca, host: { ...orca.host, call } })
  } }, { host: rosterHost() })
  try {
    const { items } = await snapshot(worker)
    assert.equal(items.length, agents.length)
    const models = Object.fromEntries(items.filter(item => Object.hasOwn(item, 'model'))
      .map(item => [item.terminalId, item.model]))
    assert.deepEqual(models, { primary: 'model v2 fast', identifier: 'group/model:tag[1m]', name: 'x'.repeat(64) })
  } finally {
    await worker.deactivate()
  }
})

test('queries the top 16 candidates with four concurrent reads and retains partial results', async () => {
  const working = Array.from({ length: 12 }, (_, i) => workspace('job' + String(i).padStart(2, '0')))
  const workspaces = [
    workspace('idle', 'inactive', 0), workspace('inactive-terminal', 'inactive', 80),
    workspace('older', 'done', 5, 2), workspace('few', 'done', 4, 30),
    workspace('z', 'done', 5, 3), workspace('a', 'done', 5, 3),
    workspace('active', 'active', 0), workspace('permission', 'permission', 0), ...working.reverse()
  ]
  let running = 0
  let peak = 0
  const host = mockHost({ results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces, truncated: false },
    'agents.list': async ({ workspaceId }: { workspaceId: string }) => {
      peak = Math.max(peak, ++running)
      try {
        await delay(5)
        if (workspaceId === 'job02') throw hostError('action_failed')
        return { agents: [agent(workspaceId)] }
      } finally {
        running--
      }
    }
  } })
  const worker = await mountWorker(main, { host })
  try {
    const result = await snapshot(worker)
    const expected = ['here', ...working.map(ws => ws.id).sort(), 'permission', 'active', 'a']
    assert.deepEqual(host.callsOf('agents.list'), expected.map(workspaceId => ({ workspaceId })))
    assert.equal(peak, 4)
    assert.equal(result.truncated, true)
    assert.equal(result.degraded, false)
    assert.deepEqual(result.items.map(row => row.workspaceId).sort(), expected.filter(id => id !== 'job02').sort())
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('retries unsupported parameters and uses the unscoped agent list only for the current workspace', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': context,
    'workspace.list': (params?: { includeStatus?: boolean }) => {
      if (params?.includeStatus) throw hostError('invalid_params')
      const { status, ...remote } = workspace('remote')
      return { workspaces: [remote, { ...remote, id: 'other' }], truncated: false, statusTruncated: true }
    },
    'agents.list': ({ workspaceId }: { workspaceId?: string }) => {
      if (workspaceId && workspaceId !== 'remote') throw hostError('invalid_params')
      return { agents: [agent(workspaceId ?? 'local')] }
    }
  } })
  const worker = await mountWorker(main, { host })
  try {
    const result = await snapshot(worker)
    assert.deepEqual(result.items.map(item => item.id), ['here:local', 'remote:remote'])
    assert.equal(host.callsOf('workspace.list').length, 2)
    assert.deepEqual(host.callsOf('workspace.list')[0], { includeStatus: true })
    assert.equal(host.callsOf('agents.list').filter(params => !Object.keys(params as object).length).length, 1)
    assert.equal(result.truncated, true)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('older hosts retain the focused roster when workspace discovery fails', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': { displayName: 'Here', branch: 'main', terminals: [] },
    'workspace.list': () => { throw hostError('action_failed') },
    'agents.list': { agents: [agent('local')] }
  } })
  const worker = await mountWorker({
    ...main,
    default: (orca: Api) => main.default({ ...orca, api: { major: 1, minor: 6 } })
  }, { host })
  try {
    const result = await snapshot(worker)
    assert.deepEqual(result.currentWorkspace, { workspaceId: null, displayName: 'Here', branch: 'main' })
    assert.deepEqual(result.items.map(item => item.id), ['current:local'])
    assert.deepEqual(host.callsOf('agents.list'), [{}])
    assert.equal(host.callsOf('workspace.list').length, 1)
    assert.ok(!(host.callsOf('workspace.list')[0] as { includeStatus?: boolean })?.includeStatus)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('all four events refresh the roster and a rapid burst posts only the latest snapshot', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': context, 'workspace.list': { workspaces: [], truncated: false },
    'agents.list': { agents: [agent('first')] }
  } })
  const worker = await mountWorker(main, { host })
  const event = { workspaceId: 'here', path: demoWorkspace + '/here', kind: 'worktree' as const, branch: 'main' }
  const emit = [
    () => worker.emit('workspace.created', event),
    () => worker.emit('workspace.removed', event),
    () => worker.emit('workspace.changed', { context }),
    () => worker.emit('agent.status.changed', { workspaceId: 'here', state: 'working', paneKey: 'p', receivedAt: 1 })
  ]
  try {
    for (const [index, fire] of emit.entries()) {
      await fire()
      await delay(300)
      assert.equal(worker.posts.length, index + 1)
    }
    for (const fire of emit) await fire()
    host.respond('agents.list', { agents: [agent('latest')] })
    assert.equal(worker.posts.length, 4)
    await delay(300)
    assert.equal(worker.posts.length, 5)
    assert.equal(host.callsOf('agents.list').length, 5)
    assert.ok(worker.posts.every(post => post.event === 'roster.updated'))
    assert.deepEqual((worker.posts[4].payload as Snapshot).items.map(row => row.id), ['here:latest'])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('reactivation and deactivation release handlers and cancel pending refreshes', async () => {
  const first = await mountWorker(main)
  try {
    await first.emit('workspace.changed', { context })
    const firstCalls = [...first.host.calls]
    const second = await mountWorker(main)
    try {
      await assert.rejects(first.request('roster.snapshot'), /no panel handler/)
      await first.emit('workspace.changed', { context })
      await second.emit('workspace.changed', { context })
      const secondCalls = [...second.host.calls]
      main.deactivate()
      await assert.rejects(second.request('roster.snapshot'), /no panel handler/)
      await second.emit('workspace.changed', { context })
      await delay(300)
      assert.deepEqual(first.host.calls, firstCalls)
      assert.deepEqual(second.host.calls, secondCalls)
      for (const worker of [first, second]) {
        assert.deepEqual(worker.posts, [])
        assert.deepEqual(worker.refusals, [])
      }
    } finally {
      await second.deactivate()
    }
  } finally {
    await first.deactivate()
  }
})

test('a newer event discards an in-flight refresh even when the host finishes its old read', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const host = mockHost({ results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [], truncated: false },
    'agents.list': async () => { await pending; return { agents: [agent('stale')] } }
  } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.emit('workspace.changed', { context })
    await delay(300)
    assert.equal(host.callsOf('agents.list').length, 1)
    host.respond('agents.list', { agents: [agent('new')] })
    const changed = worker.emit('workspace.changed', { context })
    release()
    await changed
    assert.equal(worker.posts.length, 0)
    await delay(300)
    assert.equal(worker.posts.length, 1)
    assert.deepEqual((worker.posts[0].payload as Snapshot).items.map(row => row.id), ['here:new'])
    assert.deepEqual(worker.refusals, [])
  } finally {
    release()
    await worker.deactivate()
  }
})

test('a cancelled panel read stops before retrying unsupported parameters', async () => {
  const controller = new AbortController()
  let api!: Api
  const host = mockHost({ results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [], truncated: false },
    'agents.list': () => {
      controller.abort()
      throw hostError('invalid_params')
    }
  } })
  const worker = await mountWorker({ default: (orca: Api) => { api = orca } }, { host })
  try {
    await assert.rejects(main.buildRosterSnapshot(api, controller.signal), /cancelled/)
    assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: 'here' }])
    assert.deepEqual(worker.posts, [])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('delegated rows match the deepest workspace across Unicode forms and count only active workers', async () => {
  const parent = demoWorkspace + '/음악 작업실'
  const here = parent + '/music'
  const host = mockHost({ results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [
      { ...workspace('remote', 'inactive', 0), path: parent },
      { ...workspace('here'), name: ' Studio ', path: here.normalize('NFD') }
    ], truncated: false },
    'agents.list': { agents: [
      { ...agent('native'), task: { title: 'Native task' } },
      { ...agent('finished', 'done'), task: { title: 'Finished task' } }
    ] }
  } })
  let scannedPaths: string[] = []
  main.setDelegatedScanner(paths => {
    scannedPaths = paths
    return [
      delegated(10, here + '/stage'), delegated(11, parent + '/mix'),
      delegated(12, parent + '-other'), { ...delegated(13, null), mode: null }
    ]
  })
  const worker = await mountWorker(main, { host })
  try {
    const result = await snapshot(worker)
    assert.deepEqual(scannedPaths.map(path => path.normalize('NFC')).sort(), [parent, here].sort())
    const byId = new Map(result.items.map(item => [item.id, item]))
    assert.deepEqual(byId.get('delegated:10'), {
      id: 'delegated:10', agent: 'mythos', title: 'mythos', state: 'working', stateStartedAt: 123,
      terminalId: null, sessionId: null, isWorker: true, isDelegated: true, workerMode: 'readonly',
      pid: 10, workerModel: 'claude-mythos', workerSource: 'wrapper', shortPath: 'music/stage',
      taskTitle: 'readonly · 2m', workspaceId: 'here', workspaceName: 'Studio', project: 'Snow',
      branch: 'main', isCurrentWorkspace: true
    })
    assert.equal(byId.get('delegated:11')?.workspaceId, 'remote')
    assert.equal(byId.get('delegated:12')?.workspaceId, null)
    assert.equal(byId.get('delegated:12')?.workspaceName, '음악 작업실-other')
    assert.equal(byId.get('delegated:13')?.isCurrentWorkspace, true)
    assert.equal(byId.get('delegated:13')?.taskTitle, '2m')
    assert.deepEqual(result.counts, { allTotal: 6, allActive: 5, hereTotal: 4, hereActive: 3,
      allWorkers: 5, hereWorkers: 3, allDelegated: 4, hereDelegated: 2 })
  } finally {
    await worker.deactivate()
  }
})

test('scanner failures preserve Orca agents and scanner cancellation propagates', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': context, 'workspace.list': { workspaces: [], truncated: false },
    'agents.list': { agents: [agent('native')] }
  } })
  const worker = await mountWorker(main, { host })
  try {
    main.setDelegatedScanner(() => { throw new Error('local process list unavailable') })
    assert.deepEqual((await snapshot(worker)).items.map(item => item.id), ['here:native'])
    main.setDelegatedScanner(async () => { throw hostError('cancelled') })
    await assert.rejects(snapshot(worker))
  } finally {
    await worker.deactivate()
  }
})

test('a transient scanner failure keeps the worker history until a confirmed exit', async () => {
  const host = rosterHost({ settings: { notifyMinSeconds: 0 } })
  const rows = [delegated(81, demoWorkspace + '/here')]
  main.setDelegatedScanner(() => rows)
  const worker = await mountWorker(main, { host })
  try {
    await snapshot(worker)
    main.setDelegatedScanner(() => { throw new Error('scan unavailable') })
    assert.equal((await snapshot(worker)).degraded, true)
    main.setDelegatedScanner(() => rows)
    await snapshot(worker)
    assert.deepEqual(host.callsOf('notifications.show'), [])
    main.setDelegatedScanner(() => [])
    await snapshot(worker)
    const notices = host.callsOf('notifications.show') as { title: string }[]
    assert.deepEqual(notices.map(notice => notice.title), ['Snow Miku: Worker Finished'])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

function rosterHost(options: Parameters<typeof mockHost>[0] = {}) {
  return mockHost({ ...options, results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [{ ...workspace('here'), name: 'Here' }], truncated: false },
    'agents.list': { agents: [] },
    ...options.results
  } })
}

test('the first idle poll shows an already waiting agent without a startup notification', async () => {
  const host = rosterHost({ results: { 'agents.list': { agents: [agent('Review', 'waiting')] } } })
  const idleMs = 1000
  main.setIdlePollIntervalMs(idleMs)
  mock.timers.enable({ apis: ['setTimeout'] })
  let worker: Worker | undefined
  try {
    // The mock event bridge normally delivers workspace.changed on subscription.
    worker = await mountWorker({ ...main, default: (orca: Api) => main.default({
      ...orca, events: { ...orca.events, on: () => ({ dispose() {} }) }
    }) }, { host })
    mock.timers.tick(idleMs - 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(host.callsOf('agents.list'), [])
    assert.deepEqual(host.callsOf('statusBar.update'), [])

    mock.timers.tick(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    mock.timers.tick(250)
    await new Promise<void>(resolve => setImmediate(resolve))
    const updates = host.callsOf('statusBar.update') as { id: string; text: string; tone: string }[]
    assert.deepEqual(updates.map(({ id, text, tone }) => [id, text, tone]), [
      ['snow-miku-status', '1 Waiting', 'warning']
    ])
    assert.deepEqual(host.callsOf('notifications.show'), [])
  } finally {
    await worker?.deactivate()
    mock.timers.reset()
    main.setIdlePollIntervalMs(null)
  }
})

test('polls on active and idle schedules without refreshing the roster for elapsed minutes', async () => {
  const host = rosterHost()
  let rows: DelegatedWorker[] = []
  let scans = 0
  let lastPaths: string[] = []
  main.setDelegatedScanner(paths => {
    scans++
    lastPaths = paths
    return rows
  })
  main.setPollIntervalMs(15)
  main.setIdlePollIntervalMs(150)
  mock.timers.enable({ apis: ['setTimeout'] })
  const advance = async (steps: number) => {
    for (let i = 0; i < steps; i++) {
      mock.timers.tick(15)
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
  let worker: Worker | undefined
  let release: (() => void) | undefined
  try {
    worker = await mountWorker(main, { host })
    await snapshot(worker)
    // Orca delivers the current context when workspace.changed is registered.
    await advance(20)
    const baselinePosts = worker.posts.length
    const baselineAgentReads = host.callsOf('agents.list').length
    const baselineWorkspaceReads = host.callsOf('workspace.list').length
    const idleScans = scans
    await advance(20)
    assert.equal(scans - idleScans, 2)
    rows = [delegated(41, demoWorkspace + '/here')]
    await advance(40)
    assert.equal(worker.posts.length, baselinePosts + 1)
    const first = (worker.posts[baselinePosts].payload as Snapshot).items[0]
    assert.equal(first.taskTitle, 'readonly · 2m')
    assert.equal(first.stateStartedAt, 123)
    assert.equal(first.workspaceId, 'here')
    const activeScans = scans
    rows = [{ ...rows[0], elapsedSec: 180 }]
    await advance(20)
    assert.equal(scans - activeScans, 20)
    assert.equal(worker.posts.length, baselinePosts + 1)
    assert.deepEqual(lastPaths, [demoWorkspace + '/here'])
    assert.equal(host.callsOf('agents.list').length, baselineAgentReads + 1)
    assert.equal(host.callsOf('workspace.list').length, baselineWorkspaceReads + 1)

    rows = []
    await advance(40)
    assert.deepEqual(worker.posts.slice(baselinePosts).map(post => post.event), ['roster.updated', 'roster.updated'])
    assert.deepEqual((worker.posts[baselinePosts + 1].payload as Snapshot).items, [])
    const afterExit = scans
    await advance(20)
    assert.equal(scans - afterExit, 2)

    let pending: AbortSignal | undefined
    main.setDelegatedScanner((_paths, signal) => new Promise(resolve => {
      scans++
      pending = signal
      release = () => resolve([delegated(42, null)])
    }))
    await advance(10)
    assert.ok(pending)
    const finalScans = scans
    await advance(20)
    assert.equal(scans, finalScans)
    main.deactivate()
    assert.ok(pending.aborted)
    release?.()
    await advance(40)
    assert.equal(scans, finalScans)
    assert.equal(worker.posts.length, baselinePosts + 2)
  } finally {
    release?.()
    await worker?.deactivate()
    mock.timers.reset()
    main.setIdlePollIntervalMs(null)
  }
})

test('roster.focus tries a terminal first, then opens the workspace if needed', async () => {
  const host = rosterHost({ results: {
    'terminal.focus': { focused: true }, 'workspace.open': { opened: true }
  } })
  const worker = await mountWorker(main, { host })
  const focus = (terminalId: string | null) =>
    worker.request('roster.focus', { terminalId, workspaceId: ' here ' })
  try {
    assert.deepEqual(await focus(' task '), { ok: true, target: 'terminal' })
    assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'task' }])
    assert.deepEqual(host.callsOf('workspace.open'), [])
    host.respond('terminal.focus', { focused: false })
    assert.deepEqual(await focus('task'), { ok: true, target: 'workspace' })
    host.respond('terminal.focus', () => { throw hostError('action_failed') })
    assert.deepEqual(await focus('task'), { ok: true, target: 'workspace' })
    assert.deepEqual(await focus(null), { ok: true, target: 'workspace' })
    assert.equal(host.callsOf('terminal.focus').length, 3)
    assert.deepEqual(host.callsOf('workspace.open'), Array(3).fill({ workspaceId: 'here' }))
    host.respond('workspace.open', () => { throw hostError('action_failed') })
    assert.deepEqual(await focus(null), { ok: false, target: null })
    assert.deepEqual(await worker.request('roster.focus', {}), { ok: false, target: null })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('status bar follows panel reads, event refreshes and settings without duplicate calls', async () => {
  const host = rosterHost()
  let api!: Api
  const worker = await mountWorker({ ...main, default: (orca: Api) => {
    api = orca
    main.default(orca)
  } }, { host })
  type Status = { id: string; text: string; tone: string; icon: string; visible: boolean; tooltip: string }
  const statuses = () => host.callsOf('statusBar.update') as Status[]
  try {
    assert.deepEqual(host.callsOf('settings.get'), [])
    await snapshot(worker)
    let status = statuses()[0]
    assert.equal(status.id, 'snow-miku-status')
    assert.equal(status.visible, true)
    assert.equal(status.text, 'Idle')
    assert.equal(status.icon, 'star')
    assert.equal(status.tone, 'neutral')

    main.setDelegatedScanner(() => [delegated(51, demoWorkspace + '/here')])
    await snapshot(worker)
    await snapshot(worker)
    assert.equal(statuses().length, 2)
    status = statuses()[1]
    assert.equal(status.text, '1W · 1 Active')
    assert.equal(status.tone, 'accent')
    assert.match(status.tooltip, /worker/i)

    host.respond('agents.list', { agents: [agent('approval', 'blocked')] })
    await worker.emit('workspace.changed', { context })
    await waitUntil(() => statuses().length === 3)
    status = statuses()[2]
    assert.equal(status.text, '1 Wait · 1W')
    assert.equal(status.tone, 'warning')
    assert.match(status.tooltip, /waiting/i)

    await api.settings.set('statusBarEnabled', false)
    await waitUntil(() => statuses().length === 4)
    assert.deepEqual(statuses()[3], { id: 'snow-miku-status', visible: false })
    await snapshot(worker)
    assert.equal(statuses().length, 4)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

function workflow(workflowId: string, overrides: Partial<WorkflowSummary> = {}): WorkflowSummary {
  return {
    workflowId, name: null, description: null, status: 'running', currentPhase: 'Build', phases: [],
    startedAgents: 3, completedAgents: 1, runningAgents: 2, lastActivityAt: Date.now(), lastTool: null, agents: [],
    ...overrides
  }
}

function claudeAgent(terminalId: string, state = 'working', stateStartedAt = 1) {
  return { ...agent(terminalId, state, stateStartedAt), agent: 'claude' }
}

test('status bar summarizes active workflows beside working, waiting, finished and idle agents', async () => {
  const here = demoWorkspace + '/here'
  const host = rosterHost({ results: {
    'agents.list': { agents: [claudeAgent('Icons', 'working', 2), claudeAgent('Docs')] }
  } })
  let workflows = [workflow('wf_a'), workflow('wf_b', { startedAgents: 4, completedAgents: 2, currentPhase: 'Review' })]
  main.setWorkflowScanner(() => new Map([[here, workflows]]))
  const worker = await mountWorker(main, { host })
  const status = async () => {
    await snapshot(worker)
    const updates = host.callsOf('statusBar.update') as { tone: string; text: string; tooltip: string }[]
    const { tone, text, tooltip } = updates[updates.length - 1]
    return [tone, text, tooltip]
  }
  try {
    assert.deepEqual(await status(), [
      'accent', 'wf 3/7 · 2 Active', 'Snow Miku: 0 waiting, 2 working, 2 workflows (wf 3/7, Build)'
    ])
    main.setDelegatedScanner(() => [delegated(51, here)])
    assert.deepEqual(await status(), [
      'accent', 'wf 3/7 · 1W · 3 Active',
      'Snow Miku: 0 waiting, 3 working (1 worker, 1 delegated), 2 workflows (wf 3/7, Build)'
    ])

    workflows = [workflow('wf_a')]
    host.respond('agents.list', { agents: [claudeAgent('Icons', 'blocked')] })
    assert.deepEqual(await status(), [
      'warning', '1 Wait · 1W · wf 1/3',
      'Snow Miku: 1 waiting, 1 working (1 worker, 1 delegated), 1 workflow (wf 1/3, Build)'
    ])
    main.setDelegatedScanner(() => [])
    host.respond('agents.list', { agents: [claudeAgent('Icons', 'waiting')] })
    assert.deepEqual(await status(), [
      'warning', '1 Wait · wf 1/3', 'Snow Miku: 1 waiting, 0 working, 1 workflow (wf 1/3, Build)'
    ])

    host.respond('agents.list', { agents: [claudeAgent('Icons', 'done')] })
    assert.deepEqual(await status(), [
      'accent', 'wf 1/3 · Active', 'Snow Miku: 0 waiting, 0 working, 1 workflow (wf 1/3, Build)'
    ])
    workflows = [workflow('wf_a', {
      status: 'launched', startedAgents: 0, completedAgents: 0, runningAgents: 0, currentPhase: null
    })]
    assert.deepEqual(await status(), [
      'accent', 'wf 1 · Active', 'Snow Miku: 0 waiting, 0 working, 1 workflow (wf 1)'
    ])
    workflows = [workflow('wf_a', { status: 'completed', completedAgents: 3, runningAgents: 0 })]
    assert.deepEqual(await status(), ['neutral', 'Idle', 'Snow Miku: 0 waiting, 0 working'])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('status bar cleans the workflow phase and keeps text and tooltip within 64 and 256 characters', async () => {
  const huge = 1e20
  const label = `wf ${huge}/${huge}`
  const host = rosterHost({ results: { 'agents.list': { agents: [claudeAgent('Icons')] } } })
  main.setWorkflowScanner(() => new Map([[demoWorkspace + '/here', [workflow('wf_a')]]]))
  const worker = await mountWorker(main, { host })
  try {
    const { items: [item], counts } = await snapshot(worker)
    const content = (state: typeof item.state, currentPhase: string) => main.statusBarContent({
      items: [{ ...item, state, workflow: workflow('wf_a', { startedAgents: huge, completedAgents: huge, currentPhase }) }],
      counts: { ...counts, allWorkers: huge }
    })
    const waiting = content('waiting', 'Re\u0000view\n\u202Eplan ' + 'x'.repeat(300))
    assert.equal(waiting.text, `1 Wait · ${label}`)
    assert.equal(waiting.tooltip,
      `Snow Miku: 1 waiting, 0 working (${huge} workers), 1 workflow (${label}, Review plan ${'x'.repeat(52)})`)
    const working = content('working', 'x'.repeat(63) + '\u{1F427}')
    assert.equal(working.text, label)
    assert.ok(working.tooltip.endsWith(`, ${'x'.repeat(63)})`), working.tooltip)
    for (const { text, tooltip } of [waiting, working]) assert.ok(text.length <= 64 && tooltip.length <= 256)

    assert.equal(main.capStatusText('x'.repeat(256), 256), 'x'.repeat(256))
    assert.equal(main.capStatusText('word '.repeat(60), 256), 'word '.repeat(51).trim())
    assert.equal(main.capStatusText('x'.repeat(255) + '\u{1F427}y', 256), 'x'.repeat(255))
  } finally {
    await worker.deactivate()
  }
})

test('waiting alerts skip the baseline and share a 60 second cooldown for waiting and blocked', async () => {
  const host = rosterHost({ results: {
    'agents.list': { agents: [agent('already waiting', 'waiting'), agent('Draw')] }
  } })
  const worker = await mountWorker(main, { host })
  const notices = () => host.callsOf('notifications.show')
  async function setState(state: string) {
    host.respond('agents.list', { agents: [agent('Draw', state)] })
    await snapshot(worker)
  }
  const notice = { title: 'Snow Miku: Input Needed', body: 'Draw (Here)' }
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  try {
    await snapshot(worker)
    assert.deepEqual(notices(), [])
    await setState('blocked')
    assert.deepEqual(notices(), [notice])
    await setState('waiting')
    await setState('working')
    mock.timers.tick(59999)
    await setState('waiting')
    assert.deepEqual(notices(), [notice])
    await setState('working')
    mock.timers.tick(1)
    await setState('blocked')
    assert.deepEqual(notices(), [notice, notice])
    assert.deepEqual(worker.refusals, [])
  } finally {
    mock.timers.reset()
    await worker.deactivate()
  }
})

test('completion alerts honor the runtime threshold for tasks and departing delegated workers', async () => {
  const host = rosterHost({ settings: { notifyMinSeconds: 120 } })
  let rows: DelegatedWorker[] = []
  main.setDelegatedScanner(() => rows)
  const worker = await mountWorker(main, { host })
  const start = Date.now()
  mock.timers.enable({ apis: ['Date'], now: start })
  const notices = () => host.callsOf('notifications.show') as { title: string; body: string }[]
  async function begin(id: string, pid: number) {
    host.respond('agents.list', { agents: [agent(id, 'working', start)] })
    rows = [{ ...delegated(pid, demoWorkspace + '/here'), startedAt: start }]
    await snapshot(worker)
  }
  try {
    await begin('Short', 61)
    mock.timers.tick(119999)
    host.respond('agents.list', { agents: [agent('Short', 'done')] })
    rows = []
    await snapshot(worker)
    assert.deepEqual(notices(), [])

    await begin('Render', 62)
    mock.timers.tick(1)
    host.respond('agents.list', { agents: [agent('Render', 'done')] })
    await snapshot(worker)
    assert.equal(notices().length, 1)
    assert.equal(notices()[0].title, 'Snow Miku: Task Complete')
    assert.match(notices()[0].body, /Render/)
    assert.match(notices()[0].body, /Here/)
    assert.match(notices()[0].body, /2m/)
    rows = []
    await snapshot(worker)
    assert.equal(notices().length, 2)
    assert.equal(notices()[1].title, 'Snow Miku: Worker Finished')
    assert.match(notices()[1].body, /mythos/i)
    assert.match(notices()[1].body, /Here/)
    assert.match(notices()[1].body, /2m/)

    await begin('Group', 63)
    host.respond('agents.list', { agents: [agent('Group', 'done')] })
    rows = []
    await snapshot(worker)
    assert.deepEqual(notices()[2], { title: 'Snow Miku: Tasks Complete', body: '2 jobs finished' })
    await snapshot(worker)
    assert.equal(notices().length, 3)
    assert.deepEqual(worker.refusals, [])
  } finally {
    mock.timers.reset()
    await worker.deactivate()
  }
})

test('an invalid start timestamp uses the observed working duration across repeated snapshots', async () => {
  const host = rosterHost({ settings: { notifyMinSeconds: 60 }, results: {
    'agents.list': { agents: [agent('Paint', 'working', 123)] }
  } })
  const worker = await mountWorker(main, { host })
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  try {
    await snapshot(worker)
    mock.timers.tick(59000)
    await snapshot(worker)
    mock.timers.tick(1000)
    host.respond('agents.list', { agents: [agent('Paint', 'done')] })
    await snapshot(worker)
    const notices = host.callsOf('notifications.show') as { title: string; body: string }[]
    assert.equal(notices.length, 1)
    assert.equal(notices[0].title, 'Snow Miku: Task Complete')
    assert.match(notices[0].body, /1m/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    mock.timers.reset()
    await worker.deactivate()
  }
})

test('disabled notifications suppress waiting and completion, and degraded reads suppress worker exits', async () => {
  const host = rosterHost({ settings: { notificationsEnabled: false, notifyMinSeconds: 0 }, results: {
    'agents.list': { agents: [agent('First'), agent('Second')] }
  } })
  let api!: Api
  main.setDelegatedScanner(() => [delegated(71, demoWorkspace + '/here')])
  const worker = await mountWorker({ ...main, default: (orca: Api) => {
    api = orca
    main.default(orca)
  } }, { host })
  try {
    await snapshot(worker)
    host.respond('agents.list', { agents: [agent('First', 'waiting'), agent('Second', 'done')] })
    main.setDelegatedScanner(() => [])
    await snapshot(worker)
    assert.deepEqual(host.callsOf('notifications.show'), [])
    await api.settings.set('notificationsEnabled', true)
    main.setDelegatedScanner(() => [delegated(72, demoWorkspace + '/here')])
    await snapshot(worker)
    host.respond('agents.list', () => { throw hostError('action_failed') })
    main.setDelegatedScanner(() => [])
    const degraded = await snapshot(worker)
    assert.equal(degraded.degraded, true)
    assert.deepEqual(degraded.items, [])
    assert.deepEqual(host.callsOf('notifications.show'), [])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('focus and status bar commands prefer a waiting agent here and fall back to the right sidebar', async () => {
  const host = rosterHost({ results: {
    'workspace.list': { workspaces: [workspace('other'), workspace('here')], truncated: false },
    'agents.list': ({ workspaceId }: { workspaceId: string }) => ({ agents: workspaceId === 'here' ?
      [agent('Local', 'blocked', 1)] : [agent('Remote', 'waiting', 100)] }),
    'terminal.focus': { focused: true },
    'commands.run': { ran: true }
  } })
  const worker = await mountWorker(main, { host })
  const command = (name: string) => worker.command('snow-miku.' + name)
  try {
    assert.equal(await command('focusWaiting'), 'Focused waiting agent')
    assert.equal(await command('statusBarAction'), 'Focused waiting agent')
    assert.deepEqual(host.callsOf('terminal.focus'), Array(2).fill({ terminalId: 'Local' }))
    assert.deepEqual(host.callsOf('commands.run'), [])

    host.respond('terminal.focus', { focused: false })
    host.respond('workspace.open', () => { throw hostError('action_failed') })
    assert.equal(await command('focusWaiting'), 'Unable to focus waiting agent')
    assert.equal(await command('statusBarAction'), 'Toggled right sidebar')
    host.respond('agents.list', { agents: [agent('Working')] })
    await snapshot(worker)
    assert.equal(await command('focusWaiting'), 'No waiting agent')
    assert.equal(await command('statusBarAction'), 'Toggled right sidebar')
    assert.deepEqual(host.callsOf('commands.run'), Array(2).fill({ action: 'sidebar.right.toggle' }))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('snow and scene commands preserve other stored preferences across a full cycle', async () => {
  const key = 'snow-miku-stage-prefs'
  const host = rosterHost({ storage: { [key]: { snowEnabled: 'old', backdropMode: 'auto', rosterScope: 'here' } } })
  const worker = await mountWorker(main, { host })
  try {
    assert.equal(await worker.command('snow-miku.toggleSnow'), 'Snow Off')
    assert.deepEqual(host.data().storage[key], { snowEnabled: false, backdropMode: 'auto', rosterScope: 'here' })
    assert.equal(await worker.command('snow-miku.toggleSnow'), 'Snow On')
    for (const mode of ['night', 'day', 'auto']) {
      assert.equal(await worker.command('snow-miku.cycleScene'), 'Scene: ' + mode)
      assert.deepEqual(host.data().storage[key], { snowEnabled: true, backdropMode: mode, rosterScope: 'here' })
    }
    assert.deepEqual(await Promise.all([
      worker.command('snow-miku.toggleSnow'), worker.command('snow-miku.cycleScene')
    ]), ['Snow Off', 'Scene: night'])
    assert.deepEqual(host.data().storage[key], { snowEnabled: false, backdropMode: 'night', rosterScope: 'here' })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
