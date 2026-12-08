import { assert, mockEditorHost, test } from 'orca/testing'
import { DEFAULT_STAGE_DOC, encodeStageDoc, normalizeStageDoc, startStageSession } from './sync.js'

test('loads a stage and retains fields written by other versions', async () => {
  const extras = { costumes: ['winter'], display: { sparkle: true } }
  const host = mockEditorHost({ text: JSON.stringify({ scene: 'night', extras }) })
  try {
    const session = await startStageSession(host.orca.document)
    assert.deepEqual(session.value, { ...DEFAULT_STAGE_DOC, scene: 'night', extras })
    assert.equal(session.readOnly, false)
    assert.equal(host.edits.length, 0)
    session.dispose()
  } finally {
    host.dispose()
  }
})

test('a save flushes the latest normalized text document', async () => {
  const host = mockEditorHost({ text: '{"extra":"keep"}' })
  try {
    const session = await startStageSession(host.orca.document)
    session.change({ ...session.value, title: ' draft ' })
    session.change({ ...session.value, title: ' Winter ', note: 'x'.repeat(241), snowEnabled: false, scene: 'invalid' })
    await host.flush()
    const expected = { ...DEFAULT_STAGE_DOC, title: 'Winter', note: 'x'.repeat(240), snowEnabled: false, extra: 'keep' }
    assert.equal(host.text, encodeStageDoc(expected).text)
    assert.deepEqual(JSON.parse(host.text ?? ''), expected)
    assert.equal(host.edits.length, 1)
    session.dispose()
  } finally {
    host.dispose()
  }
})

test('merges outside writes with pending local settings and extension fields', async () => {
  const base = { scene: 'auto', extras: { a: 1, b: 2 }, localExtra: 1, oldExtra: true }
  const host = mockEditorHost({ text: JSON.stringify(base) })
  try {
    const session = await startStageSession(host.orca.document)
    const replacements: unknown[] = []
    session.onReplace((value: unknown) => replacements.push(value))
    session.change({ ...session.value, note: 'local', extras: { b: 2, a: 1 }, localExtra: 2 })
    host.replace(JSON.stringify({ scene: 'day', note: 'outside', extras: { a: 3 }, localExtra: 3, newExtra: 'new' }))
    await host.flush()
    const expected = { ...DEFAULT_STAGE_DOC, scene: 'day', note: 'local', extras: { a: 3 }, localExtra: 2, newExtra: 'new' }
    assert.deepEqual(JSON.parse(host.text ?? ''), expected)
    assert.deepEqual(replacements, [expected])

    host.conflictNext(JSON.stringify({ ...expected, hudCollapsed: true }))
    session.change({ ...session.value, snowIntensity: 'heavy' })
    await host.flush()
    const latest = { ...expected, hudCollapsed: true, snowIntensity: 'heavy' }
    assert.deepEqual(JSON.parse(host.text ?? ''), latest)
    assert.deepEqual(session.value, latest)
    session.dispose()
  } finally {
    host.dispose()
  }
})

test('malformed initial JSON opens at defaults without changing the file', async () => {
  const host = mockEditorHost({ text: '{"scene":' })
  try {
    const session = await startStageSession(host.orca.document)
    assert.deepEqual(session.value, DEFAULT_STAGE_DOC)
    await host.flush()
    assert.equal(host.text, '{"scene":')
    assert.equal(host.edits.length, 0)
    session.dispose()
  } finally {
    host.dispose()
  }
})

test('workers scope survives saves and outside edits, and unknown scopes use all', async () => {
  assert.equal(normalizeStageDoc({ rosterScope: 'workers' }).rosterScope, 'workers')
  for (const rosterScope of ['unknown', null, ['workers']]) {
    assert.equal(normalizeStageDoc({ rosterScope }).rosterScope, 'all')
  }
  const host = mockEditorHost({ text: '{"rosterScope":"here"}' })
  try {
    const session = await startStageSession(host.orca.document)
    session.change({ ...session.value, rosterScope: 'workers' })
    host.replace('{"rosterScope":"all","note":"outside"}')
    await host.flush()
    const saved = JSON.parse(host.text ?? '')
    assert.deepEqual(saved, { ...DEFAULT_STAGE_DOC, rosterScope: 'workers', note: 'outside' })
    assert.deepEqual(session.value, saved)
    session.dispose()
  } finally {
    host.dispose()
  }
})

test('disposing a session detaches replacements and cancels pending edits', async () => {
  const host = mockEditorHost({ text: '{}' })
  try {
    const session = await startStageSession(host.orca.document)
    let received = 0
    session.onReplace(() => { received++ })
    session.change({ ...session.value, note: 'pending' })
    const lastValue = session.value
    session.dispose()
    host.replace('{"scene":"day"}')
    session.change({ ...lastValue, scene: 'night' })
    await session.flush()
    assert.equal(received, 0)
    assert.deepEqual(session.value, lastValue)
    assert.equal(host.text, '{"scene":"day"}')
    assert.equal(host.edits.length, 0)
  } finally {
    host.dispose()
  }
})
