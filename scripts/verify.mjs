import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

/** @param {string} command */
function findExecutable(command) {
  const dirs = /[/\\]/.test(command) ? [''] : (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const suffixes = process.platform === 'win32' && !command.toLowerCase().endsWith('.exe') ? ['.exe', ''] : ['']
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = resolve(dir, command + suffix)
      try {
        accessSync(candidate, constants.X_OK)
        if (statSync(candidate).isFile()) return candidate
      } catch {
        // Continue to the next entry on PATH.
      }
    }
  }
}

/** @param {string} label @param {string} command @param {string[]} args @param {{shell?: boolean}} options */
function run(label, command, args, options = {}) {
  const executable = options.shell ? '"' + command + '"' : command
  const result = spawnSync(executable, args, {
    cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options
  })
  if (result.status === 0) {
    console.log('PASS ' + label)
    return
  }
  console.error('FAIL ' + label)
  if (result.stdout) process.stderr.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error || result.signal) console.error(result.error?.message ?? result.signal)
  process.exit(result.status ?? 1)
}

// On Windows, npm.cmd needs the command interpreter. Its arguments here are fixed.
const npmOptions = { shell: process.platform === 'win32' }
const npm = process.platform === 'win32'
  ? findExecutable('npm.cmd') ?? findExecutable('npm') ?? 'npm'
  : findExecutable('npm')
if (!npm) {
  console.error('FAIL npm executable unavailable')
  process.exit(1)
}
run('npm run typecheck', npm, ['run', 'typecheck'], npmOptions)
run('npm test', npm, ['test'], npmOptions)

if (process.argv.includes('--skip-orca') || process.env.CI) {
  console.log('SKIP Orca CLI (CI or --skip-orca)')
} else {
  const orca = findExecutable(process.env.ORCA_CLI_COMMAND || 'orca')
  if (orca) {
    for (const action of ['validate', 'check', 'test']) {
      run('orca plugin ' + action, orca, ['plugin', action, '.', '--json'])
    }
  } else {
    console.log('SKIP Orca CLI (executable unavailable)')
  }
}
