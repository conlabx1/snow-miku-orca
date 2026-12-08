import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './index'

type Snapshot = Awaited<ReturnType<typeof main.buildRosterSnapshot>>
type Worker = Awaited<ReturnType<typeof mountWorker>>
type Api = Parameters<typeof main.buildRosterSnapshot>[0]
const context = { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] }
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function workspace(id: string, state = 'working', terminalCount = 1, lastActivityAt = 0) {
  return {
    id, name: id, kind: 'worktree', path: '/project/' + id, project: 'Snow',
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
    assert.deepEqual(result.counts, { allTotal: 6, allActive: 5, hereTotal: 4, hereActive: 3 })
    assert.deepEqual(worker.refusals, [])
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
  const event = { workspaceId: 'here', path: '/project/here', kind: 'worktree' as const, branch: 'main' }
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
