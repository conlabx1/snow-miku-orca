import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EPOCH_MS_THRESHOLD, MOOD_LABEL, STATUS_RANK, STATUS_SET,
  str, trimmed, finite, compareText, mergeDefined, normalizeState, normStatus,
  isSafeModelName, sanitizeModel, modelLabel, formatElapsed, formatElapsedSince,
  shortFolderLabel, workspaceIdOf, agentKey, toRow, compareRows, collectRows,
  computeMood, subtitleDetailText, formatDelegatedDetailLabels, emptyMessage,
  listFrom, statusPatch, mergeStatus
} from '../shared/roster.js'

test('primitive helpers trim strings, accept finite numbers and compare text by code unit', () => {
  assert.equal(str('  stage  '), 'stage')
  assert.equal(trimmed('  stage  '), 'stage')
  for (const input of [undefined, null, 42, '', ' \n ']) {
    assert.equal(str(input), '')
    assert.equal(trimmed(input), null)
  }
  assert.equal(finite(0), true)
  for (const value of ['1', null, Infinity, -Infinity, NaN]) assert.equal(finite(value), false)
  assert.deepEqual([compareText('A', 'a'), compareText('x', 'x'), compareText('b', 'a')], [-1, 0, 1])
  const previous = { a: 1, b: true }
  assert.deepEqual(mergeDefined(previous, { a: undefined, b: false, c: null }), { a: 1, b: false, c: null })
  assert.deepEqual(previous, { a: 1, b: true })
  assert.deepEqual(mergeDefined(null, undefined), {})
})

test('normalized status aliases share ranks and mood labels', () => {
  assert.deepEqual(STATUS_SET, ['working', 'waiting', 'blocked', 'done'])
  assert.deepEqual(STATUS_RANK, { working: 0, waiting: 1, blocked: 1, done: 2 })
  const aliases = {
    working: ['working', 'running', 'busy', 'thinking'],
    blocked: ['blocked'],
    waiting: ['waiting', 'needs-input', 'permission', 'awaiting-input'],
    done: ['done', 'complete', 'completed', 'finished']
  }
  for (const [status, names] of Object.entries(aliases)) {
    for (const name of names) assert.equal(normalizeState(' ' + name.toUpperCase() + ' '), status)
  }
  for (const value of [null, undefined, 'paused', []]) assert.equal(normalizeState(value), null)
  assert.equal(normStatus({ status: 'busy', state: 'done' }), 'working')
  assert.equal(normStatus({ status: '', state: 'finished' }), 'done')
  assert.equal(normStatus({ status: 'paused', state: 'done' }), '')
  assert.equal(normStatus(null), '')
  assert.equal(computeMood([]), 'idle')
  assert.equal(computeMood([{ status: 'done' }]), 'done')
  assert.equal(computeMood([{ status: 'done' }, { status: 'blocked' }]), 'waiting')
  assert.equal(computeMood([{ status: 'waiting' }]), 'waiting')
  assert.equal(computeMood([{ status: 'waiting' }, { status: 'working' }]), 'working')
  assert.deepEqual(MOOD_LABEL, { working: 'Working', waiting: 'Waiting', done: 'Done', idle: 'Idle' })
})

test('model labels validate both the full and the displayed model name', () => {
  for (const name of ['model', 'family-1/model.v2:[3]']) {
    assert.ok(isSafeModelName(name))
    assert.equal(sanitizeModel(name), name)
  }
  for (const name of ['/local/model', 'C:\\local', '../file', 'a/b/c', 'x'.repeat(70) + '/a/b',
    'gpt\u202Eevil', 'gpt\x1b[31m', 'gpt\0x', 'gpt\u200Bx']) {
    assert.equal(isSafeModelName(name), false)
    assert.equal(sanitizeModel(name), null)
    assert.equal(modelLabel(name), '')
  }
  assert.equal(sanitizeModel('a'.repeat(63) + '/b'), null)
  assert.equal(sanitizeModel('a'.repeat(70)), 'a'.repeat(64))
  assert.equal(sanitizeModel('  local\n   model '), 'local model')
  assert.equal(sanitizeModel(42), null)
  assert.equal(modelLabel(42), '42')
  for (const empty of [null, false, ' ']) assert.equal(modelLabel(empty), '')
})

test('elapsed labels use full minutes and clamp future or invalid timestamps', () => {
  assert.equal(EPOCH_MS_THRESHOLD, 1_000_000_000_000)
  for (const seconds of [-10, 0, 59.99, Infinity, NaN]) assert.equal(formatElapsed(seconds), '<1m')
  assert.equal(formatElapsed(60), '1m')
  assert.equal(formatElapsed(3599), '59m')
  assert.equal(formatElapsed(3600), '1h 0m')
  assert.equal(formatElapsedSince(1000, 3_721_000), '1h 2m')
  assert.equal(formatElapsedSince(1000, 0), '<1m')
})

test('workspace, folder and agent identifiers follow precedence and conceal private paths', () => {
  assert.equal(shortFolderLabel(' project\\tree '), 'project/tree')
  assert.equal(shortFolderLabel('assets'), 'assets')
  for (const value of ['', null, '.', '../tmp', 'C:/dir', 'a/b/c', '/root', 'users/me', '~/src', 'notes/memo.TXT']) {
    assert.equal(shortFolderLabel(value), '')
  }
  assert.equal(workspaceIdOf({ worktreeId: ' t ', workspaceId: 'w', id: 'i' }), 't')
  assert.equal(workspaceIdOf({ workspaceId: ' w ', id: 'i' }), 'w')
  assert.equal(workspaceIdOf({ id: 'i' }), 'i')
  assert.equal(workspaceIdOf(null), '')
  assert.equal(agentKey({ terminalId: ' t ', paneKey: 'p', sessionId: 's' }, 0), 't')
  assert.equal(agentKey({ paneKey: 'p', sessionId: 's' }, 1), 'p')
  assert.equal(agentKey({ sessionId: 's' }), 's')
  assert.equal(agentKey({ title: 'Job', agent: 'tool' }, 0), 'row:0:Job')
  assert.equal(agentKey({ agent: 'tool' }, 1), 'row:1:tool')
  assert.equal(agentKey({}, 2), 'row:2:agent')
  assert.equal(agentKey({}), '')
  assert.equal(agentKey(null, 0), '')
})

test('row projection preserves field precedence and defaults', () => {
  const agent = {
    state: 'thinking', title: ' Lead ', name: 'alternative', agentType: 'kind', agent: 'tool',
    taskTitle: 'first', task: { title: 'second' }, terminalId: ' t ', isDelegated: true,
    pid: 123, workerModel: 'primary', model: 'fallback', workerSource: 'cli', shortPath: 'dir/tree',
    workerMode: 'write', workspaceName: ' Local ', stateStartedAt: 4, receivedAt: 5
  }
  assert.deepEqual(toRow(agent, 'a', 'here'), {
    id: 'a', name: 'Lead', status: 'working', taskTitle: 'first', isWorker: true, isDelegated: true,
    terminalId: 't', workspaceId: 'here', pid: 123, workerModel: 'primary', workerSource: 'cli',
    shortPath: 'dir/tree', workerMode: 'write', isCurrentWorkspace: true, workspaceName: 'Local',
    stateStartedAt: 4, sortTime: 4
  })
  const remote = toRow({ state: 'done', isCurrentWorkspace: false, task: { title: ' task ' }, receivedAt: 7 }, 'b', 'here')
  assert.ok(remote)
  assert.equal(remote.workspaceId, '')
  assert.equal(remote.name, 'Agent')
  assert.equal(remote.taskTitle, 'task')
  assert.equal(remote.isWorker, true)
  assert.equal(remote.stateStartedAt, 0)
  assert.equal(remote.sortTime, 7)
  assert.equal(toRow({ state: 'done', workspaceId: 'own' }, 'a', 'here')?.workspaceId, 'own')
  assert.equal(toRow({ state: 'paused' }, 'a'), null)
})

test('collection sorts with all tie breakers and counts across scopes', () => {
  /** @type {Map<string, import('../shared/roster.js').Fields | null>} */
  const source = new Map([
    ['done', { state: 'done', isCurrentWorkspace: false }],
    ['remote', { state: 'busy', isWorker: true, isCurrentWorkspace: false }],
    ['b', { state: 'working', title: 'Al' }], ['a', { state: 'working', title: 'Al' }],
    ['c', { state: 'working', title: 'Bea' }], ['recent', { state: 'working', receivedAt: 3 }],
    ['worker', { state: 'working', isWorker: true }], ['bad', { state: 'idle' }], ['missing', null]
  ])
  const all = collectRows(source, 'all', 'here')
  assert.deepEqual(all.rows.map(row => row.id), ['worker', 'recent', 'a', 'b', 'c', 'remote', 'done'])
  assert.equal(all.rows[0].workspaceId, 'here')
  assert.equal(compareRows(all.rows[0], all.rows[0]), 0)
  assert.ok(compareRows(all.rows[1], all.rows[0]) > 0)
  assert.deepEqual(collectRows(source, 'workers').rows.map(row => row.id), ['worker', 'remote'])
  const local = collectRows(source, 'here')
  assert.equal(local.rows.length, 5)
  assert.equal(local.total, 7)
  assert.equal(local.remoteActive, 1)
})

test('delegated subtitles and detail chips show safe live metadata', () => {
  const start = EPOCH_MS_THRESHOLD + 1
  const row = toRow({ state: 'working', isDelegated: true, stateStartedAt: start, workerMode: 'write',
    workerModel: 'local/model', pid: 15, workerSource: 'wrapper', shortPath: 'src', taskTitle: 'Task' }, 'a')
  assert.ok(row)
  assert.deepEqual(formatDelegatedDetailLabels(row), ['PID 15', 'local/model', 'mode: write', 'source: wrapper', 'src'])
  assert.deepEqual(formatDelegatedDetailLabels({ ...row, pid: 0, workerModel: '/file', workerMode: '', workerSource: '', shortPath: '' }), [])
  const now = start + 120_000
  assert.equal(subtitleDetailText(row, now), 'write · 2m')
  assert.equal(subtitleDetailText({ ...row, workerMode: '' }, now), '2m')
  assert.equal(subtitleDetailText({ ...row, isDelegated: false }, now), 'Task')
  assert.equal(subtitleDetailText({ ...row, stateStartedAt: EPOCH_MS_THRESHOLD }, now), 'Task')
})

test('empty messages distinguish scopes, remote activity and read failures', () => {
  const empty = { total: 0, remoteActive: 0 }
  const finished = { total: 1, remoteActive: 0 }
  assert.equal(emptyMessage(empty, 'all', true), 'Agent status unavailable.')
  assert.equal(emptyMessage(empty, 'all', false), 'All quiet. No agents active.')
  assert.equal(emptyMessage(empty, 'workers', false), 'No active workers.')
  assert.equal(emptyMessage(finished, 'workers', false), 'No workers running. Other agents are active.')
  assert.equal(emptyMessage(finished, 'here', false), 'Quiet here. Finished agents in other workspaces.')
  assert.equal(emptyMessage({ total: 1, remoteActive: 1 }, 'here', false), 'Quiet here. Active in other workspaces.')
})

test('list and status patches support both host result shapes and partial lifecycle updates', () => {
  const agents = [{ state: 'running' }]
  assert.equal(listFrom(agents), agents)
  assert.equal(listFrom({ agents }), agents)
  for (const value of [null, {}, { agents: 'bad' }]) assert.deepEqual(listFrom(value), [])
  const start = EPOCH_MS_THRESHOLD + 1
  const patch = statusPatch({ status: 'running', mainAgent: { state: 'working', stateStartedAt: start, model: 'm' },
    task: { title: 'nested' }, terminalId: ' t ', isWorker: false, receivedAt: Infinity })
  assert.deepEqual(patch, {
    terminalId: 't', paneKey: undefined, sessionId: undefined, title: undefined, agent: undefined,
    model: 'm', state: 'working', status: 'working', stateStartedAt: start, receivedAt: undefined,
    isWorker: false, task: { title: 'nested' }, taskTitle: 'nested'
  })
  assert.equal(statusPatch({ state: 'done', mainAgent: { state: 'working', stateStartedAt: start } }).stateStartedAt, undefined)
  const previous = { state: 'working', stateStartedAt: start, title: 'Keep' }
  assert.equal(mergeStatus(previous, statusPatch({ state: 'busy' })).stateStartedAt, start)
  assert.equal(mergeStatus(previous, statusPatch({ state: 'done' })).title, 'Keep')
  assert.ok(!('stateStartedAt' in mergeStatus(previous, statusPatch({ state: 'done' }))))
  assert.equal(mergeStatus(previous, { state: 'done', stateStartedAt: start + 5 }).stateStartedAt, start + 5)
  assert.equal(mergeStatus({ state: 'working', stateStartedAt: 3 }, { state: 'done' }).stateStartedAt, 3)
  assert.equal(previous.stateStartedAt, start)
})
