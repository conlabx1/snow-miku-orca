import { assert, mockEditorHost, test } from 'orca/testing'
import { DEFAULT_STAGE_DOC, encodeStageDoc, mergeStageDoc, normalizeStageDoc, startStageSession } from './sync.js'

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
    // @ts-expect-error Exercise the runtime fallback for a scene outside the declared options.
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

test('roster height normalizes finite numbers and survives a save and reload', async () => {
  for (const [value, expected] of [[0, 48], [48, 48], [116.4, 116], [116.5, 117], [600, 600], [999, 600]]) {
    assert.equal(normalizeStageDoc({ rosterHeight: value }).rosterHeight, expected)
  }
  for (const rosterHeight of [undefined, null, '116', false, [], {}, NaN, Infinity, -Infinity]) {
    assert.deepEqual(normalizeStageDoc({ rosterHeight }), DEFAULT_STAGE_DOC)
  }
  const host = mockEditorHost({ text: '{}' })
  try {
    const session = await startStageSession(host.orca.document)
    session.change({ ...session.value, rosterHeight: 200.7 })
    await host.flush()
    const expected = { ...DEFAULT_STAGE_DOC, rosterHeight: 201 }
    assert.deepEqual(JSON.parse(host.text ?? ''), expected)
    session.dispose()
    const reopened = await startStageSession(host.orca.document)
    assert.deepEqual(reopened.value, expected)
    reopened.change({ ...reopened.value, rosterHeight: null })
    await host.flush()
    assert.deepEqual(JSON.parse(host.text ?? ''), DEFAULT_STAGE_DOC)
    reopened.dispose()
  } finally {
    host.dispose()
  }
})

test('roster height merges local and outside additions, edits and resets', () => {
  const local = { rosterHeight: 200 }
  const outside = { rosterHeight: 250 }
  const reset = { rosterHeight: null }
  const note = { note: 'keep' }
  assert.deepEqual(mergeStageDoc({}, note, local), { ...DEFAULT_STAGE_DOC, ...note, ...local })
  assert.deepEqual(mergeStageDoc({}, outside, note), { ...DEFAULT_STAGE_DOC, ...note, ...outside })
  assert.deepEqual(mergeStageDoc(local, outside, { rosterHeight: 275 }), { ...DEFAULT_STAGE_DOC, rosterHeight: 275 })
  assert.deepEqual(mergeStageDoc(local, outside, { ...local, ...note }), { ...DEFAULT_STAGE_DOC, ...note, ...outside })
  assert.deepEqual(mergeStageDoc(local, { ...outside, ...note }, reset), { ...DEFAULT_STAGE_DOC, ...note })
  assert.deepEqual(mergeStageDoc(local, reset, { ...local, ...note }), { ...DEFAULT_STAGE_DOC, ...note })
})

test('HUD opacity clamps finite numbers and omits invalid values', () => {
  for (const [value, expected] of [[-10, 0], [0, 0], [42.6, 43], [120, 100]]) {
    assert.equal(normalizeStageDoc({ hudOpacity: value }).hudOpacity, expected)
  }
  for (const hudOpacity of [undefined, null, '43', false, [], {}, NaN, Infinity, -Infinity]) {
    assert.equal(Object.hasOwn(normalizeStageDoc({ hudOpacity }), 'hudOpacity'), false)
  }
})

test('HUD opacity survives a save and reload and reset removes the saved field', async () => {
  const host = mockEditorHost({ text: '{"note":"keep"}' })
  try {
    const session = await startStageSession(host.orca.document)
    session.change({ ...session.value, hudOpacity: -1 })
    await host.flush()
    const expected = { ...DEFAULT_STAGE_DOC, note: 'keep' }
    assert.deepEqual(JSON.parse(host.text ?? ''), { ...expected, hudOpacity: 0 })
    session.dispose()

    const reopened = await startStageSession(host.orca.document)
    assert.deepEqual(reopened.value, { ...expected, hudOpacity: 0 })
    reopened.change({ ...reopened.value, hudOpacity: null })
    await host.flush()
    assert.deepEqual(JSON.parse(host.text ?? ''), expected)
    reopened.dispose()
  } finally {
    host.dispose()
  }
})

test('HUD opacity merges concurrent additions, changes and resets', () => {
  const base = { hudOpacity: 80 }
  const outside = { hudOpacity: 30, scene: 'night' }
  const local = { hudOpacity: 0, note: 'keep' }
  const expected = { ...DEFAULT_STAGE_DOC, scene: 'night', note: 'keep' }
  assert.deepEqual(mergeStageDoc({}, outside, { note: 'keep' }), { ...expected, hudOpacity: 30 })
  assert.deepEqual(mergeStageDoc({}, { scene: 'night' }, local), { ...expected, hudOpacity: 0 })
  assert.deepEqual(mergeStageDoc(base, outside, local), { ...expected, hudOpacity: 0 })
  assert.deepEqual(mergeStageDoc(base, outside, { ...base, note: 'keep' }), { ...expected, hudOpacity: 30 })
  assert.deepEqual(mergeStageDoc(base, outside, { ...local, hudOpacity: null }), expected)
  assert.deepEqual(mergeStageDoc(base, { scene: 'night' }, { ...base, note: 'keep' }), expected)
})

test('controlsCollapsed is present only when the stage controls are hidden', () => {
  assert.equal(Object.hasOwn(DEFAULT_STAGE_DOC, 'controlsCollapsed'), false)
  assert.deepEqual(normalizeStageDoc({ controlsCollapsed: true }), { ...DEFAULT_STAGE_DOC, controlsCollapsed: true })
  assert.deepEqual(normalizeStageDoc({}), DEFAULT_STAGE_DOC)
  for (const controlsCollapsed of [false, undefined, null, 0, 1, 'true', 'false', [], {}]) {
    assert.deepEqual(normalizeStageDoc({ controlsCollapsed }), DEFAULT_STAGE_DOC)
  }
})

test('a stage saves hidden controls, reloads them and restores the expanded default', async () => {
  const host = mockEditorHost({ text: '{"note":"keep","rosterHeight":120}' })
  const expanded = { ...DEFAULT_STAGE_DOC, note: 'keep', rosterHeight: 120 }
  const hidden = { ...expanded, controlsCollapsed: true }
  try {
    const session = await startStageSession(host.orca.document)
    session.change({ ...session.value, controlsCollapsed: true })
    await host.flush()
    assert.deepEqual(JSON.parse(host.text ?? ''), hidden)
    session.dispose()

    const reopened = await startStageSession(host.orca.document)
    assert.deepEqual(reopened.value, hidden)
    reopened.change({ ...reopened.value, controlsCollapsed: false })
    await host.flush()
    assert.deepEqual(JSON.parse(host.text ?? ''), expanded)
    reopened.dispose()

    const restored = await startStageSession(host.orca.document)
    assert.deepEqual(restored.value, expanded)
    restored.dispose()
  } finally {
    host.dispose()
  }
})

test('controls visibility merges local and outside changes and preserves concurrent edits', () => {
  const hidden = { controlsCollapsed: true }
  const outside = { scene: 'night', rosterHeight: 180 }
  const local = { note: 'keep', hudOpacity: 35 }
  const expanded = { ...DEFAULT_STAGE_DOC, ...outside, ...local }
  const collapsed = { ...expanded, ...hidden }
  assert.deepEqual(mergeStageDoc({}, { ...outside, ...hidden }, local), collapsed)
  assert.deepEqual(mergeStageDoc({}, outside, { ...local, ...hidden }), collapsed)
  assert.deepEqual(mergeStageDoc(hidden, { ...outside, ...hidden }, { ...local, controlsCollapsed: false }), expanded)
  assert.deepEqual(mergeStageDoc(hidden, outside, { ...local, ...hidden }), expanded)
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
