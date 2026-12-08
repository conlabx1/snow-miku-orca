import { execFile } from 'node:child_process'
import { basename } from 'node:path'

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

type Job = Pick<DelegatedWorker, 'engine' | 'mode' | 'workdir' | 'source' | 'model'>
type PsRow = { pid: number; ppid: number; etime: string; command: string }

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

export function formatElapsed(elapsedSec: number): string {
  const minutes = Math.floor(elapsedSec / 60)
  if (!Number.isFinite(minutes) || minutes < 1) return '<1m'
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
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

function wrapperDirectory(tail: string, paths: string[]): string | null {
  if (!tail) return null
  if (/^["']/.test(tail)) return word(tail).value || null
  const known = knownPath(tail, paths)
  if (known) return known
  // Match the prompt boundary before any path mentioned inside a quoted prompt.
  const prompt = /\s+(?=["']?(?:\/|~\/|\.\.?\/)|(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+\.(?:txt|md|prompt|json))\s*$)/i.exec(tail)
  return prompt ? tail.slice(0, prompt.index) : tail
}

const wrapperArgs = /^(codex|claude|mythos|carbon|gemini|opencode|aider|amp)\s+(write|readonly)(?:\s+(.*))?$/
const optionValues = new Set([
  '-C', '--cd', '-s', '--sandbox', '-m', '--model', '--permission-mode', '--mode',
  '-c', '--config', '--output-format', '--input-format', '--session-id', '--plugins',
  '--system-prompt', '--append-system-prompt', '--output-schema', '--json-schema',
  '--output-last-message', '-o', '--profile', '--add-dir', '--effort', '--max-turns'
])

function sanitizeModel(raw: string): string | null {
  return raw.trim().replace(/\s+/g, ' ').slice(0, 64) || null
}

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

function parseCli(engine: string, args: string, paths: string[]): Job | null {
  let headless = false
  let hasPrompt = false
  let print = false
  let streamJson = false
  let mode: Job['mode'] = null
  let workdir: string | null = null
  let model = ''
  let modelDisplay: string | null = null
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
    if (key === '-p' || key === '--print') {
      print = true
      if (engine !== 'codex') headless = true
    }
    if (key === '--stream-json') streamJson = true
    if (!optionValues.has(key)) continue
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
      model = value.toLowerCase()
      modelDisplay = sanitizeModel(value)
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
  if (engine === 'claude' && model.includes('mythos')) engine = 'mythos'
  if (engine === 'agy' && model.includes('carbon')) engine = 'carbon'
  return { engine, mode, workdir, source: 'cli', model: modelDisplay }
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
    return {
      engine: parts[1], mode: parts[2] as Job['mode'],
      workdir: wrapperDirectory(parts[3] ?? '', paths), source: 'wrapper', model: null
    }
  }
  const cli = name === 'codex.js' ? 'codex' : name
  if (cli !== 'codex' && cli !== 'claude' && cli !== 'agy') return null
  return parseCli(cli, args, paths) ?? 'session'
}

export function parseDelegatedWorkers(psOutput: string, knownWorkspacePaths: string[], now = Date.now()): DelegatedWorker[] {
  const processes = new Map<number, PsRow>()
  for (const line of psOutput.split('\n')) {
    const fields = /^\s*(\d+)\s+(\d+)\s+([0-9:-]+)\s+(.+?)\s*$/.exec(line)
    if (!fields) continue
    const pid = Number(fields[1])
    const command = decodePsVis(fields[4]).normalize('NFC')
    processes.set(pid, { pid, ppid: Number(fields[2]), etime: fields[3], command })
  }
  const paths = knownWorkspacePaths.filter(Boolean).map(path => path.normalize('NFC')).sort((a, b) => b.length - a.length)
  const candidates = new Map<number, DelegatedWorker>()
  const managed = new Set<number>()
  const interactive = new Set<number>()
  for (const row of processes.values()) {
    const job = inspect(row.command, paths)
    if (job === 'managed') managed.add(row.pid)
    else if (job === 'session') interactive.add(row.pid)
    else if (job) {
      const elapsedSec = parseEtime(row.etime)
      const folderName = job.workdir && !stripHomePrefix(job.workdir).isHomeRoot
        ? basename(job.workdir.replace(/\\/g, '/')) : null
      candidates.set(row.pid, {
        id: `delegated:${row.pid}`, pid: row.pid, ...job, folderName,
        model: job.model ?? null, shortPath: formatShortPath(job.workdir),
        elapsedSec, startedAt: now - elapsedSec * 1000
      })
    }
  }
  const roots = new Map<number, DelegatedWorker>()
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
    if (existing.source === 'wrapper') {
      if (!existing.model && candidate.model) existing.model = candidate.model
      if (existing.engine !== 'mythos' && existing.engine !== 'carbon' &&
          (candidate.engine === 'mythos' || candidate.engine === 'carbon')) existing.engine = candidate.engine
    }
    roots.set(root.pid, existing)
  }
  return [...roots.values()].sort((a, b) => b.startedAt - a.startedAt || a.pid - b.pid)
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
  const output = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid=,etime=,command='], { timeout: 1500, maxBuffer: 2 * 1024 * 1024, signal, env: psEnvironment() },
      (error, stdout) => error ? reject(error) : resolve(stdout))
  })
  signal?.throwIfAborted()
  return parseDelegatedWorkers(output, knownWorkspacePaths)
}
