import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { cleanWorkflowText, compareText, sanitizeModel } from '../shared/roster.js'

export type WorkflowAgentSummary = {
  agentId: string; label: string; phase: string | null; model: string | null
  status: 'running' | 'completed' | 'failed'; lastTool: string | null
  changedFilesCount: number; updatedAt: number
}
export type WorkflowPhaseSummary = { title: string; status: 'completed' | 'running' | 'pending' }
export type WorkflowSummary = {
  workflowId: string; name: string | null; description: string | null
  status: 'running' | 'completed' | 'launched'; currentPhase: string | null
  phases: WorkflowPhaseSummary[]; startedAgents: number; completedAgents: number
  runningAgents: number; lastActivityAt: number; lastTool: string | null
  agents: WorkflowAgentSummary[]
}
export type WorkflowScanner = (
  workspacePaths: string[], signal?: AbortSignal
) => Promise<Map<string, WorkflowSummary[]>> | Map<string, WorkflowSummary[]>

type ScriptMeta = { name: string | null; description: string | null; phases: { title: string }[] }
type JournalEntry = { agentId: string; label: string; phase: string | null; order: number }
type ParsedJournal = {
  launched: boolean; started: Map<string, JournalEntry>; completed: Set<string>; failed: Set<string>
  changedFilesByAgent: Map<string, number>; lastToolByAgent: Map<string, string>
}
type AgentTail = { updatedAt: number; lastTool: string | null; stopped: boolean }
type ScanOptions = { claudeProjectsDir?: string; now?: number; timeoutMs?: number; signal?: AbortSignal }
type AgentMeta = { model: string | null; description: string | null; phase: string | null }
type ScanState = { partial: boolean; deadline: number; signal: AbortSignal }
type Identity = { dev: number; ino: number }
type DirPath = { path: string; real: string }
type DirEntry = DirPath & Identity & { name: string; mtimeMs: number }

const MAX_TIMER_MS = 2_147_483_647, DEFAULT_TIMEOUT_MS = 500
const MAX_JOURNAL_BYTES = 524_288, MAX_SMALL_BYTES = 65_536
const MAX_SESSIONS = 16, MAX_WORKFLOWS = 8, MAX_SUMMARY_ITEMS = 16
const MAX_INFLIGHT_INSPECTIONS = 512, MAX_FINISHED_INSPECTIONS = 32
const MAX_PARSE_DEPTH = 64
export const STALE_MS = { running: 20 * 60_000, completed: 10 * 60_000, launched: 5 * 60_000 } as const
const AGENT_RANK = { running: 0, failed: 1, completed: 2 } as const
const WORKFLOW_RANK = { running: 0, launched: 1, completed: 2 } as const
const ESC_MAP: Record<string, string> = { n: '\n', r: '\r', t: '\t' }
const SAFE_AGENT_ID = /^[A-Za-z0-9._-]+$/
const sessionIds = new WeakMap<WorkflowSummary, string>()

const partialScans = new WeakSet<Map<string, WorkflowSummary[]>>()

export function isPartialWorkflowScan(map: Map<string, WorkflowSummary[]>): boolean {
  return partialScans.has(map)
}

export function workflowSessionId(wf: WorkflowSummary): string | null { return sessionIds.get(wf) ?? null }

export function normalizeWorkspacePath(workspacePath: string): string {
  const nfc = workspacePath.normalize('NFC')
  return nfc.replace(/[/\\]+$/, '') || (nfc.length > 0 && (nfc[0] === '/' || nfc[0] === '\\') ? '/' : '')
}

function slugForForm(workspacePath: string, form: 'NFC' | 'NFD'): string {
  const norm = workspacePath.normalize(form)
  const kept = norm.replace(/[/\\]+$/, '') || (norm.length > 0 && (norm[0] === '/' || norm[0] === '\\') ? '/' : '')
  return kept.replace(/[^A-Za-z0-9-]/g, '-')
}

export function projectSlug(workspacePath: string): string { return slugForForm(workspacePath, 'NFC') }

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  const s = line.trim()
  if (!s) return null
  try { return asObj(JSON.parse(s)) } catch { return null }
}

function skipTrivia(text: string, pos: number): number {
  while (pos < text.length) {
    const ch = text[pos]
    if (/\s/.test(ch)) pos++
    else if (ch === '/' && text[pos + 1] === '/') { const nl = text.indexOf('\n', pos + 2); pos = nl < 0 ? text.length : nl + 1 }
    else if (ch === '/' && text[pos + 1] === '*') { const end = text.indexOf('*/', pos + 2); pos = end < 0 ? text.length : end + 2 }
    else break
  }
  return pos
}

function readJsString(text: string, pos: number, depth = 0): { value: string | null; end: number } | null {
  if (depth > MAX_PARSE_DEPTH) return { value: null, end: text.length }
  const quote = text[pos]
  if (quote !== "'" && quote !== '"' && quote !== '`') return null
  let i = pos + 1, out = '', dynamic = false
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      if (++i >= text.length) return { value: null, end: text.length }
      const esc = text[i]
      if (esc in ESC_MAP) { out += ESC_MAP[esc]; i++ }
      else if (esc === '\n' || esc === '\r') i += esc === '\r' && text[i + 1] === '\n' ? 2 : 1
      else {
        const hex = esc === 'x' ? /^([0-9a-fA-F]{2})/.exec(text.slice(i + 1))
          : esc === 'u' ? /^(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/.exec(text.slice(i + 1)) : null
        const cp = hex ? parseInt(hex[1] ?? hex[2], 16) : -1
        if (hex && cp <= 0x10ffff) { out += String.fromCodePoint(cp); i += 1 + hex[0].length }
        else { out += esc; i++ }
      }
    } else if (quote === '`' && ch === '$' && text[i + 1] === '{') { dynamic = true; i = skipJsExpr(text, i + 1, true, depth + 1) }
    else if (ch === quote) return { value: dynamic ? null : out, end: i + 1 }
    else if (quote !== '`' && (ch === '\n' || ch === '\r')) return { value: null, end: i }
    else { out += ch; i++ }
  }
  return { value: null, end: text.length }
}

function skipJsExpr(text: string, pos: number, closeBrace = false, depth = 0): number {
  if (depth > MAX_PARSE_DEPTH) return text.length
  let i = pos, nesting = 0
  while (i < text.length) {
    i = skipTrivia(text, i)
    if (i >= text.length) return text.length
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') i = readJsString(text, i, depth + 1)?.end ?? i + 1
    else if (ch === '{' || ch === '[' || ch === '(') { nesting++; i++ }
    else if (ch === '}' || ch === ']' || ch === ')') {
      if (closeBrace) { nesting--; i++; if (nesting <= 0) return i }
      else { if (nesting === 0) return i; nesting--; i++ }
    } else if (!closeBrace && ch === ',' && nesting === 0) return i
    else i++
  }
  return text.length
}

function readIdent(text: string, pos: number): { value: string; end: number } | null {
  if (pos >= text.length || !/[A-Za-z_$]/.test(text[pos])) return null
  let end = pos + 1
  while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end++
  return { value: text.slice(pos, end), end }
}

function findMetaObjectStart(text: string): number {
  for (let i = 0; i < text.length;) {
    i = skipTrivia(text, i)
    if (i >= text.length) return -1
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') { i = readJsString(text, i)?.end ?? i + 1; continue }
    const id = readIdent(text, i)
    if (!id) { i++; continue }
    i = id.end
    let cur = id.end, kw = id.value
    if (kw === 'export') { const next = readIdent(text, skipTrivia(text, cur)); if (!next) continue; kw = next.value; cur = next.end }
    if (kw !== 'const') continue
    const name = readIdent(text, skipTrivia(text, cur))
    if (name?.value !== 'meta') continue
    cur = skipTrivia(text, name.end)
    if (text[cur] === '=' && text[cur = skipTrivia(text, cur + 1)] === '{') return cur
  }
  return -1
}

function walkJsObject(text: string, start: number, onProp: (key: string | null, pos: number, depth: number) => number | null, depth = 0): number {
  if (depth > MAX_PARSE_DEPTH) return text.length
  let i = start + 1
  while (i < text.length) {
    i = skipTrivia(text, i)
    if (i >= text.length || text[i] === '}') return Math.min(text.length, i + 1)
    if (text[i] === ',') { i++; continue }
    const ch = text[i]
    const keyTok = ch === "'" || ch === '"' || ch === '`' ? readJsString(text, i, depth + 1) : readIdent(text, i)
    if (!keyTok) return skipJsExpr(text, start, true, depth + 1)
    i = skipTrivia(text, keyTok.end)
    if (text[i] !== ':') { i = skipJsExpr(text, i, false, depth + 1); continue }
    i = skipTrivia(text, i + 1)
    i = onProp(keyTok.value, i, depth + 1) ?? skipJsExpr(text, i, false, depth + 1)
  }
  return text.length
}

function readStaticPropString(text: string, pos: number, maxLen: number, depth: number): { value: string | null; end: number } | null {
  const str = readJsString(text, pos, depth)
  if (!str) return null
  const after = skipTrivia(text, str.end)
  if (after < text.length && text[after] !== ',' && text[after] !== '}') return null
  return { value: cleanWorkflowText(str.value, maxLen), end: str.end }
}

export function parseWorkflowScriptMeta(text: string): ScriptMeta {
  const empty: ScriptMeta = { name: null, description: null, phases: [] }
  const start = typeof text === 'string' && text ? findMetaObjectStart(text) : -1
  if (start < 0) return empty
  let name: string | null = null, description: string | null = null
  const phases: { title: string }[] = []
  walkJsObject(text, start, (key, pos, depth) => {
    if (key === 'name' || key === 'description') {
      const str = readStaticPropString(text, pos, key === 'name' ? 80 : 160, depth)
      if (!str) return null
      if (key === 'name') name = str.value; else description = str.value
      return str.end
    }
    if (key === 'phases' && text[pos] === '[') {
      for (let i = pos + 1; i < text.length;) {
        i = skipTrivia(text, i)
        if (i >= text.length || text[i] === ']') return Math.min(text.length, i + 1)
        if (text[i] === ',') { i++; continue }
        if (text[i] === '{') {
          let title: string | null = null
          i = walkJsObject(text, i, (pk, ppos, propDepth) => {
            const str = pk === 'title' ? readStaticPropString(text, ppos, 64, propDepth) : null
            if (!str) return null
            title = str.value; return str.end
          }, depth + 1)
          if (title && phases.length < MAX_SUMMARY_ITEMS) phases.push({ title })
        } else {
          const end = skipJsExpr(text, i, false, depth + 1)
          if (end <= i) return text.length
          i = end
        }
      }
      return text.length
    }
    return null
  })
  return { name, description, phases }
}

function lastToolFromList(list: unknown): string | null {
  if (!Array.isArray(list)) return null
  for (let i = list.length - 1; i >= 0; i--) {
    const cleaned = cleanWorkflowText(list[i], 48)
    if (cleaned) return cleaned
  }
  return null
}

export function parseWorkflowJournal(text: string): ParsedJournal {
  let launched = false, order = 0
  const started = new Map<string, JournalEntry>(), completed = new Set<string>(), failed = new Set<string>()
  const changedFilesByAgent = new Map<string, number>(), lastToolByAgent = new Map<string, string>()
  for (const line of text.split('\n')) {
    const rec = parseJsonObject(line)
    if (!rec) continue
    const kind = typeof rec.type === 'string' ? rec.type : typeof rec.event === 'string' ? rec.event : ''
    if (kind === 'launched') { launched = true; continue }
    const agentId = cleanWorkflowText(rec.agentId ?? rec.agent_id ?? rec.id, 80)
    if (!agentId) continue
    if (kind === 'started') {
      const prev = started.get(agentId)
      const label = cleanWorkflowText(rec.label ?? rec.name ?? rec.description, 80) ?? prev?.label ?? agentId
      const phase = cleanWorkflowText(rec.phase ?? rec.workflowPhase, 64) ?? prev?.phase ?? null
      started.set(agentId, { agentId, label, phase, order: prev ? prev.order : order++ })
    } else if (kind === 'result') {
      completed.add(agentId); failed.delete(agentId)
      const resObj = asObj(rec.result)
      const files = Array.isArray(resObj?.changedFiles) ? resObj.changedFiles : Array.isArray(rec.changedFiles) ? rec.changedFiles : null
      changedFilesByAgent.set(agentId, files ? files.length : 0)
      const tool = lastToolFromList(rec.toolsUsed) ?? lastToolFromList(resObj?.toolsUsed)
      if (tool) lastToolByAgent.set(agentId, tool)
    } else if (kind === 'failed') {
      failed.add(agentId); completed.delete(agentId)
      const tool = lastToolFromList(rec.toolsUsed)
      if (tool) lastToolByAgent.set(agentId, tool)
    }
  }
  return { launched, started, completed, failed, changedFilesByAgent, lastToolByAgent }
}

function parseTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  const ms = typeof value === 'string' && value.trim() ? Date.parse(value) : 0
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

export function parseAgentTail(text: string): AgentTail {
  let updatedAt = 0, lastTool: string | null = null, stopped = false
  for (const line of text.split('\n')) {
    const rec = parseJsonObject(line)
    if (!rec) continue
    updatedAt = Math.max(updatedAt, parseTimestamp(rec.timestamp ?? rec.ts))
    const att = asObj(rec.attachment), msg = asObj(rec.message)
    if ((rec.type === 'attachment' && (att?.hookEvent === 'SubagentStop' || att?.hook_event_name === 'SubagentStop')) ||
        rec.hookEvent === 'SubagentStop' || rec.hook_event_name === 'SubagentStop') stopped = true
    if (rec.type === 'assistant' || msg?.role === 'assistant') {
      const content = Array.isArray(msg?.content) ? msg.content : Array.isArray(rec.content) ? rec.content : null
      for (const block of content ?? []) {
        const b = asObj(block)
        if (b?.type === 'tool_use') { const tool = cleanWorkflowText(b.name, 48); if (tool) lastTool = tool }
      }
    }
  }
  return { updatedAt, lastTool, stopped }
}

function budgetExceeded(state: ScanState): boolean {
  state.signal.throwIfAborted()
  if (Date.now() < state.deadline) return false
  state.partial = true
  return true
}

function sameEntry(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function markReadError(state: ScanState, error: unknown) {
  state.signal.throwIfAborted()
  if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') state.partial = true
}

async function lstatSafe(filePath: string, state: ScanState) {
  if (budgetExceeded(state) || filePath.includes('\0')) return null
  try {
    const info = await lstat(filePath)
    return info.isSymbolicLink() ? null : info
  } catch (error) { markReadError(state, error); return null }
}

async function childDir(parent: DirPath, name: string, state: ScanState): Promise<DirEntry | null> {
  const path = join(parent.path, name)
  const info = await lstatSafe(path, state)
  if (!info?.isDirectory() || budgetExceeded(state)) return null
  try {
    const real = await realpath(path)
    if (budgetExceeded(state) || real !== join(parent.real, name)) return null
    return { name, path, real, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs }
  } catch (error) { markReadError(state, error); return null }
}

async function readBytes(
  handle: Awaited<ReturnType<typeof open>>, start: number, cap: number, state: ScanState
) {
  let partialLine = false
  if (start > 0) {
    const prev = Buffer.alloc(1)
    await handle.read(prev, 0, 1, start - 1)
    partialLine = prev[0] !== 0x0a
  }
  const buf = Buffer.allocUnsafe(cap)
  let offset = 0
  while (offset < cap) {
    if (budgetExceeded(state)) return null
    const { bytesRead } = await handle.read(buf, offset, cap - offset, start + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  const text = buf.subarray(0, offset).toString('utf8')
  if (!partialLine) return text
  const nl = text.indexOf('\n')
  return nl >= 0 ? text.slice(nl + 1) : ''
}

async function readRegularText(
  filePath: string, maxBytes: number, tailOnly: boolean, state: ScanState, parentDir: DirEntry
): Promise<{ text: string; mtimeMs: number } | null> {
  const entry = await lstatSafe(filePath, state)
  if (!entry?.isFile() || budgetExceeded(state)) return null
  const journal = filePath === join(parentDir.path, 'journal.jsonl')
  function rejectRead() {
    if (journal) state.partial = true
    return null
  }
  if (!tailOnly && entry.size > maxBytes) return rejectRead()
  let handle
  try {
    const parent = dirname(filePath)
    const before = await lstat(parent)
    if (!before.isDirectory() || !sameEntry(before, parentDir) || await realpath(parent) !== parentDir.real) return rejectRead()
    if (budgetExceeded(state)) return null
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
    if (budgetExceeded(state)) return null
    const opened = await handle.stat()
    if (!opened.isFile() || !sameEntry(opened, entry) || (!tailOnly && opened.size > maxBytes)) return rejectRead()
    const start = tailOnly ? Math.max(0, opened.size - maxBytes) : 0
    const cap = tailOnly ? Math.min(maxBytes, opened.size - start) : maxBytes
    const text = await readBytes(handle, start, cap, state)
    if (text === null || budgetExceeded(state)) return null
    if (!tailOnly) {
      const final = await handle.stat()
      if (!sameEntry(final, opened) || final.size > maxBytes) return rejectRead()
    }
    const after = await lstat(parent)
    if (!after.isDirectory() || !sameEntry(before, after)) return rejectRead()
    return { text, mtimeMs: opened.mtimeMs }
  } catch (error) {
    state.signal.throwIfAborted()
    if (journal) markReadError(state, error)
    return null
  } finally { await handle?.close().catch(() => {}) }
}

async function listSortedSubdirs(dir: DirEntry, limit: number, state: ScanState, prefix?: string): Promise<DirEntry[]> {
  if (budgetExceeded(state)) return []
  try {
    const out: DirEntry[] = []
    for (const e of await readdir(dir.path, { withFileTypes: true })) {
      if (budgetExceeded(state)) break
      if (e.isSymbolicLink() || !e.isDirectory() || (prefix && !e.name.startsWith(prefix))) continue
      const child = await childDir(dir, e.name, state)
      if (child) out.push(child)
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs || compareText(a.name, b.name))
    return out.slice(0, limit)
  } catch (error) { markReadError(state, error); return [] }
}

async function readScriptMeta(session: DirEntry, wfId: string, state: ScanState): Promise<ScriptMeta | null> {
  const workflows = await childDir(session, 'workflows', state)
  const scripts = workflows && await childDir(workflows, 'scripts', state)
  if (!scripts || budgetExceeded(state)) return null
  try {
    const match = (await readdir(scripts.path, { withFileTypes: true })).find(e => !e.isSymbolicLink() && e.isFile() && e.name.endsWith(`-${wfId}.js`))
    if (!match) return null
    const file = await readRegularText(join(scripts.path, match.name), MAX_SMALL_BYTES, false, state, scripts)
    return file ? parseWorkflowScriptMeta(file.text) : null
  } catch { state.signal.throwIfAborted(); return null }
}

function inspectionIds(journal: ParsedJournal, state: ScanState): string[] {
  const inflight: string[] = [], finished: string[] = []
  const ids = new Set([...journal.started.keys()].reverse())
  for (const id of journal.failed) ids.add(id)
  for (const id of journal.completed) ids.add(id)
  let pending = 0
  for (const id of ids) {
    const done = journal.completed.has(id) || journal.failed.has(id)
    if (!done && ++pending > MAX_INFLIGHT_INSPECTIONS) state.partial = true
    if (!SAFE_AGENT_ID.test(id)) continue
    if (done) {
      if (finished.length < MAX_FINISHED_INSPECTIONS) finished.push(id)
    } else if (inflight.length < MAX_INFLIGHT_INSPECTIONS) inflight.push(id)
  }
  return [...inflight, ...finished]
}

async function inspectAgentFiles(wf: DirEntry, journal: ParsedJournal, state: ScanState) {
  const names = new Set<string>()
  try {
    for (const e of await readdir(wf.path, { withFileTypes: true })) {
      if (budgetExceeded(state)) break
      if (e.isFile() && !e.isSymbolicLink()) names.add(e.name)
    }
  } catch { state.signal.throwIfAborted() }
  const metaById = new Map<string, AgentMeta>(), tailById = new Map<string, AgentTail & { mtimeMs: number }>()
  for (const id of inspectionIds(journal, state)) {
    if (budgetExceeded(state)) break
    const mp = `agent-${id}.meta.json`, lp = `agent-${id}.jsonl`
    if (names.has(mp)) {
      const file = await readRegularText(join(wf.path, mp), MAX_SMALL_BYTES, false, state, wf)
      const parsed = file ? parseJsonObject(file.text) : null
      if (parsed) metaById.set(id, {
        model: sanitizeModel(parsed.model),
        description: cleanWorkflowText(parsed.description, 80),
        phase: cleanWorkflowText(parsed.workflowPhase, 64)
      })
    }
    if (names.has(lp)) {
      const file = await readRegularText(join(wf.path, lp), MAX_SMALL_BYTES, true, state, wf)
      if (file) tailById.set(id, { ...parseAgentTail(file.text), mtimeMs: file.mtimeMs })
    }
  }
  return { metaById, tailById }
}

function buildPhases(
  scriptMeta: ScriptMeta | null, agents: WorkflowAgentSummary[], status: WorkflowSummary['status']
): { phases: WorkflowPhaseSummary[]; currentPhase: string | null } {
  const titles: string[] = [], seen = new Set<string>()
  for (const t of [...(scriptMeta?.phases.map(p => p.title) ?? []), ...agents.map(a => a.phase)]) {
    if (t && !seen.has(t) && titles.length < MAX_SUMMARY_ITEMS) { seen.add(t); titles.push(t) }
  }
  const phases: WorkflowPhaseSummary[] = titles.map(title => {
    const members = agents.filter(a => a.phase === title)
    const phaseStatus: WorkflowPhaseSummary['status'] = members.some(a => a.status === 'running') ? 'running'
      : members.some(a => a.status === 'completed' || a.status === 'failed') ? 'completed' : 'pending'
    return { title, status: phaseStatus }
  })
  const running = phases.find(p => p.status === 'running')
  if (running) return { phases, currentPhase: running.title }
  if (status === 'completed') for (let i = phases.length - 1; i >= 0; i--) if (phases[i].status === 'completed') return { phases, currentPhase: phases[i].title }
  return { phases, currentPhase: phases[0]?.title ?? null }
}

function summarizeAgents(
  journal: ParsedJournal, inspected: Awaited<ReturnType<typeof inspectAgentFiles>>, journalTime: number
) {
  const ids = new Set([...journal.started.keys(), ...journal.completed, ...journal.failed])
  let lastActivityAt = journalTime
  let lastTool: string | null = null, bestActivity = 0, bestUpdated = 0
  const allAgents: WorkflowAgentSummary[] = Array.from(ids, agentId => {
    const entry = journal.started.get(agentId), meta = inspected.metaById.get(agentId), tail = inspected.tailById.get(agentId)
    const agentStatus: WorkflowAgentSummary['status'] = journal.failed.has(agentId) ? 'failed'
      : (journal.completed.has(agentId) || tail?.stopped) ? 'completed' : 'running'
    const toolActivityAt = Math.max(tail?.updatedAt ?? 0, tail?.mtimeMs ?? 0)
    const updatedAt = Math.max(toolActivityAt, journalTime)
    const tool = tail?.lastTool ?? journal.lastToolByAgent.get(agentId) ?? null
    if (tool && (!lastTool || toolActivityAt > bestActivity || (bestActivity === 0 && updatedAt > bestUpdated))) {
      lastTool = tool
      bestActivity = toolActivityAt
      bestUpdated = updatedAt
    }
    if (updatedAt > lastActivityAt) lastActivityAt = updatedAt
    return {
      agentId, label: entry?.label ?? meta?.description ?? agentId, phase: entry?.phase ?? meta?.phase ?? null,
      model: meta?.model ?? null, status: agentStatus,
      lastTool: tool,
      changedFilesCount: journal.changedFilesByAgent.get(agentId) ?? 0, updatedAt
    }
  })
  return { allAgents, lastActivityAt, lastTool }
}

async function scanWorkflowDir(
  session: DirEntry, wf: DirEntry, now: number, state: ScanState
): Promise<WorkflowSummary | null> {
  const journalFile = await readRegularText(join(wf.path, 'journal.jsonl'), MAX_JOURNAL_BYTES, false, state, wf)
  if (!journalFile || budgetExceeded(state)) return null
  const journal = parseWorkflowJournal(journalFile.text)
  if (!journal.launched && !journal.started.size && !journal.completed.size && !journal.failed.size) return null
  const [scriptMeta, inspected] = await Promise.all([
    readScriptMeta(session, wf.name, state),
    inspectAgentFiles(wf, journal, state)
  ])
  if (budgetExceeded(state)) return null
  const activity = summarizeAgents(journal, inspected, journalFile.mtimeMs)
  const { allAgents, lastTool } = activity
  const lastActivityAt = Math.max(wf.mtimeMs, activity.lastActivityAt)
  const startedAgents = allAgents.length, runningAgents = allAgents.filter(a => a.status === 'running').length
  const status: WorkflowSummary['status'] = runningAgents > 0 ? 'running' : startedAgents > 0 ? 'completed' : 'launched'
  if (now - lastActivityAt > STALE_MS[status]) return null
  const { phases, currentPhase } = buildPhases(scriptMeta, allAgents, status)
  const sorted = [...allAgents].sort((a, b) =>
    AGENT_RANK[a.status] - AGENT_RANK[b.status] || b.updatedAt - a.updatedAt || compareText(a.agentId, b.agentId))
  const summary: WorkflowSummary = {
    workflowId: wf.name, name: scriptMeta?.name ?? null, description: scriptMeta?.description ?? null,
    status, currentPhase, phases, startedAgents, completedAgents: startedAgents - runningAgents, runningAgents,
    lastActivityAt, lastTool, agents: sorted.slice(0, MAX_SUMMARY_ITEMS)
  }
  sessionIds.set(summary, session.name)
  return summary
}

async function scanProject(project: DirEntry, now: number, state: ScanState, workflows: WorkflowSummary[]) {
  for (const session of await listSortedSubdirs(project, MAX_SESSIONS, state)) {
    if (budgetExceeded(state)) break
    const subagents = await childDir(session, 'subagents', state)
    const dir = subagents && await childDir(subagents, 'workflows', state)
    if (!dir) continue
    for (const wf of await listSortedSubdirs(dir, MAX_WORKFLOWS, state, 'wf_')) {
      if (budgetExceeded(state)) return
      const summary = await scanWorkflowDir(session, wf, now, state)
      if (budgetExceeded(state)) return
      if (!summary) continue
      workflows.push(summary)
      workflows.sort((a, b) =>
        WORKFLOW_RANK[a.status] - WORKFLOW_RANK[b.status] || b.lastActivityAt - a.lastActivityAt || compareText(a.workflowId, b.workflowId))
    }
  }
}

async function scanProjects(
  workspacePaths: string[], projectsDir: string, now: number, state: ScanState,
  results: Map<string, WorkflowSummary[]>
): Promise<void> {
  const info = await lstatSafe(projectsDir, state)
  if (!info?.isDirectory()) return
  let projectsReal: string
  try { projectsReal = await realpath(projectsDir) }
  catch (error) { markReadError(state, error); return }
  const confirmed = await lstatSafe(projectsDir, state)
  if (!confirmed?.isDirectory() || !sameEntry(info, confirmed)) return
  const root = { path: projectsDir, real: projectsReal }
  const seen = new Set<string>()
  for (const raw of workspacePaths) {
    if (budgetExceeded(state)) return
    if (typeof raw !== 'string' || !raw) continue
    const key = normalizeWorkspacePath(raw)
    if (!key || seen.has(key)) continue
    seen.add(key)
    for (const slug of new Set([slugForForm(raw, 'NFC'), slugForForm(raw, 'NFD')])) {
      const project = await childDir(root, slug, state)
      if (!project) continue
      const workflows: WorkflowSummary[] = []
      results.set(key, workflows)
      await scanProject(project, now, state, workflows)
      break
    }
  }
}

async function raceDeadline(state: ScanState, controller: AbortController, caller: AbortSignal | undefined, scan: () => Promise<void>) {
  const cancel = () => controller.abort(caller?.reason)
  const timer = setTimeout(() => {
    state.partial = true
    controller.abort()
  }, Math.max(0, state.deadline - Date.now()))
  caller?.addEventListener('abort', cancel, { once: true })
  try {
    const stopped = new Promise<void>(resolve => {
      controller.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    await Promise.race([scan(), stopped])
    caller?.throwIfAborted()
    if (Date.now() >= state.deadline) state.partial = true
  } finally {
    clearTimeout(timer)
    caller?.removeEventListener('abort', cancel)
    controller.abort()
  }
}

export async function scanLocalWorkflows(workspacePaths: string[], options?: ScanOptions): Promise<Map<string, WorkflowSummary[]>> {
  const signal = options?.signal
  signal?.throwIfAborted()
  const now = typeof options?.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const budgetMs = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
    ? Math.min(options.timeoutMs, MAX_TIMER_MS) : DEFAULT_TIMEOUT_MS
  const deadline = Date.now() + budgetMs
  const projectsDir = options?.claudeProjectsDir ?? join(homedir(), '.claude', 'projects')
  const results = new Map<string, WorkflowSummary[]>()
  const controller = new AbortController()
  const scanState = { partial: false, deadline, signal: controller.signal }
  if (workspacePaths.length && !budgetExceeded(scanState)) {
    await raceDeadline(scanState, controller, signal, () => scanProjects(workspacePaths, projectsDir, now, scanState, results))
  }
  for (const [key, list] of results) if (!list.length) results.delete(key)
  if (scanState.partial) partialScans.add(results)
  return results
}
