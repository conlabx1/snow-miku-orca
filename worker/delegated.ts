import { execFile } from 'node:child_process'
import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { isSafeModelName, sanitizeModel } from '../shared/roster.js'

export { formatElapsed, sanitizeModel } from '../shared/roster.js'

export type DelegatedWorker = {
  id: string
  pid: number
  engine: string
  mode: 'write' | 'readonly' | null
  model: string | null
  workdir: string | null
  folderName: string | null
  shortPath: string | null
  elapsedSec: number
  startedAt: number
  source: 'wrapper' | 'cli'
}

export type DelegatedScanner = (knownWorkspacePaths: string[], signal?: AbortSignal) =>
  Promise<DelegatedWorker[]> | DelegatedWorker[]

type WorkerHints = {
  profile: string | null
  ignoreUserConfig: boolean
  hasExplicitModel: boolean
  ambiguousWorkdir?: boolean
  verifyWorkdirOnDisk?: boolean
  rawWrapperWorkdir?: string | null
  narrowedByCli?: boolean
}
type Job = Pick<DelegatedWorker, 'engine' | 'mode' | 'workdir' | 'source' | 'model'> & { hints: WorkerHints }
type PsRow = { pid: number; ppid: number; etime: string; command: string }

const MAX_CONFIG_BYTES = 256 * 1024
const MAX_AMBIGUOUS_DIR_CANDIDATES = 16
const MAX_WORKDIR_PATH_LENGTH = 4096
const DEFAULT_DIR_CHECK_TIMEOUT_MS = 500
const MAX_TIMER_MS = 2_147_483_647
const DIR_CHECK_TIMED_OUT = Symbol('dirCheckTimedOut')
const psDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function decodeMixedRun(bytes: Uint8Array, tokens: string[]): string {
  let result = ''
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]
    const len = b >= 0xc2 && b <= 0xdf ? 2
      : b >= 0xe0 && b <= 0xef ? 3
      : b >= 0xf0 && b <= 0xf4 ? 4 : 0
    if (len > 0 && i + len <= bytes.length) {
      try {
        result += psDecoder.decode(bytes.subarray(i, i + len))
        i += len
        continue
      } catch {
        // This token may be literal command text. Retry at the next token.
      }
    }
    result += tokens[i]
    i++
  }
  return result
}

export function decodePsVis(text: string): string {
  return text.replace(/(?:M\^[@-_?]|M-[!-~]|\\240)+/g, run => {
    const tokens = run.match(/M\^[@-_?]|M-[!-~]|\\240/g)!
    const bytes = Uint8Array.from(tokens, token => {
      if (token === '\\240') return 0xa0
      const code = token.charCodeAt(2)
      if (token[1] === '^') return 0x80 | (code === 0x3f ? 0x7f : code - 0x40)
      return 0x80 | code
    })
    try {
      return psDecoder.decode(bytes)
    } catch {
      return decodeMixedRun(bytes, tokens)
    }
  })
}

export function parseEtime(etime: string): number {
  const time = /^(?:(?:(\d+)-)?(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(etime.trim())
  if (!time) return 0
  const days = Number(time[1] ?? 0)
  const hours = Number(time[2] ?? 0)
  const minutes = Number(time[3])
  const seconds = Number(time[4])
  if (hours >= 24 || minutes >= 60 || seconds >= 60) return 0
  const total = ((days * 24 + hours) * 60 + minutes) * 60 + seconds
  return Number.isSafeInteger(total) ? total : 0
}

// ps can flatten argument boundaries. Keep quoted arguments intact where available.
function word(text: string, offset = 0) {
  let start = offset
  while (start < text.length && /\s/.test(text[start])) start++
  let end = start
  let value = ''
  let quote = ''
  while (end < text.length) {
    const ch = text[end]
    if (!quote && /\s/.test(ch)) break
    if (quote && ch === quote) quote = ''
    else if (!quote && (ch === '"' || ch === "'") && (end === start || text[end - 1] === '=')) quote = ch
    else if (ch === '\\' && quote !== "'" && end + 1 < text.length && /[\s"'\\]/.test(text[end + 1])) value += text[++end]
    else value += ch
    end++
  }
  return { start, end, value }
}

function knownPath(text: string, paths: string[]) {
  return paths.find(path => text === path || text.startsWith(path + ' '))
}

function knownCliDirectory(text: string, start: number, paths: string[]) {
  const tail = text.slice(start)
  const path = paths.find(path => tail === path || tail.startsWith(path + ' ') ||
    tail.startsWith(path.endsWith('/') ? path : path + '/'))
  if (!path) return null
  const end = start + path.length
  if (end === text.length || /\s/.test(text[end])) return { end, value: path }
  const suffix = word(text, end)
  return { end: suffix.end, value: path + suffix.value }
}

function isExplicitPromptFileArg(rest: string): boolean {
  if (!rest) return false
  const quote = rest[0]
  if (quote === '"' || quote === "'") {
    if (rest.length < 2 || rest[rest.length - 1] !== quote) return false
    const inner = rest.slice(1, -1)
    if (inner.includes(quote)) return false
    return inner === '/dev/null' || /\.(?:txt|md|prompt|json)$/i.test(inner)
  }
  if (/\s/.test(rest)) return false
  return rest === '/dev/null' || /\.(?:txt|md|prompt|json)$/i.test(rest)
}

function wrapperDirectory(tail: string, paths: string[]): { workdir: string | null; ambiguous: boolean; verifyOnDisk: boolean } {
  const clean = tail.trimEnd()
  if (!clean) return { workdir: null, ambiguous: false, verifyOnDisk: false }
  if (/^["']/.test(clean)) return { workdir: word(clean).value || null, ambiguous: false, verifyOnDisk: false }
  const known = knownPath(clean, paths)
  if (known) return { workdir: known, ambiguous: false, verifyOnDisk: false }
  let cursor = 0
  while (cursor < clean.length) {
    const gapStart = cursor
    while (cursor < clean.length && /\s/.test(clean[cursor])) cursor++
    const tokStart = cursor
    if (gapStart < tokStart && /^["']?(?:\/|~\/|\.\.?\/)/.test(clean.slice(tokStart, tokStart + 4))) {
      const dir = clean.slice(0, gapStart)
      const hasSpace = /\s/.test(dir)
      const explicit = isExplicitPromptFileArg(clean.slice(tokStart))
      return { workdir: dir, ambiguous: !explicit && hasSpace, verifyOnDisk: hasSpace }
    }

    const quote = clean[tokStart]
    const quoted = quote === '"' || quote === "'"
    let quoteEnd = -1
    if (quoted) {
      cursor++
      while (cursor < clean.length) {
        const ch = clean[cursor++]
        if (ch === quote) {
          quoteEnd = cursor
          break
        }
        if (quote === '"' && ch === '\\' && cursor < clean.length) cursor++
      }
    }
    while (cursor < clean.length && !/\s/.test(clean[cursor])) cursor++
    if (gapStart < tokStart && cursor === clean.length &&
        (quoted ? quoteEnd === cursor : /\.(?:txt|md|prompt|json)$/i.test(clean.slice(tokStart)))) {
      const dir = clean.slice(0, gapStart)
      return { workdir: dir, ambiguous: false, verifyOnDisk: /\s/.test(dir) }
    }
  }
  const hasSpace = /\s/.test(clean)
  return { workdir: clean, ambiguous: hasSpace, verifyOnDisk: hasSpace }
}

function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') end--
  return end === 0 ? (value.length ? '/' : '') : value.slice(0, end)
}

function matchesWorkdirPrefix(fullWorkdir: string, candidateWorkdir: string): string | null {
  const prefix = stripTrailingSlashes(candidateWorkdir) || '/'
  if (!fullWorkdir.startsWith(prefix)) return null
  let idx = prefix.length
  while (idx < fullWorkdir.length && fullWorkdir[idx] === '/') idx++
  return idx < fullWorkdir.length && /\s/.test(fullWorkdir[idx]) ? prefix : null
}

const wrapperArgs = /^(codex|claude|mythos|carbon|agy-opus|agy-sonnet|gemini|opencode|aider|amp)\s+(write|readonly)(?:\s+([\s\S]*))?$/
const profileName = /^[A-Za-z0-9._-]+$/
const optionValues = new Set([
  '-C', '--cd', '-s', '--sandbox', '-m', '--model', '--permission-mode', '--mode',
  '-c', '--config', '--output-format', '--input-format', '--session-id', '--plugins',
  '--system-prompt', '--append-system-prompt', '--output-schema', '--json-schema',
  '--output-last-message', '-o', '--profile', '--add-dir', '--effort', '--max-turns'
])

function stripHomePrefix(workdir: string): { relative: string; isHomeRoot: boolean } {
  const path = workdir.normalize('NFC').replace(/[\\/]+/g, '/')
  const pathWithoutDrive = path.replace(/^[a-z]:(?=\/)/i, '')
  const home = /^(?:\/(?:Users|home)\/[^/]+|~)(?:\/(.*))?$/i.exec(pathWithoutDrive)
  if (!home) return { relative: path.replace(/^\/+/, ''), isHomeRoot: false }
  return { relative: home[1] ?? '', isHomeRoot: !home[1] }
}

function formatShortPath(workdir: string | null): string | null {
  if (!workdir) return null
  const { relative, isHomeRoot } = stripHomePrefix(workdir)
  if (isHomeRoot) return null
  return relative.split('/').filter(Boolean).slice(-2).join('/') || null
}

function workdirLabels(workdir: string | null): { folderName: string | null; shortPath: string | null } {
  const folderName = workdir && !stripHomePrefix(workdir).isHomeRoot
    ? basename(workdir.replace(/\\/g, '/')) || null : null
  return { folderName, shortPath: formatShortPath(workdir) }
}

function parseCli(engine: string, args: string, paths: string[]): Job | null {
  let headless = false
  let hasPrompt = false
  let print = false
  let streamJson = false
  let mode: Job['mode'] = null
  let workdir: string | null = null
  let sawExplicitModel = false
  let explicitRaw = ''
  let explicitModel: string | null = null
  let configRaw = ''
  let configModel: string | null = null
  let codexProfile: string | null = null
  let ignoreUserConfig = false
  let cursor = 0
  while (cursor < args.length) {
    const token = word(args, cursor)
    cursor = token.end
    const quoted = args[token.start] === '"' || args[token.start] === "'"
    if (token.start === token.end || (!quoted && token.value === '--')) break
    if (engine === 'codex' && !quoted && token.value === 'exec' && !headless && !hasPrompt) {
      headless = true
      continue
    }
    // Once the invocation is headless, options can also follow an unquoted prompt.
    // Before that point avoid inferring a worker from flags inside ordinary text.
    if (quoted || !token.value.startsWith('-')) {
      if (!headless && (hasPrompt || engine === 'codex')) break
      hasPrompt = true
      continue
    }
    const equals = token.value.indexOf('=')
    const key = equals < 0 ? token.value : token.value.slice(0, equals)
    if ((engine !== 'codex' && key === '-p') || key === '--print') {
      print = true
      if (engine !== 'codex') headless = true
    }
    if (key === '--stream-json') streamJson = true
    if (engine === 'codex' && key === '--ignore-user-config') ignoreUserConfig = true
    const takesValue = optionValues.has(key) || (engine === 'codex' && key === '-p')
    if (!takesValue) continue
    const isDirectory = engine === 'codex' && (key === '-C' || key === '--cd')
    const start = equals < 0 ? cursor : args.indexOf('=', token.start) + 1
    const argument = equals >= 0 && start === token.end ? { start, end: start, value: '' } : word(args, start)
    if (equals < 0 && argument.value.startsWith('-')) continue
    const known = isDirectory ? knownCliDirectory(args, argument.start, paths) : null
    const value = known?.value ?? argument.value
    cursor = known?.end ?? argument.end
    if ((key === '--input-format' || key === '--output-format') && value === 'stream-json') streamJson = true
    if (isDirectory) workdir = value || null
    if (key === '--model' || key === '-m') {
      sawExplicitModel = true
      explicitRaw = value
      explicitModel = sanitizeModel(value)
    }
    if (engine === 'codex' && (key === '-c' || key === '--config')) {
      const setting = /^model=(.*)$/.exec(value)
      if (setting) {
        const unwrapped = setting[1].replace(/^(['"])(.*)\1$/, '$2')
        configRaw = unwrapped
        configModel = sanitizeModel(unwrapped)
      }
    }
    if (engine === 'codex' && (key === '-p' || key === '--profile')) {
      codexProfile = profileName.test(value) ? value : null
    }
    if (engine === 'codex' && (key === '--sandbox' || key === '-s')) {
      if (value === 'read-only') mode = 'readonly'
      if (value === 'workspace-write' || value === 'danger-full-access') mode = 'write'
    } else if (engine === 'claude' && key === '--permission-mode') {
      if (value === 'plan') mode = 'readonly'
      if (['acceptEdits', 'bypassPermissions', 'dontAsk'].includes(value)) mode = 'write'
    } else if (engine === 'agy' && key === '--mode') {
      if (value === 'plan') mode = 'readonly'
      if (value === 'accept-edits') mode = 'write'
    }
  }
  if (!headless || (streamJson && !print)) return null
  const effectiveRaw = sawExplicitModel ? explicitRaw : configRaw
  const modelDisplay = sawExplicitModel ? explicitModel : configModel
  const model = (modelDisplay ?? '').toLowerCase()
  if (engine === 'claude' && model.includes('mythos')) engine = 'mythos'
  if (engine === 'agy' && model.includes('carbon')) engine = 'carbon'
  return {
    engine, mode, workdir, source: 'cli', model: modelDisplay,
    hints: { profile: codexProfile, ignoreUserConfig, hasExplicitModel: Boolean(effectiveRaw.trim()) }
  }
}

function scriptPath(command: string, first: ReturnType<typeof word>) {
  if (basename(first.value) === 'run-worker.sh') return first
  // With an unquoted script path, recover its end without crossing another
  // absolute argument, shell switch, or command separator.
  if (!/^(?:\/|~\/|\.\.?\/)/.test(first.value) || /\.[\w-]+$/.test(first.value) ||
      /\/(?:s?bin)\/[^/]+$/.test(first.value)) return null
  let offset = first.end
  while (offset < command.length) {
    const next = word(command, offset)
    if (!next.value || /^[-/~'"]|[;&|<>]/.test(next.value)) return null
    if (next.value.endsWith('/run-worker.sh')) {
      return { start: first.start, end: next.end, value: command.slice(first.start, next.end) }
    }
    offset = next.end
  }
  return null
}

function inspect(command: string, paths: string[]): Job | 'managed' | 'session' | null {
  const first = word(command)
  const program = basename(first.value)
  let executable = first
  if (program === 'bash' || program === 'sh') {
    const argument = word(command, first.end)
    if (basename(argument.value) === 'orca-provider-exec') return 'managed'
    const script = scriptPath(command, argument)
    if (!script) return null
    executable = script
  } else if (program === 'node' || program === 'bun') {
    executable = word(command, first.end)
  } else if (!['codex', 'claude', 'agy', 'orca-provider-exec'].includes(program) && command.includes('/run-worker.sh ')) {
    executable = scriptPath(command, first) ?? first
  }
  const name = basename(executable.value)
  if (name === 'orca-provider-exec') return 'managed'
  if (/\.app\/|\bElectron\b|claude_worker_mcp/i.test(command.slice(0, executable.end))) return null
  const args = command.slice(executable.end).trimStart()
  if (/(?:^|\s)--self-?test(?:\s|$)/.test(args)) return null
  if (name === 'run-worker.sh') {
    if (program === 'node' || program === 'bun') return null
    const parts = wrapperArgs.exec(args)
    if (!parts) return null
    const { workdir, ambiguous, verifyOnDisk } = wrapperDirectory(parts[3] ?? '', paths)
    return {
      engine: parts[1], mode: parts[2] as Job['mode'], workdir, source: 'wrapper', model: null,
      hints: {
        profile: null, ignoreUserConfig: false, hasExplicitModel: false,
        ambiguousWorkdir: ambiguous, rawWrapperWorkdir: ambiguous ? workdir : null,
        verifyWorkdirOnDisk: verifyOnDisk
      }
    }
  }
  const cli = name === 'codex.js' ? 'codex' : name
  if (cli !== 'codex' && cli !== 'claude' && cli !== 'agy') return null
  return parseCli(cli, args, paths) ?? 'session'
}

function parseDelegatedWorkersWithHints(psOutput: string, knownWorkspacePaths: string[], now = Date.now()) {
  const processes = new Map<number, PsRow>()
  for (const line of psOutput.split('\n')) {
    const trimmedLine = line.trimEnd()
    const fields = /^\s*(\d+)\s+(\d+)\s+([0-9:-]+)\s+(\S[\s\S]*)$/.exec(trimmedLine)
    if (!fields) continue
    const pid = Number(fields[1])
    const command = decodePsVis(fields[4]).normalize('NFC')
    processes.set(pid, { pid, ppid: Number(fields[2]), etime: fields[3], command })
  }
  const paths = knownWorkspacePaths.filter(Boolean).map(path => path.normalize('NFC')).sort((a, b) => b.length - a.length)
  const candidates = new Map<number, DelegatedWorker>()
  const candidateHints = new Map<number, WorkerHints>()
  const managed = new Set<number>()
  const interactive = new Set<number>()
  for (const row of processes.values()) {
    const job = inspect(row.command, paths)
    if (job === 'managed') managed.add(row.pid)
    else if (job === 'session') interactive.add(row.pid)
    else if (job) {
      const { hints: jobHints, ...fields } = job
      candidateHints.set(row.pid, jobHints)
      const elapsedSec = parseEtime(row.etime)
      candidates.set(row.pid, {
        id: `delegated:${row.pid}`, pid: row.pid, ...fields, ...workdirLabels(job.workdir),
        elapsedSec, startedAt: now - elapsedSec * 1000
      })
    }
  }
  const roots = new Map<number, DelegatedWorker>()
  const hints = new Map<number, WorkerHints>()
  const narrowedWorkdirs = new Map<number, string>()
  for (const candidate of candidates.values()) {
    let root: DelegatedWorker | undefined
    let belowManagedSession: DelegatedWorker | undefined
    let ancestor = processes.get(candidate.pid)
    const seen = new Map<number, number>()
    while (ancestor) {
      const cycleStart = seen.get(ancestor.pid)
      if (cycleStart !== undefined) {
        // A malformed cycle has no highest parent. Select one stable representative.
        const cycle = [...seen.keys()].slice(cycleStart).filter(pid => candidates.has(pid))
        if (cycle.length) root = candidates.get(cycle.reduce((a, b) => Math.min(a, b)))
        break
      }
      seen.set(ancestor.pid, seen.size)
      if (managed.has(ancestor.pid)) {
        root = belowManagedSession
        break
      }
      const match = candidates.get(ancestor.pid)
      // Orca owns its first provider session, including one reached through
      // launch shims. Workers started inside that session are independent.
      if (interactive.has(ancestor.pid) || match?.source === 'cli') belowManagedSession = root
      if (match?.source === 'wrapper') belowManagedSession = match
      if (match) root = match
      ancestor = processes.get(ancestor.ppid)
    }
    if (!root) continue
    const existing = roots.get(root.pid) ?? { ...root }
    const rootHint = hints.get(root.pid) ?? { ...candidateHints.get(root.pid)! }
    if (existing.source === 'wrapper') {
      if (rootHint.ambiguousWorkdir && candidate.source === 'cli' && root.workdir && candidate.workdir) {
        const prefix = matchesWorkdirPrefix(root.workdir, candidate.workdir)
        if (prefix && (!narrowedWorkdirs.has(root.pid) || prefix.length > narrowedWorkdirs.get(root.pid)!.length)) {
          narrowedWorkdirs.set(root.pid, prefix)
          existing.workdir = prefix
          rootHint.narrowedByCli = true
          const labels = workdirLabels(prefix)
          existing.folderName = labels.folderName
          existing.shortPath = labels.shortPath
        }
      }
      const childHint = candidateHints.get(candidate.pid)
      if (childHint?.hasExplicitModel) rootHint.hasExplicitModel = true
      if (childHint?.ignoreUserConfig) rootHint.ignoreUserConfig = true
      if (!rootHint.profile && childHint?.profile) rootHint.profile = childHint.profile
      if (!existing.model && candidate.model) existing.model = candidate.model
      if (existing.engine !== 'mythos' && existing.engine !== 'carbon' &&
          (candidate.engine === 'mythos' || candidate.engine === 'carbon')) existing.engine = candidate.engine
    }
    roots.set(root.pid, existing)
    hints.set(root.pid, rootHint)
  }
  const workers = [...roots.values()].sort((a, b) => b.startedAt - a.startedAt || a.pid - b.pid)
  return { workers, hints }
}

export function parseDelegatedWorkers(psOutput: string, knownWorkspacePaths: string[], now = Date.now()): DelegatedWorker[] {
  return parseDelegatedWorkersWithHints(psOutput, knownWorkspacePaths, now).workers
}

// Multiline strings, arrays and inline tables can contain apparent headers or assignments.
function tomlLine(line: string, state: { multiline: string; depth: number }): string {
  let inValue = state.depth > 0
  let skip = Boolean(state.multiline) || inValue
  let quote = ''
  let i = 0
  for (; i < line.length; i++) {
    const ch = line[i]
    if (state.multiline) {
      if (state.multiline === '"""' && ch === '\\') i++
      else if (line.startsWith(state.multiline, i)) {
        i += 2
        while (line[i + 1] === ch) i++
        state.multiline = ''
      }
    } else if (quote) {
      if (quote === '"' && ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === '#') {
      break
    } else if (ch === '=') {
      inValue = true
    } else if (inValue && (ch === '[' || ch === '{')) {
      state.depth++
    } else if (state.depth && (ch === ']' || ch === '}')) {
      state.depth--
    } else if (ch === '"' || ch === "'") {
      if (line.startsWith(ch.repeat(3), i)) {
        state.multiline = ch.repeat(3)
        skip = true
        i += 2
      } else {
        quote = ch
      }
    }
  }
  return skip ? '' : line.slice(0, i).trim()
}

function tomlString(token: string): string {
  if (token.startsWith('"')) return token.slice(1, -1).replace(/\\(["\\])/g, '$1')
  if (token.startsWith("'")) return token.slice(1, -1)
  return token
}

export function parseCodexConfigModel(tomlText: string, profile?: string | null): string | null {
  const state = { multiline: '', depth: 0 }
  const profileModels = new Map<string, string>()
  let inRoot = true
  let sectionProfile: string | null = null
  let rootProfile: string | null = null
  let rootModel: string | null = null
  for (const raw of tomlText.split('\n')) {
    const line = tomlLine(raw, state)
    if (line.startsWith('[')) {
      const header = /^\[\s*(?:profiles|"profiles"|'profiles')\s*\.\s*([A-Za-z0-9_-]+|'[^']*'|"(?:\\.|[^"\\])*")\s*\]$/.exec(line)
      inRoot = false
      sectionProfile = header ? tomlString(header[1]) : null
      continue
    }
    if (inRoot) {
      const setting = /^profile\s*=\s*('[^']*'|"(?:\\.|[^"\\])*")$/.exec(line)
      if (setting) rootProfile = tomlString(setting[1])
    }
    const setting = /^model\s*=\s*('[^']*'|"(?:\\.|[^"\\])*")$/.exec(line)
    if (setting) {
      const model = tomlString(setting[1])
      if (inRoot) rootModel = model
      else if (sectionProfile !== null) profileModels.set(sectionProfile, model)
    }
  }
  const selectedProfile = profile ?? rootProfile
  return sanitizeModel((selectedProfile ? profileModels.get(selectedProfile) : undefined) ?? rootModel ?? '')
}

export function parseClaudeSettingsModel(jsonText: string): string | null {
  try {
    const parsed = JSON.parse(jsonText)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.model === 'string'
      ? sanitizeModel(parsed.model) : null
  } catch {
    return null
  }
}

function sameFile(entry: Stats, opened: Stats): boolean {
  return !entry.isSymbolicLink() && entry.isFile() && entry.dev === opened.dev && entry.ino === opened.ino
}

async function readConfigText(filePath: string, signal?: AbortSignal, options?: {
  noFollow?: boolean
  verifyEntry?: (fileInfo: Stats) => Promise<boolean>
}): Promise<string | null> {
  signal?.throwIfAborted()
  if (filePath.includes('\0')) return null
  let handle
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (options?.noFollow ? (constants.O_NOFOLLOW ?? 0) : 0)
    handle = await open(filePath, flags)
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return null
    if (options?.verifyEntry) {
      if (!(await options.verifyEntry(info))) return null
    } else if (options?.noFollow && !constants.O_NOFOLLOW && !sameFile(await lstat(filePath), info)) return null

    const buffer = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1)
    let offset = 0
    while (offset <= MAX_CONFIG_BYTES) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset > MAX_CONFIG_BYTES) return null
    return buffer.subarray(0, offset).toString('utf8')
  } catch {
    signal?.throwIfAborted()
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function readContainedProjectConfigText(projectDir: string, fileName: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted()
  if (projectDir.includes('\0') || !fileName || /[/\\\0]/.test(fileName) || fileName.includes('..')) return null
  try {
    const realProjectDir = await realpath(projectDir)
    const claudeDir = join(realProjectDir, '.claude')
    const dirInfo = await lstat(claudeDir)
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null
    const realClaudeDir = await realpath(claudeDir)
    if (realClaudeDir !== claudeDir) return null
    const targetPath = join(realClaudeDir, fileName)
    return readConfigText(targetPath, signal, {
      noFollow: true,
      async verifyEntry(fileInfo) {
        const afterDir = await lstat(claudeDir)
        if (afterDir.isSymbolicLink() || !afterDir.isDirectory() || afterDir.dev !== dirInfo.dev || afterDir.ino !== dirInfo.ino) return false
        return sameFile(await lstat(targetPath), fileInfo)
      }
    })
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

function resolveProjectDir(workdir: string | null): string | null {
  if (!workdir || workdir.includes('\0')) return null
  if (workdir === '~' || workdir.startsWith('~/') || workdir.startsWith('~\\')) return join(homedir(), workdir.slice(2))
  return isAbsolute(workdir) ? workdir : null
}

function candidateWorkdirPrefixes(raw: string): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  let cursor = 0
  while (cursor < raw.length && /\s/.test(raw[cursor])) cursor++
  const start = cursor
  let end = raw.length
  while (end > start && /\s/.test(raw[end - 1])) end--
  const fullLength = end - start
  const fullNormalized = fullLength > 0 && fullLength <= MAX_WORKDIR_PATH_LENGTH
    ? stripTrailingSlashes(raw.slice(start, end)) || '/' : null
  while (cursor < end && candidates.length < MAX_AMBIGUOUS_DIR_CANDIDATES) {
    while (cursor < end && !/\s/.test(raw[cursor])) cursor++
    if (cursor - start > MAX_WORKDIR_PATH_LENGTH) break
    const normalized = stripTrailingSlashes(raw.slice(start, cursor)) || '/'
    if (!seen.has(normalized)) {
      seen.add(normalized)
      candidates.push(normalized)
    }
    while (cursor < end && /\s/.test(raw[cursor])) cursor++
  }
  if (fullNormalized && !seen.has(fullNormalized)) {
    candidates.push(fullNormalized)
  }
  return candidates
}

async function isExistingDirectory(dirPath: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  if (!dirPath || dirPath.includes('\0') || dirPath.length > MAX_WORKDIR_PATH_LENGTH) return false
  try {
    const info = await stat(dirPath)
    signal?.throwIfAborted()
    return info.isDirectory()
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

async function raceWithDeadline<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T | typeof DIR_CHECK_TIMED_OUT> {
  signal?.throwIfAborted()
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    promise.catch(() => {})
    return DIR_CHECK_TIMED_OUT
  }

  return new Promise<T | typeof DIR_CHECK_TIMED_OUT>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => finish(DIR_CHECK_TIMED_OUT), remaining)
    function cleanup() {
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    function finish(value: T | typeof DIR_CHECK_TIMED_OUT) {
      if (settled) return
      cleanup()
      resolve(value !== DIR_CHECK_TIMED_OUT && Date.now() >= deadline ? DIR_CHECK_TIMED_OUT : value)
    }
    function fail(error: unknown) {
      if (settled) return
      cleanup()
      reject(error)
    }
    function onAbort() {
      fail(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(finish, fail)
  })
}

export async function resolveAmbiguousWrapperWorkdirs(workers: DelegatedWorker[], options?: {
  hints?: Map<number, WorkerHints>
  isDirectory?: (dirPath: string) => Promise<boolean>
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<DelegatedWorker[]> {
  const signal = options?.signal
  signal?.throwIfAborted()
  const budgetMs = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
    ? Math.min(options.timeoutMs, MAX_TIMER_MS) : DEFAULT_DIR_CHECK_TIMEOUT_MS
  const deadline = Date.now() + budgetMs
  const checkDir = options?.isDirectory ?? (dirPath => isExistingDirectory(dirPath, signal))
  const checks = new Map<string, Promise<boolean>>()
  function cachedCheck(dirPath: string) {
    signal?.throwIfAborted()
    let pending = checks.get(dirPath)
    if (!pending) {
      pending = Promise.resolve().then(() => checkDir(dirPath)).catch(error => {
        if (signal?.aborted) throw error
        return false
      })
      pending.catch(() => {})
      checks.set(dirPath, pending)
    }
    return pending
  }

  const resolved = await Promise.all(workers.map(async w => {
    const hint = options?.hints?.get(w.pid)
    if (hint) {
      if (!hint.ambiguousWorkdir && !hint.verifyWorkdirOnDisk) return w
    } else if (w.source !== 'wrapper' || !w.workdir || !/\s/.test(w.workdir)) return w

    // A flattened child CLI path may stop at the first space in a real directory name.
    const source = hint?.rawWrapperWorkdir || w.workdir
    if (!source) return w
    const candidates = candidateWorkdirPrefixes(source)
    for (let i = candidates.length - 1; i >= 0; i--) {
      signal?.throwIfAborted()
      const candidate = candidates[i]
      const fsPath = resolveProjectDir(candidate)
      if (!fsPath) continue
      if (Date.now() >= deadline) break
      const outcome = await raceWithDeadline(cachedCheck(fsPath), deadline, signal)
      if (outcome === DIR_CHECK_TIMED_OUT) break
      if (outcome) return { ...w, workdir: candidate, ...workdirLabels(candidate) }
    }
    if (!hint || !hint.narrowedByCli) {
      return { ...w, workdir: null, folderName: null, shortPath: null }
    }
    return w
  }))
  signal?.throwIfAborted()
  return resolved
}

export async function resolveDefaultWorkerModels(workers: DelegatedWorker[], options?: {
  hints?: Map<number, WorkerHints>
  readText?: (filePath: string) => Promise<string | null>
  codexHome?: string
  claudeConfigDir?: string
  signal?: AbortSignal
}): Promise<DelegatedWorker[]> {
  const signal = options?.signal
  signal?.throwIfAborted()
  const codexHome = options?.codexHome ?? (process.env.CODEX_HOME || join(homedir(), '.codex'))
  const claudeConfigDir = options?.claudeConfigDir ?? (process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
  const readText = options?.readText ?? (path => readConfigText(path, signal))
  const reads = new Map<string, Promise<string | null>>()
  function read(key: string, load = () => readText(key)) {
    signal?.throwIfAborted()
    let pending = reads.get(key)
    if (!pending) {
      pending = load()
      reads.set(key, pending)
    }
    return pending
  }

  async function modelFor(w: DelegatedWorker): Promise<string | null> {
    const hint = options?.hints?.get(w.pid)
    if (!w.model && hint?.hasExplicitModel) return null
    if (w.model) return isSafeModelName(w.model) ? w.model : null
    if (w.engine === 'codex') {
      if (hint?.ignoreUserConfig) return null
      const profile = hint?.profile && profileName.test(hint.profile) ? hint.profile : null
      if (profile) {
        const text = await read(join(codexHome, profile + '.config.toml'))
        const model = text && parseCodexConfigModel(text, null)
        if (model) return model
      }
      const text = await read(join(codexHome, 'config.toml'))
      return text === null ? null : parseCodexConfigModel(text, profile)
    }
    if (w.engine === 'claude') {
      const projectDir = resolveProjectDir(w.workdir)
      for (const project of projectDir ? [projectDir, null] : [null]) {
        for (const name of ['settings.local.json', 'settings.json']) {
          const text = project && !options?.readText
            ? await read(project + '\0' + name, () => readContainedProjectConfigText(project, name, signal))
            : await read(project ? join(project, '.claude', name) : join(claudeConfigDir, name))
          const model = text && parseClaudeSettingsModel(text)
          if (model) return model
        }
      }
    }
    return null
  }

  const resolved = await Promise.all(workers.map(async worker => {
    const model = await modelFor(worker)
    return model === worker.model ? worker : { ...worker, model }
  }))
  signal?.throwIfAborted()
  return resolved
}

function isUtf8Locale(value?: string): boolean {
  const lower = (value ?? '').toLowerCase()
  return lower.includes('utf-8') || lower.includes('utf8')
}

export function psEnvironment(baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv | undefined {
  if (platform !== 'darwin') return undefined
  const env = { ...baseEnv }
  if (env.LC_ALL && !isUtf8Locale(env.LC_ALL)) delete env.LC_ALL
  if (!isUtf8Locale(env.LC_ALL) && !isUtf8Locale(env.LC_CTYPE)) env.LC_CTYPE = 'UTF-8'
  return env
}

export async function scanLocalDelegatedWorkers(knownWorkspacePaths: string[], signal?: AbortSignal): Promise<DelegatedWorker[]> {
  if (process.platform === 'win32') return []
  signal?.throwIfAborted()
  const psArgs = typeof process.getuid === 'function'
    ? ['-u', String(process.getuid()), '-o', 'pid=,ppid=,etime=,command=']
    : ['-axo', 'pid=,ppid=,etime=,command=']
  const output = await new Promise<string>((resolve, reject) => {
    execFile('ps', psArgs, { timeout: 1500, maxBuffer: 2 * 1024 * 1024, signal, env: psEnvironment() },
      (error, stdout) => error ? reject(error) : resolve(stdout))
  })
  signal?.throwIfAborted()
  const { workers, hints } = parseDelegatedWorkersWithHints(output, knownWorkspacePaths)
  const resolvedWorkdirs = await resolveAmbiguousWrapperWorkdirs(workers, { hints, signal })
  return await resolveDefaultWorkerModels(resolvedWorkdirs, { hints, signal })
}
