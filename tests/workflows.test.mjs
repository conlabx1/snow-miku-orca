import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockHost, mountWorker } from 'orca/testing'
import {
  isPartialWorkflowScan,
  parseAgentTail,
  parseWorkflowJournal,
  parseWorkflowScriptMeta,
  projectSlug,
  scanLocalWorkflows
} from '../worker/workflows.ts'
import * as main from '../worker/index.ts'
import {
  cleanWorkflowText,
  formatWorkflowAge,
  formatWorkflowDetailEntries,
  formatWorkflowPillLabel,
  formatWorkflowSummary,
  sanitizeWorkflow,
  toRow
} from '../shared/roster.js'
import { mountStage } from '../shared/stage.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'snow-miku-wf-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function createWorkflowFixture(projectsDir, slug, sessionId, wfId, {
  journalLines,
  scriptFile,
  scriptContent,
  agents = [],
  mtime
}) {
  const sessionDir = path.join(projectsDir, slug, sessionId)
  const wfDir = path.join(sessionDir, 'subagents', 'workflows', wfId)
  await mkdir(wfDir, { recursive: true })
  const journalPath = path.join(wfDir, 'journal.jsonl')
  if (journalLines !== undefined) {
    await writeFile(journalPath, journalLines.join('\n') + '\n', 'utf8')
  }
  if (scriptFile && scriptContent !== undefined) {
    const scriptsDir = path.join(sessionDir, 'workflows', 'scripts')
    await mkdir(scriptsDir, { recursive: true })
    await writeFile(path.join(scriptsDir, scriptFile), scriptContent, 'utf8')
  }
  for (const agent of agents) {
    if (agent.meta !== undefined) {
      await writeFile(path.join(wfDir, `agent-${agent.id}.meta.json`), JSON.stringify(agent.meta), 'utf8')
    }
    if (agent.log !== undefined) {
      const logPath = path.join(wfDir, `agent-${agent.id}.jsonl`)
      await writeFile(logPath, agent.log, 'utf8')
      if (mtime !== undefined) await utimes(logPath, mtime, mtime)
    }
  }
  if (mtime !== undefined) {
    if (journalLines !== undefined) await utimes(journalPath, mtime, mtime)
    await utimes(wfDir, mtime, mtime)
  }
  return { sessionDir, wfDir, journalPath }
}

function mountMockFrame(frame, { snapshot, onFocus } = {}) {
  const html = fs.readFileSync(path.join(ROOT, frame, 'index.html'), 'utf8')
  class MockEl {
    constructor(tag) {
      this.tag = tag
      this.children = []
      this.parentNode = null
      this.tabIndex = -1
      this.ownText = ''
      this.attrs = {}
      this.hidden = false
      this.title = ''
      this.type = ''
      this.value = ''
      this.disabled = false
      this._classes = new Set()
      this._handlers = new Map()
      this.style = {
        vars: {},
        setProperty: (k, v) => { this.style.vars[k] = v },
        removeProperty: (k) => { delete this.style.vars[k] }
      }
      this.classList = {
        add: (...names) => names.forEach(c => this._classes.add(c)),
        remove: (...names) => names.forEach(c => this._classes.delete(c)),
        contains: (c) => this._classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !this._classes.has(c) : Boolean(force)
          if (on) this._classes.add(c)
          else this._classes.delete(c)
          return on
        }
      }
    }
    set className(val) { this._classes = new Set(String(val).split(/\s+/).filter(Boolean)) }
    get className() { return [...this._classes].join(' ') }
    set textContent(value) {
      for (const child of [...this.children]) this.removeChild(child)
      this.ownText = String(value)
    }
    get textContent() { return this.ownText + this.children.map(c => c.textContent).join('') }
    get firstChild() { return this.children[0] || null }
    appendChild(node) {
      if (node.tag === 'frag') {
        for (const child of [...node.children]) this.appendChild(child)
      } else {
        node.parentNode?.removeChild(node)
        this.children.push(node)
        node.parentNode = this
      }
      return node
    }
    insertBefore(node, ref) {
      if (ref == null) return this.appendChild(node)
      node.parentNode?.removeChild(node)
      this.children.splice(this.children.indexOf(ref), 0, node)
      node.parentNode = this
      return node
    }
    removeChild(node) {
      const idx = this.children.indexOf(node)
      if (idx >= 0) {
        this.children.splice(idx, 1)
        node.parentNode = null
      }
      return node
    }
    addEventListener(type, fn) {
      if (!this._handlers.has(type)) this._handlers.set(type, new Set())
      this._handlers.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      const set = this._handlers.get(type)
      set?.delete(fn)
      if (!set?.size) this._handlers.delete(type)
    }
    fire(type, options = {}) {
      const event = {
        target: this,
        cancelBubble: false,
        stopPropagation() { this.cancelBubble = true },
        preventDefault() { this.defaultPrevented = true },
        ...options
      }
      for (let el = this; el; el = el.parentNode) {
        event.currentTarget = el
        const set = el._handlers.get(type)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
        if (event.cancelBubble) break
      }
      return event
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v)
      if (k.toLowerCase() === 'tabindex') this.tabIndex = Number(v)
    }
    removeAttribute(k) {
      delete this.attrs[k]
      if (k.toLowerCase() === 'tabindex') this.tabIndex = -1
    }
    getAttribute(k) { return this.attrs[k] ?? null }
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 600 } }
    contains(node) {
      for (let el = node; el; el = el.parentNode) {
        if (el === this) return true
      }
      return false
    }
    find(pred) {
      if (pred(this)) return this
      for (const child of this.children) {
        const hit = child.find(pred)
        if (hit) return hit
      }
      return null
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this)
      for (const child of this.children) child.findAll(pred, out)
      return out
    }
  }

  const ids = {}
  for (const match of html.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*?\bid="([^"]+)"[^>]*>/gi)) {
    const el = new MockEl(match[1])
    el.hidden = /\shidden(?:\s|>)/.test(match[0])
    ids[match[2]] = el
  }
  const intensityBtns = [...html.matchAll(/data-intensity="([^"]+)"/g)].map(m => {
    const btn = new MockEl('button')
    btn.setAttribute('data-intensity', m[1])
    return btn
  })
  const backdropBtns = [...html.matchAll(/data-backdrop="([^"]+)"/g)].map(m => {
    const btn = new MockEl('button')
    btn.setAttribute('data-backdrop', m[1])
    return btn
  })
  const scopeBtns = [...html.matchAll(/data-scope="([^"]+)"/g)].map(m => {
    const btn = new MockEl('button')
    btn.setAttribute('data-scope', m[1])
    return btn
  })
  const doc = new MockEl('document')
  doc.visibilityState = 'visible'
  doc.documentElement = new MockEl('html')
  doc.documentElement.classList.add('dark')
  doc.body = new MockEl('body')
  doc.activeElement = doc.body
  doc.createElement = tag => new MockEl(tag)
  doc.createDocumentFragment = () => new MockEl('frag')
  doc.getElementById = id => ids[id] || null
  doc.querySelectorAll = sel => {
    if (sel === '[data-intensity]') return intensityBtns
    if (sel === '[data-backdrop]') return backdropBtns
    if (sel === '[data-scope]') return scopeBtns
    return []
  }

  let rosterListener = null
  const focusCalls = []
  const win = {
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    orca: {
      on() { return () => {} },
      host: { has: () => false, call: async () => undefined },
      settings: { get: async () => true, onDidChange: () => () => {} },
      plugin: {
        request: async (method, input) => {
          if (method === 'roster.snapshot') return snapshot
          if (method === 'roster.focus') {
            focusCalls.push(input)
            onFocus?.(input)
            return { ok: true }
          }
          return null
        },
        on: (event, cb) => {
          if (event === 'roster.updated') rosterListener = cb
          return () => { if (rosterListener === cb) rosterListener = null }
        }
      }
    }
  }
  const nightIds = frame === 'panel' ? ['backdrop-night'] : ['backdrop-night-wide', 'backdrop-night-portrait']
  const dayId = frame === 'panel' ? 'backdrop-day' : 'backdrop-day-portrait'
  const stage = mountStage(win, doc, {
    initial: {
      scene: 'auto', snowEnabled: true, snowIntensity: 'normal',
      rosterScope: 'all', hudCollapsed: false, controlsCollapsed: false,
      rosterHeight: null, hudOpacity: null
    },
    nightIds,
    dayId,
    setPrefs() {}
  })
  return {
    stage,
    agentList: ids['agent-list'],
    focusCalls,
    pushUpdate(nextSnapshot) { rosterListener?.(nextSnapshot) }
  }
}

test('projectSlug normalizes NFC, strips trailing separators, preserves root, and replaces non-alnum chars', () => {
  assert.equal(projectSlug('/Users/demo/project'), '-Users-demo-project')
  assert.equal(projectSlug('/Users/demo/my app/'), '-Users-demo-my-app')
  assert.equal(projectSlug('/Users/demo/v1.2.3///'), '-Users-demo-v1-2-3')
  assert.equal(projectSlug('C:\\work\\repo\\'), 'C--work-repo')
  assert.equal(projectSlug('/'), '-')
  assert.equal(projectSlug('///'), '-')
  const nfc = '/Users/demo/음악 작업실'
  const nfd = nfc.normalize('NFD')
  assert.equal(projectSlug(nfc), projectSlug(nfd))
  assert.equal(projectSlug(nfc), '-Users-demo-------')
})

test('parseWorkflowScriptMeta statically parses quotes, comments, dynamic templates, and bounds without executing JS', () => {
  const script = `
    // export const meta = { name: 'commented out' }
    /* const meta = { name: "block comment" } */
    throw new Error('must never run');
    export /* inline */ const meta = {
      name: 'Release\\u0020Check\\x21', // trailing comment
      description: "Verify \\"all\\" \\n modules",
      extra: { nested: [1, 2, () => { return 3 }] },
      phases: [
        { title: \`Scan\` },
        { id: 2, meta: { ok: true }, title: \`Dynamic \${1 + 2}\` },
        { title: 'Verify\\tSuite' }
      ]
    };
  `
  const parsed = parseWorkflowScriptMeta(script)
  assert.equal(parsed.name, 'Release Check!')
  assert.equal(parsed.description, 'Verify "all" modules')
  assert.deepEqual(parsed.phases, [{ title: 'Scan' }, { title: 'Verify Suite' }])

  const plainConst = parseWorkflowScriptMeta(`const meta = { 'name': "A".repeat(2), description: \`Static\`, phases: [${Array.from({ length: 20 }, (_, i) => `{ title: 'P${i}' }`).join(',')}] }`)
  assert.equal(plainConst.name, null)
  assert.equal(plainConst.description, 'Static')
  assert.equal(plainConst.phases.length, 16)

  const longMeta = parseWorkflowScriptMeta(`export const meta = { name: "${'n'.repeat(120)}", description: "${'d'.repeat(200)}", phases: [{ title: "${'p'.repeat(90)}" }] }`)
  assert.equal(longMeta.name?.length, 80)
  assert.equal(longMeta.description?.length, 160)
  assert.equal(longMeta.phases[0].title.length, 64)

  const malformed = parseWorkflowScriptMeta('export const meta = { name: "unterminated')
  assert.deepEqual(malformed, { name: null, description: null, phases: [] })
})

test('parseWorkflowJournal parses lifecycle events and skips malformed lines', () => {
  const text = [
    '{not json',
    JSON.stringify({ type: 'launched', workflowId: 'wf_1' }),
    JSON.stringify({ type: 'started', agentId: 'a1', label: 'Lint\u202E code', phase: 'Audit' }),
    JSON.stringify({ type: 'started', agentId: 'a2', label: 'Fix tests', phase: 'Repair' }),
    JSON.stringify({ type: 'started', agentId: 'a3', label: 'Review', phase: 'Repair' }),
    JSON.stringify({ type: 'result', agentId: 'a1', result: { changedFiles: ['x.ts', 'y.ts'] }, toolsUsed: ['Read', 'Edit'] }),
    JSON.stringify({ type: 'failed', agentId: 'a2', toolsUsed: ['Bash'] }),
    '[]'
  ].join('\n')
  const parsed = parseWorkflowJournal(text)
  assert.equal(parsed.launched, true)
  assert.equal(parsed.started.size, 3)
  assert.equal(parsed.started.get('a1')?.label, 'Lint code')
  assert.equal(parsed.started.get('a1')?.phase, 'Audit')
  assert.equal(parsed.completed.has('a1'), true)
  assert.equal(parsed.failed.has('a2'), true)
  assert.equal(parsed.changedFilesByAgent.get('a1'), 2)
  assert.equal(parsed.lastToolByAgent.get('a1'), 'Edit')
  assert.equal(parsed.lastToolByAgent.get('a2'), 'Bash')
})

test('parseAgentTail extracts timestamps, last assistant tool_use, and SubagentStop', () => {
  const t1 = Date.parse('2026-12-22T08:00:00.000Z')
  const t2 = Date.parse('2026-12-22T08:01:30.000Z')
  const text = [
    'broken line',
    JSON.stringify({ timestamp: '2026-12-22T08:00:00.000Z', type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read' }] } }),
    JSON.stringify({ timestamp: t2, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Grep' }] } }),
    JSON.stringify({ type: 'attachment', attachment: { hookEvent: 'SubagentStop' } })
  ].join('\n')
  const parsed = parseAgentTail(text)
  assert.equal(parsed.updatedAt, t2)
  assert.equal(parsed.lastTool, 'Grep')
  assert.equal(parsed.stopped, true)
  assert.ok(t2 > t1)

  const topLevelStop = parseAgentTail(JSON.stringify({ hook_event_name: 'SubagentStop', timestamp: t1 }))
  assert.equal(topLevelStop.stopped, true)
  assert.equal(topLevelStop.updatedAt, t1)
})

test('scanLocalWorkflows reads tail-only logs > 100 KiB, enforces staleness windows, and caps agents at 16 with exact totals', async () => {
  await withTempDir(async dir => {
    const now = Date.now()
    const ws = '/Users/demo/project'
    const slug = projectSlug(ws)

    // Large agent log > 100 KiB: old tool at start should be dropped, trailing tool captured.
    const fillerLine = JSON.stringify({ type: 'user', text: 'x'.repeat(1000) })
    const earlyTool = JSON.stringify({
      timestamp: now - 60_000,
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'OldTool' }] }
    })
    const lateTool = JSON.stringify({
      timestamp: now - 5_000,
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'FinalTool' }] }
    })
    const bigLog = [earlyTool, ...Array.from({ length: 110 }, () => fillerLine), lateTool].join('\n') + '\n'
    assert.ok(Buffer.byteLength(bigLog, 'utf8') > 100 * 1024)

    // 20 started agents: 2 running, 1 failed, 17 completed (1 via SubagentStop)
    const journalLines = [JSON.stringify({ type: 'launched' })]
    for (let i = 1; i <= 20; i++) {
      journalLines.push(JSON.stringify({
        type: 'started',
        agentId: `ag${String(i).padStart(2, '0')}`,
        label: `Task ${i}`,
        phase: i <= 10 ? 'Plan' : 'Build'
      }))
    }
    for (let i = 1; i <= 16; i++) {
      journalLines.push(JSON.stringify({
        type: 'result',
        agentId: `ag${String(i).padStart(2, '0')}`,
        result: { changedFiles: ['a.ts'] },
        toolsUsed: ['Edit']
      }))
    }
    journalLines.push(JSON.stringify({ type: 'failed', agentId: 'ag17', toolsUsed: ['Bash'] }))
    const stopLog = JSON.stringify({ timestamp: now - 10_000, type: 'attachment', attachment: { hookEvent: 'SubagentStop' } }) + '\n'

    await createWorkflowFixture(dir, slug, 'sess-1', 'wf_active', {
      journalLines,
      scriptFile: '01-wf_active.js',
      scriptContent: `export const meta = { name: 'Full Pipeline', description: 'Verify build', phases: [{ title: 'Plan' }, { title: 'Build' }, { title: 'Ship' }] }`,
      agents: [
        { id: 'ag18', log: stopLog },
        { id: 'ag19', meta: { model: 'model-pro', workflowPhase: 'Build' }, log: bigLog },
        { id: 'ag20', meta: { model: 'model-fast' } }
      ]
    })

    // Fresh completed workflow
    await createWorkflowFixture(dir, slug, 'sess-1', 'wf_done', {
      journalLines: [
        JSON.stringify({ type: 'started', agentId: 'd1', label: 'Done task', phase: 'Verify' }),
        JSON.stringify({ type: 'result', agentId: 'd1', result: { changedFiles: [] }, toolsUsed: ['Read'] })
      ],
      mtime: new Date(now - 5 * 60_000)
    })

    // Fresh launched workflow
    await createWorkflowFixture(dir, slug, 'sess-1', 'wf_launch', {
      journalLines: [JSON.stringify({ type: 'launched' })],
      mtime: new Date(now - 2 * 60_000)
    })

    // Stale running (> 20m), stale completed (> 10m), stale launched (> 5m)
    await createWorkflowFixture(dir, slug, 'sess-1', 'wf_stale_run', {
      journalLines: [JSON.stringify({ type: 'started', agentId: 'sr1', label: 'Old run' })],
      mtime: new Date(now - 25 * 60_000)
    })
    await createWorkflowFixture(dir, slug, 'sess-1', 'wf_stale_done', {
      journalLines: [
        JSON.stringify({ type: 'started', agentId: 'sd1', label: 'Old done' }),
        JSON.stringify({ type: 'result', agentId: 'sd1', result: { changedFiles: [] } })
      ],
      mtime: new Date(now - 12 * 60_000)
    })
    await createWorkflowFixture(dir, slug, 'sess-1', 'wf_stale_launch', {
      journalLines: [JSON.stringify({ type: 'launched' })],
      mtime: new Date(now - 6 * 60_000)
    })

    const map = await scanLocalWorkflows([ws], { claudeProjectsDir: dir, now, timeoutMs: 2000 })
    const list = map.get(ws)
    assert.ok(list)
    assert.deepEqual(list.map(w => w.workflowId), ['wf_active', 'wf_launch', 'wf_done'])

    const active = list[0]
    assert.equal(active.name, 'Full Pipeline')
    assert.equal(active.description, 'Verify build')
    assert.equal(active.status, 'running')
    assert.equal(active.currentPhase, 'Build')
    assert.deepEqual(active.phases, [
      { title: 'Plan', status: 'completed' },
      { title: 'Build', status: 'running' },
      { title: 'Ship', status: 'pending' }
    ])
    assert.equal(active.startedAgents, 20)
    assert.equal(active.completedAgents, 18)
    assert.equal(active.runningAgents, 2)
    assert.equal(active.agents.length, 16)
    const ag19 = active.agents.find(a => a.agentId === 'ag19')
    assert.ok(ag19)
    assert.equal(ag19.lastTool, 'FinalTool')
    assert.equal(ag19.model, 'model-pro')
    assert.equal(active.agents[0].status, 'running')
    assert.equal(active.agents[1].status, 'running')
    assert.equal(active.agents[2].status, 'failed')
  })
})

test('scanLocalWorkflows rejects symlinks, writerless FIFOs, oversize files, and respects timeout/abort', async () => {
  await withTempDir(async dir => {
    const ws = '/Users/demo/secure'
    const slug = projectSlug(ws)
    const realTarget = path.join(dir, 'outside.txt')
    await writeFile(realTarget, JSON.stringify({ type: 'launched' }) + '\n', 'utf8')
    const external = await createWorkflowFixture(dir, 'outside-dir', 'session', 'wf_real', {
      journalLines: [started('outside')]
    })

    // Symlinked session dir
    const projectDir = path.join(dir, slug)
    await mkdir(projectDir, { recursive: true })
    await symlink(external.sessionDir, path.join(projectDir, 'sess-symlink'))

    // Session with symlinked workflow dir, symlinked journal, oversize journal, and symlinked script/meta/log
    const sessDir = path.join(projectDir, 'sess-real')
    const wfsDir = path.join(sessDir, 'subagents', 'workflows')
    await mkdir(wfsDir, { recursive: true })
    await symlink(external.wfDir, path.join(wfsDir, 'wf_symlink_dir'))

    const wfSymJournal = path.join(wfsDir, 'wf_sym_journal')
    await mkdir(wfSymJournal, { recursive: true })
    await symlink(realTarget, path.join(wfSymJournal, 'journal.jsonl'))

    const wfOversize = path.join(wfsDir, 'wf_oversize')
    await mkdir(wfOversize, { recursive: true })
    await writeFile(path.join(wfOversize, 'journal.jsonl'), 'a'.repeat(512 * 1024 + 32), 'utf8')

    // Valid workflow with symlinked meta, symlinked agent log, symlinked script, and oversize meta
    const { wfDir } = await createWorkflowFixture(dir, slug, 'sess-real', 'wf_mixed', {
      journalLines: [
        JSON.stringify({ type: 'started', agentId: 'a1', label: 'Good' }),
        JSON.stringify({ type: 'started', agentId: 'a2', label: 'Oversize meta' })
      ]
    })
    await symlink(realTarget, path.join(wfDir, 'agent-a1.meta.json'))
    await symlink(realTarget, path.join(wfDir, 'agent-a1.jsonl'))
    await writeFile(path.join(wfDir, 'agent-a2.meta.json'), JSON.stringify({ model: 'x', pad: 'z'.repeat(70 * 1024) }))
    const scriptsDir = path.join(sessDir, 'workflows', 'scripts')
    await mkdir(scriptsDir, { recursive: true })
    await symlink(realTarget, path.join(scriptsDir, '01-wf_mixed.js'))

    // Writerless FIFO on POSIX
    if (process.platform !== 'win32') {
      const wfFifo = path.join(wfsDir, 'wf_fifo')
      await mkdir(wfFifo, { recursive: true })
      execFileSync('mkfifo', [path.join(wfFifo, 'journal.jsonl')])
    }

    const map = await scanLocalWorkflows([ws], { claudeProjectsDir: dir, timeoutMs: 2000 })
    const list = map.get(ws)
    assert.ok(list)
    assert.deepEqual(list.map(w => w.workflowId), ['wf_mixed'])
    assert.equal(list[0].name, null)
    assert.equal(list[0].agents.find(a => a.agentId === 'a1')?.model, null)
    assert.equal(list[0].agents.find(a => a.agentId === 'a2')?.model, null)

    // Zero timeout budget returns empty map immediately
    const timedOut = await scanLocalWorkflows([ws], { claudeProjectsDir: dir, timeoutMs: 0 })
    assert.equal(timedOut.size, 0)
    assert.equal(isPartialWorkflowScan(timedOut), true)
    assert.equal(isPartialWorkflowScan(map), true)

    // Aborted signal throws immediately
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(() => scanLocalWorkflows([ws], { claudeProjectsDir: dir, signal: controller.signal }))
  })
})

test('shared/roster.js workflow helpers sanitize, format, and omit absent or invalid workflows in toRow', () => {
  assert.equal(sanitizeWorkflow(null), null)
  assert.equal(sanitizeWorkflow({ workflowId: 'wf_1', status: 'bogus' }), null)
  assert.equal(sanitizeWorkflow({ status: 'running' }), null)

  const now = 1_750_000_000_000
  const wf = sanitizeWorkflow({
    workflowId: 'wf_demo',
    name: 'Build\u202E Pipeline',
    description: 'Run checks\nnow',
    status: 'running',
    currentPhase: 'Test',
    phases: [
      { title: 'Plan', status: 'completed' },
      { title: 'Test', status: 'running' },
      { title: 'Release', status: 'pending' }
    ],
    startedAgents: 3,
    completedAgents: 1,
    runningAgents: 2,
    lastActivityAt: now - 12_000,
    lastTool: 'Bash',
    agents: [
      { agentId: 'a1', label: 'Runner', phase: 'Test', model: 'model-v1', status: 'running', lastTool: 'Bash', changedFilesCount: 2, updatedAt: now - 3_000 },
      { agentId: 'a2', label: 'BadModel', phase: 'Test', model: '/etc/passwd', status: 'failed', lastTool: null, changedFilesCount: 0, updatedAt: now - 120_000 }
    ]
  })
  assert.ok(wf)
  assert.equal(wf.name, 'Build Pipeline')
  assert.equal(wf.description, 'Run checks now')
  assert.equal(wf.agents[0].model, 'model-v1')
  assert.equal(wf.agents[1].model, null)

  assert.equal(formatWorkflowAge(0, now), '')
  assert.equal(formatWorkflowAge(NaN, now), '')
  assert.equal(formatWorkflowAge(now - 3_000, now), 'just now')
  assert.equal(formatWorkflowAge(now - 12_000, now), '12s ago')
  assert.equal(formatWorkflowAge(now - 7 * 60_000, now), '7m ago')
  assert.equal(formatWorkflowAge(now - (2 * 3600 + 5 * 60) * 1000, now), '2h 5m ago')

  assert.equal(formatWorkflowPillLabel(wf), 'wf 1/3')
  assert.equal(formatWorkflowPillLabel({ ...wf, startedAgents: 0 }), 'workflow')
  assert.equal(formatWorkflowSummary(wf, now), 'Test · 1/3 (2 run) · Bash · 12s ago')

  const entries = formatWorkflowDetailEntries(wf, now)
  assert.equal(entries[0].kind, 'meta')
  assert.equal(entries[0].text, 'Build Pipeline · Run checks now')
  assert.deepEqual(entries.slice(1, 4), [
    { kind: 'phase', text: '✓ Plan', status: 'completed' },
    { kind: 'phase', text: '▸ Test', status: 'running' },
    { kind: 'phase', text: '○ Release', status: 'pending' }
  ])
  assert.equal(entries[4].kind, 'agent')
  assert.equal(entries[4].text, 'Runner · model-v1 · running · Bash · +2 files · just now')
  assert.equal(entries[5].text, 'BadModel · failed · 2m ago')

  const withoutWf = toRow({ state: 'working', title: 'Claude' }, 'row-1')
  assert.ok(withoutWf)
  assert.equal(Object.hasOwn(withoutWf, 'workflow'), false)

  const invalidWf = toRow({ state: 'working', title: 'Claude', workflow: { status: 'invalid' } }, 'row-2')
  assert.ok(invalidWf)
  assert.equal(Object.hasOwn(invalidWf, 'workflow'), false)

  const withWf = toRow({ state: 'working', title: 'Claude', workflow: wf }, 'row-3')
  assert.ok(withWf)
  assert.equal(withWf.workflow?.workflowId, 'wf_demo')
})

test('shared/stage.js renders workflow pill, summary toggle, and detail drawer in panel and editor without firing row focus', async () => {
  const now = Date.now()
  const workflow = {
    workflowId: 'wf_ui',
    name: 'Audit',
    description: 'Check files',
    status: 'running',
    currentPhase: 'Inspect',
    phases: [
      { title: 'Prep', status: 'completed' },
      { title: 'Inspect', status: 'running' },
      { title: 'Report', status: 'pending' }
    ],
    startedAgents: 2,
    completedAgents: 1,
    runningAgents: 1,
    lastActivityAt: now - 10_000,
    lastTool: 'Grep',
    agents: [
      { agentId: 'a1', label: 'Scanner', phase: 'Inspect', model: 'model-a', status: 'running', lastTool: 'Grep', changedFilesCount: 1, updatedAt: now - 2_000 },
      { agentId: 'a2', label: 'Checker', phase: 'Prep', model: null, status: 'failed', lastTool: 'Read', changedFilesCount: 0, updatedAt: now - 30_000 }
    ]
  }
  const snap = {
    currentWorkspace: { workspaceId: 'here', displayName: 'Here', branch: 'main' },
    items: [{
      id: 'here:t1', terminalId: 't1', workspaceId: 'here', agent: 'claude',
      title: 'Claude', state: 'working', stateStartedAt: now - 60_000,
      isCurrentWorkspace: true, workflow
    }]
  }

  for (const frame of ['panel', 'editor']) {
    const { stage, agentList, focusCalls, pushUpdate } = mountMockFrame(frame, { snapshot: snap })
    await new Promise(resolve => setImmediate(resolve))
    const row = agentList.children[0]
    const pill = row.find(el => el.classList.contains('pill-workflow'))
    assert.ok(pill, `${frame}: missing workflow pill`)
    assert.equal(pill.textContent, 'wf 1/2')
    assert.ok(pill.classList.contains('is-wf-running'))

    const bar = row.find(el => el.classList.contains('agent-workflow'))
    assert.ok(bar, `${frame}: missing workflow summary bar`)
    assert.equal(bar.getAttribute('aria-expanded'), 'false')
    assert.match(bar.textContent, /Inspect/)

    // Clicking workflow bar toggles detail drawer and stops propagation (no roster.focus)
    bar.fire('click')
    assert.equal(bar.getAttribute('aria-expanded'), 'true')
    assert.equal(focusCalls.length, 0)
    const detail = row.find(el => el.classList.contains('agent-detail'))
    assert.ok(detail, `${frame}: missing workflow detail drawer`)
    assert.ok(detail.find(el => el.classList.contains('wf-meta')))
    assert.ok(detail.find(el => el.classList.contains('wf-phase-completed')))
    assert.ok(detail.find(el => el.classList.contains('wf-phase-running')))
    assert.ok(detail.find(el => el.classList.contains('wf-phase-pending')))
    assert.ok(detail.find(el => el.classList.contains('wf-agent-running')))
    assert.ok(detail.find(el => el.classList.contains('wf-agent-failed')))

    // Clicking row itself still focuses terminal
    row.fire('click')
    assert.equal(focusCalls.length, 1)

    const replace = wf => pushUpdate({ ...snap, items: [{ ...snap.items[0], workflow: wf }] })
    replace({ ...workflow, lastTool: 'Read' })
    assert.equal(bar.getAttribute('aria-expanded'), 'true')
    replace({ ...workflow, workflowId: 'wf_next' })
    assert.equal(bar.getAttribute('aria-expanded'), 'false')
    assert.equal(row.find(el => el.classList.contains('agent-detail')), null)
    bar.fire('click')
    assert.equal(bar.getAttribute('aria-expanded'), 'true')

    // Removing workflow cleans up pill, bar, and detail drawer
    pushUpdate({ ...snap, items: [{ ...snap.items[0], workflow: undefined }] })
    assert.equal(row.find(el => el.classList.contains('pill-workflow')), null)
    assert.equal(row.find(el => el.classList.contains('agent-workflow')), null)
    assert.equal(row.find(el => el.classList.contains('agent-detail')), null)

    stage.dispose()
  }
})

test('worker/index.ts attaches workflows, merges host children, polls at active/idle rates, and ignores non-abort workflow scan errors', async () => {
  const now = Date.now()
  const wsPath = '/Users/demo/Workspace/here'
  const context = { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] }
  const host = mockHost({
    results: {
      'workspace.readContext': context,
      'workspace.list': {
        workspaces: [{
          id: 'here', name: 'Here', kind: 'worktree', path: wsPath, project: 'Snow',
          branch: 'main', hostId: 'local', status: { state: 'working', terminalCount: 1, lastActivityAt: 0, unread: false }
        }],
        truncated: false
      },
      'agents.list': { agents: [] }
    }
  })

  let currentAgents = [
    {
      terminalId: 't-claude', title: 'Claude', agent: 'claude', state: 'working', stateStartedAt: 100,
      workingMode: 'monitoring',
      children: [{ kind: 'workflow', description: 'Host desc', state: 'working', operation: { toolName: 'HostTool' }, observedAt: now }]
    },
    {
      terminalId: 't-host-only', title: 'Other', agent: 'claude', state: 'working', stateStartedAt: 90,
      children: [{ kind: 'workflow', description: 'Only host', state: 'done', operation: { toolName: 'Read' }, observedAt: now - 1000 }]
    }
  ]

  let wfMap = new Map([[wsPath, [{
    workflowId: 'wf_1', name: 'Local', description: null, status: 'running',
    currentPhase: 'Phase A', phases: [{ title: 'Phase A', status: 'running' }],
    startedAgents: 2, completedAgents: 1, runningAgents: 1,
    lastActivityAt: now - 1000, lastTool: 'Edit', agents: []
  }]]])
  let wfScans = 0

  main.setDelegatedScanner(() => [])
  main.setWorkflowScanner(() => {
    wfScans++
    return wfMap
  })
  main.setPollIntervalMs(20)
  main.setIdlePollIntervalMs(200)
  mock.timers.enable({ apis: ['setTimeout'] })

  const advance = async (steps) => {
    for (let i = 0; i < steps; i++) {
      mock.timers.tick(20)
      await new Promise(resolve => setImmediate(resolve))
    }
  }

  let worker
  try {
    worker = await mountWorker({
      ...main,
      default: (orca) => {
        const call = async (method, ...args) => {
          const res = await orca.host.call(method, ...args)
          return method === 'agents.list' ? { ...res, agents: currentAgents } : res
        }
        main.default({ ...orca, host: { ...orca.host, call } })
      }
    }, { host })

    const snap1 = await worker.request('roster.snapshot')
    assert.equal(snap1.degraded, false)
    const primary = snap1.items.find(i => i.terminalId === 't-claude')
    assert.ok(primary?.workflow)
    assert.equal(primary.workflow.workflowId, 'wf_1')
    assert.equal(primary.workflow.description, 'Host desc')
    assert.equal(primary.workflow.lastTool, 'HostTool')
    assert.equal(primary.workflow.lastActivityAt, now)

    const hostOnly = snap1.items.find(i => i.terminalId === 't-host-only')
    assert.ok(hostOnly?.workflow)
    assert.equal(hostOnly.workflow.workflowId, 'host:t-host-only')
    assert.equal(hostOnly.workflow.status, 'completed')
    assert.equal(hostOnly.workflow.description, 'Only host')

    // Drain initial workspace.changed debounce
    await advance(15)
    const postsBefore = worker.posts.length
    const scansWhileActive = wfScans
    await advance(10)
    // Active 20ms cadence should poll ~10 times in 200ms
    assert.ok(wfScans - scansWhileActive >= 8, `expected active polling cadence, got ${wfScans - scansWhileActive}`)

    // Phase / tool change emits roster.updated
    wfMap = new Map([[wsPath, [{
      workflowId: 'wf_1', name: 'Local', description: null, status: 'running',
      currentPhase: 'Phase B', phases: [{ title: 'Phase B', status: 'running' }],
      startedAgents: 2, completedAgents: 1, runningAgents: 1,
      lastActivityAt: now + 1000, lastTool: 'Bash', agents: []
    }]]])
    await advance(20)
    assert.ok(worker.posts.length > postsBefore)
    const updated = worker.posts[worker.posts.length - 1].payload
    assert.equal(updated.items.find(i => i.terminalId === 't-claude')?.workflow?.currentPhase, 'Phase B')

    // Completing workflow switches back to 200ms idle poll cadence
    currentAgents = [{ terminalId: 't-claude', title: 'Claude', agent: 'claude', state: 'done', stateStartedAt: 100 }]
    wfMap = new Map([[wsPath, [{
      workflowId: 'wf_1', name: 'Local', description: null, status: 'completed',
      currentPhase: 'Phase B', phases: [{ title: 'Phase B', status: 'completed' }],
      startedAgents: 2, completedAgents: 2, runningAgents: 0,
      lastActivityAt: now + 2000, lastTool: 'Bash', agents: []
    }]]])
    await advance(25)
    const scansWhenIdle = wfScans
    await advance(20) // 400ms -> ~2 idle polls
    assert.ok(wfScans - scansWhenIdle <= 3, `expected idle polling backoff, got ${wfScans - scansWhenIdle}`)

    // Non-abort workflow scanner error leaves degraded === false
    main.setWorkflowScanner(() => { throw new Error('disk unreadable') })
    const snapErr = await worker.request('roster.snapshot')
    assert.equal(snapErr.degraded, false)
  } finally {
    await worker?.deactivate()
    mock.timers.reset()
    main.setDelegatedScanner(null)
    main.setWorkflowScanner(null)
    main.setPollIntervalMs(null)
    main.setIdlePollIntervalMs(null)
  }
})

test('workflow text and counters stay consistent for incomplete input', () => {
  assert.equal(cleanWorkflowText('  A\tB\u202e C ', 4), 'A B')
  assert.equal(cleanWorkflowText(12, 10), null)
  for (const [status, startedAgents, completedAgents, expected] of [
    ['running', 4, 1, [4, 1, 3]],
    ['completed', 2, 7, [2, 2, 0]],
    ['launched', 0, 0, [0, 0, 0]],
    ['running', undefined, 3, [0, 0, 0]]
  ]) {
    const wf = sanitizeWorkflow({ workflowId: 'wf_counts', status, startedAgents, completedAgents, runningAgents: 42 })
    assert.deepEqual([wf.startedAgents, wf.completedAgents, wf.runningAgents], expected)
  }
})

test('nested script templates stop at the parser depth limit', () => {
  const nested = '`${'.repeat(9000) + '0' + '}`'.repeat(9000)
  for (const key of ['name', 'extra']) {
    const meta = parseWorkflowScriptMeta(`const meta = { ${key}: ${nested}, description: "unreachable" }`)
    assert.deepEqual(meta, { name: null, description: null, phases: [] })
  }
})

const started = agentId => JSON.stringify({ type: 'started', agentId })
const stopLine = JSON.stringify({ hookEvent: 'SubagentStop' }) + '\n'
const testPath = '/demo/project'

test('129 SubagentStop logs finish every agent while the drawer stays capped', async () => {
  await withTempDir(async dir => {
    const agents = Array.from({ length: 129 }, (_, i) => ({ id: String(i), log: stopLine }))
    await createWorkflowFixture(dir, projectSlug(testPath), 'session', 'wf_many', {
      journalLines: agents.map(a => started(a.id)), agents
    })
    const map = await scanLocalWorkflows([testPath], { claudeProjectsDir: dir, timeoutMs: 2000 })
    assert.equal(isPartialWorkflowScan(map), false)
    const [wf] = map.get(testPath)
    assert.deepEqual([wf.startedAgents, wf.completedAgents, wf.runningAgents], [129, 129, 0])
    assert.equal(wf.status, 'completed')
    assert.equal(wf.agents.length, 16)
  })
})

test('finished logs have their own inspection allowance after 129 pending agents', async () => {
  await withTempDir(async dir => {
    const pending = Array.from({ length: 129 }, (_, i) => ({ id: String(i), log: stopLine }))
    const now = Date.now()
    const finished = Array.from({ length: 33 }, (_, i) => ({
      id: 'done' + i, log: JSON.stringify({
        type: 'assistant', timestamp: now - 33000 + i * 1000, content: [{ type: 'tool_use', name: 'Tool' + i }]
      })
    }))
    const journalLines = [
      ...pending.map(a => started(a.id)),
      ...finished.map(a => JSON.stringify({ type: 'result', agentId: a.id }))
    ]
    await createWorkflowFixture(dir, projectSlug(testPath), 'session', 'wf_caps', {
      journalLines, agents: [...pending, ...finished], mtime: new Date(now - 40000)
    })
    const [wf] = (await scanLocalWorkflows([testPath], { claudeProjectsDir: dir, timeoutMs: 3000 })).get(testPath)
    assert.equal(wf.runningAgents, 0)
    assert.equal(wf.completedAgents, 162)
    assert.equal(wf.lastTool, 'Tool31')
  })
})

test('64 KiB tail keeps an aligned first record and skips a partial one', async () => {
  await withTempDir(async dir => {
    const tail = stopLine.padEnd(65536, '\n')
    assert.equal(Buffer.byteLength(tail), 65536)
    await createWorkflowFixture(dir, projectSlug(testPath), 'session', 'wf_tail', {
      journalLines: [started('exact'), started('partial')],
      agents: [{ id: 'exact', log: '{}\n' + tail }, { id: 'partial', log: 'junk' + tail }]
    })
    const [wf] = (await scanLocalWorkflows([testPath], { claudeProjectsDir: dir })).get(testPath)
    assert.equal(wf.agents.find(a => a.agentId === 'exact').status, 'completed')
    assert.equal(wf.agents.find(a => a.agentId === 'partial').status, 'running')
  })
})

test('tool selection uses agent timestamps independently of a more recent journal', async () => {
  await withTempDir(async dir => {
    const now = Date.now()
    const tool = (id, timestamp) => ({
      id, log: JSON.stringify({ type: 'assistant', timestamp, content: [{ type: 'tool_use', name: id }] })
    })
    const { journalPath } = await createWorkflowFixture(dir, projectSlug(testPath), 'session', 'wf_tool', {
      journalLines: [started('Read'), started('Edit')],
      agents: [tool('Read', now - 5000), tool('Edit', now - 2000)], mtime: new Date(now - 10000)
    })
    await utimes(journalPath, new Date(now), new Date(now))
    const [wf] = (await scanLocalWorkflows([testPath], { claudeProjectsDir: dir })).get(testPath)
    assert.equal(wf.lastTool, 'Edit')
    assert.ok(Math.abs(wf.lastActivityAt - now) < 2)
  })
})

test('project root and both intermediate workflow directories reject symbolic links', async () => {
  await withTempDir(async dir => {
    const root = path.join(dir, 'projects')
    const slug = projectSlug(testPath)
    const { sessionDir } = await createWorkflowFixture(root, slug, 'valid', 'wf_link', {
      journalLines: [started('a')]
    })
    const external = path.join(dir, 'external')
    await mkdir(path.join(external, 'scripts'), { recursive: true })
    await writeFile(path.join(external, 'scripts', '01-wf_link.js'), 'const meta = { name: "outside" }')
    await symlink(external, path.join(sessionDir, 'workflows'), 'dir')
    const subagents = path.join(root, slug, 'linked', 'subagents')
    await mkdir(subagents, { recursive: true })
    await symlink(path.join(sessionDir, 'subagents', 'workflows'), path.join(subagents, 'workflows'), 'dir')
    const map = await scanLocalWorkflows([testPath], { claudeProjectsDir: root })
    assert.deepEqual(map.get(testPath).map(w => w.name), [null])
    const alias = path.join(dir, 'alias')
    await symlink(root, alias, 'dir')
    assert.equal((await scanLocalWorkflows([testPath], { claudeProjectsDir: alias })).size, 0)
  })
})

test('shared deadline returns collected results during a blocked read and handles late failure', async t => {
  await withTempDir(async dir => {
    await createWorkflowFixture(dir, projectSlug(testPath), 'session', 'wf_first', { journalLines: [started('a')] })
    const other = '/demo/slow'
    const slowPath = path.join(dir, projectSlug(other))
    const original = fs.promises.lstat
    const pending = Promise.withResolvers()
    let blocked = false
    const stub = t.mock.method(fs.promises, 'lstat', (file, ...args) => {
      if (file !== slowPath) return original(file, ...args)
      blocked = true
      return pending.promise
    })
    syncBuiltinESMExports()
    const watchdog = setTimeout(() => pending.reject(new Error('read stalled')), 1000)
    try {
      const start = performance.now()
      const map = await scanLocalWorkflows([testPath, other], { claudeProjectsDir: dir, timeoutMs: 100 })
      const elapsed = performance.now() - start
      assert.ok(blocked)
      assert.equal(isPartialWorkflowScan(map), true)
      assert.ok(elapsed >= 80 && elapsed < 400, `elapsed ${elapsed} ms`)
      assert.equal(map.get(testPath)[0].workflowId, 'wf_first')
      const caller = new AbortController()
      const scan = scanLocalWorkflows([other], { claudeProjectsDir: dir, timeoutMs: 1000, signal: caller.signal })
      await new Promise(resolve => setTimeout(resolve, 10))
      caller.abort()
      await assert.rejects(scan, { name: 'AbortError' })
      pending.reject(new Error('late read failure'))
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(map.size, 1)
    } finally {
      clearTimeout(watchdog)
      pending.resolve(null)
      stub.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

function rowFor(sessionId, extra = {}) {
  return { terminalId: sessionId, title: sessionId, agent: 'claude', sessionId, state: 'working', stateStartedAt: 1, ...extra }
}

function localWorkflow(extra = {}) {
  return sanitizeWorkflow({
    workflowId: 'wf_local', status: 'running', lastActivityAt: Date.now() - 5000,
    startedAgents: 1, completedAgents: 0, currentPhase: 'Build',
    phases: [{ title: 'Build', status: 'running' }],
    agents: [{ agentId: 'agent', status: 'running', model: 'model-a', phase: 'Build' }],
    ...extra
  })
}

async function withWorker(rows, scanner, run) {
  const host = mockHost({ results: {
    'workspace.list': {
      workspaces: [...rows.keys()].map(path => ({
        id: path, name: path, kind: 'worktree', path, project: 'Demo', branch: 'main', hostId: 'local',
        status: { state: 'working', terminalCount: 1, lastActivityAt: 0, unread: false }
      })),
      truncated: false
    },
    'agents.list': { agents: [] }
  } })
  main.setDelegatedScanner(() => [])
  main.setWorkflowScanner(scanner)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  let worker
  try {
    worker = await mountWorker({
      ...main,
      default: orca => {
        const call = async (method, ...args) => {
          const result = await orca.host.call(method, ...args)
          if (method !== 'agents.list') return result
          return { ...result, agents: await rows.get(args[0].workspaceId) ?? [] }
        }
        main.default({ ...orca, host: { ...orca.host, call } })
      }
    }, { host })
    // Let the initial workspace replay finish before measuring poll changes.
    await tick(250)
    await run(worker, () => worker.request('roster.snapshot'))
  } finally {
    await worker?.deactivate()
    mock.timers.reset()
    main.setWorkflowScanner(null)
    main.setDelegatedScanner(null)
  }
}

async function tick(ms) {
  mock.timers.tick(ms)
  await new Promise(resolve => setImmediate(resolve))
}

test('scan failure preserves cached workflows during polling, panel reads and host refreshes', async () => {
  const wf = localWorkflow()
  let scans = 0, fail = false
  const scanner = () => {
    scans++
    if (fail) throw new Error('temporary read error')
    return new Map([[testPath, [wf]]])
  }
  await withWorker(new Map([[testPath, [rowFor('owner')]]]), scanner, async (worker, read) => {
    assert.deepEqual((await read()).items[0].workflow, wf)
    const initialScans = scans, initialPosts = worker.posts.length
    fail = true
    await tick(3000)
    await tick(250)
    assert.equal(scans, initialScans + 1)
    assert.equal(worker.posts.length, initialPosts)
    const cached = await read()
    assert.equal(cached.degraded, false)
    assert.deepEqual(cached.items[0].workflow, wf)
    assert.ok(worker.logs.some(log => log.includes('Workflow scan failed')))
    await worker.emit('agent.status.changed', { workspaceId: testPath, state: 'working', paneKey: 'owner', receivedAt: 1 })
    await tick(250)
    assert.deepEqual(worker.posts.at(-1).payload.items[0].workflow, wf)
    assert.equal(worker.posts.at(-1).payload.degraded, false)
    const baseline = scans
    await tick(3000)
    await tick(3000)
    assert.equal(scans, baseline + 2)
    fail = false
    await tick(3000)
    await tick(250)
    assert.equal(worker.posts.length, initialPosts + 1)
    main.setWorkflowScanner(() => { throw new DOMException('stopped', 'AbortError') })
    await assert.rejects(read, { name: 'AbortError' })
  })
})

test('host-only running and launched children retain the default 3 second cadence', async () => {
  for (const state of ['running', 'launched']) {
    const child = { kind: 'workflow', state, observedAt: Date.now() }
    const rows = new Map([[testPath, [rowFor('host', { children: [child] })]]])
    let scans = 0
    await withWorker(rows, () => { scans++; return new Map() }, async (_, read) => {
      assert.equal((await read()).items[0].workflow.status, state)
      const initial = scans
      for (let i = 0; i < 4; i++) {
        await tick(2999)
        assert.equal(scans, initial + i)
        await tick(1)
        assert.equal(scans, initial + i + 1)
      }
    })
  }
})

test('host children expire by status and only newer terminal observations finish a local workflow', async () => {
  const now = Date.now()
  const childRow = (state, observedAt) => rowFor(state, { children: [{ kind: 'workflow', state, observedAt }] })
  const rows = new Map([[testPath, [
    childRow('running', now - 21 * 60000), childRow('completed', now - 11 * 60000),
    childRow('launched', now - 6 * 60000), childRow('working', 0)
  ]]])
  let locals = []
  await withWorker(rows, () => new Map([[testPath, locals]]), async (_, read) => {
    const stale = await read()
    assert.deepEqual(stale.items.filter(i => i.workflow).map(i => i.sessionId), ['working'])
    const wf = localWorkflow({ lastActivityAt: now - 30000 })
    locals = [wf]
    for (const terminal of ['completed', 'failed']) {
      rows.set(testPath, [childRow(terminal, now)])
      const merged = (await read()).items[0].workflow
      assert.equal(merged.status, 'completed')
      assert.equal(merged.lastActivityAt, now)
      assert.equal(merged.runningAgents, 0)
      assert.equal(merged.completedAgents, wf.startedAgents)
      assert.equal(merged.agents[0].status, 'completed')
      assert.equal(merged.phases[0].status, 'completed')
      rows.set(testPath, [childRow(terminal, wf.lastActivityAt)])
      assert.equal((await read()).items[0].workflow.status, 'running')
    }
    assert.equal(wf.agents[0].status, 'running')
  })
})

test('session ownership is global across slug aliases and excludes other engines', async () => {
  await withTempDir(async dir => {
    const alias = '/demo-project'
    const slug = projectSlug(testPath)
    assert.equal(projectSlug(alias), slug)
    for (const id of ['wf_first', 'wf_second']) {
      await createWorkflowFixture(dir, slug, 'A', id, { journalLines: [started('a')] })
    }
    const map = await scanLocalWorkflows([testPath, alias], { claudeProjectsDir: dir })
    const other = rowFor('A', { agent: 'other', terminalId: 'other', workingMode: 'monitoring' })
    const rows = new Map([
      [testPath, [other, rowFor('B', { workingMode: 'monitoring' })]],
      [alias, [rowFor('A')]]
    ])
    await withWorker(rows, () => map, async (_, read) => {
      const owners = async () => (await read()).items.filter(i => i.workflow).map(i => i.terminalId)
      assert.deepEqual(await owners(), ['A'])
      rows.set(testPath, [rowFor('B', { state: 'waiting' })])
      assert.deepEqual(await owners(), ['A'])
      rows.set(testPath, [other])
      rows.set(alias, [])
      assert.deepEqual(await owners(), [])
      rows.set(testPath, [rowFor('different-id')])
      rows.set(alias, [rowFor('another-id')])
      for (const list of map.values()) list.splice(1)
      const shared = (await read()).items.filter(i => i.workflow)
      assert.equal(shared.length, 1)
      assert.equal(shared[0].agent, 'claude')
    })
  })
})

test('all fallback passes prefer active workflows and ignore untrusted session fields', async () => {
  const first = localWorkflow({ workflowId: 'wf_done', status: 'completed', completedAgents: 1 })
  const rows = new Map()
  rows.set(testPath, [])
  let active = localWorkflow()
  await withWorker(rows, () => new Map([[testPath, [{ ...first, sessionId: 'B' }, active]]]), async (_, read) => {
    for (const status of ['running', 'launched']) {
      active = localWorkflow({ status })
      for (const extra of [{ workingMode: 'monitoring' }, {}, { state: 'waiting' }]) {
        rows.set(testPath, [rowFor('B', extra)])
        assert.equal((await read()).items[0].workflow.workflowId, active.workflowId)
      }
    }
  })
})

test('poll publishes each visible workflow change even with fixed totals and activity time', async () => {
  const wf = localWorkflow()
  const rows = new Map([[testPath, [rowFor('owner')]]])
  await withWorker(rows, () => new Map([[testPath, [wf]]]), async (worker, read) => {
    await read()
    const baseline = worker.posts.length
    const changes = [
      [wf.agents[0], 'model', 'model-b'], [wf.agents[0], 'changedFilesCount', 7],
      [wf.agents[0], 'lastTool', 'Read'], [wf.agents[0], 'status', 'failed'],
      [wf.agents[0], 'agentId', 'another'], [wf, 'name', 'Updated'], [wf, 'description', 'New text'],
      [wf.phases[0], 'title', 'Review'], [wf.phases[0], 'status', 'completed']
    ]
    for (const [index, [obj, key, value]] of changes.entries()) {
      obj[key] = value
      await tick(3000)
      await tick(250)
      assert.equal(worker.posts.length, baseline + index + 1, key)
      assert.equal(worker.posts.at(-1).event, 'roster.updated')
      assert.deepEqual(worker.posts.at(-1).payload.items[0].workflow, wf)
    }
  })
})

test('a scan reports more than 512 pending inspections as partial', async () => {
  await withTempDir(async dir => {
    await createWorkflowFixture(dir, projectSlug(testPath), 'A', 'wf_limit', {
      journalLines: Array.from({ length: 513 }, (_, i) => started(String(i)))
    })
    const map = await scanLocalWorkflows([testPath], { claudeProjectsDir: dir })
    assert.equal(isPartialWorkflowScan(map), true)
    const [wf] = map.get(testPath)
    assert.deepEqual([wf.startedAgents, wf.runningAgents, wf.agents.length], [513, 513, 16])
  })
})

test('host polling posts completion or expiry once and switches to idle without events', async () => {
  for (const expires of [false, true]) {
    const child = { kind: 'workflow', state: 'running', observedAt: Date.now() - (expires ? 20 * 60000 - 5000 : 0) }
    const rows = new Map([[testPath, [rowFor('host', { children: [child] })]]])
    let scans = 0
    await withWorker(rows, () => { scans++; return new Map() }, async (worker, read) => {
      assert.equal((await read()).items[0].workflow.status, 'running')
      const baseline = worker.posts.length
      await tick(3000)
      assert.equal(worker.posts.length, baseline)
      if (!expires) Object.assign(child, { state: 'completed', observedAt: Date.now() })
      await tick(3000)
      assert.equal(worker.posts.length, baseline + 1)
      const post = worker.posts.at(-1)
      assert.equal(post.event, 'roster.updated')
      assert.equal(post.payload.items[0].workflow?.status, expires ? undefined : 'completed')
      const idle = scans
      await tick(9999)
      assert.equal(scans, idle)
      await tick(1)
      assert.equal(scans, idle + 1)
      assert.equal(worker.posts.length, baseline + 1)
    })
  }
})

test('a panel read publishes a host tool change once even without a timestamp', async () => {
  const child = { kind: 'workflow', state: 'running', operation: { toolName: 'Read' } }
  const rows = new Map([[testPath, [rowFor('host', { children: [child] })]]])
  await withWorker(rows, () => new Map(), async (worker, read) => {
    await read()
    const baseline = worker.posts.length
    await tick(3000)
    assert.equal(worker.posts.length, baseline)
    child.operation.toolName = 'Edit'
    await read()
    await read()
    await tick(3000)
    assert.equal(worker.posts.length, baseline + 1)
    assert.equal(worker.posts.at(-1).payload.items[0].workflow.lastTool, 'Edit')
  })
})

test('a journal read error preserves its owner and overlays other sessions with fresh data', async t => {
  await withTempDir(async dir => {
    const fixture = id => createWorkflowFixture(dir, projectSlug(testPath), id, 'wf_shared', { journalLines: [started(id)] })
    const a = await fixture('A')
    const b = await fixture('B')
    const scan = () => scanLocalWorkflows([testPath], { claudeProjectsDir: dir })
    const initial = await scan()
    await writeFile(b.journalPath, JSON.stringify({ type: 'result', agentId: 'B' }))
    const original = fs.promises.open
    const stub = t.mock.method(fs.promises, 'open', async (file, ...args) => {
      if (file === a.journalPath) throw Object.assign(new Error('temporary read failure'), { code: 'EIO' })
      return original(file, ...args)
    })
    syncBuiltinESMExports()
    let partial
    try { partial = await scan() }
    finally { stub.mock.restore(); syncBuiltinESMExports() }
    assert.equal(isPartialWorkflowScan(partial), true)
    assert.equal(partial.get(testPath).length, 1)
    const rows = new Map([[testPath, [rowFor('A'), rowFor('B')]]])
    let current = initial
    await withWorker(rows, () => current, async (worker, read) => {
      const before = await read()
      assert.deepEqual(before.items.map(i => i.workflow.status), ['running', 'running'])
      current = partial
      await tick(3000)
      await tick(250)
      const after = worker.posts.at(-1).payload
      assert.deepEqual(after.items.map(i => [i.sessionId, i.workflow.status]), [['A', 'running'], ['B', 'completed']])
      const count = worker.posts.length
      await tick(3000)
      await tick(250)
      assert.equal(worker.posts.length, count)
      current = await scan()
      assert.equal(isPartialWorkflowScan(current), false)
      assert.equal((await read()).items[0].workflow.status, 'running')
    })
  })
})

test('persistent scan failures prune the cached workflow on the first poll past its lifetime', async () => {
  const wf = localWorkflow({ lastActivityAt: Date.now() - (20 * 60000 - 5000) })
  const rows = new Map([[testPath, [rowFor('owner')]]])
  let failed = false, scans = 0
  await withWorker(rows, () => {
    scans++
    if (failed) throw new Error('unavailable')
    return new Map([[testPath, [wf]]])
  }, async (worker, read) => {
    await read()
    const baseline = worker.posts.length
    failed = true
    await tick(3000)
    assert.deepEqual((await read()).items[0].workflow, wf)
    assert.equal(worker.posts.length, baseline)
    await tick(3000)
    await tick(250)
    assert.equal(worker.posts.length, baseline + 1)
    assert.equal(worker.posts.at(-1).payload.items[0].workflow, undefined)
    const idle = scans
    await tick(9999)
    assert.equal(scans, idle)
  })
})

test('host freshness controls local completion, reopening and poll backoff', async () => {
  const now = Date.now()
  const child = { kind: 'workflow', state: 'completed', observedAt: now - 11 * 60000 }
  const rows = new Map([[testPath, [rowFor('owner', { children: [child] })]]])
  const running = localWorkflow({ lastActivityAt: now - 12 * 60000 })
  let local = running, scans = 0
  await withWorker(rows, () => { scans++; return new Map([[testPath, [local]]]) }, async (worker, read) => {
    assert.deepEqual((await read()).items[0].workflow, running)
    local = localWorkflow({ status: 'completed', completedAgents: 1 })
    for (const state of ['running', 'launched']) {
      Object.assign(child, { state, observedAt: now, operation: { toolName: 'Edit' } })
      const wf = (await read()).items[0].workflow
      assert.deepEqual([wf.status, wf.lastActivityAt, wf.lastTool], [state, now, 'Edit'])
      assert.deepEqual([wf.runningAgents, wf.completedAgents], state === 'running' ? [1, 0] : [0, 1])
    }
    local = running
    child.state = 'running'
    await read()
    const baseline = worker.posts.length
    Object.assign(child, { state: 'completed', observedAt: now + 1 })
    await tick(3000)
    assert.equal(worker.posts.length, baseline + 1)
    const wf = worker.posts.at(-1).payload.items[0].workflow
    assert.deepEqual([wf.status, wf.runningAgents, wf.lastActivityAt], ['completed', 0, now + 1])
    const idle = scans
    await tick(9999)
    assert.equal(scans, idle)
    await tick(1)
    assert.equal(scans, idle + 1)
    assert.equal(worker.posts.length, baseline + 1)
  })
})

test('host children belong to a single Claude terminal per session or explicit child id', async () => {
  const child = { kind: 'workflow', state: 'working', observedAt: Date.now() }
  const rows = new Map([[testPath, [
    rowFor('other', { agent: 'other', children: [child] }),
    rowFor('shared', { terminalId: 'one', children: [child] }),
    rowFor('shared', { terminalId: 'two', children: [child] })
  ]]])
  await withWorker(rows, () => new Map(), async (_, read) => {
    const owners = async () => (await read()).items.filter(item => item.workflow)
    const items = await owners()
    assert.deepEqual(items.map(item => item.workflow.workflowId), ['host:shared'])
    assert.equal(items[0].agent, 'claude')
    for (const key of ['id', 'providerId']) {
      rows.set(testPath, ['A', 'B'].map(id => rowFor(id, { children: [{ ...child, [key]: 'same' }] })))
      assert.equal((await owners()).length, 1)
    }
  })
})

test('canonical path checks reject a session redirected after its directory check', async t => {
  await withTempDir(async dir => {
    const slug = projectSlug(testPath)
    const root = path.join(dir, 'projects')
    const session = path.join(root, slug, 'A')
    await mkdir(session, { recursive: true })
    const outside = await createWorkflowFixture(dir, 'outside', 'B', 'wf_external', { journalLines: [started('B')] })
    const original = fs.promises.realpath
    let swapped = false
    const stub = t.mock.method(fs.promises, 'realpath', async (file, ...args) => {
      if (file === session && !swapped) {
        await fs.promises.rename(session, path.join(dir, 'original'))
        await symlink(outside.sessionDir, session, 'dir')
        swapped = true
      }
      return original(file, ...args)
    })
    syncBuiltinESMExports()
    try {
      const map = await scanLocalWorkflows([testPath], { claudeProjectsDir: root })
      assert.ok(swapped)
      assert.equal(map.size, 0)
    } finally {
      stub.mock.restore()
      syncBuiltinESMExports()
    }
  })
})

test('journal reads reject a replaced parent or a file growing past its cap', async t => {
  for (const replaceParent of [true, false]) {
    await withTempDir(async dir => {
      const { wfDir, journalPath } = await createWorkflowFixture(dir, projectSlug(testPath), 'A', 'wf_change', {
        journalLines: [started('a')]
      })
      let changed = false
      const original = fs.promises.open
      const stub = t.mock.method(fs.promises, 'open', async (file, ...args) => {
        const handle = await original(file, ...args)
        if (file !== journalPath) return handle
        const read = handle.read.bind(handle)
        handle.read = async (...params) => {
          const result = await read(...params)
          if (!changed) {
            if (replaceParent) {
              await fs.promises.rename(wfDir, path.join(dir, 'old'))
              await mkdir(wfDir)
            } else {
              await fs.promises.appendFile(journalPath, ' '.repeat(512 * 1024))
            }
            changed = true
          }
          return result
        }
        return handle
      })
      syncBuiltinESMExports()
      try {
        const map = await scanLocalWorkflows([testPath], { claudeProjectsDir: dir })
        assert.ok(changed)
        assert.equal(map.size, 0)
        assert.equal(isPartialWorkflowScan(map), true)
      } finally {
        stub.mock.restore()
        syncBuiltinESMExports()
      }
    })
  }
})

test('a late host poll cannot replace a newer panel snapshot', async () => {
  const row = state => rowFor('host', { children: [{ kind: 'workflow', state, observedAt: Date.now() }] })
  const rows = new Map([[testPath, [row('running')]]])
  await withWorker(rows, () => new Map(), async (worker, read) => {
    await read()
    const baseline = worker.posts.length
    const pending = Promise.withResolvers()
    const calls = worker.host.callsOf('agents.list').length
    rows.set(testPath, pending.promise)
    await tick(3000)
    assert.equal(worker.host.callsOf('agents.list').length, calls + 1)
    rows.set(testPath, [row('completed')])
    assert.equal((await read()).items[0].workflow.status, 'completed')
    pending.resolve([row('running')])
    await tick(0)
    await read()
    assert.equal(worker.posts.length, baseline + 1)
    assert.equal(worker.posts.at(-1).payload.items[0].workflow.status, 'completed')
  })
})
