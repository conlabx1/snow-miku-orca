import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import {
  decodePsVis, psEnvironment, parseDelegatedWorkers, parseEtime, formatElapsed,
  parseCodexConfigModel, parseClaudeSettingsModel, resolveDefaultWorkerModels,
  resolveAmbiguousWrapperWorkdirs, scanLocalDelegatedWorkers
} from '../worker/delegated.ts'
import { mountPanel } from '../panel/panel.js'
import { connectStoredPrefs } from '../shared/storage.js'
import { mountEditor } from '../editor/editor.js'
import { DEFAULT_STAGE_DOC, normalizeStageDoc, decodeStageDoc, encodeStageDoc, mergeStageDoc } from '../editor/sync.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const httpsPrefix = 'https:' + '/' + '/'
const artworkLicenseUrl = httpsPrefix + 'piapro.jp/license/pcl/summary'

const ALLOWED_APP_TOKENS = new Set([
  '--background',
  '--foreground',
  '--editor-surface',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--border',
  '--input',
  '--ring',
  '--sidebar',
  '--sidebar-foreground',
  '--sidebar-border',
  '--sidebar-primary',
  '--sidebar-primary-foreground',
  '--sidebar-accent',
  '--sidebar-accent-foreground'
])

const REQUIRED_TERMINAL_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'selectionForeground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite'
]

const HEX6_RE = /^#[0-9a-f]{6}$/i

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'))
}

function filesUnder(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name)
    return entry.isDirectory() ? filesUnder(rel) : [rel]
  })
}

function relativeLuminance(hex) {
  const n = Number.parseInt(hex.slice(1), 16)
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

function contrastRatio(hexA, hexB) {
  const la = relativeLuminance(hexA)
  const lb = relativeLuminance(hexB)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

function parsePngDimensions(buf) {
  assert.ok(buf.length >= 24, 'PNG buffer too short')
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Invalid PNG signature')
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function parseJpegDimensions(buf) {
  assert.ok(buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8, 'Invalid JPEG signature')
  let i = 2
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1
      continue
    }
    const marker = buf[i + 1]
    if (marker === 0xd8 || marker === 0xd9) {
      i += 2
      continue
    }
    if (i + 3 >= buf.length) break
    const len = buf.readUInt16BE(i + 2)
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
    }
    i += 2 + len
  }
  throw new Error('Could not find JPEG SOF marker')
}

function parseWebpDimensions(buf) {
  assert.ok(buf.length >= 30, 'WEBP buffer too short')
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF', 'Invalid WEBP RIFF header')
  assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP', 'Invalid WEBP header')
  const chunk = buf.subarray(12, 16).toString('ascii')
  if (chunk === 'VP8 ') {
    assert.ok(buf.length >= 30, 'Truncated VP8 payload')
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
    return { width: w, height: h }
  }
  throw new Error(`Unsupported WEBP chunk: ${chunk}`)
}

function parseImageByExtension(relPath, allowedExts) {
  const ext = path.extname(relPath).toLowerCase()
  assert.ok(allowedExts.includes(ext), `Unsupported extension ${ext} for ${relPath}`)
  const abs = path.join(ROOT, relPath)
  assert.ok(fs.existsSync(abs), `Missing image asset ${relPath}`)
  const buf = fs.readFileSync(abs)
  assert.ok(buf.length > 1024, `Image asset ${relPath} unexpectedly small (${buf.length} bytes)`)
  if (ext === '.png') return { size: buf.length, ...parsePngDimensions(buf) }
  if (ext === '.jpg' || ext === '.jpeg') return { size: buf.length, ...parseJpegDimensions(buf) }
  if (ext === '.webp') return { size: buf.length, ...parseWebpDimensions(buf) }
  throw new Error(`Unhandled extension ${ext}`)
}

test('manifest and repository metadata match Orca 1.4.291+ plugin rules', () => {
  const manifest = readJson('orca-plugin.json')
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.main, 'worker/index.ts')
  assert.ok(fs.existsSync(path.join(ROOT, manifest.main)), 'Worker entry must exist')
  assert.equal(manifest.version, '0.4.15')
  const { scripts } = readJson('package.json')
  assert.equal(scripts.typecheck, 'tsc --noEmit')
  assert.equal(scripts.verify, 'node scripts/verify.mjs')
  const [node, preload, loader, runner, ...suites] = scripts.test.trim().split(/\s+/)
  assert.deepEqual([node, preload, loader, runner], ['node', '--import', './tests/support/orca-testing-loader.mjs', '--test'])
  assert.deepEqual(suites.sort(), [
    'editor/sync.test.ts', 'tests/roster.test.mjs', 'tests/validate-plugin.test.mjs', 'tests/workflows.test.mjs', 'worker/index.test.ts'
  ])
  assert.deepEqual(
    (manifest.contributes?.events || []).map((e) => e.on),
    ['workspace.created', 'workspace.removed', 'workspace.changed', 'agent.status.changed']
  )
  assert.equal(manifest.id, 'snow-miku')
  assert.equal(manifest.publisher, undefined)
  assert.equal(manifest.name, 'Snow Miku')
  assert.equal(manifest.license, 'LicenseRef-MIT-AIR-1.1')
  assert.equal(manifest.pluginApi, 1)
  assert.equal(manifest.engines?.orca, '>=1.4.291')
  assert.equal(manifest.repository, httpsPrefix + 'github.com/conlabx1/snow-miku-orca')
  assert.equal(manifest.author?.name, 'conlabx1')
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')), 'LICENSE file must exist')
  const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8')
  assert.ok(license.includes('MIT-AIR License (MIT with AI Reciprocity) v1.1'))
  assert.ok(license.includes('LICENSE-ASSETS.md'))
  const assetLicense = fs.readFileSync(path.join(ROOT, 'LICENSE-ASSETS.md'), 'utf8')
  for (const credit of [
    artworkLicenseUrl, 'Crypton Future Media, INC.',
    '初音ミク', '雪ミク', 'registered trademarks of Crypton Future Media, INC.',
    'Hatsune Miku', 'Snow Miku', 'non-commercial'
  ]) {
    assert.ok(assetLicense.includes(credit), `LICENSE-ASSETS.md must include ${credit}`)
  }

  const themeTitles = [
    ['snow-miku-dark', 'Snow Miku Dark'],
    ['snow-miku-light', 'Snow Miku Light'],
    ['snow-miku-soft-glacier', 'Snow Miku Soft Glacier'],
    ['snow-miku-aurora', 'Snow Miku Aurora'],
    ['snow-miku-high-contrast', 'Snow Miku High Contrast']
  ]
  for (const [key, dir] of [['themes', 'themes'], ['terminalThemes', 'terminal']]) {
    assert.deepEqual(manifest.contributes?.[key], themeTitles.map(([id, title]) => ({ id, title, path: `${dir}/${id}.json` })))
  }
  assert.equal(manifest.contributes?.iconThemes?.length, 1)
  assert.equal(manifest.contributes?.panels?.length, 1)

  const panel = manifest.contributes.panels[0]
  assert.equal(panel.id, 'snow-miku-stage')
  assert.equal(panel.ui, 'html')
  assert.equal(panel.whenHidden, 'keep')
  assert.ok(fs.existsSync(path.join(ROOT, panel.entry)), `Panel entry missing: ${panel.entry}`)
  assert.equal(panel.icon?.viewBox, '0 0 24 24')
  assert.equal(panel.icon?.mode, 'stroke')
  assert.ok(typeof panel.icon?.path === 'string' && panel.icon.path.startsWith('M'))
  assert.ok(panel.icon.path.length <= 4096)

  assert.deepEqual(manifest.contributes.customEditors, [{
    id: 'snow-miku-main-stage', title: 'Snow Miku Stage', icon: 'assets/icon.png',
    extensions: ['.snowmiku'], entry: 'editor/index.html', priority: 'default',
    contentKind: 'text', frame: 'isolated'
  }])
  assert.deepEqual(manifest.contributes.newFiles, [{
    id: 'snow-miku-stage-file', title: 'Snow Miku Stage', extension: '.snowmiku',
    template: 'editor/default.snowmiku', icon: 'assets/icon.png'
  }])
  assert.deepEqual(readJson(manifest.contributes.newFiles[0].template), {
    schemaVersion: 1, title: 'Snow Miku Stage', scene: 'auto', snowEnabled: true,
    snowIntensity: 'normal', rosterScope: 'all', hudCollapsed: false, note: ''
  })

  const caps = (manifest.capabilities || []).map((c) => c.kind)
  assert.deepEqual([...caps].sort(), [
    'agent:read', 'notifications:show', 'settings:own', 'storage:own', 'workspace:read', 'workspace:write'
  ])
  assert.equal(Object.hasOwn(manifest.contributes, 'keybindings'), false)
  assert.deepEqual(manifest.contributes.statusBarItems, [{
    id: 'snow-miku-status', text: 'Idle', icon: 'star', tone: 'neutral',
    tooltip: 'Snow Miku: All quiet', command: 'snow-miku.statusBarAction'
  }])
  assert.equal(manifest.contributes.commands.length, 4)
  assert.deepEqual(Object.fromEntries(manifest.contributes.commands.map(c => [c.id, c.title])), {
    'snow-miku.statusBarAction': 'Snow Miku: Focus Waiting Agent or Toggle Sidebar',
    'snow-miku.focusWaiting': 'Snow Miku: Focus Waiting Agent',
    'snow-miku.toggleSnow': 'Snow Miku: Toggle Snow',
    'snow-miku.cycleScene': 'Snow Miku: Cycle Scene'
  })
  assert.equal(manifest.contributes.settings.length, 4)
  assert.deepEqual(Object.fromEntries(manifest.contributes.settings.map(s => [s.key, [s.type, s.default]])), {
    notificationsEnabled: ['boolean', true], notifyMinSeconds: ['integer', 30],
    statusBarEnabled: ['boolean', true], parallaxEnabled: ['boolean', true]
  })
  const threshold = manifest.contributes.settings.find(s => s.key === 'notifyMinSeconds')
  assert.deepEqual([threshold.minimum, threshold.maximum], [0, 3600])
})

test('all 5 app theme JSONs are distinct and satisfy size, tokens, hex, text and border contrast', () => {
  const manifest = readJson('orca-plugin.json')
  const uiPairs = [
    ['--foreground', '--background'],
    ['--foreground', '--editor-surface'],
    ['--card-foreground', '--card'],
    ['--popover-foreground', '--popover'],
    ['--primary-foreground', '--primary'],
    ['--secondary-foreground', '--secondary'],
    ['--muted-foreground', '--muted'],
    ['--accent-foreground', '--accent'],
    ['--sidebar-foreground', '--sidebar'],
    ['--sidebar-primary-foreground', '--sidebar-primary'],
    ['--sidebar-accent-foreground', '--sidebar-accent']
  ]
  const nonTextPairs = [
    ['--border', '--background'],
    ['--input', '--background'],
    ['--sidebar-border', '--sidebar']
  ]
  const signatures = new Set()
  const backgroundKeys = new Set(['path', 'opacity', 'size', 'position', 'videoPath'])

  for (const entry of manifest.contributes.themes) {
    const abs = path.join(ROOT, entry.path)
    assert.ok(fs.existsSync(abs), `Missing theme file ${entry.path}`)
    const size = fs.statSync(abs).size
    assert.ok(size <= 16384, `${entry.path} exceeds 16 KiB (${size} bytes)`)

    const data = readJson(entry.path)
    assert.equal(data.schemaVersion, 1)
    assert.ok(data.base === 'dark' || data.base === 'light')
    assert.ok(Array.isArray(data.tokenColors) && data.tokenColors.length > 0)

    for (const key of Object.keys(data.tokens)) {
      assert.ok(ALLOWED_APP_TOKENS.has(key), `Disallowed token ${key} in ${entry.path}`)
      assert.match(data.tokens[key], HEX6_RE, `Invalid hex for ${key} in ${entry.path}`)
    }
    for (const req of ALLOWED_APP_TOKENS) {
      assert.ok(Object.hasOwn(data.tokens, req), `Missing token ${req} in ${entry.path}`)
    }

    signatures.add(`${data.base}:${data.tokens['--background']}:${data.tokens['--primary']}`)

    const isHighContrast = entry.id.includes('high-contrast')
    const minUiTarget = isHighContrast ? 7.0 : 4.5
    for (const [fgKey, bgKey] of uiPairs) {
      const ratio = contrastRatio(data.tokens[fgKey], data.tokens[bgKey])
      assert.ok(
        ratio >= minUiTarget,
        `${entry.path} UI pair ${fgKey} on ${bgKey} ratio ${ratio.toFixed(2)} < ${minUiTarget}`
      )
    }

    for (const [edgeKey, bgKey] of nonTextPairs) {
      const ratio = contrastRatio(data.tokens[edgeKey], data.tokens[bgKey])
      const [min, max] = isHighContrast ? [4.5, 21] : edgeKey === '--input' ? [3.0, 21] : [1.15, 1.8]
      assert.ok(
        ratio >= min && ratio <= max,
        `${entry.path} non-text ${edgeKey} on ${bgKey} ratio ${ratio.toFixed(2)} outside ${min} to ${max}`
      )
    }

    const editorBg = data.tokens['--editor-surface']
    for (const rule of data.tokenColors) {
      const fg = rule.settings?.foreground
      if (!fg) continue
      assert.match(fg, HEX6_RE, `Invalid syntax hex ${fg} in ${entry.path}`)
      const ratio = contrastRatio(fg, editorBg)
      const minSynTarget = isHighContrast ? 7.0 : 4.5
      assert.ok(
        ratio >= minSynTarget,
        `${entry.path} tokenColor ${fg} on ${editorBg} ratio ${ratio.toFixed(2)} < ${minSynTarget}`
      )
    }

    const { background } = data
    assert.ok(background && Object.getPrototypeOf(background) === Object.prototype, `Expected a plain background object in ${entry.path}`)
    for (const key of Object.keys(background)) {
      assert.ok(backgroundKeys.has(key), `Disallowed background key ${key} in ${entry.path}`)
    }

    assert.doesNotMatch(background.path, /^\/|\\|\.\./, `Unsafe background path in ${entry.path}`)
    assert.equal(background.path, 'editor/assets/theme-bg-aurora-center.webp')
    const artwork = fs.realpathSync(path.join(ROOT, background.path))
    assert.ok(artwork.startsWith(fs.realpathSync(ROOT) + path.sep), `Background outside plugin root in ${entry.path}`)
    assert.equal(background.size, 'cover')
    assert.equal(background.position, 'center')
    assert.ok(Number.isFinite(background.opacity) && background.opacity > 0 && background.opacity <= 1,
      `Invalid background opacity in ${entry.path}`)
    if (isHighContrast) assert.ok(background.opacity < 1, 'High Contrast background must be subtler than the standard themes')
    else assert.equal(background.opacity, 1, `Expected full background opacity in ${entry.path}`)
  }

  assert.equal(signatures.size, 5, 'All 5 app themes must have distinct base/background/primary identities')
})

test('all 5 terminal theme JSONs satisfy size, keys, hex format, and ANSI contrast', () => {
  const manifest = readJson('orca-plugin.json')
  const termSignatures = new Set()

  for (const entry of manifest.contributes.terminalThemes) {
    const abs = path.join(ROOT, entry.path)
    assert.ok(fs.existsSync(abs), `Missing terminal theme ${entry.path}`)
    const size = fs.statSync(abs).size
    assert.ok(size <= 16384, `${entry.path} exceeds 16 KiB (${size} bytes)`)

    const data = readJson(entry.path)
    assert.equal(data.schemaVersion, 1)
    assert.ok(data.mode === 'dark' || data.mode === 'light')

    for (const key of REQUIRED_TERMINAL_KEYS) {
      assert.ok(Object.hasOwn(data.terminal, key), `Missing terminal key ${key} in ${entry.path}`)
      assert.match(data.terminal[key], HEX6_RE, `Invalid terminal hex for ${key} in ${entry.path}`)
    }
    termSignatures.add(`${data.mode}:${data.terminal.background}:${data.terminal.cursor}`)

    const bg = data.terminal.background
    const isHighContrast = entry.id.includes('high-contrast')
    const fgRatio = contrastRatio(data.terminal.foreground, bg)
    assert.ok(
      fgRatio >= (isHighContrast ? 14.0 : 7.0),
      `${entry.path} foreground ratio ${fgRatio.toFixed(2)} too low`
    )

    const ansiCheckKeys = [
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'white',
      'brightRed',
      'brightGreen',
      'brightYellow',
      'brightBlue',
      'brightMagenta',
      'brightCyan',
      'brightWhite'
    ]
    for (const key of ansiCheckKeys) {
      const ratio = contrastRatio(data.terminal[key], bg)
      const target = isHighContrast ? 7.0 : 4.5
      assert.ok(
        ratio >= target,
        `${entry.path} ANSI ${key} (${data.terminal[key]}) on ${bg} ratio ${ratio.toFixed(2)} < ${target}`
      )
    }

    const brightBlackRatio = contrastRatio(data.terminal.brightBlack, bg)
    assert.ok(
      brightBlackRatio >= (isHighContrast ? 4.5 : 3.0),
      `${entry.path} brightBlack ratio ${brightBlackRatio.toFixed(2)} too low`
    )
  }

  assert.equal(termSignatures.size, 5, 'All 5 terminal themes must have distinct palettes')
})

test('artwork files exist, match real image headers, and meet dimension/size limits', () => {
  const manifest = readJson('orca-plugin.json')

  function checkImage(file, width, height, maxBytes) {
    const info = parseImageByExtension(file, ['.png', '.jpg', '.webp'])
    assert.deepEqual([info.width, info.height], [width, height], `Dimensions of ${file}`)
    assert.ok(info.size <= maxBytes, `${file} exceeds ${maxBytes} bytes (${info.size})`)
  }

  assert.equal(manifest.icon, 'assets/icon.png')
  assert.equal(manifest.cover.path, 'assets/cover.jpg')
  assert.ok(manifest.cover.alt && manifest.cover.alt.length > 5, 'Cover alt required')
  checkImage(manifest.icon, 256, 256, 256 * 1024)
  checkImage(manifest.cover.path, 1600, 1000, 1024 * 1024)

  assert.ok(manifest.screenshots.length >= 2 && manifest.screenshots.length <= 6)
  for (const theme of ['dark', 'light']) {
    const file = `assets/screenshots/snow-miku-${theme}.png`
    assert.ok(manifest.screenshots.some((shot) => shot.theme === theme && shot.path === file), file)
  }
  for (const shot of manifest.screenshots) {
    assert.ok(shot.alt && shot.alt.length > 5 && shot.alt.length <= 160, `Screenshot alt invalid length for ${shot.path}`)
    assert.ok(shot.caption && shot.caption.length > 5 && shot.caption.length <= 120, `Screenshot caption invalid length for ${shot.path}`)
    assert.ok(shot.theme === 'dark' || shot.theme === 'light', `Screenshot theme must be dark or light: ${shot.path}`)
    checkImage(shot.path, 1600, 1000, 1536 * 1024)
  }

  const scenes = {
    panel: [
      ['backdrop-night', 'sidebar-night.webp', 640, 1280],
      ['backdrop-day', 'sidebar-day.webp', 640, 1280]
    ],
    editor: [
      ['backdrop-night-wide', 'main-night-wide.webp', 1600, 1000],
      ['backdrop-night-portrait', 'main-night-portrait.webp', 896, 1200],
      ['backdrop-day-portrait', 'main-day-portrait.webp', 896, 1200]
    ]
  }
  for (const [dir, entries] of Object.entries(scenes)) {
    const html = fs.readFileSync(path.join(ROOT, dir, 'index.html'), 'utf8')
    const images = html.match(/<img\b[^>]*>/gi) || []
    for (const [id, file, width, height] of entries) {
      const tag = images.find((image) => image.includes(`id="${id}"`))
      assert.ok(tag && tag.includes(`src="./assets/${file}"`), `Incorrect source for ${id}`)
      assert.match(tag, /\bdecoding="async"/, `Expected asynchronous decoding on ${id}`)
      assert.match(tag, /\balt="[^"]+"/, `Missing illustration description on ${id}`)
      checkImage(path.join(dir, 'assets', file), width, height, dir === 'panel' ? 250_000 : 350_000)
    }
  }
  checkImage('editor/assets/theme-bg-aurora-center.webp', 1600, 1000, 350_000)
  for (const mode of ['day', 'night']) {
    assert.ok(!fs.existsSync(path.join(ROOT, 'panel/assets', `scene-${mode}.webp`)))
    const sidebar = fs.readFileSync(path.join(ROOT, 'panel/assets', `sidebar-${mode}.webp`))
    const stage = fs.readFileSync(path.join(ROOT, 'editor/assets', `main-${mode}-portrait.webp`))
    assert.ok(!sidebar.equals(stage), `Expected distinct sidebar and stage artwork for ${mode}`)
  }
  const imageFiles = ['assets', 'panel/assets', 'editor/assets'].flatMap(filesUnder)
    .filter((file) => /\.(?:png|jpe?g|webp|avif|svg|gif)$/i.test(file))
  const totalImageBytes = imageFiles.reduce((total, file) => total + fs.statSync(path.join(ROOT, file)).size, 0)
  assert.ok(totalImageBytes <= 8 * 1024 * 1024, `Total plugin images ${totalImageBytes} exceed 8 MB`)
})

test('sidebar contains the portrait and feathers the exposed edges on each side of 1/2', () => {
  const css = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
  const base = css.match(/^\.backdrop\s*\{([^}]+)\}/m)
  const narrow = css.match(/@media\s*\(\s*max-aspect-ratio\s*:\s*1\s*\/\s*2\s*\)\s*\{\s*\.backdrop\s*\{([^}]+)\}/)
  assert.ok(base && narrow, 'Expected base and narrow sidebar backdrop rules')
  const layouts = [
    [base[1], 'height: 100%', 'to right, transparent 0%, #000 12%, #000 88%, transparent 100%'],
    [narrow[1], 'width: 100%', 'to bottom, transparent 0%, transparent 10%, rgba(0, 0, 0, 0.45) 20%, #000 32%, #000 100%']
  ]
  const normalize = value => value.trim().replace(/\s+/g, ' ').replace(/\s*([:,])\s*/g, '$1')
  for (const [rule, size, feather] of layouts) {
    const declarations = rule.split(';').map(normalize)
    assert.ok(declarations.includes(normalize(size)), size)
    assert.ok(declarations.includes('object-fit:contain'), 'Expected the entire portrait to fit')
    assert.ok(declarations.includes('object-position:center bottom'), 'Expected Miku to remain at the base of the panel')
    for (const property of ['mask-image', '-webkit-mask-image']) {
      assert.ok(declarations.includes(normalize(`${property}: linear-gradient(${feather})`)), `Expected ${property} with ${feather}`)
    }
  }
})

function declarations(css, selector) {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  const rule = rules.find(([, selectors]) => selectors.trim() === selector)
  assert.ok(rule, `Missing CSS rule for ${selector}`)
  return rule[2].split(';').map(declaration => declaration.trim().replace(/\s+/g, ' ').replace(/\s*([:,])\s*/g, '$1'))
}

test('both frames size model pills beside truncated roster task text', () => {
  for (const frame of ['panel', 'editor']) {
    const css = fs.readFileSync(path.join(ROOT, frame, frame + '.css'), 'utf8')
    assert.ok(declarations(css, '.agent-task.has-model').includes('display:flex'))
    const task = declarations(css, '.agent-task-text')
    assert.ok(task.includes('min-width:0'))
    assert.ok(task.includes('text-overflow:ellipsis'))
    const model = declarations(css, '.agent-row .pill-model')
    assert.ok(model.includes('max-width:68%'))
    assert.ok(model.includes('flex:0 1 auto'))
    assert.ok(declarations(css, '.agent-row .pill-model:only-child').includes('max-width:100%'))
    if (frame === 'editor') {
      const generalRule = css.indexOf('.agent-row .pill {')
      assert.ok(generalRule >= 0 && generalRule < css.indexOf('.agent-row .pill-model {'))
    }
  }
})

test('panel and editor styles bound the roster during and after resizing', () => {
  const panel = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
  const editor = fs.readFileSync(path.join(ROOT, 'editor/editor.css'), 'utf8')

  const panelHud = declarations(panel, '#hud')
  assert.ok(panelHud.includes('max-height:calc(100% - 16px)'))
  assert.ok(panelHud.includes('overflow-y:auto'))

  for (const [css, ceiling] of [[panel, '65vh'], [editor, '55vh']]) {
    const limit = `min(var(--roster-height),${ceiling})`
    const customHeight = declarations(css, '#hud.has-custom-height #agent-list')
    assert.ok(customHeight.includes('height:' + limit))
    assert.ok(customHeight.includes('max-height:' + limit))
    assert.doesNotMatch(css, /#hud\.is-resizing\s+#agent-list\s*[,\{]/)
    const grip = declarations(css, '.roster-resize')
    assert.ok(grip.includes('touch-action:none'))
    assert.ok(grip.includes('height:12px'))
  }

  const narrowRules = [...editor.matchAll(/@media\s*\(\s*max-aspect-ratio\s*:\s*11\s*\/\s*10\s*\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)]
  const narrowCss = narrowRules.map(match => match[1]).join('\n')
  assert.ok(declarations(narrowCss, '#hud.has-custom-height').includes('max-height:72vh'))
})

function transitionTimes(css, selector, property) {
  const declaration = declarations(css, selector).findLast(entry => entry.startsWith('transition:'))
  assert.ok(declaration, 'Missing transition for ' + selector)
  // Commas in timing functions do not separate transitions.
  const transitions = declaration.slice('transition:'.length).replace(/\([^()]*\)/g, '()').split(',')
  const tokens = transitions.map(entry => entry.trim().split(/\s+/)).findLast(parts => parts.includes(property))
  assert.ok(tokens, 'Missing ' + property + ' transition for ' + selector)
  const times = tokens.flatMap(token => {
    const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(ms|s)$/i.exec(token)
    return match ? [Number(match[1]) * (match[2].toLowerCase() === 's' ? 1000 : 1)] : []
  })
  return { duration: times[0] ?? 0, delay: times[1] ?? 0 }
}

test('sidebar reveals the incoming portrait immediately and hides the outgoing portrait after its fade', () => {
  const css = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
  for (const visible of [false, true]) {
    const selector = '#stage.is-animated .backdrop' + (visible ? '.is-visible' : '')
    const opacity = transitionTimes(css, selector, 'opacity')
    const visibility = transitionTimes(css, selector, 'visibility')
    assert.ok(opacity.duration > 0, selector)
    if (visible) {
      assert.equal(visibility.delay, 0, selector)
    } else {
      assert.ok(visibility.delay > 0, selector)
      const tolerance = Number.EPSILON * Math.max(visibility.delay, opacity.duration)
      assert.ok(Math.abs(visibility.delay - opacity.duration) <= tolerance, selector)
    }
  }
})

test('sidebar places a self-contained celestial sky beneath the portrait and selects it by scene', () => {
  const html = fs.readFileSync(path.join(ROOT, 'panel/index.html'), 'utf8')
  const css = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
  const [nightLum, dayLum] = ['night', 'day'].map(scene => {
    const rule = declarations(css, '#stage.scene-' + scene)
    const hex = rule.findLast(entry => entry.startsWith('--zenith:'))?.slice('--zenith:'.length)
    assert.match(hex ?? '', /^#(?:[\da-f]{3}|[\da-f]{6})$/i, scene + ' zenith color')
    return relativeLuminance(hex.length === 4 ? hex.replace(/[\da-f]/gi, '$&$&') : hex)
  })
  assert.ok(nightLum < 0.15)
  assert.ok(dayLum > 0.5)
  assert.ok(dayLum > nightLum)
  const stage = html.match(/<main\b[^>]*\bid="stage"[^>]*>([\s\S]*?)<\/main>/)?.[1]
  const sky = stage?.match(/<svg\b[^>]*\bid="celestial-backdrop"[^>]*>[\s\S]*?<\/svg>/)
  assert.ok(sky, 'Expected an inline celestial backdrop inside the stage')
  assert.match(stage.slice(sky.index + sky[0].length), /^\s*<img\b[^>]*\bid="backdrop-night"/)
  assert.match(sky[0], /^<svg\b[^>]*\bviewBox="0 0 360 720"/)
  assert.match(sky[0], /^<svg\b[^>]*\bpreserveAspectRatio="xMidYMin slice"/)
  assert.match(sky[0], /^<svg\b[^>]*\baria-hidden="true"/)
  assert.doesNotMatch(sky[0], /<script\b/i)
  const ids = new Set(Array.from(sky[0].matchAll(/\bid="([^"]+)"/g), match => '#' + match[1]))
  for (const [, href, url] of sky[0].matchAll(/\bhref="([^"]*)"|url\(([^)]*)\)/g)) {
    assert.ok(ids.has(href ?? url), `Unresolved celestial reference: ${href ?? url}`)
  }

  const opacityRules = new Map()
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const opacity = body.match(/(?:^|;)\s*opacity\s*:\s*([01])\s*(?:;|$)/)
    if (!opacity) continue
    for (const selector of selectors.split(',')) {
      opacityRules.set(selector.trim().replace(/\s+/g, ' '), opacity[1])
    }
  }
  for (const mode of ['night', 'day']) {
    const group = 'celestial-' + mode
    assert.match(sky[0], new RegExp(`<g\\b[^>]*\\bclass="[^"]*\\b${group}\\b`))
    assert.equal(opacityRules.get(`.${group}`), '0', `Expected ${group} to be hidden by default`)
    assert.equal(opacityRules.get(`#stage.scene-${mode} .${group}`), '1', `Expected ${group} to be visible in its scene`)
  }
})

test('parallax layers keep their transform transition when the pointer leaves', () => {
  for (const frame of ['panel', 'editor']) {
    const css = fs.readFileSync(path.join(ROOT, frame, frame + '.css'), 'utf8')
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    const layers = ['#aurora-overlay', '#snow-layer']
    if (frame === 'panel') layers.push('#celestial-backdrop')
    for (const layer of layers) {
      const direct = []
      for (const [, selectors, declarations] of rules) {
        const group = selectors.split(',').map(s => s.trim())
        if (group.some(s => s.endsWith(layer))) assert.doesNotMatch(declarations, /\bscale\s*\(/)
        if (group.includes(layer)) direct.push(declarations)
      }
      const base = direct.join('\n')
      assert.match(base, /transform:\s*translate3d\(var\(--px,\s*0px\),\s*var\(--py,\s*0px\),\s*0\)/, frame + ' ' + layer)
      assert.match(base, /transition:\s*transform\s+160ms\s+ease-out\b/, frame + ' ' + layer)
    }
  }
})

test('icon theme maps only to existing safe SVG files', () => {
  const manifest = readJson('orca-plugin.json')
  const themeEntry = manifest.contributes.iconThemes[0]
  const iconTheme = readJson(themeEntry.path)
  assert.equal(iconTheme.schemaVersion, 1)

  const allRefs = new Set()
  for (const group of ['icons', 'fileNames', 'fileExtensions', 'folderNames', 'folderNamesExpanded']) {
    const table = iconTheme[group] || {}
    for (const rel of Object.values(table)) {
      allRefs.add(rel)
    }
  }
  assert.ok(allRefs.size >= 10, 'Expected icon mappings')

  for (const rel of allRefs) {
    assert.ok(rel.startsWith('icons/') && rel.endsWith('.svg'), `Unexpected icon path ${rel}`)
    const abs = path.join(ROOT, rel)
    assert.ok(fs.existsSync(abs), `Missing referenced SVG ${rel}`)
    const svg = fs.readFileSync(abs, 'utf8')
    const svgWithoutXmlns = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/gi, '')
    assert.match(svg, /<svg\b[^>]*viewBox="/i, `SVG missing viewBox: ${rel}`)
    assert.doesNotMatch(svg, /<script\b/i, `Script tag forbidden in ${rel}`)
    assert.doesNotMatch(svgWithoutXmlns, /https?:/i, `External URL forbidden in ${rel}`)
    assert.doesNotMatch(svg, /\son[a-z]+\s*=/i, `Inline event handler forbidden in ${rel}`)
  }
})

test('both frames and the worker avoid network and markup injection, and both frames support motion pauses', () => {
  const scripts = ['worker/index.ts', 'worker/delegated.ts', 'worker/workflows.ts', 'editor/sync.js',
    ...['shared', 'scripts', 'tests'].flatMap(filesUnder).filter(rel => /\.(?:m?js|ts)$/.test(rel))]
  const files = [...scripts]
  for (const dir of ['panel', 'editor']) {
    const markup = path.join(dir, 'index.html')
    const style = path.join(dir, dir + '.css')
    const script = path.join(dir, dir + '.js')
    files.push(markup, style, script)
    const html = fs.readFileSync(path.join(ROOT, markup), 'utf8')
    const css = fs.readFileSync(path.join(ROOT, style), 'utf8')
    assert.doesNotMatch(html, /feGaussianBlur/i)
    if (dir === 'panel') {
      for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (/\.flake\b/.test(selectors)) assert.doesNotMatch(declarations, /filter\s*:\s*drop-shadow/i)
      }
    }
    assert.ok(html.includes(`href="./${dir}.css"`))
    assert.ok(html.includes(`src="./${dir}.js"`))
    if (dir === 'editor') assert.match(html, /<script\b(?=[^>]*type="module")(?=[^>]*src="\.\/editor\.js")/)
    assert.doesNotMatch(html, /\son[a-z]+\s*=|\bjavascript\s*:/i, `Inline script in ${markup}`)
    assert.match(css, /\.is-paused\s*\*[^{]*\{[^}]*animation-play-state:\s*paused/i, `Missing visibility pause in ${style}`)
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, `Missing reduced motion rule in ${style}`)
    for (const [, ref] of html.matchAll(/(?:src|href)="(\.[^"]+)"/g)) {
      assert.ok(fs.existsSync(path.join(ROOT, dir, ref)), `Missing ${dir} resource ${ref}`)
    }
  }
  files.push('editor/sync.test.ts', 'worker/index.test.ts')
  const forbiddenApis = new RegExp('\\b(' + [
    'ev' + 'al', 'Func' + 'tion', 'XMLHttp' + 'Request', 'Web' + 'Socket', 'fe' + 'tch', 'send' + 'Beacon'
  ].join('|') + ')\\b')
  const markupSinks = new RegExp(['inner' + 'HTML', 'outer' + 'HTML', 'insertAdjacent' + 'HTML'].join('|'))
  for (const file of files) {
    const content = fs.readFileSync(path.join(ROOT, file), 'utf8')
    assert.doesNotMatch(content, /(?:https?|wss?|ftp):\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}/i, `External URL in ${file}`)
    assert.doesNotMatch(content, forbiddenApis, `Forbidden API in ${file}`)
    assert.doesNotMatch(content, markupSinks, `HTML injection sink in ${file}`)
  }
})

function mountFrame({ frame = 'panel', visibility = 'visible', isDark = true, plugin = false, documentApi, parallaxEnabled = true, reducedMotion = false, legacy = false, storage = true } = {}) {
  const html = fs.readFileSync(path.join(ROOT, frame, 'index.html'), 'utf8')

  class MockEl {
    constructor(tag) {
      this.tag = tag
      this.children = []
      this.parentNode = null
      this.scrollTop = 0
      this.childMutations = 0
      this.tabIndex = -1
      this.textContent = ''
      this.attrs = {}
      this.listeners = {}
      this.hidden = false
      this.title = ''
      this._classes = new Set()
      this._handlers = new Map()
      this.style = {
        vars: {},
        setProperty: (k, v) => { this.style.vars[k] = v }
      }
      if (!legacy) {
        this.style.removeProperty = k => delete this.style.vars[k]
        this.capturedPointers = new Set()
        this.pointerCaptures = []
        this.pointerReleases = []
        this.setPointerCapture = id => {
          this.capturedPointers.add(id)
          this.pointerCaptures.push(id)
        }
        this.releasePointerCapture = id => {
          this.capturedPointers.delete(id)
          this.pointerReleases.push(id)
        }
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
    set className(val) {
      this._classes = new Set(String(val).split(/\s+/).filter(Boolean))
    }
    get className() { return [...this._classes].join(' ') }
    set textContent(value) {
      for (const child of [...this.children]) this.removeChild(child)
      this.ownText = value
    }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join('') }
    get firstChild() { return this.children[0] || null }
    appendChild(node) {
      if (node.tag === 'frag') {
        for (const child of [...node.children]) this.appendChild(child)
      } else {
        node.parentNode?.removeChild(node)
        this.childMutations++
        this.children.push(node)
        node.parentNode = this
      }
      return node
    }
    insertBefore(node, ref) {
      if (ref == null) return this.appendChild(node)
      if (node === ref) return node
      if (ref.parentNode !== this) throw new Error('Invalid insertion reference')
      node.parentNode?.removeChild(node)
      this.childMutations++
      this.children.splice(this.children.indexOf(ref), 0, node)
      node.parentNode = this
      return node
    }
    removeChild(node) {
      const i = this.children.indexOf(node)
      if (i < 0) throw new Error('Cannot detach an unknown child')
      this.childMutations++
      this.children.splice(i, 1)
      node.parentNode = null
      for (let el = doc.activeElement; el; el = el.parentNode) {
        if (el === node) doc.activeElement = doc.body
      }
      return node
    }
    addEventListener(type, fn) {
      if (!this._handlers.has(type)) this._handlers.set(type, new Set())
      this._handlers.get(type).add(fn)
      this.listeners[type] = (event) => {
        for (const handler of [...this._handlers.get(type)]) handler(event)
      }
    }
    removeEventListener(type, fn) {
      const handlers = this._handlers.get(type)
      handlers?.delete(fn)
      if (!handlers?.size) {
        this._handlers.delete(type)
        delete this.listeners[type]
      }
    }
    fire(type, options = {}) {
      const event = { target: this, stopPropagation() { this.cancelBubble = true },
        preventDefault() { this.defaultPrevented = true }, ...options }
      for (let el = this; el; el = el.parentNode) {
        event.currentTarget = el
        el.listeners[type]?.(event)
        if (event.cancelBubble) break
      }
      return event
    }
    contains(node) {
      for (let el = node; el; el = el.parentNode) {
        if (el === this) return true
      }
      return false
    }
    focus() { doc.activeElement = this }
    select() { this.selected = true }
    getBoundingClientRect() { return { left: 10, top: 20, width: 400, height: 300 } }
    setAttribute(k, v) {
      this.attrs[k] = String(v)
      if (k.toLowerCase() === 'tabindex') this.tabIndex = Number(v)
    }
    removeAttribute(k) {
      delete this.attrs[k]
      if (k.toLowerCase() === 'tabindex') this.tabIndex = -1
    }
    getAttribute(k) { return this.attrs[k] ?? null }
  }

  if (legacy) {
    for (const key of ['insertBefore', 'removeAttribute', 'removeEventListener', 'select', 'focus', 'getBoundingClientRect']) {
      delete MockEl.prototype[key]
    }
  }
  const ids = {}
  for (const match of html.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*?\bid="([^"]+)"[^>]*>/gi)) {
    const el = new MockEl(match[1])
    el.hidden = /\shidden(?:\s|>)/.test(match[0])
    if (el.tag === 'input') {
      el.value = match[0].match(/\svalue="([^"]*)"/)?.[1] ?? ''
      el.disabled = /\sdisabled(?:\s|>)/.test(match[0])
    }
    ids[match[2]] = el
  }
  const intensityBtns = [...html.matchAll(/data-intensity="([^"]+)"/g)].map((m) => {
    const btn = new MockEl('button')
    btn.setAttribute('data-intensity', m[1])
    return btn
  })
  const backdropBtns = [...html.matchAll(/data-backdrop="([^"]+)"/g)].map((m) => {
    const btn = new MockEl('button')
    btn.setAttribute('data-backdrop', m[1])
    return btn
  })
  const scopeBtns = [...html.matchAll(/data-scope="([^"]+)"/g)].map((m) => {
    const btn = new MockEl('button')
    btn.setAttribute('data-scope', m[1])
    return btn
  })

  const doc = new MockEl('document')
  doc.visibilityState = visibility
  doc.documentElement = new MockEl('html')
  if (isDark) doc.documentElement.classList.add('dark')
  else doc.documentElement.classList.add('light')
  doc.body = new MockEl('body')
  doc.createElement = (tag) => new MockEl(tag)
  doc.createDocumentFragment = () => new MockEl('frag')
  doc.getElementById = (id) => ids[id] || null
  doc.querySelectorAll = (sel) => {
    if (sel === '[data-intensity]') return intensityBtns
    if (sel === '[data-backdrop]') return backdropBtns
    if (sel === '[data-scope]') return scopeBtns
    return []
  }

  const events = {}
  const hostCalls = []
  const storageReads = []
  const storageWrites = []
  const timers = new Map()
  const intervals = new Map()
  const animationFrames = new Map()
  const settingsEvents = {}
  const reducedMedia = new MockEl('media')
  reducedMedia.matches = reducedMotion
  function subscribe(target, key, handler) {
    target[key] = handler
    return { dispose() { if (target[key] === handler) delete target[key] } }
  }
  let nextTimerId = 1
  const storageEvents = {}

  const orcaMock = {
    on: (ev, handler) => subscribe(events, ev, handler),
    host: {
      has: () => true,
      call(method, params) {
        return new Promise((resolve, reject) => {
          hostCalls.push({ method, params, resolve, reject })
        })
      }
    },
    storage: storage ? {
      get(key) {
        return new Promise((resolve, reject) => { storageReads.push({ key, resolve, reject }) })
      },
      set(key, val) {
        storageWrites.push({ key, val })
        return Promise.resolve()
      },
      onDidChange: fn => subscribe(storageEvents, 'change', fn)
    } : undefined
  }
  if (!legacy) {
    orcaMock.settings = {
      async get(key) { return key === 'parallaxEnabled' ? parallaxEnabled : { parallaxEnabled } },
      onDidChange: fn => subscribe(settingsEvents, 'change', fn)
    }
  }
  const pluginRequests = []
  const pluginEvents = {}
  const pluginPosts = []
  if (plugin) {
    orcaMock.plugin = {
      request(method, params) {
        return new Promise((resolve, reject) => {
          pluginRequests.push({ method, params, resolve, reject })
        })
      },
      on: (ev, handler) => subscribe(pluginEvents, ev, handler),
      post(ev, payload) { pluginPosts.push({ ev, payload }) }
    }
  }
  const textOf = (node) => (node.children.length ? node.children.map(textOf).join(' ') : node.textContent)

  if (documentApi) orcaMock.document = documentApi
  const window = new MockEl('window')
  window.orca = orcaMock
  window.matchMedia = query => query.includes('reduced-motion') ? reducedMedia : { matches: isDark }
  window.setTimeout = (fn, delay) => {
    const id = nextTimerId++
    timers.set(id, { delay, fn() { timers.delete(id); fn() } })
    return id
  }
  window.clearTimeout = id => timers.delete(id)
  if (!legacy) {
    window.innerHeight = 900
    window.requestAnimationFrame = fn => {
      const id = nextTimerId++
      animationFrames.set(id, fn)
      return id
    }
    window.cancelAnimationFrame = id => animationFrames.delete(id)
    window.setInterval = (fn, delay) => {
      const id = nextTimerId++
      intervals.set(id, { fn, delay })
      return id
    }
    window.clearInterval = id => intervals.delete(id)
  }
  const ready = frame === 'panel' ? mountPanel(window, doc) : mountEditor(window, doc)
  return {
    ready,
    window,
    close(persisted = false) { window.fire('pagehide', { persisted }) },
    setParallax(value) {
      parallaxEnabled = value
      settingsEvents.change?.({ key: 'parallaxEnabled' })
    },
    setReducedMotion(value) {
      reducedMedia.matches = value
      reducedMedia.fire('change', { matches: value })
    },
    drawFrame() {
      for (const [id, draw] of [...animationFrames]) {
        animationFrames.delete(id)
        draw()
      }
    },
    pluginEvents, settingsEvents, storageEvents, reducedMedia, intervals, animationFrames,
    ids,
    doc,
    intensityBtns,
    backdropBtns,
    scopeBtns,
    events,
    hostCalls,
    storageReads,
    storageWrites,
    pluginRequests,
    pluginPosts,
    timers,
    emit(ev, payload) { return events[ev]?.(payload) },
    push(ev, payload) { return pluginEvents[ev]?.(payload) },
    triggerStorageChange(ev) { return storageEvents.change?.(ev) },
    setVisibility(v) { doc.visibilityState = v; doc.listeners.visibilitychange?.() },
    mood() { return ids['mood-badge'].textContent },
    count() { return ids['roster-count'].textContent },
    rows() { return ids['agent-list'].children },
    agentTexts() { return ids['agent-list'].children.map(textOf) }
  }
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve))

test('both frame headers place the stage controls toggle immediately before the HUD collapse button', () => {
  for (const frame of ['panel', 'editor']) {
    const html = fs.readFileSync(path.join(ROOT, frame, 'index.html'), 'utf8')
    const headerPattern = frame === 'panel'
      ? /<header class="hud-row">([\s\S]*?)<\/header>/
      : /<div class="masthead">([\s\S]*?)<\/div>\s*<div class="roster-header">/
    const header = html.match(headerPattern)?.[1]
    assert.ok(header, frame)
    const toggle = header.match(/(<button\b[^>]*\bid="controls-toggle"[^>]*>)([\s\S]*?)<\/button>/)
    assert.ok(toggle, frame)
    assert.match(toggle[2], /<svg\b[^>]*aria-hidden="true"/)
    assert.match(header.slice(toggle.index + toggle[0].length), /^\s*<button\b[^>]*\bid="hud-collapse"/)
    const attributes = new Set(toggle[1].match(/[\w-]+="[^"]*"/g))
    for (const attribute of ['class="icon-btn"', 'type="button"', 'aria-expanded="true"', 'aria-controls="controls"',
      'aria-label="Hide stage controls"', 'title="Hide stage controls"']) {
      assert.ok(attributes.has(attribute), frame + ' needs ' + attribute)
    }
    if (frame === 'editor') {
      const beforeNote = html.match(/<div id="controls"([\s\S]*?)<label class="note">/)
      assert.ok(beforeNote, frame)
      const nestedGroups = [...beforeNote[1].matchAll(/<div\b/g)].length
      assert.equal([...beforeNote[1].matchAll(/<\/div>/g)].length, nestedGroups + 1, 'Note follows the controls group')
    }
  }
})

test('both frames scope chevron rotation and collapse only the stage controls group', () => {
  for (const [frame, color] of [['panel', '--seg-on-bg'], ['editor', '--mint']]) {
    const css = fs.readFileSync(path.join(ROOT, frame, frame + '.css'), 'utf8')
    assert.ok(declarations(css, '#hud.is-collapsed #hud-collapse svg').includes('transform:rotate(180deg)'))
    assert.doesNotMatch(css, /#hud\.is-collapsed\s+\.icon-btn\s+svg\b/)
    const hidden = ['#hud.is-collapsed #hud-body']
    if (frame === 'editor') hidden.push('#hud.is-collapsed .scope')
    hidden.push('#hud.is-collapsed #controls-toggle')
    assert.ok(declarations(css, hidden.join(', ')).includes('display:none'))
    assert.ok(declarations(css, '#hud.is-controls-collapsed #controls').includes('display:none'))
    assert.ok(declarations(css, '#controls-toggle[aria-expanded="true"]').includes('color:var(' + color + ')'))
    if (frame === 'editor') {
      assert.ok(declarations(css, '#hud.is-controls-collapsed .note').includes('margin-top:4px'))
      assert.ok(css.includes('.icon-btn:hover:not(:disabled)'))
    }
  }
})

test('both frames expose a labeled HUD opacity slider and percentage', () => {
  for (const [frame, initial] of [['panel', 85], ['editor', 90]]) {
    const html = fs.readFileSync(path.join(ROOT, frame, 'index.html'), 'utf8')
    const slider = html.match(/<input\b[^>]*\bid="hud-opacity"[^>]*>/)?.[0]
    assert.ok(slider, frame)
    const attributes = new Set(slider.match(/[\w-]+="[^"]*"/g))
    for (const attribute of ['type="range"', 'min="0"', 'max="100"', 'step="5"', 'aria-label="HUD opacity"', `value="${initial}"`]) {
      assert.ok(attributes.has(attribute), frame + ' needs ' + attribute)
    }
    const readout = html.match(/<span\b[^>]*\bid="hud-opacity-value"[^>]*>([^<]+)<\/span>/)
    assert.equal(readout?.[1], initial + '%', frame)
    if (frame === 'panel') {
      const css = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
      for (const selector of [':root', 'body.theme-light']) {
        assert.ok(declarations(css, selector).includes('--hud-alpha:' + initial / 100), selector)
      }
    }
  }
})

test('both frames style HUD opacity, glass blur and low-opacity day and night contrast', () => {
  for (const [frame, tint, day, night] of [
    ['panel', '--hud-rgb', '245 251 255', '10 18 34'],
    ['editor', '--glass-rgb', '242 250 253', '12 31 49']
  ]) {
    const css = fs.readFileSync(path.join(ROOT, frame, frame + '.css'), 'utf8')
    assert.match(css, /--hud-alpha\s*:/, frame)
    assert.match(css, /--hud-blur\s*:/, frame)
    assert.match(css, /backdrop-filter:\s*blur\(var\(--hud-blur\)\)/, frame)
    for (const [scene, rgb] of [['day', day], ['night', night]]) {
      const rule = declarations(css, `#stage.scene-${scene} #hud.is-hud-clear`)
      assert.ok(rule.includes(tint + ':' + rgb), frame + ' ' + scene)
      assert.ok(rule.some(property => property.startsWith('text-shadow:')), frame + ' ' + scene)
    }
    const transparent = css.match(/#hud\.is-hud-transparent\s*\{([^}]*)\}/)?.[1]
    assert.ok(transparent, frame)
    assert.match(transparent, /border-color:\s*transparent/, frame)
    assert.match(transparent, /box-shadow:\s*none/, frame)
    assert.match(transparent, /(?:^|;)\s*backdrop-filter:\s*none/, frame)
  }
})

function assertHudOpacity(frame, percent, alpha, blur) {
  const { hud } = frame.ids
  assert.equal(hud.style.vars['--hud-alpha'], alpha)
  assert.equal(hud.style.vars['--hud-blur'], blur)
  assert.equal(hud.classList.contains('has-custom-opacity'), alpha !== undefined)
  assert.equal(hud.classList.contains('is-hud-clear'), percent < 45)
  assert.equal(hud.classList.contains('is-hud-transparent'), percent === 0)
  assert.equal(frame.ids['hud-opacity'].getAttribute('aria-valuetext'), percent + '%')
  assert.equal(frame.ids['hud-opacity-value'].textContent, percent + '%')
}

function assertControlsCollapsed(frame, collapsed) {
  const button = frame.ids['controls-toggle']
  const label = collapsed ? 'Show stage controls' : 'Hide stage controls'
  assert.equal(frame.ids.hud.classList.contains('is-controls-collapsed'), collapsed)
  assert.equal(button.getAttribute('aria-expanded'), String(!collapsed))
  assert.equal(button.getAttribute('aria-label'), label)
  assert.equal(button.title, label)
}

test('panel stage controls toggle independently of the HUD and preserve other preferences', async () => {
  const panel = mountFrame()
  const key = 'snow-miku-stage-prefs'
  const otherPrefs = {
    backdropMode: 'day', snowEnabled: false, snowIntensity: 'heavy', rosterScope: 'workers',
    hudCollapsed: false, rosterHeight: 180, hudOpacity: 70, extension: { version: 2 }
  }
  panel.storageReads[0].resolve(otherPrefs)
  await flushMicrotasks()
  const toggle = panel.ids['controls-toggle']
  const collapse = panel.ids['hud-collapse']
  assertControlsCollapsed(panel, false)
  toggle.fire('click')
  assertControlsCollapsed(panel, true)
  assert.equal(collapse.getAttribute('aria-expanded'), 'true')
  assert.equal(panel.ids.hud.classList.contains('is-collapsed'), false)
  await flushMicrotasks()
  for (const hudCollapsed of [true, false]) {
    collapse.fire('click')
    assertControlsCollapsed(panel, true)
    assert.equal(collapse.getAttribute('aria-expanded'), String(!hudCollapsed))
    assert.equal(panel.ids.hud.classList.contains('is-collapsed'), hudCollapsed)
    await flushMicrotasks()
  }
  toggle.fire('click')
  assertControlsCollapsed(panel, false)
  assert.equal(collapse.getAttribute('aria-expanded'), 'true')
  await flushMicrotasks()
  assert.deepEqual(panel.storageWrites, [
    { key, val: { ...otherPrefs, controlsCollapsed: true } },
    { key, val: { ...otherPrefs, controlsCollapsed: true, hudCollapsed: true } },
    { key, val: { ...otherPrefs, controlsCollapsed: true } },
    { key, val: otherPrefs }
  ])
  panel.close()
})

test('panel stage controls reject malformed storage values and reset when the key is deleted', async () => {
  const panel = mountFrame()
  const key = 'snow-miku-stage-prefs'
  panel.storageReads[0].resolve({ controlsCollapsed: true })
  await flushMicrotasks()
  assertControlsCollapsed(panel, true)
  for (const stored of [{ controlsCollapsed: 'true' }, { controlsCollapsed: true }, null]) {
    panel.triggerStorageChange({ key })
    panel.storageReads.at(-1).resolve(stored)
    await flushMicrotasks()
    assertControlsCollapsed(panel, stored?.controlsCollapsed === true)
  }
  assert.deepEqual(panel.storageWrites, [])
  panel.close()
})

test('panel HUD opacity previews live, commits once and resets to the theme', async () => {
  const panel = mountFrame()
  const otherPrefs = {
    backdropMode: 'day', snowEnabled: false, snowIntensity: 'light', rosterScope: 'here',
    rosterHeight: 192, hudCollapsed: false, extension: { version: 2 }
  }
  panel.storageReads[0].resolve({ ...otherPrefs, hudOpacity: 75 })
  await flushMicrotasks()
  const slider = panel.ids['hud-opacity']
  assert.equal(slider.value, '75')
  assertHudOpacity(panel, 75, '0.75', '14px')
  for (const [value, alpha, blur] of [[100, '1', '14px'], [45, '0.45', '11px'], [40, '0.4', '9px'], [0, '0', '0px']]) {
    slider.value = String(value)
    slider.fire('input')
    assertHudOpacity(panel, value, alpha, blur)
  }
  assert.deepEqual(panel.storageWrites, [])
  slider.fire('change')
  slider.fire('change')
  await flushMicrotasks()
  const key = 'snow-miku-stage-prefs'
  assert.deepEqual(panel.storageWrites, [{ key, val: { ...otherPrefs, hudOpacity: 0 } }])
  panel.ids['hud-opacity-value'].fire('dblclick')
  slider.fire('dblclick')
  await flushMicrotasks()
  assertHudOpacity(panel, 85, undefined, undefined)
  assert.deepEqual(panel.storageWrites.map(write => write.val), [{ ...otherPrefs, hudOpacity: 0 }, otherPrefs])
  assert.equal(panel.storageWrites[1].key, key)
  panel.close()
})

test('panel HUD opacity keyboard resets restore the default and clear the saved override', async () => {
  for (const key of ['Backspace', 'Delete']) {
    const panel = mountFrame()
    panel.storageReads[0].resolve({ hudOpacity: 20 })
    await flushMicrotasks()
    const slider = panel.ids['hud-opacity']
    assert.equal(slider.value, '20')
    assert.ok(!slider.fire('keydown', { key: 'ArrowRight' }).defaultPrevented)
    assert.equal(panel.storageWrites.length, 0)
    assert.ok(slider.fire('keydown', { key }).defaultPrevented, key)
    await flushMicrotasks()
    assert.equal(slider.value, '85')
    assertHudOpacity(panel, 85, undefined, undefined)
    assert.equal(panel.storageWrites.length, 1)
    assert.ok(!Object.hasOwn(panel.storageWrites[0].val, 'hudOpacity'))
    panel.close()
  }
})

test('editor HUD opacity previews, commits and resets per document and respects read-only mode', async () => {
  const edits = []
  let metadata
  let replace
  const base = { ...DEFAULT_STAGE_DOC, title: 'Polar night', extra: 'keep' }
  const session = {
    value: base, readOnly: false,
    change(next) { this.value = next; edits.push(next) },
    onReplace(fn) { replace = fn }, async flush() {}, dispose() {}
  }
  const frame = mountFrame({ frame: 'editor', documentApi: {
    async session() { return session },
    onDidChange(fn) { metadata = fn }
  } })
  const slider = frame.ids['hud-opacity']
  assert.equal(slider.disabled, true)
  await frame.ready
  assert.equal(slider.disabled, false)
  assertHudOpacity(frame, 90, undefined, undefined)
  slider.value = '30'
  slider.fire('input')
  assertHudOpacity(frame, 30, '0.3', '8px')
  assert.deepEqual(edits, [])
  slider.fire('change')
  slider.fire('change')
  assert.ok(slider.fire('keydown', { key: 'Delete' }).defaultPrevented)
  assert.deepEqual(edits, [{ ...base, hudOpacity: 30 }, base])
  assertHudOpacity(frame, 90, undefined, undefined)

  session.value = { ...base, hudOpacity: 70 }
  replace(session.value)
  assert.equal(slider.value, '70')
  assertHudOpacity(frame, 70, '0.7', '16px')
  slider.value = '15'
  slider.fire('input')
  assertHudOpacity(frame, 15, '0.15', '4px')
  session.readOnly = true
  metadata({ readOnly: true })
  assert.equal(slider.disabled, true)
  assert.equal(slider.value, '70')
  assertHudOpacity(frame, 70, '0.7', '16px')
  for (const key of ['Backspace', 'Delete']) {
    assert.ok(!slider.fire('keydown', { key }).defaultPrevented)
    assert.equal(slider.value, '70')
  }
  slider.value = '0'
  for (const event of ['input', 'change', 'dblclick']) slider.fire(event)
  frame.ids['hud-opacity-value'].fire('dblclick')
  assertHudOpacity(frame, 70, '0.7', '16px')
  assert.equal(edits.length, 2)
  assert.equal(frame.storageWrites.length, 0)
  frame.close()
})

function assertRosterHeight(frame, height) {
  const hud = frame.ids.hud
  assert.equal(hud.classList.contains('has-custom-height'), height !== null)
  assert.equal(hud.style.vars['--roster-height'], height === null ? undefined : height + 'px')
  assert.equal(frame.ids['roster-resize'].getAttribute('aria-valuenow'), height === null ? null : String(height))
}

function assertRosterDragging(frame, active) {
  assert.equal(frame.ids.hud.classList.contains('is-resizing'), active)
  assert.equal(frame.doc.body.classList.contains('is-resizing'), active)
  for (const type of ['pointermove', 'pointerup', 'pointercancel', 'blur']) {
    assert.equal(Boolean(frame.window.listeners[type]), active, type)
  }
  assert.equal(Boolean(frame.ids['roster-resize'].listeners.lostpointercapture), active, 'lostpointercapture')
}

test('both frames expose a keyboard-accessible resize separator between the roster and controls', () => {
  for (const frame of ['panel', 'editor']) {
    const html = fs.readFileSync(path.join(ROOT, frame, 'index.html'), 'utf8')
    const separator = html.match(/id="hud-body"[^>]*>\s*<ul\b[^>]*\bid="agent-list"[^>]*>\s*<\/ul>\s*<div\b([^>]*)>\s*<\/div>\s*<div\b[^>]*\bid="controls"/)
    assert.ok(separator, frame)
    const attributes = new Set(separator[1].match(/[\w-]+="[^"]*"/g))
    for (const attribute of [
      'id="roster-resize"', 'class="roster-resize"', 'role="separator"', 'tabindex="0"',
      'aria-orientation="horizontal"', 'aria-controls="agent-list"', 'aria-label="Resize agent list height"',
      'aria-valuemin="48"', 'aria-valuemax="600"', 'title="Drag to resize agent list, double-click to reset"'
    ]) {
      assert.ok(attributes.has(attribute), frame + ' separator needs ' + attribute)
    }
  }
})

test('panel roster drag previews the height and saves one bounded value on release', async () => {
  for (const [viewport, maxHeight, endY, height] of [
    [900, 585, -1000, 48], [900, 585, 2000, 585], [1100, 600, 2000, 600], [60, 48, 2000, 48]
  ]) {
    const panel = mountFrame()
    panel.ids['agent-list'].getBoundingClientRect = () => ({ height: 140.6 })
    panel.storageReads[0].resolve({ backdropMode: 'day' })
    await flushMicrotasks()
    const handle = panel.ids['roster-resize']
    assert.equal(handle.getAttribute('aria-valuemax'), '585')
    panel.window.innerHeight = viewport
    const down = handle.fire('pointerdown', { button: 0, clientY: 100, pointerId: 1 })
    assert.ok(down.defaultPrevented)
    assert.equal(handle.getAttribute('aria-valuemax'), String(maxHeight))
    assertRosterDragging(panel, true)
    panel.window.fire('pointermove', { clientY: 120, pointerId: 1 })
    assertRosterHeight(panel, Math.min(161, maxHeight))
    panel.window.fire('pointermove', { clientY: endY, pointerId: 1 })
    assertRosterHeight(panel, height)
    assert.equal(panel.storageWrites.length, 0)
    panel.window.fire('pointerup', { pointerId: 1 })
    await flushMicrotasks()
    assertRosterDragging(panel, false)
    assertRosterHeight(panel, height)
    assert.equal(panel.storageWrites.length, 1)
    const [{ key, val }] = panel.storageWrites
    assert.equal(key, 'snow-miku-stage-prefs')
    assert.equal(val.rosterHeight, height)
    assert.equal(val.backdropMode, 'day')
    panel.close()
  }
})

test('roster pointer capture is released once on pointerup, pointercancel or close', () => {
  for (const finish of ['pointerup', 'pointercancel', 'close']) {
    const panel = mountFrame()
    const handle = panel.ids['roster-resize']
    handle.fire('pointerdown', { clientY: 100, pointerId: 7 })
    assert.deepEqual(handle.pointerCaptures, [7])
    assert.deepEqual([...handle.capturedPointers], [7])
    assert.deepEqual(handle.pointerReleases, [])

    if (finish === 'close') panel.close()
    else panel.window.fire(finish, { pointerId: 7 })
    assertRosterDragging(panel, false)
    assert.equal(handle.capturedPointers.size, 0)
    panel.close()
    assert.deepEqual(handle.pointerReleases, [7])
  }
})

test('a second pointer cannot move, finish or cancel the active roster drag', async () => {
  const panel = mountFrame()
  panel.storageReads[0].resolve({ rosterHeight: 184 })
  await flushMicrotasks()
  const handle = panel.ids['roster-resize']
  handle.fire('pointerdown', { clientY: 100, pointerId: 7 })
  for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
    panel.window.fire(type, { clientY: 200, pointerId: 8 })
    assertRosterHeight(panel, 184)
    assertRosterDragging(panel, true)
    assert.deepEqual([...handle.capturedPointers], [7])
  }
  assert.equal(panel.storageWrites.length, 0)
  panel.window.fire('pointermove', { clientY: 132, pointerId: 7 })
  assertRosterHeight(panel, 216)
  panel.window.fire('pointerup', { pointerId: 7 })
  await flushMicrotasks()
  assertRosterDragging(panel, false)
  assert.deepEqual(panel.storageWrites.map(write => write.val.rosterHeight), [216])
  panel.close()
})

test('a click or double-click with small pointer jitter leaves automatic roster height and storage untouched', async () => {
  const panel = mountFrame()
  panel.storageReads[0].resolve({})
  await flushMicrotasks()
  const handle = panel.ids['roster-resize']
  handle.fire('pointerdown', { button: 2, clientY: 100, pointerId: 2 })
  assertRosterDragging(panel, false)
  for (const clientY of [102, 98]) {
    handle.fire('pointerdown', { button: 0, clientY: 100, pointerId: 1 })
    assertRosterDragging(panel, true)
    panel.window.fire('pointermove', { buttons: 1, clientY, pointerId: 1 })
    assertRosterHeight(panel, null)
    panel.window.fire('pointerup', { clientY, pointerId: 1 })
    assertRosterDragging(panel, false)
    assertRosterHeight(panel, null)
  }
  handle.fire('dblclick')
  assertRosterHeight(panel, null)
  await flushMicrotasks()
  assert.equal(panel.storageWrites.length, 0)
  panel.close()
})

test('a move with no primary button ends the roster drag at its last preview', async () => {
  for (const moved of [false, true]) {
    const panel = mountFrame()
    panel.ids['agent-list'].getBoundingClientRect = () => ({ height: 120 })
    panel.storageReads[0].resolve({})
    await flushMicrotasks()
    const handle = panel.ids['roster-resize']
    handle.fire('pointerdown', { pointerId: 1, clientY: 100 })
    if (moved) {
      panel.window.fire('pointermove', { pointerId: 1, buttons: 1, clientY: 103 })
      assertRosterHeight(panel, 123)
      panel.window.fire('pointermove', { pointerId: 1, buttons: 1, clientY: 101 })
      assertRosterHeight(panel, 121)
    }
    panel.window.fire('pointermove', { pointerId: 1, buttons: 0, clientY: 200 })
    assertRosterDragging(panel, false)
    assert.deepEqual(handle.pointerReleases, [1])
    assertRosterHeight(panel, moved ? 121 : null)
    panel.window.fire('pointerup', { pointerId: 1 })
    await flushMicrotasks()
    assert.deepEqual(panel.storageWrites.map(write => write.val.rosterHeight), moved ? [121] : [])
    panel.close()
  }
})

test('lost pointer capture commits a roster drag and window blur restores the saved height', async () => {
  for (const finish of ['lostpointercapture', 'blur']) {
    const panel = mountFrame()
    panel.storageReads[0].resolve({ rosterHeight: 184 })
    await flushMicrotasks()
    const handle = panel.ids['roster-resize']
    handle.fire('pointerdown', { pointerId: 7, clientY: 50 })
    panel.window.fire('pointermove', { pointerId: 7, buttons: 1, clientY: 90 })
    assertRosterHeight(panel, 224)
    handle.fire('lostpointercapture', { pointerId: 8 })
    assertRosterDragging(panel, true)
    if (finish === 'lostpointercapture') handle.fire(finish, { pointerId: 7 })
    else panel.window.fire(finish)
    assertRosterDragging(panel, false)
    assert.deepEqual(handle.pointerReleases, [7])
    assertRosterHeight(panel, finish === 'blur' ? 184 : 224)
    panel.window.fire('pointerup', { pointerId: 7 })
    await flushMicrotasks()
    assert.deepEqual(panel.storageWrites.map(write => write.val.rosterHeight), finish === 'blur' ? [] : [224])
    panel.close()
  }
})

test('viewport resize updates roster separator bounds without changing the saved height', async () => {
  const panel = mountFrame()
  panel.storageReads[0].resolve({ rosterHeight: 400 })
  await flushMicrotasks()
  const handle = panel.ids['roster-resize']
  assert.ok(panel.window.listeners.resize)
  for (const [viewport, maximum, current] of [[400, 260, 260], [1000, 600, 400]]) {
    panel.window.innerHeight = viewport
    panel.window.fire('resize')
    assert.equal(handle.getAttribute('aria-valuemax'), String(maximum))
    assert.equal(handle.getAttribute('aria-valuenow'), String(current))
    assert.equal(panel.ids.hud.style.vars['--roster-height'], '400px')
  }
  assert.equal(panel.storageWrites.length, 0)
  panel.close()
  assert.equal(panel.window.listeners.resize, undefined)
})

test('the roster expands past its rows, shrinks from the chosen height and resets on double-click', async () => {
  const panel = mountFrame()
  panel.ids['agent-list'].getBoundingClientRect = () => ({ height: 100 })
  panel.storageReads[0].resolve({})
  await flushMicrotasks()
  const handle = panel.ids['roster-resize']
  for (const [startY, endY, saved, next] of [[100, 180, null, 180], [180, 146, 180, 146]]) {
    handle.fire('pointerdown', { pointerId: 1, clientY: startY })
    assertRosterHeight(panel, saved)
    panel.window.fire('pointermove', { pointerId: 1, buttons: 1, clientY: endY })
    assertRosterHeight(panel, next)
    panel.window.fire('pointerup', { pointerId: 1, clientY: endY })
    assertRosterDragging(panel, false)
    assertRosterHeight(panel, next)
    await flushMicrotasks()
  }
  handle.fire('dblclick')
  await flushMicrotasks()
  assertRosterHeight(panel, null)
  assertRosterDragging(panel, false)
  assert.deepEqual(panel.storageWrites.map(write => write.val.rosterHeight), [180, 146, undefined])
  assert.ok(!Object.hasOwn(panel.storageWrites.at(-1).val, 'rosterHeight'))
  panel.close()
})

test('cancel restores the saved panel height and closing mid-drag detaches pointer listeners', async () => {
  const panel = mountFrame()
  panel.storageReads[0].resolve({ rosterHeight: 184 })
  await flushMicrotasks()
  const handle = panel.ids['roster-resize']
  for (const finish of ['cancel', 'close']) {
    handle.fire('pointerdown', { clientY: 20, pointerId: 1 })
    panel.window.fire('pointermove', { clientY: 40, pointerId: 1 })
    assertRosterDragging(panel, true)
    assertRosterHeight(panel, 204)
    if (finish === 'cancel') {
      panel.window.fire('pointercancel', { pointerId: 1 })
      assertRosterHeight(panel, 184)
    } else {
      panel.close()
      assert.deepEqual(handle.listeners, {})
    }
    assertRosterDragging(panel, false)
    panel.window.fire('pointerup', { pointerId: 1 })
    await flushMicrotasks()
    assert.equal(panel.storageWrites.length, 0)
  }
})

test('panel roster keyboard steps use the measured height and resets omit the stored field', async () => {
  const panel = mountFrame()
  panel.storageReads[0].resolve({ rosterHeight: 200 })
  await flushMicrotasks()
  panel.ids['agent-list'].getBoundingClientRect = () => ({ height: 137 })
  assertRosterHeight(panel, 200)
  const handle = panel.ids['roster-resize']
  for (const [action, height] of [
    ['dblclick', null], ['ArrowDown', 153], ['ArrowDown', 169], ['ArrowUp', 153],
    ['Home', null], ['ArrowUp', 121], ['0', null]
  ]) {
    const before = panel.storageWrites.length
    if (action === 'dblclick') handle.fire('dblclick')
    else assert.ok(handle.fire('keydown', { key: action }).defaultPrevented)
    await flushMicrotasks()
    assertRosterHeight(panel, height)
    assert.equal(panel.storageWrites.length, before + 1)
    const { val } = panel.storageWrites.at(-1)
    if (height === null) assert.ok(!Object.hasOwn(val, 'rosterHeight'))
    else assert.equal(val.rosterHeight, height)
  }
  panel.close()
})

function assertAnimationStartsOnSecondFrame(panel) {
  const { classList } = panel.ids.stage
  assert.ok(!classList.contains('is-animated'))
  panel.drawFrame()
  assert.ok(!classList.contains('is-animated'))
  panel.drawFrame()
  assert.ok(classList.contains('is-animated'))
}

test('panel applies saved Day before enabling scene transitions on the second frame', async () => {
  const panel = mountFrame()
  const { classList } = panel.ids.stage
  panel.drawFrame()
  assert.ok(classList.contains('scene-night'))
  assert.ok(!classList.contains('is-animated'))

  panel.storageReads[0].resolve({ backdropMode: 'day' })
  await flushMicrotasks()
  assert.ok(classList.contains('scene-day'))
  assert.ok(panel.ids['backdrop-day'].classList.contains('is-visible'))
  assertAnimationStartsOnSecondFrame(panel)
})

test('panel enables scene transitions after a failed preference read or without storage', async () => {
  const failed = mountFrame()
  failed.drawFrame()
  assert.ok(!failed.ids.stage.classList.contains('is-animated'))
  failed.storageReads[0].reject(new Error('busy'))
  await flushMicrotasks()

  for (const panel of [failed, mountFrame({ storage: false })]) {
    assert.ok(panel.ids.stage.classList.contains('scene-night'))
    assertAnimationStartsOnSecondFrame(panel)
  }
})

test('panel enables scene transitions after a manual selection while storage is pending', async () => {
  const panel = mountFrame()
  panel.drawFrame()
  assert.ok(!panel.ids.stage.classList.contains('is-animated'))
  panel.backdropBtns.find(button => button.getAttribute('data-backdrop') === 'day').fire('click')
  assertAnimationStartsOnSecondFrame(panel)

  panel.storageReads[0].resolve({ backdropMode: 'night' })
  await flushMicrotasks()
  assert.ok(panel.ids.stage.classList.contains('scene-day'))
  assert.equal(panel.animationFrames.size, 0)
})

for (const pendingFrame of [1, 2]) {
  test(`closing the panel cancels pending scene frame ${pendingFrame}`, async () => {
    const panel = mountFrame()
    panel.storageReads[0].resolve({ backdropMode: 'day' })
    await flushMicrotasks()
    if (pendingFrame === 2) panel.drawFrame()
    assert.equal(panel.animationFrames.size, 1)

    panel.close()
    assert.equal(panel.animationFrames.size, 0)
    assert.ok(!panel.ids.stage.classList.contains('is-animated'))
  })
}

for (const outcome of ['resolve', 'reject']) {
  test(`closed panel ignores a late preference read (${outcome})`, async () => {
    const panel = mountFrame()
    const { classList } = panel.ids.stage
    assert.ok(classList.contains('scene-night'))
    panel.close()
    const read = panel.storageReads[0]
    if (outcome === 'resolve') read.resolve({ backdropMode: 'day' })
    else read.reject(new Error('busy'))
    await flushMicrotasks()

    assert.equal(panel.animationFrames.size, 0)
    assert.ok(!classList.contains('is-animated'))
    assert.ok(classList.contains('scene-night'))
    assert.ok(!classList.contains('scene-day'))
    assert.ok(!panel.ids['backdrop-day'].classList.contains('is-visible'))
  })
}

test('disposed preference storage skips the ready callback on success and failure', async t => {
  for (const get of [async () => ({ backdropMode: 'day' }), async () => { throw new Error('busy') }]) {
    const onReady = t.mock.fn()
    const connection = connectStoredPrefs({ get }, 'snow-miku-stage-prefs', value => value,
      value => value, () => {}, undefined, onReady)
    connection.dispose()
    await flushMicrotasks()
    assert.equal(onReady.mock.callCount(), 0)
  }
})

test('overlapping preference reads defer scene transitions until the latest read settles', async () => {
  const panel = mountFrame({ isDark: false })
  const { classList } = panel.ids.stage
  const dayButton = panel.backdropBtns.find(button => button.getAttribute('data-backdrop') === 'day')
  panel.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  assert.equal(panel.storageReads.length, 2)

  panel.storageReads[0].resolve({ backdropMode: 'night' })
  await flushMicrotasks()
  assert.ok(!classList.contains('scene-night'))
  assert.ok(classList.contains('scene-day'))
  assert.equal(dayButton.getAttribute('aria-pressed'), 'false')
  assert.equal(panel.animationFrames.size, 0)
  assert.ok(!classList.contains('is-animated'))

  panel.storageReads[1].resolve({ backdropMode: 'day' })
  await flushMicrotasks()
  assert.ok(classList.contains('scene-day'))
  assert.equal(dayButton.getAttribute('aria-pressed'), 'true')
  assertAnimationStartsOnSecondFrame(panel)
})

test('panel behavior: theme sync, workspaceListId, stale responses, null terminalId, visibility, and storage races', async () => {
  // 1. Theme live sync, manual override, and aria-hidden sync
  let p = mountFrame({ isDark: true })
  p.storageReads[0].resolve(null)
  await flushMicrotasks()
  assert.ok(p.ids.stage.classList.contains('scene-night'))
  assert.equal(p.ids['backdrop-night'].getAttribute('aria-hidden'), 'false')
  assert.equal(p.ids['backdrop-day'].getAttribute('aria-hidden'), 'true')
  p.emit('theme', { colorScheme: 'light' })
  assert.ok(p.ids.stage.classList.contains('scene-day'))
  assert.equal(p.ids['backdrop-day'].getAttribute('aria-hidden'), 'false')
  p.backdropBtns[1].listeners.click() // Night manual override
  p.emit('theme', { colorScheme: 'light' })
  assert.ok(p.ids.stage.classList.contains('scene-night'))
  assert.equal(p.storageWrites.at(-1).val.backdropMode, 'night')

  // 2. workspaceListId match & rejecting unattributed foreign panes
  p = mountFrame()
  p.hostCalls[0].resolve({ workspaceId: 'identity:abc', displayName: 'snow-miku', branch: 'main', terminals: [{ id: 'T1' }] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: 'T1', title: 'Codex', state: 'waiting' }] })
  await flushMicrotasks()
  assert.equal(p.mood(), 'Waiting')
  p.emit('agent.status.changed', { workspaceId: 'raw-1', workspaceListId: 'identity:abc', paneKey: 'p1', terminalId: 'T1', state: 'working', receivedAt: 2 })
  assert.equal(p.mood(), 'Working')
  p.emit('agent.status.changed', { workspaceId: null, paneKey: 'foreign-pane', terminalId: 'T99', title: 'Foreign', state: 'waiting', receivedAt: 3 })
  assert.deepEqual(p.agentTexts(), ['Codex working'])

  // 3. Stale readContext and stale agents.list cannot overwrite newer events
  p = mountFrame()
  p.emit('workspace.changed', { context: { workspaceId: 'B', displayName: 'Workspace B', branch: 'feat', terminals: [] } })
  p.hostCalls[2].resolve({ agents: [{ terminalId: 'TB', title: 'Claude B', state: 'done' }] })
  await flushMicrotasks()
  p.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'Workspace A', branch: 'main', terminals: [] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: 'TA', title: 'Claude A', state: 'working' }] })
  await flushMicrotasks()
  assert.equal(p.ids['workspace-name'].textContent, 'Workspace B')
  assert.deepEqual(p.agentTexts(), ['Claude B done'])

  // 4. agents.list row with terminalId: null still renders and drives mood
  p = mountFrame()
  p.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'A', branch: 'main', terminals: [] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: null, title: 'Unnamed Worker', agent: 'codex', state: 'working' }] })
  await flushMicrotasks()
  assert.equal(p.mood(), 'Working')
  assert.deepEqual(p.agentTexts(), ['Unnamed Worker working'])

  // 5. whenHidden: "keep" pauses CSS, defers hidden startup/sync, and refreshes once visible
  p = mountFrame({ visibility: 'hidden' })
  assert.ok(p.ids.stage.classList.contains('is-paused'))
  assert.equal(p.hostCalls.length, 0, 'hidden startup must defer host calls until visible')
  p.setVisibility('visible')
  assert.ok(!p.ids.stage.classList.contains('is-paused'))
  assert.deepEqual(p.hostCalls.map((c) => c.method), ['workspace.readContext', 'agents.list'])
  const baseCalls = p.hostCalls.length
  p.emit('agent.status.changed', { workspaceId: 'A', paneKey: 'p2', terminalId: 'T2', state: 'working', receivedAt: 5 })
  assert.equal(p.timers.size, 1)
  p.setVisibility('hidden')
  assert.equal(p.timers.size, 0, 'hiding must cancel pending sync timer')
  p.setVisibility('visible')
  assert.equal(p.hostCalls.length - baseCalls, 2)

  // 6. Storage race (user click beats stale initial get), key deletion reset, and malformed prefs rejection
  p = mountFrame()
  p.ids['snow-toggle'].listeners.click()
  p.storageReads[0].resolve({ snowEnabled: true, snowIntensity: ['heavy'] })
  await flushMicrotasks()
  assert.equal(p.ids['snow-toggle'].textContent, 'Snow Off')
  assert.equal(p.storageWrites[0].val.snowEnabled, false)

  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  await flushMicrotasks()
  p.storageReads[1].resolve({ snowEnabled: true, snowIntensity: ['heavy'], backdropMode: 'day', hudCollapsed: true })
  await flushMicrotasks()
  assert.equal(p.intensityBtns[1].getAttribute('aria-pressed'), 'true', 'malformed array intensity must fall back to normal')
  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  await flushMicrotasks()
  p.storageReads[2].resolve(null)
  await flushMicrotasks()
  assert.equal(p.ids['hud-collapse'].getAttribute('aria-expanded'), 'true', 'deleted key must reset to defaults')
  assert.ok(p.ids.stage.classList.contains('scene-night'))
})

const SNOW_ITEMS = [
  { id: 'here:done', terminalId: 'done', title: 'Finished', agent: 'codex', state: 'done', stateStartedAt: 50, taskTitle: null, isWorker: false, workspaceId: 'here', workspaceName: 'Here', isCurrentWorkspace: true },
  { id: 'child:approve', terminalId: 'approve', title: 'Approver', agent: 'claude', state: 'waiting', stateStartedAt: 40, taskTitle: null, isWorker: true, workspaceId: 'child', workspaceName: 'child-wt', isCurrentWorkspace: false },
  { id: 'child:build', terminalId: 'build', title: 'Builder', agent: 'codex', state: 'working', stateStartedAt: 90, taskTitle: null, isWorker: false, workspaceId: 'child', workspaceName: 'child-wt', isCurrentWorkspace: false },
  { id: 'here:plain', terminalId: 'plain', title: 'Plain', agent: 'codex', state: 'working', stateStartedAt: 99, taskTitle: null, isWorker: false, workspaceId: 'here', workspaceName: 'Here', isCurrentWorkspace: true },
  { id: 'here:job', terminalId: 'job', title: 'Job', agent: 'codex', state: 'working', stateStartedAt: 10, taskTitle: 'Review icons', isWorker: true, workspaceId: 'here', workspaceName: 'Here', isCurrentWorkspace: true }
]

function snowSnapshot(items = SNOW_ITEMS) {
  return { updatedAt: 1, currentWorkspace: { workspaceId: 'here', displayName: 'Here', branch: 'main' }, items, truncated: false }
}

for (const frame of ['panel', 'editor']) {
  test(frame + ' shows scoped active worker counts and delegated rows', async () => {
    const p = mountFrame({ frame, plugin: true })
    await p.ready
    const remote = {
      ...SNOW_ITEMS[1], id: 'delegated:123', terminalId: null, title: 'mythos', state: 'working',
      isDelegated: true, workerMode: 'readonly', taskTitle: 'readonly · 3m'
    }
    const finished = { ...SNOW_ITEMS[0], isWorker: true, isDelegated: true }
    p.pluginRequests[0].resolve(snowSnapshot([remote, finished, SNOW_ITEMS[3], SNOW_ITEMS[4]]))
    await flushMicrotasks()
    const badge = p.ids['worker-badge']
    function checkBadge(workers, delegated, title) {
      assert.equal(badge.hidden, workers === 0)
      assert.equal(badge.textContent, workers ? workers + 'W' : '')
      assert.equal(badge.getAttribute('data-workers'), String(workers))
      assert.equal(badge.getAttribute('data-delegated'), String(delegated))
      assert.equal(badge.title, title)
    }
    checkBadge(2, 1, '2 active workers (1 delegated)')
    assert.equal(p.count(), '3/4')
    const row = p.rows().find(li => li.classList.contains('is-remote'))
    assert.ok(row.classList.contains('is-worker') && row.classList.contains('is-delegated'))
    const [main, subtitle] = row.children
    assert.deepEqual(main.children.map(el => el.textContent), ['mythos', 'delegated', 'child-wt', 'working'])
    assert.ok(main.children[1].classList.contains('pill-delegated'))
    assert.ok(main.children[1].classList.contains('pill-worker'))
    assert.equal(subtitle.className, 'agent-task')
    assert.equal(subtitle.textContent, remote.taskTitle)
    assert.equal(subtitle.title, remote.taskTitle)

    p.scopeBtns[1].listeners.click()
    checkBadge(1, 0, '1 active worker (0 delegated)')
    assert.equal(p.count(), '2/3')
    assert.ok(p.agentTexts().includes('Job worker working Review icons'))
    assert.ok(!p.rows().some(li => li.classList.contains('is-remote')))
    p.push('roster.updated', snowSnapshot([remote, finished]))
    checkBadge(0, 0, '')
    assert.equal(p.count(), '0/1')
    assert.equal(p.mood(), 'Done')
    p.scopeBtns[0].listeners.click()
    checkBadge(1, 1, '1 active worker (1 delegated)')
    p.push('roster.updated', snowSnapshot([]))
    checkBadge(0, 0, '')
    assert.equal(p.count(), '0/0')
    p.close()
  })
}

function delegatedItem(extra = {}) {
  return {
    ...SNOW_ITEMS[1], id: 'delegated:234', terminalId: null, title: 'Helper',
    state: 'working', isDelegated: true, workerMode: 'write', taskTitle: 'write · 4m',
    pid: 234, workerModel: 'Local model', workerSource: 'wrapper', shortPath: 'studio/assets',
    ...extra
  }
}

for (const frame of ['panel', 'editor']) {
  test(frame + ' keeps the collapsed model pill while the delegated timer advances', async t => {
    const now = Date.now()
    t.mock.timers.enable({ apis: ['Date'], now })
    const p = mountFrame({ frame, plugin: true })
    const delegate = delegatedItem({ workerModel: 'registry/model[1m]', stateStartedAt: now - 180_000 })
    p.pluginRequests[0].resolve(snowSnapshot([delegate]))
    await flushMicrotasks()
    const [row] = p.rows()
    assert.equal(row.getAttribute('aria-expanded'), 'false')
    const [main, subtitle] = row.children
    assert.deepEqual(main.children.map(chip => chip.textContent), ['Helper', 'delegated', 'child-wt', 'working'])
    assert.equal(subtitle.className, 'agent-task has-model')
    const [chip, detail] = subtitle.children
    assert.equal(chip.className, 'pill pill-model')
    assert.equal(chip.textContent, delegate.workerModel)
    assert.equal(detail.className, 'agent-task-text')
    assert.equal(detail.textContent, 'write · 3m')
    t.mock.timers.tick(60_000)
    const [timer] = p.intervals.values()
    timer.fn()
    assert.equal(subtitle.children[0], chip)
    assert.equal(subtitle.children[1], detail)
    assert.equal(detail.textContent, 'write · 4m')
    assert.equal(detail.title, detail.textContent)
    row.fire('click')
    for (const workerModel of ['/private/models/weights', 'C:\\private\\weights', '../weights']) {
      p.push('roster.updated', snowSnapshot([{ ...delegate, workerModel }]))
      assert.equal(subtitle.className, 'agent-task')
      assert.equal(subtitle.textContent, 'write · 4m')
      assert.ok(!row.textContent.includes(workerModel))
    }
    p.close()
  })

  test(frame + ' displays native agent model fields and follows live status updates', async () => {
    const p = mountFrame({ frame })
    const agent = SNOW_ITEMS[3]
    const status = { terminalId: agent.terminalId, workspaceId: agent.workspaceId, state: 'working' }
    p.hostCalls[0].resolve({ workspaceId: 'here' })
    p.hostCalls[1].resolve({ agents: [{ ...agent, model: 'current' }] })
    await flushMicrotasks()
    const [row] = p.rows()
    const subtitle = row.children[1]
    assert.equal(subtitle.className, 'agent-task has-model')
    assert.deepEqual(subtitle.children.map(node => node.textContent), ['current'])
    for (const patch of [{ model: 'version-a' }, { modelId: 'version-b' }, { modelName: 'version-c' }, { mainAgent: { model: 'version-d' } }]) {
      p.emit('agent.status.changed', { ...status, ...patch, taskTitle: 'Review' })
      const model = patch.model ?? patch.modelId ?? patch.modelName ?? patch.mainAgent.model
      assert.deepEqual(subtitle.children.map(node => node.textContent), [model, 'Review'])
      assert.deepEqual(subtitle.children.map(node => node.className), ['pill pill-model', 'agent-task-text'])
    }
    p.emit('agent.status.changed', { ...status, model: '  Long\t  model\n' + 'x'.repeat(80) + '  ' })
    assert.deepEqual(subtitle.children.map(node => node.textContent), ['Long model ' + 'x'.repeat(53), 'Review'])
    for (const model of ['./private.bin', 'x'.repeat(70) + '/../id', 'x'.repeat(63) + '/id']) {
      p.emit('agent.status.changed', { ...status, model })
      assert.equal(subtitle.textContent, 'Review')
      assert.equal(subtitle.children.length, 0)
      assert.ok(!row.textContent.includes(model))
    }
    p.close()
  })

  test(frame + ' clears subtitle text and children when an existing row changes format', async () => {
    const p = mountFrame({ frame, plugin: true })
    const snapshot = fields => snowSnapshot([{ ...SNOW_ITEMS[3], ...fields }])
    p.pluginRequests[0].resolve(snapshot({ modelId: 'first', taskTitle: 'Initial task' }))
    await flushMicrotasks()
    const [row] = p.rows()
    const subtitle = row.children[1]
    assert.equal(subtitle.textContent, 'firstInitial task')
    p.push('roster.updated', snapshot({ taskTitle: 'Plain text' }))
    assert.equal(subtitle.children.length, 0)
    assert.equal(subtitle.textContent, 'Plain text')
    assert.equal(subtitle.title, 'Plain text')
    p.push('roster.updated', snapshot({ modelName: 'second', taskTitle: 'New task' }))
    assert.equal(subtitle.textContent, 'secondNew task')
    assert.equal(subtitle.title, '')
    assert.equal(subtitle.children.length, 2)
    p.push('roster.updated', snapshot({}))
    assert.equal(row.children.length, 1)
    assert.equal(subtitle.children.length, 0)
    assert.equal(subtitle.textContent, '')
    assert.equal(subtitle.title, '')
    p.push('roster.updated', snapshot({ taskTitle: 'Last task' }))
    assert.equal(row.children[1], subtitle)
    assert.equal(subtitle.textContent, 'Last task')
    assert.equal(subtitle.children.length, 0)
    p.close()
  })

  test(frame + ' restores Workers scope, filters rows and updates both empty states', async () => {
    const p = mountFrame({ frame, plugin: true })
    p.storageReads[0].resolve(null)
    p.pluginRequests[0].resolve(snowSnapshot([SNOW_ITEMS[0], SNOW_ITEMS[3], SNOW_ITEMS[4], delegatedItem()]))
    await flushMicrotasks()
    assert.deepEqual(p.scopeBtns.map(btn => btn.getAttribute('data-scope')), ['all', 'here', 'workers'])
    assert.equal(p.count(), '3/4')
    p.scopeBtns[1].fire('click')
    assert.equal(p.count(), '2/3')
    p.scopeBtns[2].fire('click')
    assert.equal(p.count(), '2/2')
    assert.equal(p.ids['worker-badge'].textContent, '2W')
    assert.equal(p.ids['worker-badge'].getAttribute('data-delegated'), '1')
    assert.ok(p.rows().every(row => row.classList.contains('is-worker')))
    assert.deepEqual(p.scopeBtns.map(b => b.getAttribute('aria-pressed')), ['false', 'false', 'true'])
    await flushMicrotasks()
    const saved = p.storageWrites.at(-1)
    assert.equal(saved.val.rosterScope, 'workers')
    p.close()

    const restored = mountFrame({ frame, plugin: true })
    assert.equal(restored.storageReads[0].key, saved.key)
    restored.storageReads[0].resolve(saved.val)
    restored.pluginRequests[0].resolve(snowSnapshot([SNOW_ITEMS[3]]))
    await flushMicrotasks()
    assert.equal(restored.scopeBtns[2].getAttribute('aria-pressed'), 'true')
    assert.deepEqual(restored.agentTexts(), ['No workers running. Other agents are active.'])
    assert.equal(restored.count(), '0/0')
    assert.equal(restored.ids['worker-badge'].hidden, true)
    const empty = restored.rows()[0]
    restored.push('roster.updated', snowSnapshot([]))
    assert.deepEqual(restored.agentTexts(), ['No active workers.'])
    assert.equal(restored.rows()[0], empty)
    restored.close()
  })

  test(frame + ' keeps focused rows and expanded worker details and routes keyboard and pointer actions', async () => {
    const p = mountFrame({ frame, plugin: true })
    const delegate = delegatedItem()
    const agent = SNOW_ITEMS[3]
    p.pluginRequests[0].resolve(snowSnapshot([agent, delegate]))
    await flushMicrotasks()
    const [row, workerRow] = p.rows()
    assert.ok(row.classList.contains('is-actionable'))
    assert.ok(workerRow.classList.contains('is-actionable'))
    assert.equal(row.getAttribute('role'), 'button')
    assert.equal(workerRow.getAttribute('role'), 'button')
    assert.ok(workerRow.classList.contains('mode-write'))
    assert.equal(workerRow.children.length, 2)
    assert.equal(workerRow.getAttribute('aria-expanded'), 'false')
    row.focus()
    p.ids['agent-list'].scrollTop = 16
    const mutations = p.ids['agent-list'].childMutations
    p.push('roster.updated', snowSnapshot([{ ...agent, terminalId: 'next' }, delegate]))
    assert.equal(p.doc.activeElement, row)
    assert.equal(p.ids['agent-list'].scrollTop, 16)
    assert.equal(p.ids['agent-list'].childMutations, mutations)
    for (const [type, key] of [['click'], ['keydown', 'Enter'], ['keydown', ' ']]) {
      const count = p.pluginRequests.length
      row.fire(type, { key })
      assert.equal(p.pluginRequests.length, count + 1)
      const request = p.pluginRequests.at(-1)
      assert.equal(request.method, 'roster.focus')
      assert.deepEqual(request.params, { terminalId: 'next', workspaceId: 'here' })
      request.resolve({})
    }
    workerRow.fire('click')
    assert.equal(workerRow.getAttribute('aria-expanded'), 'true')
    assert.ok(workerRow.classList.contains('is-expanded'))
    assert.ok(workerRow.firstChild.children.find(chip => chip.classList.contains('pill-delegated')).classList.contains('mode-write'))
    const detail = workerRow.children.find(el => el.classList.contains('agent-detail'))
    assert.ok(detail)
    const labels = detail.children.map(el => el.textContent)
    for (const label of ['PID 234', 'Local model', 'mode: write', 'source: wrapper', 'studio/assets', 'Open workspace']) {
      assert.ok(labels.includes(label), label)
    }
    const jump = detail.children.find(el => el.classList.contains('detail-jump'))
    assert.equal(jump.tag, 'button')
    jump.focus()
    jump.fire('keydown', { key: 'Enter' })
    assert.equal(workerRow.getAttribute('aria-expanded'), 'true')
    const calls = p.pluginRequests.length
    jump.fire('click')
    assert.equal(p.pluginRequests.length, calls + 1)
    assert.deepEqual(p.pluginRequests.at(-1).params, { workspaceId: 'child' })
    assert.equal(p.pluginRequests.at(-1).method, 'roster.focus')
    assert.equal(workerRow.getAttribute('aria-expanded'), 'true')

    p.emit('agent.status.changed', { workspaceId: 'here', terminalId: 'next', state: 'blocked', receivedAt: 5 })
    assert.equal(p.rows()[0], workerRow)
    assert.equal(p.rows()[1], row)
    assert.equal(p.doc.activeElement, jump)
    assert.ok(p.agentTexts().some(label => label.includes('Plain blocked')))
    assert.equal(workerRow.getAttribute('aria-expanded'), 'true')
    const updated = { ...delegate, workerMode: 'readonly', pid: -5, shortPath: '/fixture/internal/asset.bin', workerModel: '' }
    p.push('roster.updated', snowSnapshot([updated]))
    assert.equal(p.rows()[0], workerRow)
    assert.ok(workerRow.classList.contains('mode-readonly'))
    assert.ok(!workerRow.classList.contains('mode-write'))
    assert.ok(workerRow.firstChild.children.find(el => el.classList.contains('pill-delegated')).classList.contains('mode-readonly'))
    assert.doesNotMatch(p.agentTexts()[0], /PID|Local model|\/fixture\//)
    p.push('roster.updated', snowSnapshot([{ ...updated, shortPath: 'sample/input.txt' }]))
    assert.doesNotMatch(p.agentTexts()[0], /input\.txt/)
    workerRow.fire('keydown', { key: ' ' })
    assert.equal(workerRow.children.length, 2)
    assert.equal(workerRow.getAttribute('aria-expanded'), 'false')
    workerRow.fire('keydown', { key: 'Enter' })
    assert.equal(workerRow.getAttribute('aria-expanded'), 'true')
    p.push('roster.updated', snowSnapshot([{ ...delegate, isDelegated: false, workspaceId: null }]))
    assert.equal(p.rows()[0], workerRow)
    assert.equal(workerRow.getAttribute('role'), null)
    p.push('roster.updated', snowSnapshot([]))
    p.push('roster.updated', snowSnapshot([delegate]))
    assert.equal(p.rows()[0].children.length, 2, 'leaving the roster must discard expansion state')
    p.close()
  })
}

test('delegated details show qualified model names and omit local model paths', async () => {
  const p = mountFrame({ plugin: true })
  const update = model => snowSnapshot([delegatedItem({ workerModel: model })])
  p.pluginRequests[0].resolve(update('provider/model'))
  await flushMicrotasks()
  p.rows()[0].fire('click')
  assert.ok(p.agentTexts()[0].includes('provider/model'))
  for (const modelPath of ['/fixture/private-models/weights', 'C:\\fixture\\private-models\\weights']) {
    p.push('roster.updated', update(modelPath))
    assert.ok(!p.agentTexts()[0].includes('private-models'))
  }
  p.close()
})

test('delegated detail chips accept only short relative folder labels', async () => {
  const p = mountFrame({ plugin: true })
  const snapshot = shortPath => snowSnapshot([delegatedItem({ shortPath })])
  p.pluginRequests[0].resolve(snapshot('proj'))
  await flushMicrotasks()
  const row = p.rows()[0]
  row.fire('click')
  const labels = () => row.children.find(el => el.classList.contains('agent-detail')).children.map(chip => chip.textContent)
  for (const shortPath of ['proj', 'sample/app']) {
    p.push('roster.updated', snapshot(shortPath))
    assert.ok(labels().includes(shortPath))
  }
  p.push('roster.updated', snapshot(null))
  const withoutPath = labels()
  for (const shortPath of ['.', '../app', 'C:/fixture', 'a/b/c', 'Users/alice', 'home/alice', '~/app', 'sample/input.prompt']) {
    p.push('roster.updated', snapshot(shortPath))
    assert.deepEqual(labels(), withoutPath, shortPath)
  }
  p.close()
})

test('Workers scope includes fallback agents flagged as workers by a taskless status event', async () => {
  const p = mountFrame()
  p.hostCalls[0].resolve({ workspaceId: 'here' })
  p.hostCalls[1].resolve({ agents: [SNOW_ITEMS[3]] })
  await flushMicrotasks()
  p.scopeBtns[2].fire('click')
  assert.equal(p.count(), '0/0')
  p.emit('agent.status.changed', { workspaceId: 'here', terminalId: 'plain', isWorker: true, state: 'working' })
  assert.deepEqual(p.agentTexts(), ['Plain worker working'])
  assert.equal(p.ids['worker-badge'].textContent, '1W')
  p.close()
})

test('elapsed pills retain the same state start and wait for a fresh timestamp on a transition', async t => {
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  for (const plugin of [false, true]) {
    const p = mountFrame({ plugin })
    const item = { ...SNOW_ITEMS[3], stateStartedAt: start - 180_000 }
    if (plugin) p.pluginRequests[0].resolve(snowSnapshot([item]))
    else {
      p.hostCalls[0].resolve({ workspaceId: 'here' })
      p.hostCalls[1].resolve({ agents: [item] })
    }
    await flushMicrotasks()
    const elapsed = () => p.rows()[0].firstChild.children.find(el => el.classList.contains('pill-elapsed'))?.textContent
    const status = { terminalId: 'plain', workspaceId: 'here', receivedAt: start }
    p.emit('agent.status.changed', { ...status, state: 'working' })
    assert.equal(elapsed(), '3m')
    p.emit('agent.status.changed', { ...status, state: 'waiting' })
    assert.equal(elapsed(), undefined)
    p.emit('agent.status.changed', { ...status, state: 'waiting', stateStartedAt: start })
    assert.equal(elapsed(), '<1m')
    p.close()
  }
})

test('elapsed labels use real timestamps and advance locally only while visible', async (t) => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const frame = mountFrame({ plugin: true })
  const active = { ...SNOW_ITEMS[3], stateStartedAt: now - 180_000 }
  const ended = { ...SNOW_ITEMS[0], stateStartedAt: now - 5 }
  const delegate = delegatedItem({ stateStartedAt: active.stateStartedAt, workerModel: null })
  frame.pluginRequests[0].resolve(snowSnapshot([active, ended, delegate]))
  await flushMicrotasks()
  const badge = row => row.firstChild.children.find(el => el.classList.contains('pill-elapsed'))
  const [plain, helper, done] = frame.rows()
  assert.equal(badge(plain)?.textContent, '3m')
  assert.equal(helper.children[1].textContent, 'write · 3m')
  assert.equal(badge(helper), undefined)
  assert.equal(badge(done), undefined)
  assert.equal(frame.intervals.size, 1)
  const [timer] = frame.intervals.values()
  assert.equal(timer.delay, 30_000)
  t.mock.timers.tick(60_000)
  timer.fn()
  assert.equal(badge(plain)?.textContent, '4m')
  assert.equal(helper.children[1].textContent, 'write · 4m')
  assert.equal(frame.pluginRequests.length, 1)
  assert.equal(frame.hostCalls.length, 0)
  frame.push('roster.updated', snowSnapshot([{ ...delegate, workerMode: null }]))
  assert.equal(helper.children[1].textContent, '4m')
  const boundary = 1_000_000_000_000
  frame.push('roster.updated', snowSnapshot([{ ...active, stateStartedAt: boundary }, { ...delegate, stateStartedAt: 1 }]))
  assert.equal(badge(frame.rows()[0]), undefined)
  assert.equal(helper.children[1].textContent, delegate.taskTitle)
  frame.setVisibility('hidden')
  assert.equal(frame.intervals.size, 0)
  frame.setVisibility('visible')
  assert.equal(frame.intervals.size, 1)
  frame.close()
  assert.equal(frame.intervals.size, 0)
})

test('completion shimmer expires after two seconds and a new active mood cancels it', async () => {
  const p = mountFrame({ plugin: true })
  p.pluginRequests[0].resolve(snowSnapshot([SNOW_ITEMS[3]]))
  await flushMicrotasks()
  const stage = p.ids.stage
  const push = item => p.push('roster.updated', snowSnapshot([item]))
  push(SNOW_ITEMS[0])
  assert.ok(stage.classList.contains('is-celebrating'))
  const timer = [...p.timers.values()].find(timer => timer.delay === 2000)
  assert.ok(timer)
  timer.fn()
  assert.ok(!stage.classList.contains('is-celebrating'))
  for (const next of [SNOW_ITEMS[3], SNOW_ITEMS[1]]) {
    push(SNOW_ITEMS[3])
    push(SNOW_ITEMS[0])
    push(next)
    assert.ok(!stage.classList.contains('is-celebrating'))
    assert.equal(p.timers.size, 0)
  }
  p.close()
})

test('changing the roster scope to completed agents waits for a completion in that scope to celebrate', async () => {
  const p = mountFrame({ plugin: true })
  const local = SNOW_ITEMS[0]
  const remote = delegatedItem()
  const update = state => snowSnapshot([{ ...local, state }, remote])
  p.pluginRequests[0].resolve(update('done'))
  await flushMicrotasks()
  p.scopeBtns[2].fire('click')
  assert.equal(p.mood(), 'Working')
  p.scopeBtns[1].fire('click')
  assert.equal(p.mood(), 'Done')
  assert.ok(!p.ids.stage.classList.contains('is-celebrating'))
  p.push('roster.updated', update('working'))
  assert.equal(p.mood(), 'Working')
  p.push('roster.updated', update('done'))
  assert.ok(p.ids.stage.classList.contains('is-celebrating'))
  p.close()
})

test('pointer parallax coalesces frames and resets on leave, settings, motion, visibility, and unload', async () => {
  const p = mountFrame({ plugin: true, parallaxEnabled: false })
  await flushMicrotasks()
  p.drawFrame()
  const stage = p.ids.stage
  const move = () => stage.fire('pointermove', { clientX: 880, clientY: -90 })
  const active = () => stage.classList.contains('has-parallax')
  function reset() {
    assert.equal(active(), false)
    assert.equal(stage.style.vars['--px'], '0px')
    assert.equal(stage.style.vars['--py'], '0px')
  }
  move()
  p.drawFrame()
  assert.equal(active(), false)
  p.setParallax(true)
  await flushMicrotasks()
  stage.fire('pointermove', { clientX: 10, clientY: 320 })
  move()
  assert.equal(p.animationFrames.size, 1)
  p.drawFrame()
  assert.ok(active())
  assert.equal(stage.style.vars['--px'], '3px')
  assert.equal(stage.style.vars['--py'], '-3px')
  stage.fire('pointermove', { clientX: -100, clientY: 800 })
  p.drawFrame()
  assert.equal(stage.style.vars['--px'], '-3px')
  assert.equal(stage.style.vars['--py'], '3px')
  stage.fire('pointerleave')
  reset()
  move()
  p.drawFrame()
  p.setParallax(false)
  await flushMicrotasks()
  reset()
  p.setParallax(true)
  await flushMicrotasks()
  move()
  p.drawFrame()
  p.setReducedMotion(true)
  reset()
  move()
  p.drawFrame()
  reset()
  p.setReducedMotion(false)
  move()
  p.setVisibility('hidden')
  assert.equal(p.animationFrames.size, 0)
  reset()
  p.setVisibility('visible')
  move()
  p.drawFrame()
  assert.ok(active())
  const rect = stage.getBoundingClientRect
  stage.fire('pointerleave')
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 })
  move()
  p.drawFrame()
  reset()
  stage.getBoundingClientRect = rect
  move()
  p.close()
  assert.equal(p.animationFrames.size, 0)
  reset()
})

for (const frame of ['panel', 'editor']) {
  test(frame + ' unmount detaches stage resources, ignores late snapshots and keeps cached pages live', async () => {
    const p = mountFrame({ frame, plugin: true })
    await p.ready
    p.push('roster.updated', snowSnapshot([SNOW_ITEMS[3]]))
    p.push('roster.updated', snowSnapshot([SNOW_ITEMS[0]]))
    const stage = p.ids.stage
    assert.ok(p.timers.size && p.intervals.size)
    assert.ok(p.doc.listeners.visibilitychange && stage.listeners.pointermove && stage.listeners.pointerleave)
    assert.ok(p.pluginEvents['roster.updated'] && p.settingsEvents.change && p.storageEvents.change && p.events.theme)
    p.emit('workspace.changed', { context: { workspaceId: 'here' } })
    const pending = p.pluginRequests.at(-1)
    assert.ok(pending !== p.pluginRequests[0])
    p.close(true)
    assert.ok(p.intervals.size && stage.listeners.pointermove && p.events.theme)
    p.close()
    assert.equal(p.timers.size + p.intervals.size + p.animationFrames.size, 0)
    assert.deepEqual(p.doc.listeners, {})
    assert.deepEqual(stage.listeners, {})
    assert.deepEqual(p.reducedMedia.listeners, {})
    for (const events of [p.pluginEvents, p.settingsEvents, p.storageEvents, p.events]) assert.deepEqual(events, {})
    for (const el of [...p.intensityBtns, ...p.scopeBtns, ...p.backdropBtns, p.ids['snow-toggle'], p.ids['hud-opacity'], p.ids['hud-opacity-value']]) {
      assert.deepEqual(el.listeners, {})
    }
    if (frame === 'editor') {
      for (const id of ['stage-title', 'stage-title-input', 'stage-note']) assert.deepEqual(p.ids[id].listeners, {})
    }
    const count = p.count()
    pending.reject(new Error('closed'))
    p.storageReads[0].resolve({ scene: 'day' })
    await flushMicrotasks()
    assert.equal(p.count(), count)
    assert.equal(p.hostCalls.length, 0)
    assert.doesNotThrow(() => p.close())
  })
}

test('older stage hosts without optional DOM, settings and scheduling methods can render and close', async () => {
  for (const frame of ['panel', 'editor']) {
    const p = mountFrame({ frame, legacy: true, plugin: true })
    await p.ready
    p.pluginRequests[0].resolve(snowSnapshot([SNOW_ITEMS[3], delegatedItem()]))
    await flushMicrotasks()
    assert.equal(p.count(), '2/2')
    const handle = p.ids['roster-resize']
    handle.fire('keydown', { key: 'ArrowDown' })
    assert.equal(p.ids.hud.style.vars['--roster-height'], '132px')
    handle.fire('dblclick')
    assert.equal(p.ids.hud.style.vars['--roster-height'], '')
    assert.ok(!p.ids.hud.classList.contains('has-custom-height'))
    const slider = p.ids['hud-opacity']
    slider.value = '0'
    slider.fire('change')
    slider.fire('dblclick')
    assert.equal(p.ids.hud.style.vars['--hud-alpha'], '')
    assert.equal(p.ids.hud.style.vars['--hud-blur'], '')
    assert.ok(!p.ids.hud.classList.contains('has-custom-opacity'))
    p.ids.stage.fire('pointermove', { clientX: 65, clientY: 65 })
    assert.ok(!p.ids.stage.classList.contains('has-parallax'))
    p.ids.stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 })
    p.ids.stage.fire('pointermove', { clientX: 65, clientY: 65 })
    assert.ok(p.ids.stage.classList.contains('has-parallax'))
    const worker = p.rows().find(row => row.classList.contains('is-delegated'))
    worker.listeners.click()
    assert.equal(worker.getAttribute('aria-expanded'), 'true')
    worker.children.at(-1).children.at(-1).listeners.click({})
    p.push('roster.updated', snowSnapshot([SNOW_ITEMS[0], delegatedItem()]))
    assert.equal(p.rows().length, 2)
    assert.doesNotThrow(() => p.close())
  }
})

test('panel worker mode: roster.snapshot, worker badge, task subline, remote chip, urgency sorting, and roster.updated push', async () => {
  const p = mountFrame({ plugin: true })
  assert.deepEqual(p.pluginRequests.map((r) => r.method), ['roster.snapshot'])
  assert.equal(p.hostCalls.length, 0, 'worker mode must not call host methods directly')
  p.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()

  assert.equal(p.ids['workspace-name'].textContent, 'Here')
  assert.equal(p.ids['workspace-branch'].textContent, 'main')
  assert.deepEqual(p.agentTexts(), [
    'Job worker working Review icons',
    'Plain working',
    'Builder child-wt working',
    'Approver worker child-wt waiting',
    'Finished done'
  ])
  const [job, , builder] = p.rows()
  assert.ok(job.classList.contains('is-worker'))
  assert.ok(!job.classList.contains('is-remote'))
  assert.ok(builder.classList.contains('is-remote'))
  assert.equal(job.children[0].className, 'agent-main')
  assert.equal(job.children[0].children[1].className, 'pill pill-worker')
  assert.equal(job.children[1].className, 'agent-task')
  assert.equal(job.children[1].title, 'Review icons')
  assert.equal(builder.children[0].children[1].className, 'pill pill-ws')
  assert.equal(p.count(), '4/5')
  assert.equal(p.ids['roster-count'].getAttribute('data-active'), '4')
  assert.equal(p.ids['roster-count'].getAttribute('data-total'), '5')
  assert.equal(p.ids['roster-count'].title, '4 active of 5 agents')
  assert.equal(p.mood(), 'Working')

  p.emit('agent.status.changed', { workspaceListId: 'here', terminalId: 'plain', state: 'done', receivedAt: 7 })
  assert.deepEqual(p.agentTexts(), [
    'Job worker working Review icons',
    'Builder child-wt working',
    'Approver worker child-wt waiting',
    'Plain done',
    'Finished done'
  ])
  assert.equal(p.count(), '3/5')
  p.emit('agent.status.changed', { workspaceId: 'here', paneKey: 'fresh', title: 'Fresh', state: 'blocked', receivedAt: 8 })
  assert.ok(p.agentTexts().includes('Fresh blocked'))

  p.push('roster.updated', snowSnapshot([SNOW_ITEMS[0]]))
  assert.deepEqual(p.agentTexts(), ['Finished done'])
  assert.equal(p.count(), '0/1')
  assert.equal(p.mood(), 'Done')
  assert.equal(p.hostCalls.length, 0)

  const q = mountFrame({ plugin: true })
  q.push('roster.updated', snowSnapshot([SNOW_ITEMS[1]]))
  q.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.deepEqual(q.agentTexts(), ['Approver worker child-wt waiting'], 'stale roster.snapshot must not overwrite a newer push')

  const r = mountFrame({ plugin: true })
  r.emit('workspace.changed', { context: { workspaceId: 'other', displayName: 'Other', terminals: [] } })
  r.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.equal(r.ids['workspace-name'].textContent, 'Other', 'stale roster.snapshot must not overwrite workspace.changed')
  assert.equal(r.pluginRequests.length, 2)
})

test('panel scope toggle: All and Here filtering, per-scope count and mood, and rosterScope persistence', async () => {
  const p = mountFrame({ plugin: true })
  p.storageReads[0].resolve(null)
  await flushMicrotasks()
  assert.equal(p.scopeBtns.length, 3)
  assert.equal(p.scopeBtns[0].getAttribute('aria-pressed'), 'true')
  p.pluginRequests[0].resolve(snowSnapshot([SNOW_ITEMS[0], SNOW_ITEMS[1], SNOW_ITEMS[2]]))
  await flushMicrotasks()
  assert.equal(p.count(), '2/3')
  assert.equal(p.mood(), 'Working')

  p.scopeBtns[1].listeners.click()
  assert.equal(p.scopeBtns[1].getAttribute('aria-pressed'), 'true')
  assert.equal(p.scopeBtns[0].getAttribute('aria-pressed'), 'false')
  assert.deepEqual(p.agentTexts(), ['Finished done'])
  assert.equal(p.count(), '0/1')
  assert.equal(p.mood(), 'Done')
  assert.ok(p.ids.stage.classList.contains('mood-done'))
  assert.equal(p.storageWrites.at(-1).val.rosterScope, 'here')

  p.push('roster.updated', snowSnapshot([SNOW_ITEMS[2]]))
  assert.deepEqual(p.agentTexts(), ['Quiet here. Active in other workspaces.'])
  assert.equal(p.count(), '0/0')
  assert.equal(p.mood(), 'Idle')

  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  await flushMicrotasks()
  p.storageReads[1].resolve({ rosterScope: 'all' })
  await flushMicrotasks()
  assert.deepEqual(p.agentTexts(), ['Builder child-wt working'])
  assert.equal(p.mood(), 'Working')

  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  await flushMicrotasks()
  p.storageReads[2].resolve({ rosterScope: 'everywhere' })
  await flushMicrotasks()
  assert.equal(p.scopeBtns[0].getAttribute('aria-pressed'), 'true', 'invalid rosterScope must fall back to all')

  const q = mountFrame({ plugin: true })
  q.storageReads[0].resolve({ rosterScope: 'here' })
  await flushMicrotasks()
  q.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.equal(q.scopeBtns[1].getAttribute('aria-pressed'), 'true', 'stored rosterScope must be applied on startup')
  assert.equal(q.count(), '2/3')
  assert.deepEqual(q.agentTexts(), ['Job worker working Review icons', 'Plain working', 'Finished done'])

  const race = mountFrame({ plugin: true })
  race.ids['snow-toggle'].listeners.click()
  race.storageReads[0].resolve({ snowEnabled: true, rosterScope: 'here', backdropMode: 'day' })
  await flushMicrotasks()
  assert.equal(race.ids['snow-toggle'].textContent, 'Snow Off')
  assert.equal(race.scopeBtns[1].getAttribute('aria-pressed'), 'true', 'early click must preserve other stored prefs')
  assert.equal(race.storageWrites.at(-1).val.rosterScope, 'here')

  const staleTest = mountFrame({ plugin: true })
  staleTest.pluginRequests[0].resolve(snowSnapshot([{ id: 'here:S1', terminalId: null, sessionId: 'S1', title: 'SessionAgent', state: 'working', stateStartedAt: 5, isCurrentWorkspace: true }]))
  await flushMicrotasks()
  staleTest.emit('workspace.changed', { context: { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] } })
  staleTest.emit('agent.status.changed', { workspaceId: 'here', paneKey: 'pane-1', sessionId: 'S1', state: 'done', receivedAt: 9 })
  assert.deepEqual(staleTest.agentTexts(), ['SessionAgent done'], 'paneKey + sessionId event must update existing sessionId row without duplicating')
  assert.equal(staleTest.count(), '0/1')

  const staleSnap = mountFrame({ plugin: true })
  staleSnap.push('roster.updated', snowSnapshot([{ id: 'here:t1', terminalId: 't1', title: 'Worker', state: 'waiting', stateStartedAt: 1, isCurrentWorkspace: true }]))
  const reqPromise = staleSnap.pluginRequests[0]
  assert.ok(reqPromise)
  staleSnap.emit('workspace.changed', { context: { workspaceId: 'other', displayName: 'Other', branch: 'feat', terminals: [] } })
  staleSnap.push('roster.updated', { updatedAt: 2, currentWorkspace: { workspaceId: 'here', displayName: 'Here', branch: 'main' }, items: [], truncated: false })
  assert.equal(staleSnap.ids['workspace-name'].textContent, 'Other', 'stale roster.updated from previous workspace must be ignored')

  const degradedSnap = mountFrame({ plugin: true })
  degradedSnap.push('roster.updated', { updatedAt: 3, currentWorkspace: null, items: [], truncated: false, degraded: true })
  assert.deepEqual(degradedSnap.agentTexts(), ['Agent status unavailable.'])
  assert.equal(degradedSnap.ids['workspace-name'].textContent, 'Snow Miku')
})

test('panel fallback: absent bridge, failed or invalid roster.snapshot, cross-workspace events, and hidden startup', async () => {
  const legacy = mountFrame()
  assert.deepEqual(legacy.hostCalls.map((c) => c.method), ['workspace.readContext', 'agents.list'])
  assert.equal(legacy.pluginRequests.length, 0)

  const hidden = mountFrame({ visibility: 'hidden', plugin: true })
  assert.equal(hidden.pluginRequests.length + hidden.hostCalls.length, 0, 'hidden startup must defer plugin requests')
  hidden.setVisibility('visible')
  assert.deepEqual(hidden.pluginRequests.map((r) => r.method), ['roster.snapshot'])
  assert.equal(hidden.hostCalls.length, 0)

  const invalid = mountFrame({ plugin: true })
  invalid.pluginRequests[0].resolve({ items: 'nope' })
  await flushMicrotasks()
  assert.deepEqual(invalid.hostCalls.map((c) => c.method), ['workspace.readContext', 'agents.list'])

  const p = mountFrame({ plugin: true })
  p.pluginRequests[0].reject(new Error('no worker'))
  await flushMicrotasks()
  assert.deepEqual(p.hostCalls.map((c) => c.method), ['workspace.readContext', 'agents.list'])
  p.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'Alpha', branch: 'main', terminals: [{ id: 'T1' }] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: 'T1', title: 'Local', state: 'done' }] })
  await flushMicrotasks()
  assert.deepEqual(p.agentTexts(), ['Local done'])

  p.emit('agent.status.changed', { workspaceId: 'B', workspaceName: 'Bravo', terminalId: 'T1', title: 'Remote', state: 'working', receivedAt: 4 })
  assert.deepEqual(p.agentTexts(), ['Remote Bravo working', 'Local done'], 'same terminalId in another workspace must not collide')
  assert.equal(p.timers.size, 0, 'remote events must not schedule a current workspace sync')
  assert.equal(p.mood(), 'Working')
  p.emit('agent.status.changed', { workspaceId: null, paneKey: 'foreign', terminalId: 'T99', title: 'Foreign', state: 'waiting', receivedAt: 5 })
  assert.deepEqual(p.agentTexts(), ['Remote Bravo working', 'Local done'])

  p.scopeBtns[1].listeners.click()
  assert.deepEqual(p.agentTexts(), ['Local done'])
  assert.equal(p.mood(), 'Done')
  p.scopeBtns[0].listeners.click()

  p.emit('agent.status.changed', { workspaceId: 'A', terminalId: 'T7', title: 'New', state: 'working', receivedAt: 6 })
  assert.equal(p.timers.size, 1, 'unknown current workspace agent must schedule a sync')
  ;[...p.timers.values()][0].fn()
  p.hostCalls[2].resolve({ agents: [{ terminalId: 'T1', title: 'Local', state: 'done' }, { terminalId: 'T7', title: 'New', state: 'working' }] })
  await flushMicrotasks()
  assert.deepEqual(p.agentTexts(), ['New working', 'Remote Bravo working', 'Local done'], 'agents.list sync keeps remote rows')

  p.emit('workspace.removed', { workspaceId: 'B', kind: 'worktree', path: '/b' })
  assert.deepEqual(p.agentTexts(), ['New working', 'Local done'], 'workspace.removed must clear removed remote workspace rows')

  const preCtx = mountFrame()
  preCtx.emit('agent.status.changed', { workspaceId: 'B', workspaceName: 'Bravo', terminalId: 'TB', title: 'EarlyRemote', state: 'working', receivedAt: 1 })
  preCtx.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'Alpha', branch: 'main', terminals: [] })
  preCtx.hostCalls[1].resolve({ agents: [{ terminalId: 'TA', title: 'LocalA', state: 'done' }] })
  await flushMicrotasks()
  preCtx.scopeBtns[1].listeners.click()
  assert.deepEqual(preCtx.agentTexts(), ['LocalA done'], 'remote event arriving before readContext resolves must not leak into Here scope')
})

test('stage document codec normalizes fields and roundtrips extension data', () => {
  const invalid = {
    schemaVersion: 9, title: '  ', scene: 'rain', snowEnabled: 0,
    snowIntensity: [], rosterScope: null, hudCollapsed: 'true', note: 42
  }
  assert.deepEqual(normalizeStageDoc(invalid), DEFAULT_STAGE_DOC)
  for (const content of [null, { kind: 'bytes' }, { kind: 'text', text: 'oops' },
    { kind: 'text', text: '[17]' }]) {
    assert.deepEqual(decodeStageDoc(content), DEFAULT_STAGE_DOC)
  }
  const doc = normalizeStageDoc({
    title: '  ' + 'T'.repeat(83), note: 'n'.repeat(241), extra: { ornaments: ['mint'] }
  })
  assert.equal(doc.title, 'T'.repeat(80))
  assert.equal(doc.note, 'n'.repeat(240))
  assert.equal(normalizeStageDoc({ note: 'n'.repeat(239) + '🎵' }).note, 'n'.repeat(239))
  assert.equal(normalizeStageDoc({ title: 'T'.repeat(79) + ' rest' }).title, 'T'.repeat(79))
  const encoded = encodeStageDoc(doc)
  assert.deepEqual(encoded, { kind: 'text', text: JSON.stringify(doc, null, 2) + '\n' })
  assert.deepEqual(decodeStageDoc(encoded), doc)
})

test('stage merge retains additions, edits and deletions from the side that changed the field', () => {
  const base = normalizeStageDoc({
    note: 'first', shared: { a: 1, b: 2 }, removedLocally: 'local', removedOutside: 'remote'
  })
  const outside = { ...base, scene: 'day', note: 'other', shared: { b: 3 }, newOutside: [1] }
  const mine = { ...base, note: 'mine', shared: { b: 2, a: 1 }, newLocal: 1 }
  delete mine.removedLocally
  delete outside.removedOutside
  assert.deepEqual(mergeStageDoc(base, outside, mine), {
    ...DEFAULT_STAGE_DOC, note: 'mine', scene: 'day', shared: { b: 3 }, newLocal: 1, newOutside: [1]
  })
})

test('editor applies theme, worker updates, scope, fallback and hidden frame events', async () => {
  const frame = mountFrame({ frame: 'editor', plugin: true, visibility: 'hidden' })
  await frame.ready
  assert.equal(frame.ids.stage.classList.contains('is-paused'), true)
  assert.equal(frame.pluginRequests.length + frame.hostCalls.length, 0)
  frame.setVisibility('visible')
  assert.equal(frame.ids.stage.classList.contains('is-paused'), false)
  assert.deepEqual(frame.pluginRequests.map(request => request.method), ['roster.snapshot'])
  frame.emit('theme', { colorScheme: 'light' })
  assert.equal(frame.ids['backdrop-day-portrait'].getAttribute('aria-hidden'), 'false')
  frame.backdropBtns[1].listeners.click()
  frame.emit('theme', { colorScheme: 'light' })
  for (const id of ['backdrop-night-wide', 'backdrop-night-portrait']) {
    assert.equal(frame.ids[id].getAttribute('aria-hidden'), 'false')
  }
  const snow = frame.ids['snow-layer']
  const initial = snow.children.map(item => [item.textContent, item.style.left])
  assert.ok(initial.some(([glyph]) => glyph === '♪' || glyph === '♫'))
  frame.ids['snow-toggle'].listeners.click()
  assert.equal(snow.children.length, 0)
  frame.intensityBtns[1].listeners.click()
  assert.deepEqual(snow.children.map(item => [item.textContent, item.style.left]), initial)

  frame.push('roster.updated', snowSnapshot([SNOW_ITEMS[0], SNOW_ITEMS[1]]))
  frame.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.equal(frame.count(), '1/2')
  assert.equal(frame.mood(), 'Waiting')
  assert.equal(frame.ids['workspace-branch'].textContent, 'main')
  assert.ok(frame.agentTexts().includes('Approver worker child-wt waiting'))
  frame.scopeBtns[1].listeners.click()
  assert.deepEqual(frame.agentTexts(), ['Finished done'])
  assert.equal(frame.mood(), 'Done')
  frame.setVisibility('hidden')
  frame.emit('agent.status.changed', { terminalId: 'done', workspaceId: 'here', state: 'working' })
  frame.setVisibility('visible')
  frame.pluginRequests.at(-1).reject(new Error('worker offline'))
  await flushMicrotasks()
  assert.deepEqual(frame.hostCalls.map(call => call.method), ['workspace.readContext', 'agents.list'])
  frame.hostCalls[0].resolve({ workspaceId: 'here', displayName: 'Studio', branch: 'ice' })
  frame.hostCalls[1].resolve({ agents: [{ terminalId: 'local', title: 'Local', state: 'working' }] })
  await flushMicrotasks()
  assert.equal(frame.ids['workspace-name'].textContent, 'Studio')
  assert.deepEqual(frame.agentTexts(), ['Local working'])
  frame.emit('agent.status.changed', { terminalId: 'local', workspaceId: 'here', state: 'done' })
  assert.equal(frame.mood(), 'Done')
})

test('editor storage fallback preserves edits made while preferences are loading', async () => {
  const frame = mountFrame({ frame: 'editor' })
  const note = frame.ids['stage-note']
  await frame.ready
  assert.equal(frame.storageReads[0].key, 'snow-miku-main-stage-prefs')
  note.value = 'Leave the light on'
  note.listeners.input()
  frame.storageReads[0].resolve({ scene: 'day', snowIntensity: 'light', note: 'old', extension: 9 })
  await flushMicrotasks()
  assert.equal(note.value, 'Leave the light on')
  const saved = frame.storageWrites.at(-1)
  assert.equal(saved.key, 'snow-miku-main-stage-prefs')
  assert.deepEqual(saved.val, { ...DEFAULT_STAGE_DOC, scene: 'day', snowIntensity: 'light', note: note.value, extension: 9 })
  frame.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  assert.equal(frame.storageReads.length, 1)
  frame.close()
})

test('failed initial preference read retries without overwriting existing values', async () => {
  const frame = mountFrame({ frame: 'editor' })
  frame.storageReads[0].reject(new Error('busy'))
  await flushMicrotasks()
  frame.ids['snow-toggle'].listeners.click()
  assert.equal(frame.storageWrites.length, 0)
  frame.close()
  frame.storageReads[1].resolve({ scene: 'day', extra: 'keep' })
  await flushMicrotasks()
  assert.deepEqual(frame.storageWrites[0].val, { ...DEFAULT_STAGE_DOC, scene: 'day', snowEnabled: false, extra: 'keep' })
})

test('live status and workspace removal survive an earlier worker or host list read', async () => {
  const frame = mountFrame({ frame: 'editor', plugin: true })
  frame.emit('agent.status.changed', { workspaceId: 'here', terminalId: 'done', state: 'working' })
  frame.emit('workspace.removed', { workspaceId: 'child' })
  frame.pluginRequests[0].resolve(snowSnapshot([SNOW_ITEMS[0], SNOW_ITEMS[1]]))
  await flushMicrotasks()
  assert.deepEqual(frame.agentTexts(), ['Finished working'])

  const fallback = mountFrame({ frame: 'editor' })
  fallback.emit('agent.status.changed', { workspaceId: 'B', workspaceName: 'Beta', terminalId: 'other', title: 'Remote', state: 'waiting' })
  fallback.hostCalls[1].resolve({ agents: [{ terminalId: 'local', title: 'Local', state: 'done' }] })
  await flushMicrotasks()
  fallback.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'Alpha' })
  await flushMicrotasks()
  assert.deepEqual(fallback.agentTexts(), ['Remote Beta waiting', 'Local done'])
  fallback.scopeBtns[1].listeners.click()
  assert.deepEqual(fallback.agentTexts(), ['Local done'])
})

test('editor document session renders replacements, saves controls and guards read-only edits', async () => {
  let onReplace
  let onMetadata
  let disposed = false
  const writes = []
  const session = {
    value: { ...DEFAULT_STAGE_DOC, title: 'Polar night', note: 'first', extra: 'keep' },
    readOnly: true,
    onReplace(fn) { onReplace = fn; return { dispose() { onReplace = null } } },
    change(next) { writes.push(next); this.value = next },
    async flush() {},
    dispose() { disposed = true }
  }
  const documentApi = {
    async session(codec) {
      assert.deepEqual(codec, { decode: decodeStageDoc, encode: encodeStageDoc, merge: mergeStageDoc })
      return session
    },
    onDidChange(fn) { onMetadata = fn; return { dispose() { onMetadata = null } } }
  }
  const frame = mountFrame({ frame: 'editor', documentApi })
  const note = frame.ids['stage-note']
  assert.equal(note.disabled, true)
  await frame.ready
  assert.equal(frame.ids['stage-title'].textContent, 'Polar night')
  assert.equal(note.value, 'first')
  frame.ids['snow-toggle'].listeners.click()
  assert.equal(writes.length, 0)
  assert.equal(frame.storageReads.length, 0)
  session.readOnly = false
  onMetadata({ readOnly: false })
  assert.equal(note.disabled, false)
  note.value = '<em>untouched text</em>'
  note.listeners.input()
  frame.intensityBtns[2].listeners.click()
  frame.scopeBtns[1].listeners.click()
  frame.ids['hud-collapse'].listeners.click()
  assert.deepEqual(writes.at(-1), { ...DEFAULT_STAGE_DOC, title: 'Polar night', note: note.value,
    snowIntensity: 'heavy', rosterScope: 'here', hudCollapsed: true, extra: 'keep' })
  session.value = { ...session.value, scene: 'day', note: 'outside', hudCollapsed: false }
  onReplace(session.value)
  assert.equal(note.value, 'outside')
  assert.equal(frame.ids.stage.classList.contains('scene-day'), true)
  assert.equal(frame.ids['hud-collapse'].getAttribute('aria-expanded'), 'true')
  assert.equal(writes.length, 4, 'replacing the document must not echo a write')
  frame.close()
  await flushMicrotasks()
  assert.equal(disposed, true)
  assert.equal(onMetadata, null)
  assert.equal(onReplace, null)
})

test('editor saves stage controls visibility per document and follows replacements and read-only changes', async () => {
  const base = { ...DEFAULT_STAGE_DOC, note: 'Keep this note', rosterHeight: 160, extra: 'keep' }
  const hidden = { ...base, controlsCollapsed: true }
  const edits = []
  let replace
  let metadata
  const session = {
    value: base, readOnly: false,
    change(next) { this.value = next; edits.push(next) },
    onReplace(fn) { replace = fn }, async flush() {}, dispose() {}
  }
  const frame = mountFrame({ frame: 'editor', documentApi: {
    async session() { return session },
    onDidChange(fn) { metadata = fn }
  } })
  const toggle = frame.ids['controls-toggle']
  assert.equal(toggle.disabled, true)
  await frame.ready
  assert.equal(toggle.disabled, false)
  assertControlsCollapsed(frame, false)
  toggle.fire('click')
  assertControlsCollapsed(frame, true)
  toggle.fire('click')
  assertControlsCollapsed(frame, false)
  assert.deepEqual(edits, [hidden, base])

  session.value = hidden
  replace(hidden)
  assertControlsCollapsed(frame, true)
  session.readOnly = true
  metadata({ readOnly: true })
  assert.equal(toggle.disabled, true)
  toggle.fire('click')
  assertControlsCollapsed(frame, true)
  session.value = base
  replace(base)
  assertControlsCollapsed(frame, false)
  assert.equal(toggle.disabled, true)
  assert.deepEqual(edits, [hidden, base])

  session.readOnly = false
  metadata({ readOnly: false })
  assert.equal(toggle.disabled, false)
  toggle.fire('click')
  assert.deepEqual(edits, [hidden, base, hidden])
  assert.equal(frame.storageWrites.length, 0)
  frame.close()
})

test('the editor steps down from the displayed ceiling and saves drags at that ceiling', async () => {
  const session = {
    value: { ...DEFAULT_STAGE_DOC, rosterHeight: 600 },
    change(next) { this.value = next },
    onReplace() {}, async flush() {}, dispose() {}
  }
  const frame = mountFrame({ frame: 'editor', documentApi: { async session() { return session } } })
  await frame.ready
  assert.equal(frame.window.innerHeight, 900)
  const handle = frame.ids['roster-resize']
  assert.equal(session.value.rosterHeight, 600)
  assert.equal(handle.getAttribute('aria-valuemax'), '495')
  assert.equal(handle.getAttribute('aria-valuenow'), '495')
  handle.fire('keydown', { key: 'ArrowUp' })
  assert.equal(session.value.rosterHeight, 479)
  assertRosterHeight(frame, 479)

  handle.fire('pointerdown', { clientY: 100, pointerId: 7 })
  frame.window.fire('pointermove', { clientY: 900, pointerId: 7 })
  assertRosterHeight(frame, 495)
  assert.equal(session.value.rosterHeight, 479)
  frame.window.fire('pointerup', { pointerId: 7 })
  assert.equal(session.value.rosterHeight, 495)
  frame.close()
})

test('editor roster resize saves and resets the document and stops editing in read-only mode', async () => {
  const edits = []
  let metadata
  const session = {
    value: { ...DEFAULT_STAGE_DOC, rosterHeight: 208 }, readOnly: false,
    change(next) { this.value = next; edits.push(next) },
    onReplace() {}, async flush() {}, dispose() {}
  }
  const frame = mountFrame({ frame: 'editor', documentApi: {
    async session() { return session },
    onDidChange(fn) { metadata = fn }
  } })
  const handle = frame.ids['roster-resize']
  assert.equal(handle.getAttribute('aria-disabled'), 'true')
  await frame.ready
  assert.equal(handle.getAttribute('aria-disabled'), null)
  assert.equal(handle.tabIndex, 0)
  assertRosterHeight(frame, 208)
  handle.fire('pointerdown', { clientY: 80, pointerId: 1 })
  frame.window.fire('pointermove', { clientY: 100, pointerId: 1 })
  assertRosterHeight(frame, 228)
  assert.equal(edits.length, 0)
  frame.window.fire('pointerup', { pointerId: 1 })
  assert.deepEqual(edits, [{ ...DEFAULT_STAGE_DOC, rosterHeight: 228 }])
  handle.fire('dblclick')
  assert.deepEqual(session.value, DEFAULT_STAGE_DOC)
  assertRosterHeight(frame, null)

  handle.fire('pointerdown', { clientY: 80, pointerId: 1 })
  frame.window.fire('pointermove', { clientY: 105, pointerId: 1 })
  assertRosterDragging(frame, true)
  session.readOnly = true
  metadata({ readOnly: true })
  assert.ok(handle.classList.contains('is-disabled'))
  assert.equal(handle.getAttribute('aria-disabled'), 'true')
  assert.equal(handle.tabIndex, -1)
  assertRosterDragging(frame, false)
  assertRosterHeight(frame, null)
  handle.fire('pointerdown', { clientY: 40, pointerId: 2 })
  frame.window.fire('pointermove', { clientY: 100, pointerId: 2 })
  assertRosterDragging(frame, false)
  frame.window.fire('pointerup', { pointerId: 2 })
  handle.fire('dblclick')
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', '0']) handle.fire('keydown', { key })
  assertRosterHeight(frame, null)
  assert.equal(edits.length, 2)
  assert.equal(frame.storageWrites.length, 0)
  frame.close()
})

test('document title editing commits once, supports cancellation and responds to read-only changes', async () => {
  let replace, metadata
  const edits = []
  const session = {
    value: { ...DEFAULT_STAGE_DOC, title: 'Winter studio', note: 'Keep this' }, readOnly: false,
    onReplace(fn) { replace = fn; return { dispose() { replace = null } } },
    change(next) { this.value = next; edits.push(next) },
    async flush() {},
    dispose() {}
  }
  const documentApi = {
    async session() { return session },
    onDidChange(fn) { metadata = fn; return { dispose() { metadata = null } } }
  }
  const p = mountFrame({ frame: 'editor', plugin: true, documentApi })
  const title = p.ids['stage-title']
  const input = p.ids['stage-title-input']
  assert.ok(input.disabled)
  await p.ready
  assert.ok(title.classList.contains('is-editable'))
  assert.equal(title.getAttribute('role'), 'button')
  assert.equal(title.tabIndex, 0)
  assert.equal(input.hidden, true)
  title.fire('keydown', { key: 'Enter' })
  assert.equal(input.hidden, false)
  assert.equal(title.hidden, true)
  assert.equal(input.value, 'Winter studio')
  assert.equal(p.doc.activeElement, input)
  assert.ok(input.selected)
  input.value = '  New studio  '
  input.fire('keydown', { key: 'Enter' })
  input.fire('blur')
  assert.deepEqual(edits, [{ ...DEFAULT_STAGE_DOC, title: 'New studio', note: 'Keep this' }])
  assert.equal(p.doc.title, 'New studio')
  assert.equal(title.textContent, 'New studio')
  assert.equal(input.hidden, true)
  assert.equal(title.hidden, false)

  title.fire('click')
  input.value = 'Draft in progress'
  session.value = { ...session.value, title: 'Outside revision' }
  replace(session.value)
  assert.equal(input.value, 'Draft in progress')
  input.fire('keydown', { key: 'Escape' })
  input.fire('blur')
  assert.equal(title.textContent, 'Outside revision')
  assert.equal(input.hidden, true)
  assert.equal(edits.length, 1)
  title.fire('keydown', { key: ' ' })
  input.value = 'Blur commit'
  input.fire('blur')
  assert.equal(edits.length, 2)
  assert.equal(edits.at(-1).title, 'Blur commit')
  title.fire('click')
  input.value = 'Discard'
  session.readOnly = true
  metadata({ readOnly: true })
  title.fire('click')
  title.fire('keydown', { key: ' ' })
  input.fire('blur')
  assert.equal(title.textContent, 'Blur commit')
  assert.equal(input.hidden, true)
  assert.ok(input.disabled)
  assert.ok(!title.classList.contains('is-editable'))
  assert.equal(title.getAttribute('role'), null)
  assert.equal(title.tabIndex, -1)
  assert.equal(edits.length, 2)

  p.close()
  assert.equal(metadata, null)
  assert.equal(replace, null)
  for (const el of [title, input, p.ids.stage, p.ids['stage-note'], p.doc]) assert.deepEqual(el.listeners, {})
  assert.equal(p.intervals.size + p.timers.size + p.animationFrames.size, 0)
})

test('fallback in-flight roster reads bound their queued status replay to one hundred events', async () => {
  const p = mountFrame()
  p.hostCalls[0].resolve({ workspaceId: 'here' })
  await flushMicrotasks()
  for (let i = 0; i < 105; i++) {
    p.emit('agent.status.changed', { workspaceId: 'here', terminalId: 'entry-' + i, state: 'working' })
  }
  p.hostCalls[1].resolve({ agents: [] })
  await flushMicrotasks()
  assert.equal(p.count(), '100/100')
  p.close()
})

test('fallback prunes old completed remote rows while keeping local and active remote rows', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const p = mountFrame()
  p.hostCalls[0].resolve({ workspaceId: 'here' })
  p.hostCalls[1].resolve({ agents: [SNOW_ITEMS[0]] })
  await flushMicrotasks()
  function emit(id, state) {
    p.emit('agent.status.changed', {
      terminalId: id, workspaceId: 'elsewhere', workspaceName: 'Elsewhere', title: id, state, receivedAt: Date.now()
    })
  }
  for (let i = 0; i < 75; i++) emit('old-' + i, 'done')
  t.mock.timers.tick(31 * 60_000)
  emit('Live', 'working')
  const labels = p.agentTexts()
  assert.ok(labels.filter(label => label.startsWith('old-')).length <= 50)
  assert.ok(labels.some(label => label.startsWith('Live ')))
  assert.ok(labels.includes('Finished done'))
  p.close()
})

test('delegated process elapsed time supports ps day, hour, and minute forms and roster labels', () => {
  for (const [text, seconds] of [['00:00', 0], ['  04:09', 249], ['02:03:04', 7384], ['2-01:02:03', 176523]]) {
    assert.equal(parseEtime(text), seconds, text)
  }
  for (const invalid of ['', 'unknown', '00:60', '02:60:00', '1-24:00:00']) assert.equal(parseEtime(invalid), 0, invalid)
  for (const [seconds, label] of [[0, '<1m'], [59, '<1m'], [60, '1m'], [3599, '59m'], [3600, '1h 0m'], [7261, '2h 1m']]) {
    assert.equal(formatElapsed(seconds), label, String(seconds))
  }
})

test('delegated workers recover Korean folder names including 0xA0 octal escapes from C locale ps output', () => {
  for (const [line, workdir, folderName] of [
    [
      '34680  3989       06:46 /bin/bash /tools/run-worker.sh codex write /fixture/workspaces/M-jM-0M^\\M-lM^]M-8 M-lM^^M^PM-kM-#M^L/sample/M-jM-0M^\\M-lM^]M-8M-mM^LM^PM-jM-0\\240 /dev/null',
      '/fixture/workspaces/개인 자료/sample/개인판갠', '개인판갠'
    ],
    [
      '34681  3989       02:15 /bin/bash /tools/run-worker.sh claude readonly /work/M-mM^TM^DM-k\\240M^HM-l\\240\\240M-mM^EM^LM-lM^]M-4M-lM^EM^X /dev/null',
      '/work/프레젠테이션', '프레젠테이션'
    ]
  ]) {
    const workers = parseDelegatedWorkers(line, [])
    assert.equal(workers.length, 1)
    assert.equal(workers[0].workdir, workdir)
    assert.equal(workers[0].folderName, folderName)
  }
})

test('ps decoding preserves ASCII meta lookalikes, standalone \\240, mixed prefixes, and UTF-8 BOM', () => {
  const command = '--flag M-1 M-a path/M-2/file a\\b\\240c'
  assert.equal(decodePsVis(command), command)
  assert.equal(decodePsVis('--prefix=M-1M-jM-0M^\\M-lM^]M-8'), '--prefix=M-1개인')
  assert.equal(decodePsVis('M-oM-;M-?'), '\uFEFF')
})

test('psEnvironment clears non-UTF-8 LC_ALL overrides and sets UTF-8 on darwin', () => {
  assert.deepEqual(psEnvironment({ LC_ALL: 'C', PATH: '/usr/bin' }, 'darwin'), {
    LC_CTYPE: 'UTF-8', PATH: '/usr/bin'
  })
  assert.deepEqual(psEnvironment({ LC_ALL: 'POSIX' }, 'darwin'), { LC_CTYPE: 'UTF-8' })
  assert.deepEqual(psEnvironment({ LC_ALL: 'en_US.ISO8859-1', LC_CTYPE: 'ISO8859-1' }, 'darwin'), {
    LC_CTYPE: 'UTF-8'
  })
  assert.deepEqual(psEnvironment({ LC_ALL: 'C.UTF-8', LC_CTYPE: 'C' }, 'darwin'), {
    LC_ALL: 'C.UTF-8', LC_CTYPE: 'C'
  })
  assert.deepEqual(psEnvironment({ LC_CTYPE: 'ko_KR.UTF-8' }, 'darwin'), { LC_CTYPE: 'ko_KR.UTF-8' })
  assert.equal(psEnvironment({ LC_ALL: 'C' }, 'linux'), undefined)
})

test('delegated wrappers resolve the longest matching spaced workspace path across Unicode forms', () => {
  const base = '/work/개인 자료'
  const project = base + ' 복사본'
  const now = 100000
  for (const [known, commandPath] of [
    [project, project.normalize('NFD')],
    [project.normalize('NFD'), '"' + project + '"'],
    [project, "'" + project.normalize('NFD') + "'"]
  ]) {
    const ps = '  101  1  01:05  /bin/bash /tools/run-worker.sh claude readonly ' + commandPath + ' /dev/null'
    const [worker, ...rest] = parseDelegatedWorkers(ps, [base, known], now)
    assert.deepEqual(rest, [])
    assert.ok(worker)
    assert.equal(worker.workdir.normalize('NFC'), project)
    assert.equal(worker.folderName.normalize('NFC'), '개인 자료 복사본')
    assert.equal(worker.shortPath, 'work/개인 자료 복사본')
    assert.equal(worker.model, null)
    assert.equal(worker.id, 'delegated:101')
    assert.equal(worker.pid, 101)
    assert.equal(worker.engine, 'claude')
    assert.equal(worker.mode, 'readonly')
    assert.equal(worker.source, 'wrapper')
    assert.equal(worker.elapsedSec, 65)
    assert.equal(worker.startedAt, 35000)
  }
})

test('delegated wrappers retain unknown spaced directories without a trailing prompt file', () => {
  const ps = [
    '102 1 00:01 /tools/run-worker.sh codex write /work/unknown project /dev/null',
    '103 1 00:01 /tools/run-worker.sh claude readonly "/elsewhere/새 폴더" "/fixture/unused value"',
    '104 1 00:01 /tools/run-worker.sh codex write /fixture/workspaces/sample/app /dev/null'
  ].join('\n')
  const workers = parseDelegatedWorkers(ps, ['/work/different'], 1000).sort((a, b) => a.pid - b.pid)
  assert.deepEqual(workers.map(w => [w.workdir, w.folderName]), [
    ['/work/unknown project', 'unknown project'], ['/elsewhere/새 폴더', '새 폴더'],
    ['/fixture/workspaces/sample/app', 'app']
  ])
  assert.equal(workers[2].shortPath, 'sample/app')
  assert.ok(!JSON.stringify(workers).includes('/dev/null'))
})

test('known workspace paths take priority over trailing prompt file extensions in inline prompts', () => {
  const [worker] = parseDelegatedWorkers(
    '10 1 00:02 run-worker.sh claude write /w/app fix src/login.ts notes.md', ['/w/app'])
  assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], ['/w/app', 'app', 'w/app'])
})

test('delegated display paths omit home directories and usernames', () => {
  for (const home of ['/Users/alice', '/home/alice', '/HOME/alice', '~', '\\Users\\alice', 'C:\\Users\\alice']) {
    const separator = home.includes('\\') ? '\\' : '/'
    const [project] = parseDelegatedWorkers('105 1 00:01 codex exec -C ' + home + separator + 'proj', [])
    assert.deepEqual([project.shortPath, project.folderName], ['proj', 'proj'])
    for (const root of [home, home + separator]) {
      const [worker] = parseDelegatedWorkers('106 1 00:01 run-worker.sh codex write ' + root, [])
      assert.equal(worker.folderName, null)
      assert.equal(worker.shortPath, null)
    }
  }
})

test('unquoted wrapper directories exclude trailing quoted prompt text', () => {
  for (const prompt of ['"secret prompt text"', "'inspect /fixture/input'", String.raw`"use \"name\" and \\ /fixture/input"`,
    'TASK.PROMPT', './input other', '"../prompt" other', '~/input other']) {
    const [worker] = parseDelegatedWorkers('107 1 00:01 run-worker.sh codex write /work/app ' + prompt, [])
    assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], ['/work/app', 'app', 'work/app'])
  }
  for (const suffix of ['"part with /spaces" folder', '"unterminated /part', '"part"suffix', 'notes.md folder']) {
    const workdir = '/work/app ' + suffix
    const [worker] = parseDelegatedWorkers('107 1 00:01 run-worker.sh codex write ' + workdir, [])
    assert.equal(worker.workdir, workdir)
  }
})

test('descendant CLI directories narrow ambiguous wrapper labels in either process order', () => {
  for (const workdir of ['/work/app', '/work/app/']) {
    const lines = [
      '101 1 00:03 run-worker.sh codex write ' + workdir + ' fix the login bug',
      '102 101 00:02 codex exec -C /work/app fix the login bug'
    ]
    for (const order of [lines, [...lines].reverse()]) {
      const [worker, ...rest] = parseDelegatedWorkers(order.join('\n'), [])
      assert.deepEqual(rest, [])
      assert.equal(worker.source, 'wrapper')
      assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], ['/work/app', 'app', 'work/app'])
      assert.equal('ambiguousWorkdir' in worker, false)
    }
  }
})

test('ambiguous wrappers use the longest matching descendant directory in either process order', () => {
  for (const [shorter, longer] of [['/work', '/work/app'], ['/work/app', '/work/app suite']]) {
    const lines = [
      '101 1 00:04 run-worker.sh codex write ' + longer + ' fix the login bug',
      '102 101 00:03 codex exec -C ' + shorter + ' fix',
      '103 101 00:02 /bin/sh /tools/launch.sh',
      '104 103 00:01 codex exec --cd "' + longer + '" fix'
    ]
    for (const order of [lines, [...lines].reverse()]) {
      const [worker, ...rest] = parseDelegatedWorkers(order.join('\n'), [])
      assert.deepEqual(rest, [])
      assert.equal(worker.workdir, longer)
      assert.equal(worker.folderName, path.basename(longer))
      assert.equal(worker.shortPath, longer.slice(1))
    }
  }
})

test('descendant directories leave sibling prefixes and unambiguous wrapper paths intact', () => {
  for (const [tail, directory, expected] of [
    ['/work/app2 fix', '/work/app', '/work/app2 fix'],
    ['/work/app fix', '/work/app///', '/work/app'],
    ['/work/app /dev/null', '/work/app/sub', '/work/app'],
    ['/work/app suite /dev/null', '/work/app', '/work/app suite'],
    ['/work/app suite "/tmp/task notes.MD"', '/work/app', '/work/app suite'],
    ["/work/app suite '/tmp/task prompt.json'", '/work/app', '/work/app suite'],
    ['/work/app fix /src/login.ts notes.md', '/work/app', '/work/app'],
    ['/work/app fix "/src/login.ts" "/tmp/task.md"', '/work/app', '/work/app']
  ]) {
    const [worker] = parseDelegatedWorkers([
      '101 1 00:03 run-worker.sh codex write ' + tail,
      '102 101 00:02 codex exec -C ' + directory
    ].join('\n'), [])
    assert.equal(worker.workdir, expected)
    assert.equal('ambiguousWorkdir' in worker, false)
  }
})

test('wrapper-only, Claude and agy jobs drop inline prompts from verified directory labels', async () => {
  const workers = parseDelegatedWorkers([
    '10 1 00:02 run-worker.sh codex write /work/app fix the login bug',
    '20 1 00:02 run-worker.sh claude write /work/app fix the login bug',
    '21 20 00:01 claude -p fix the login bug',
    '30 1 00:02 run-worker.sh agy-opus write /work/app fix the login bug',
    '31 30 00:01 agy -p fix the login bug'
  ].join('\n'), [])
  const resolved = await resolveAmbiguousWrapperWorkdirs(workers, {
    async isDirectory(dir) { return dir === '/work/app' }
  })
  assert.deepEqual(resolved.map(w => w.pid), [10, 20, 30])
  for (const worker of resolved) {
    assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], ['/work/app', 'app', 'work/app'])
    assert.equal(Object.keys(worker).length, 11)
  }
})

test('ambiguous wrapper directories prefer the longest existing prefix and preserve tilde labels', async () => {
  const directories = new Set(['/work/app', '/work/app suite', path.join(homedir(), 'Projects/app'), homedir()])
  for (const [workdir, folderName, shortPath] of [
    ['/work/app suite', 'app suite', 'work/app suite'],
    ['~/Projects/app', 'app', 'Projects/app'],
    ['~', null, null]
  ]) {
    const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write ' + workdir + ' fix the login bug', [])
    const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
      async isDirectory(dir) { return directories.has(dir) }
    })
    assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], [workdir, folderName, shortPath])
  }
})

const sixteenWordFolder = Array.from({ length: 16 }, (_, i) => 'w' + (i + 1)).join(' ')
const seventeenWordFolder = sixteenWordFolder + ' w17'

test('a 16-word wrapper directory resolves before a one-word inline prompt', async () => {
  const sixteenDir = '/work/' + sixteenWordFolder
  const workers = parseDelegatedWorkers(`10 1 00:02 run-worker.sh claude write ${sixteenDir} fix`, [])
  for (const directories of [['/work/w1', sixteenDir], [sixteenDir]]) {
    const checked = []
    const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
      async isDirectory(dir) {
        checked.push(dir)
        return directories.includes(dir)
      }
    })
    assert.equal(worker.workdir, sixteenDir)
    assert.deepEqual(checked, [sixteenDir + ' fix', sixteenDir])
  }
})

test('a 17-word wrapper directory is checked first even at the path length limit', async () => {
  const full = '/work/' + seventeenWordFolder
  for (const workdir of [full, full.padEnd(4096, 'x')]) {
    const workers = parseDelegatedWorkers(`10 1 00:02 run-worker.sh claude write ${workdir} /tmp/prompt.txt`, [])
    const checked = []
    const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
      async isDirectory(dir) {
        checked.push(dir)
        return dir === workdir || dir === '/work/w1'
      }
    })
    assert.deepEqual(checked, [workdir])
    assert.equal(worker.workdir, workdir)
  }
})

test('unverified wrapper labels are cleared without checking relative paths', async () => {
  const workers = parseDelegatedWorkers([
    '10 1 00:02 run-worker.sh claude write /work/missing fix the login bug',
    '20 1 00:02 run-worker.sh claude write app fix the login bug'
  ].join('\n'), [])
  const checked = []
  const resolved = await resolveAmbiguousWrapperWorkdirs(workers, {
    async isDirectory(dir) {
      checked.push(dir)
      return false
    }
  })
  assert.deepEqual(checked, [
    '/work/missing fix the login bug', '/work/missing fix the login', '/work/missing fix the',
    '/work/missing fix', '/work/missing'
  ])
  assert.deepEqual(resolved.map(w => [w.workdir, w.folderName, w.shortPath]), [[null, null, null], [null, null, null]])
})

test('missing worker hints and empty raw paths still verify wrapper directories', async () => {
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/missing fix', [])
  const hint = {
    profile: null, ignoreUserConfig: false, hasExplicitModel: false,
    ambiguousWorkdir: true, rawWrapperWorkdir: ''
  }
  for (const hints of [new Map(), new Map([[10, hint]])]) {
    const checked = []
    const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
      hints,
      async isDirectory(dir) {
        checked.push(dir)
        return false
      }
    })
    assert.deepEqual(checked, ['/work/missing fix', '/work/missing'])
    assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], [null, null, null])
  }
})

test('wrapper directory checks are bounded, shared across workers and cancellable', async () => {
  const prompt = Array.from({ length: 25 }, (_, i) => 'word' + i).join(' ')
  const workers = parseDelegatedWorkers([
    '10 1 00:02 run-worker.sh codex write /work/app ' + prompt,
    '20 1 00:02 run-worker.sh claude write /work/app ' + prompt
  ].join('\n'), [])
  const padding = ' '.repeat(50_000)
  const checked = []
  const options = {
    async isDirectory(dir) {
      checked.push(dir)
      return dir === '/work/app'
    }
  }
  const resolved = await resolveAmbiguousWrapperWorkdirs(workers.map(w => ({ ...w, workdir: padding + w.workdir })), options)
  assert.deepEqual(resolved.map(w => w.workdir), ['/work/app', '/work/app'])
  assert.equal(checked.length, 17)
  assert.equal(new Set(checked).size, 17)
  assert.ok(resolved.every(w => Object.keys(w).length === 11))
  checked.length = 0
  await resolveAmbiguousWrapperWorkdirs([{ ...workers[0], workdir: '/work/app' + padding + prompt }], options)
  assert.deepEqual(checked, ['/work/app'])
  const workdir = '/'.repeat(4000) + 'x fix'
  const start = performance.now()
  const [worker] = await resolveAmbiguousWrapperWorkdirs([{ ...workers[0], workdir }], options)
  const elapsed = performance.now() - start
  assert.equal(worker.workdir, null)
  assert.ok(elapsed < 100, 'Slash handling took ' + elapsed + ' ms')
  await assert.rejects(resolveAmbiguousWrapperWorkdirs(workers, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('a zero timeout skips wrapper directory checks', async () => {
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/app fix', [])
  const checked = []
  const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
    timeoutMs: 0,
    async isDirectory(dir) {
      checked.push(dir)
      return true
    }
  })
  assert.equal(checked.length, 0)
  assert.equal(worker.workdir, null)
})

test('an oversized wrapper directory timeout succeeds without timer warnings', async t => {
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/app fix', [])
  const warnings = []
  const onWarning = warning => warnings.push(warning)
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
    timeoutMs: Number.MAX_SAFE_INTEGER,
    async isDirectory(dir) { return dir === '/work/app' }
  })
  await flushMicrotasks()
  assert.deepEqual(warnings, [])
  assert.equal(worker.workdir, '/work/app')
})

test('a wrapper directory result after the deadline is ignored even before the timer fires', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/app fix', [])
  const check = Promise.withResolvers()
  const pending = resolveAmbiguousWrapperWorkdirs(workers, {
    timeoutMs: 30,
    isDirectory: () => check.promise
  })
  await flushMicrotasks()
  t.mock.timers.setTime(Date.now() + 31)
  check.resolve(true)
  const [worker] = await pending
  assert.equal(worker.workdir, null)
})

test('a hung wrapper directory check clears all unverified labels on timeout', { timeout: 500 }, async () => {
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/app fix', [])
  const start = performance.now()
  const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
    isDirectory: () => new Promise(() => {}),
    timeoutMs: 25
  })
  const elapsed = performance.now() - start
  assert.ok(elapsed < 150, 'Directory timeout took ' + elapsed + ' ms')
  assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], [null, null, null])
})

test('three hung wrapper checks finish within one shared deadline', { timeout: 500 }, async t => {
  const workers = parseDelegatedWorkers([
    '10 1 00:02 run-worker.sh claude write /work/one fix',
    '20 1 00:02 run-worker.sh claude write /work/two fix',
    '30 1 00:02 run-worker.sh claude write /work/three fix'
  ].join('\n'), [])
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const start = performance.now()
  const pending = resolveAmbiguousWrapperWorkdirs(workers, {
    isDirectory: () => new Promise(() => {}),
    timeoutMs: 30
  })
  await flushMicrotasks()
  t.mock.timers.tick(30)
  const resolved = await pending
  const elapsed = performance.now() - start
  assert.ok(elapsed < 150, 'Shared directory timeout took ' + elapsed + ' ms')
  assert.deepEqual(resolved.map(w => w.workdir), [null, null, null])
})

test('a wrapper directory timeout preserves the directory narrowed by a descendant CLI', { timeout: 500 }, async () => {
  const workers = parseDelegatedWorkers([
    '10 1 00:02 run-worker.sh codex write /work/app fix',
    '11 10 00:01 codex exec -C /work/app fix'
  ].join('\n'), [])
  const hints = new Map([[10, {
    profile: null, ignoreUserConfig: false, hasExplicitModel: false,
    ambiguousWorkdir: true, rawWrapperWorkdir: '/work/app fix', narrowedByCli: true
  }]])
  const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
    hints,
    isDirectory: () => new Promise(() => {}),
    timeoutMs: 25
  })
  assert.deepEqual([worker.workdir, worker.folderName, worker.shortPath], ['/work/app', 'app', 'work/app'])
})

test('a directory rejection after timeout does not emit an unhandled rejection', { timeout: 500 }, async t => {
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/app fix', [])
  const unhandled = []
  const onRejection = error => unhandled.push(error)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  let rejected = false
  const [worker] = await resolveAmbiguousWrapperWorkdirs(workers, {
    async isDirectory() {
      await sleep(40)
      rejected = true
      throw new Error('late directory failure')
    },
    timeoutMs: 15
  })
  assert.equal(worker.workdir, null)
  assert.equal(rejected, false)
  await sleep(50)
  assert.equal(rejected, true)
  assert.deepEqual(unhandled, [])
})

test('aborting a hung wrapper directory check rejects immediately', { timeout: 500 }, async t => {
  const workers = parseDelegatedWorkers('10 1 00:02 run-worker.sh claude write /work/app fix', [])
  const ac = new AbortController()
  const start = performance.now()
  const timer = setTimeout(() => ac.abort(), 15)
  t.after(() => clearTimeout(timer))
  await assert.rejects(resolveAmbiguousWrapperWorkdirs(workers, {
    isDirectory: () => new Promise(() => {}),
    signal: ac.signal,
    timeoutMs: 5000
  }), { name: 'AbortError' })
  const elapsed = performance.now() - start
  assert.ok(elapsed < 150, 'Directory cancellation took ' + elapsed + ' ms')
})

test('delegated process lines and wrapper directories handle long whitespace runs promptly', () => {
  const padding = ' '.repeat(50_000)
  const spaced = '/a/b' + padding + 'folder'
  const ps = [
    '108 1 00:01 codex exec --cd /a/b' + padding,
    '109 1 00:01 run-worker.sh codex write /tmp/work' + padding,
    '110 1 00:01 run-worker.sh codex write ' + spaced + ' notes.md',
    '111 1 00:01' + padding,
    '112 1 00:05 bash /x/run-worker.sh codex write ' + padding + 'aM-bM^@M-(b'
  ].join('\n')
  const start = performance.now()
  const workers = parseDelegatedWorkers(ps, [])
  const elapsed = performance.now() - start
  assert.deepEqual(workers.map(w => [w.pid, w.workdir]), [
    [108, '/a/b'], [109, '/tmp/work'], [110, spaced], [112, 'a\u2028b']
  ])
  assert.ok(elapsed < 200, 'Whitespace parsing took ' + elapsed + ' ms')
})

test('delegated wrapper accepts its supported engines and rejects unknown engines or modes', () => {
  const engines = ['codex', 'claude', 'mythos', 'carbon', 'agy-opus', 'agy-sonnet', 'gemini', 'opencode', 'aider', 'amp']
  for (const engine of engines) {
    const [worker] = parseDelegatedWorkers('150 1 00:04 /tools/run-worker.sh ' + engine + ' write', [], 10000)
    assert.equal(worker.engine, engine)
    assert.equal(worker.mode, 'write')
    assert.equal(worker.workdir, null)
    assert.equal(worker.folderName, null)
    assert.equal(worker.shortPath, null)
  }
  assert.deepEqual(parseDelegatedWorkers([
    '151 1 00:04 /tools/run-worker.sh other readonly',
    '152 1 00:04 /tools/run-worker.sh claude invalid'
  ].join('\n'), []), [])
})

test('a flattened wrapper script path can contain spaces and a relative prompt stays out of the label', () => {
  const [worker] = parseDelegatedWorkers(
    '200 1 01:30 /bin/bash /fixture/workspaces/sample scripts/tools/run-worker.sh codex readonly /music/new stage input.json', [])
  assert.equal(worker.folderName, 'new stage')
  assert.equal(worker.workdir, '/music/new stage')
  assert.equal(worker.shortPath, 'music/new stage')
})

test('delegated process ancestry promotes model names while preserving wrapper metadata and independent CLI jobs', () => {
  for (const [wrapperEngine, cli, engine, model] of [
    ['claude', '/usr/bin/claude -p --permission-mode plan --model Claude-Mythos', 'mythos', 'Claude-Mythos'],
    ['agy-opus', '/usr/bin/agy -p --model claude-opus-5-5', 'agy-opus', 'claude-opus-5-5'],
    ['gemini', '/usr/bin/agy --print --mode plan --model carbon-preview', 'carbon', 'carbon-preview']
  ]) {
    const lines = [
      '205 204 00:02 ' + cli + ' run',
      '203 202 00:04 /usr/bin/codex exec --sandbox read-only --cd /work/child job',
      '206 1 00:01 /usr/bin/claude -p independent',
      '202 201 00:06 /bin/sh /tools/launch.sh',
      '204 203 00:03 /bin/sh /tools/other.sh',
      '201 1 00:08 /bin/bash /tools/run-worker.sh ' + wrapperEngine + ' write /work/app /dev/null'
    ]
    for (const order of [lines, [...lines].reverse()]) {
      const workers = parseDelegatedWorkers(order.join('\n'), ['/work/app'], 10000)
      assert.deepEqual(workers.map(w => w.pid).sort((a, b) => a - b), [201, 206])
      assert.equal(workers.find(w => w.pid === 206).source, 'cli')
      assert.deepEqual(workers.find(w => w.pid === 201), {
        id: 'delegated:201', pid: 201, engine, model, mode: 'write', source: 'wrapper',
        workdir: '/work/app', folderName: 'app', shortPath: 'work/app', elapsedSec: 8, startedAt: 2000
      })
    }
  }
})

test('delegated display metadata bounds model text and shows only the last two directory names', () => {
  const longModel = 'x'.repeat(80)
  const cases = [
    ['-m "  Local   Model  "', '/fixture/workspaces/sample/app///', 'Local Model', 'sample/app'],
    ['--model=' + longModel, '/app', longModel.slice(0, 64), 'app'],
    ['--model="  "', '/', null, null],
    ['--model=', '/app', null, 'app'],
    ['-m previous --model ""', '/app', null, 'app'],
    ['', '/fixture/workspaces/sample//café'.normalize('NFD'), null, 'sample/café']
  ]
  for (const [option, workdir, model, shortPath] of cases) {
    const [worker] = parseDelegatedWorkers('301 1 00:02 codex exec ' + option + ' --cd ' + workdir + ' check', [])
    assert.deepEqual([worker.model, worker.shortPath], [model, shortPath])
  }
})

test('delegated CLI model flags take priority over exact Codex model overrides', () => {
  for (const [args, expected] of [
    ['-c model="gpt-5.4"', 'gpt-5.4'],
    ['--config model=o3', 'o3'],
    ["--config=\"model='Quoted Model'\"", 'Quoted Model'],
    ['-m explicit -c model=config', 'explicit'],
    ['-c model=config --model=explicit', 'explicit'],
    ['-c model=config -m previous --model ""', null],
    ['-c model_reasoning_effort=high -c model_provider=provider', null],
    ['-m registry/model:variant[1m]', 'registry/model:variant[1m]'],
    ['-m ../local.bin', null],
    ['-m /models/local.bin', null],
    ['-m C:\\models\\local.bin', null],
    ['-m ' + 'a'.repeat(65) + '/nested/local.bin', null]
  ]) {
    const [worker] = parseDelegatedWorkers('10 1 00:01 codex exec ' + args, [])
    assert.equal(worker.model, expected, args)
  }
})

test('Codex consumes a profile before exec and keeps profile hints private', () => {
  const [worker] = parseDelegatedWorkers('10 1 00:01 codex -p fast exec -m selected', [], 2000)
  assert.deepEqual(worker, {
    id: 'delegated:10', pid: 10, engine: 'codex', mode: null, model: 'selected',
    workdir: null, folderName: null, shortPath: null, elapsedSec: 1, startedAt: 1000, source: 'cli'
  })
  assert.deepEqual(parseDelegatedWorkers('10 1 00:01 codex exec -p fast --stream-json', []), [])
})

test('readonly agy-sonnet wrappers adopt the child print model', () => {
  const workers = parseDelegatedWorkers([
    '10 1 00:02 run-worker.sh agy-sonnet readonly /work/app',
    '11 10 00:01 agy -p --model claude-sonnet-5-5'
  ].join('\n'), [])
  assert.deepEqual(workers.map(w => [w.engine, w.mode, w.model]), [
    ['agy-sonnet', 'readonly', 'claude-sonnet-5-5']
  ])
})

test('headless Codex, Claude, and AGY workers identify engines, modes, and working directories', () => {
  const cases = [
    ['/opt/bin/codex exec --sandbox read-only --cd /work/app check', 'codex', 'readonly', '/work/app'],
    ['/opt/bin/codex exec -C "/work/space app" --sandbox=workspace-write edit', 'codex', 'write', '/work/space app'],
    ['/opt/bin/codex exec -s danger-full-access --cd=/work/space app check', 'codex', 'write', '/work/space app'],
    ['/opt/bin/codex exec -C /work/space app/src --sandbox read-only check', 'codex', 'readonly', '/work/space app/src'],
    ['/opt/bin/codex exec summarize', 'codex', null, null],
    ['/opt/bin/claude -p --model claude-mythos --permission-mode plan summarize', 'mythos', 'readonly', null],
    ['/opt/bin/claude -p "review this" --model mythos --permission-mode plan', 'mythos', 'readonly', null],
    ['/opt/bin/claude -p review these files --model mythos --permission-mode plan', 'mythos', 'readonly', null],
    ['/opt/bin/claude -p "describe --model mythos" -- --permission-mode plan', 'claude', null, null],
    ['/opt/bin/claude --print --permission-mode=acceptEdits draft', 'claude', 'write', null],
    ['/opt/bin/claude -p --permission-mode bypassPermissions draft', 'claude', 'write', null],
    ['/opt/bin/claude -p --permission-mode dontAsk draft', 'claude', 'write', null],
    ['/opt/bin/claude -p --input-format stream-json --output-format stream-json', 'claude', null, null],
    ['/opt/bin/agy -p --model carbon --mode plan inspect', 'carbon', 'readonly', null],
    ['/opt/bin/agy -p task --model carbon --mode accept-edits', 'carbon', 'write', null],
    ['/opt/bin/agy --print --mode=accept-edits draft', 'agy', 'write', null]
  ]
  for (const [command, engine, mode, workdir] of cases) {
    const result = parseDelegatedWorkers('310 1 00:08 ' + command, ['/work/app', '/work/space app'], 10000)
    assert.equal(result.length, 1, command)
    const w = result[0]
    assert.deepEqual([w.source, w.engine, w.mode, w.workdir], ['cli', engine, mode, workdir], command)
  }
})

test('delegated detection excludes managed, interactive, selftest, application, and unrelated processes', () => {
  const ps = [
    'PID PPID ELAPSED COMMAND',
    '400 1 00:08 /usr/bin/orca-provider-exec codex exec --sandbox workspace-write task',
    '401 1 00:08 /Applications/Example.app/Contents/MacOS/claude -p task',
    '402 1 00:08 /usr/bin/claude --input-format stream-json --output-format stream-json',
    '403 1 00:08 /usr/bin/claude',
    '404 1 00:08 /usr/bin/codex resume session',
    '405 1 00:08 /usr/bin/agy --model carbon',
    '406 1 00:08 /bin/bash /tools/run-worker.sh --selftest',
    '407 1 00:08 /usr/bin/rg codex exec file.txt',
    '408 1 00:08 /usr/bin/python unrelated.py --example /tools/run-worker.sh codex write',
    '409 1 00:08 /usr/bin/codex app-server',
    '410 400 00:07 /bin/sh /tools/launch.sh',
    '411 410 00:06 /opt/bin/codex exec managed',
    '412 1 00:07 /tools/run-worker.sh codex write --selftest',
    '413 1 00:07 /Applications/Orca.app/Contents/Frameworks/Electron Helper --utility-sub-type=codex exec',
    '414 1 00:07 /opt/bin/claude_worker_mcp -p task',
    'not a ps row'
  ].join('\n')
  assert.deepEqual(parseDelegatedWorkers(ps, [], 10000), [])
})

test('an Orca session can launch independent direct headless workers', () => {
  for (const session of ['claude --input-format stream-json', 'claude -p --input-format stream-json']) {
    const ps = [
      '500 1 01:00 orca-provider-exec ' + session,
      '501 500 01:00 /opt/bin/' + session,
      '502 501 00:03 /bin/sh',
      '503 502 00:02 /opt/bin/codex exec --sandbox read-only check'
    ].join('\n')
    assert.deepEqual(parseDelegatedWorkers(ps, []).map(w => [w.pid, w.mode]), [[503, 'readonly']])
  }
})

test('Codex config resolves root and quoted profile names and skips unrelated settings', () => {
  const text = [
    'model = "root#model" # root comment',
    'model_provider = "unused"',
    '[profiles.fast] # profile comment',
    'model_reasoning_effort = "high"',
    'model = \'fast#model\' # trailing comment',
    '[profiles."my.prof"]',
    'model = "registry/preview:1[large]"',
    "[profiles.'small.prof']",
    String.raw`model = "small \"quoted\" model"`,
    '[mcp_servers.x]',
    'model = "wrong section"',
    '[[array]]',
    'model = "wrong table"'
  ].join('\n')
  for (const [profile, expected] of [
    [null, 'root#model'], ['missing', 'root#model'], ['fast', 'fast#model'],
    ['my.prof', 'registry/preview:1[large]'], ['small.prof', 'small "quoted" model']
  ]) assert.equal(parseCodexConfigModel(text, profile), expected)
  const withRootProfile = 'profile = "fast" # default\n' + text
  assert.equal(parseCodexConfigModel(withRootProfile), 'fast#model')
  assert.equal(parseCodexConfigModel(withRootProfile, null), 'fast#model')
  assert.equal(parseCodexConfigModel(withRootProfile, 'my.prof'), 'registry/preview:1[large]')
  assert.equal(parseCodexConfigModel(withRootProfile, 'missing'), 'root#model')
  assert.equal(parseCodexConfigModel('model_provider = "other"\nmodel_reasoning_effort = "high"'), null)
  assert.equal(parseCodexConfigModel('model = "root"\n[[profiles.fast]]\nmodel = "wrong"', 'fast'), 'root')
  assert.equal(parseCodexConfigModel('matrix = [\n  [1, 2],\n]\nmodel = "visible"'), 'visible')
})

test('Codex config ignores multiline string contents and rejects unsafe selected model names', () => {
  for (const quote of ['"""', "'''"]) {
    const text = [
      'model = "root"', 'instructions = ' + quote,
      '[profiles.fast]', 'model = "hidden"', quote,
      'other = ' + quote + 'short text' + quote,
      "[profiles.'real']", 'model = "visible"'
    ].join('\n')
    assert.equal(parseCodexConfigModel(text, 'fast'), 'root')
    assert.equal(parseCodexConfigModel(text, 'real'), 'visible')
  }
  for (const unsafe of ['/tmp/private.bin', '../relative.bin', 'sub/dir/private.bin', 'C:\\\\private.bin']) {
    assert.equal(parseCodexConfigModel('model = "' + unsafe + '"'), null)
    assert.equal(parseCodexConfigModel('model = "root"\n[profiles.fast]\nmodel = "' + unsafe + '"', 'fast'), null)
  }
})

test('Claude settings accept a top level model string and reject invalid JSON or local paths', () => {
  assert.equal(parseClaudeSettingsModel('{"model":"  opus[1m]  "}'), 'opus[1m]')
  for (const text of [
    '', 'broken', 'null', '42', '[]', '[{"model":"nested"}]', '{"other":{"model":"nested"}}',
    '{"model":21}', '{"model":"../files"}', '{"model":"/fixture/file"}', '{"model":"C:\\\\models\\\\file"}'
  ]) assert.equal(parseClaudeSettingsModel(text), null, text)
})

test('Codex defaults honor per-file and inline profiles and memoize shared reads per scan', async () => {
  const workers = parseDelegatedWorkers([
    '1 0 00:01 codex exec', '2 0 00:01 codex exec', '3 0 00:01 codex exec',
    '4 0 00:01 codex exec', '5 0 00:01 codex exec -m explicit', '6 0 00:01 codex exec'
  ].join('\n'), [], 2000)
  const codexHome = path.resolve('/fixture/codex')
  const config = path.join(codexHome, 'config.toml')
  const profile = path.join(codexHome, 'fast.config.toml')
  const reads = []
  const options = {
    codexHome,
    hints: new Map([
      [2, { profile: 'fast', ignoreUserConfig: false, hasExplicitModel: false }],
      [3, { profile: 'fast', ignoreUserConfig: false, hasExplicitModel: false }],
      [4, { profile: 'ignored', ignoreUserConfig: true, hasExplicitModel: false }],
      [5, { profile: 'explicit', ignoreUserConfig: false, hasExplicitModel: true }],
      [6, { profile: '../escape', ignoreUserConfig: false, hasExplicitModel: false }]
    ]),
    async readText(file) {
      reads.push(file)
      if (file === config) return 'model = "base"\n[profiles.fast]\nmodel = "inline"'
      if (file === profile) return profileText
      assert.fail('Unexpected read: ' + file)
    }
  }
  let profileText = 'model = "file"'
  for (const expected of ['file', 'inline']) {
    const result = await resolveDefaultWorkerModels(workers, options)
    assert.notEqual(result, workers)
    assert.deepEqual(result.map(w => w.model), ['base', expected, expected, null, 'explicit', 'base'])
    assert.deepEqual(reads.sort(), [config, profile].sort())
    reads.length = 0
    profileText = null
  }
  assert.deepEqual(workers.map(w => w.model), [null, null, null, null, 'explicit', null])
  const [unsafe] = await resolveDefaultWorkerModels([{ ...workers[0], engine: 'other', model: '/tmp/file' }], options)
  assert.equal(unsafe.model, null)
  assert.deepEqual(reads, [])
})

test('Claude defaults stop at the first safe model and reuse settings reads across workers', async () => {
  const workdir = path.resolve('/fixture/project')
  const claudeConfigDir = path.resolve('/fixture/user')
  const files = [
    path.join(workdir, '.claude', 'settings.local.json'), path.join(workdir, '.claude', 'settings.json'),
    path.join(claudeConfigDir, 'settings.local.json'), path.join(claudeConfigDir, 'settings.json')
  ]
  const workers = parseDelegatedWorkers('1 0 00:01 claude -p task\n2 0 00:01 claude -p task', [])
  for (const hasWorkdir of [true, false]) {
    const candidates = hasWorkdir ? files : files.slice(2)
    for (let index = 0; index <= candidates.length; index++) {
      const reads = []
      const result = await resolveDefaultWorkerModels(workers.map(w => ({ ...w, workdir: hasWorkdir ? workdir : null })), {
        claudeConfigDir,
        async readText(file) {
          reads.push(file)
          const rank = candidates.indexOf(file)
          return rank >= index ? JSON.stringify({ model: 'choice' + rank }) : '{"model":"/private/file"}'
        }
      })
      assert.deepEqual(reads, candidates.slice(0, index + 1))
      const expected = index < candidates.length ? 'choice' + index : null
      assert.deepEqual(result.map(w => w.model), [expected, expected])
    }
  }
})

test('suppressed explicit models bypass all default config reads', async () => {
  const workers = parseDelegatedWorkers([
    '1 0 00:01 codex exec -m /models/local.bin',
    '2 0 00:01 codex exec -c model=../weights',
    '3 0 00:01 claude -p -m /models/local.bin'
  ].join('\n'), [])
  const hints = new Map(workers.map(w => [w.pid, { profile: null, ignoreUserConfig: false, hasExplicitModel: true }]))
  const resolved = await resolveDefaultWorkerModels(workers, {
    hints,
    readText(file) { assert.fail('Unexpected read: ' + file) }
  })
  assert.deepEqual(resolved.map(w => w.model), [null, null, null])
})

test('Claude wrapper workdirs probe project settings only for absolute or home paths', async () => {
  const claudeConfigDir = path.resolve('/fixture/user')
  const userSettings = path.join(claudeConfigDir, 'settings.json')
  const userLocalSettings = path.join(claudeConfigDir, 'settings.local.json')
  for (const [workdir, projectDir] of [
    ['fix the login bug', null], ['~/proj', path.join(homedir(), 'proj')],
    ['~\\proj', path.join(homedir(), 'proj')], ['~', homedir()]
  ]) {
    const workers = parseDelegatedWorkers('1 0 00:01 run-worker.sh claude write ' + workdir, [])
    const reads = []
    const resolved = await resolveDefaultWorkerModels(workers, {
      claudeConfigDir,
      async readText(file) {
        reads.push(file)
        if (file === userLocalSettings) return null
        return file === userSettings ? '{"model":"user"}' : '{"model":"project"}'
      }
    })
    assert.deepEqual(reads, projectDir ? [path.join(projectDir, '.claude', 'settings.local.json')] : [userLocalSettings, userSettings])
    assert.equal(resolved[0].model, projectDir ? 'project' : 'user')
  }
})

test('default config reader checks and reads the same handle within the byte limit and honors cancellation', async t => {
  const codexHome = fs.mkdtempSync(path.join(tmpdir(), 'snow-miku-model-'))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const workers = parseDelegatedWorkers('1 0 00:01 codex exec', [])
  const file = path.join(codexHome, 'config.toml')
  const options = { codexHome }
  assert.equal((await resolveDefaultWorkerModels(workers, options))[0].model, null)
  fs.writeFileSync(file, 'model = "bounded"\n#'.padEnd(256 * 1024, 'x'))
  const sample = await fs.promises.open(file, 'r')
  const handlePrototype = Object.getPrototypeOf(sample)
  await sample.close()
  const stats = t.mock.method(handlePrototype, 'stat')
  const reads = t.mock.method(handlePrototype, 'read')
  assert.equal((await resolveDefaultWorkerModels(workers, options))[0].model, 'bounded')
  assert.equal(stats.mock.callCount(), 1)
  const boundedReads = reads.mock.callCount()
  assert.ok(boundedReads >= 1)
  const checkedHandle = stats.mock.calls[0].this
  assert.ok(reads.mock.calls.every(call => call.this === checkedHandle))
  assert.equal(checkedHandle.fd, -1)
  fs.appendFileSync(file, 'x')
  assert.equal((await resolveDefaultWorkerModels(workers, options))[0].model, null)
  assert.equal(stats.mock.callCount(), 2)
  assert.equal(reads.mock.callCount(), boundedReads)
  assert.equal(stats.mock.calls[1].this.fd, -1)
  await assert.rejects(resolveDefaultWorkerModels(workers, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' })
})

function modelConfigFixture(t, engine) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'snow-miku-settings-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const projectDir = path.join(root, 'project')
  const projectSettings = path.join(projectDir, '.claude')
  const userDir = path.join(root, 'user')
  fs.mkdirSync(projectDir)
  fs.mkdirSync(userDir)
  const command = engine === 'codex' ? 'codex exec' : 'claude -p task'
  const [worker] = parseDelegatedWorkers('1 0 00:01 ' + command, [])
  async function model(workdir = projectDir) {
    const [resolved] = await resolveDefaultWorkerModels([{ ...worker, workdir }], {
      codexHome: userDir, claudeConfigDir: userDir
    })
    return resolved.model
  }
  return { root, projectDir, projectSettings, userDir, model }
}

test('external project settings accept a regular bounded file and reject oversized text and NUL paths', async t => {
  const { projectDir, projectSettings, model } = modelConfigFixture(t, 'claude')
  fs.mkdirSync(projectSettings)
  const file = path.join(projectSettings, 'settings.local.json')
  const text = JSON.stringify({ model: 'project-default' }).padEnd(256 * 1024, ' ')
  fs.writeFileSync(file, text)
  assert.equal(await model(), 'project-default')
  assert.equal(await model(projectDir + '\0suffix'), null)
  fs.appendFileSync(file, ' ')
  assert.equal(await model(), null)
})

test('external project settings skip a linked file', { skip: process.platform === 'win32' }, async t => {
  const { root, projectSettings, model } = modelConfigFixture(t, 'claude')
  fs.mkdirSync(projectSettings)
  const outside = path.join(root, 'outside.json')
  fs.writeFileSync(outside, '{"model":"outside"}')
  fs.symlinkSync(outside, path.join(projectSettings, 'settings.local.json'))
  assert.equal(await model(), null)
})

test('config size is checked again when the regular file grows during a read', async t => {
  const { projectSettings, model } = modelConfigFixture(t, 'claude')
  fs.mkdirSync(projectSettings)
  const file = path.join(projectSettings, 'settings.json')
  fs.writeFileSync(file, '{"model":"bounded"}'.padEnd(256 * 1024, ' '))
  const sample = await fs.promises.open(file, 'r')
  const prototype = Object.getPrototypeOf(sample)
  await sample.close()
  const read = prototype.read
  const stats = t.mock.method(prototype, 'stat')
  let totalRead = 0
  const reads = t.mock.method(prototype, 'read', async function (buffer, offset, length, position) {
    if (offset === 0) fs.appendFileSync(file, ' '.repeat(4096))
    const result = await read.call(this, buffer, offset, Math.min(length, 64 * 1024), position)
    totalRead += result.bytesRead
    return result
  })
  assert.equal(await model(), null)
  assert.equal(stats.mock.callCount(), 1)
  assert.ok(reads.mock.callCount() >= 1)
  const checkedHandle = stats.mock.calls[0].this
  assert.ok(reads.mock.calls.every(call => call.this === checkedHandle))
  assert.equal(checkedHandle.fd, -1)
  assert.equal(totalRead, 256 * 1024 + 1)
})

test('external project settings skip a linked settings directory', { skip: process.platform === 'win32' }, async t => {
  const { root, projectSettings, model } = modelConfigFixture(t, 'claude')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'settings.json'), '{"model":"outside"}')
  fs.symlinkSync(outside, projectSettings, 'dir')
  assert.equal(await model(), null)
})

test('user model settings accept a link to a bounded regular config file', { skip: process.platform === 'win32' }, async t => {
  const { root, userDir, model } = modelConfigFixture(t, 'codex')
  const outside = path.join(root, 'outside.toml')
  fs.writeFileSync(outside, 'model = "outside"')
  fs.symlinkSync(outside, path.join(userDir, 'config.toml'))
  assert.equal(await model(), 'outside')
  fs.appendFileSync(outside, ' '.repeat(256 * 1024))
  assert.equal(await model(), null)
})

test('default config reader handles a writerless FIFO on POSIX and a regular file on Windows', t => {
  const codexHome = fs.mkdtempSync(path.join(tmpdir(), 'snow-miku-model-'))
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }))
  const file = path.join(codexHome, 'config.toml')
  const windows = process.platform === 'win32'
  if (windows) fs.writeFileSync(file, 'model = "regular"')
  else execFileSync('mkfifo', [file])

  // A blocked FIFO open would keep the test runner alive even after a test timeout.
  const model = execFileSync(process.execPath, ['--input-type=module', '-', codexHome], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
    input: `
      import { parseDelegatedWorkers, resolveDefaultWorkerModels } from './worker/delegated.ts'
      const workers = parseDelegatedWorkers('1 0 00:01 codex exec', [])
      const [worker] = await resolveDefaultWorkerModels(workers, { codexHome: process.argv[2] })
      process.stdout.write(JSON.stringify(worker.model))
    `
  })
  assert.equal(JSON.parse(model), windows ? 'regular' : null)
})

test('local scan carries child profile and ignore flags onto wrapper rows', async t => {
  if (process.platform === 'win32') {
    assert.deepEqual(await scanLocalDelegatedWorkers([]), [])
    return
  }
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'snow-miku-scan-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'config.toml'), 'model = "base"\n[profiles.fast]\nmodel = "inline"')
  fs.writeFileSync(path.join(dir, 'fast.config.toml'), 'model = "profile-file"')
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"model":"user"}')
  fs.writeFileSync(path.join(dir, 'ps'), [
    '#!/bin/sh',
    typeof process.getuid === 'function'
      ? `[ "$#" = 4 ] && [ "$1" = -u ] && [ "$2" = ${process.getuid()} ] && [ "$3" = -o ] && [ "$4" = pid=,ppid=,etime=,command= ] || exit 1`
      : '[ "$#" = 2 ] && [ "$1" = -axo ] && [ "$2" = pid=,ppid=,etime=,command= ] || exit 1',
    "printf '%s\\n' \\",
    "  '11 10 00:01 codex -p fast exec' \\",
    "  '10 0 00:02 run-worker.sh codex write' \\",
    "  '20 0 00:02 run-worker.sh codex readonly' \\",
    "  '21 20 00:01 codex exec --profile fast --ignore-user-config' \\",
    "  '30 0 00:01 codex exec --profile ../escape' \\",
    "  '40 0 00:01 codex exec -m /models/local.bin' \\",
    "  '50 0 00:02 run-worker.sh codex write' \\",
    "  '51 50 00:01 codex exec -c model=../weights' \\",
    "  '60 0 00:02 run-worker.sh claude write' \\",
    "  '61 60 00:01 claude -p -m /models/local.bin' \\",
    "  '70 0 00:01 codex exec -c model=../weights --model=\" \"' \\",
    "  '80 0 00:01 claude -p'"
  ].join('\n'), { mode: 0o700 })
  const originalPath = process.env.PATH
  const originalHome = process.env.CODEX_HOME
  const originalClaudeDir = process.env.CLAUDE_CONFIG_DIR
  try {
    process.env.PATH = dir
    process.env.CODEX_HOME = dir
    process.env.CLAUDE_CONFIG_DIR = dir
    const workers = await scanLocalDelegatedWorkers([])
    assert.deepEqual(Object.fromEntries(workers.map(w => [w.pid, w.model])), {
      10: 'profile-file', 20: null, 30: 'base', 40: null, 50: null, 60: null, 70: 'base', 80: 'user'
    })
    assert.ok(workers.every(w => Object.keys(w).length === 11))
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    if (originalHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = originalHome
    if (originalClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalClaudeDir
  }
})

test('local scans verify wrapper directories before reading project settings', { skip: process.platform === 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'snow-miku-scan-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const app = path.join(dir, 'app')
  const suite = path.join(dir, 'app suite')
  const shortDir = path.join(dir, 'w1')
  const sixteenDir = path.join(dir, sixteenWordFolder)
  const longDir = path.join(dir, seventeenWordFolder)
  const missing = path.join(dir, 'missing')
  const pipe = path.join(dir, 'pipe')
  for (const [project, model] of [
    [app, 'project-claude'], [shortDir, 'short-model'], [sixteenDir, 'sixteen-model'], [longDir, 'long-model']
  ]) {
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ model }))
  }
  fs.mkdirSync(suite)
  execFileSync('mkfifo', [pipe])
  fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\nprintf \'%s\\n\' "$SNOW_MIKU_TEST_PS"\n', { mode: 0o700 })
  const env = {
    PATH: dir,
    CODEX_HOME: dir,
    CLAUDE_CONFIG_DIR: dir,
    SNOW_MIKU_TEST_PS: [
      `10 0 00:02 run-worker.sh claude write ${app} fix the login bug`,
      '11 10 00:01 claude -p fix the login bug',
      `20 0 00:02 run-worker.sh agy-opus write ${app} fix the login bug`,
      '21 20 00:01 agy -p fix the login bug',
      `30 0 00:02 run-worker.sh codex write ${suite} fix the login bug`,
      `31 30 00:01 codex exec -C ${suite} fix the login bug`,
      `40 0 00:02 run-worker.sh claude write ${app} fix /src/login.ts`,
      `50 0 00:02 run-worker.sh claude write ${suite} /dev/null`,
      `60 0 00:02 run-worker.sh claude write ${missing} fix the login bug`,
      `70 0 00:02 run-worker.sh claude write ${pipe} fix the login bug`,
      `80 0 00:02 run-worker.sh codex write ${missing} fix the login bug`,
      `81 80 00:01 codex exec --cd "${missing}" fix the login bug`,
      `90 0 00:02 run-worker.sh claude write ${missing} suite /dev/null`,
      `100 0 00:02 run-worker.sh claude write ${missing} fix /src/login.ts`,
      '110 0 00:02 run-worker.sh claude write app review /src/login.ts',
      `120 0 00:02 run-worker.sh claude write ${app} absent /dev/null`,
      `130 0 00:02 run-worker.sh claude write ${app} absent /tmp/prompt.txt`,
      `140 0 00:02 run-worker.sh claude write ${suite} /tmp/prompt.txt`,
      `150 0 00:02 run-worker.sh claude write ${app} fix README.md`,
      `160 0 00:02 run-worker.sh claude write ${app} update package.json`,
      `170 0 00:02 run-worker.sh claude write ${app} check ./notes.txt`,
      `180 0 00:02 run-worker.sh claude write ${app} read /tmp/spec.prompt`,
      `190 0 00:02 run-worker.sh claude write ${missing} fix README.md`,
      '200 0 00:02 run-worker.sh claude write app fix README.md',
      `210 0 00:02 run-worker.sh claude write ${longDir} /tmp/prompt.txt`,
      `220 0 00:02 run-worker.sh claude write ${sixteenDir} fix`
    ].join('\n')
  }
  const saved = Object.keys(env).map(key => [key, process.env[key]])
  try {
    Object.assign(process.env, env)
    const workers = await scanLocalDelegatedWorkers([])
    assert.deepEqual(Object.fromEntries(workers.map(w => [w.pid, [w.workdir, w.folderName]])), {
      10: [app, 'app'], 20: [app, 'app'], 30: [suite, 'app suite'],
      40: [app, 'app'], 50: [suite, 'app suite'], 60: [null, null], 70: [null, null],
      80: [missing, 'missing'], 90: [null, null], 100: [null, null], 110: [null, null],
      120: [app, 'app'], 130: [app, 'app'], 140: [suite, 'app suite'],
      150: [app, 'app'], 160: [app, 'app'], 170: [app, 'app'], 180: [app, 'app'],
      190: [null, null], 200: [null, null], 210: [longDir, seventeenWordFolder],
      220: [sixteenDir, sixteenWordFolder]
    })
    assert.equal(workers.find(w => w.pid === 210).model, 'long-model')
    assert.equal(workers.find(w => w.pid === 220).model, 'sixteen-model')
    for (const pid of [60, 70, 90, 100, 110, 190, 200]) assert.equal(workers.find(w => w.pid === pid).shortPath, null)
    for (const pid of [10, 40, 120, 130, 150, 160, 170, 180]) {
      assert.equal(workers.find(w => w.pid === pid).model, 'project-claude')
    }
    for (const pid of [50, 140]) assert.equal(workers.find(w => w.pid === pid).model, null)
    for (const worker of workers) {
      assert.deepEqual(Object.keys(worker).sort(), [
        'elapsedSec', 'engine', 'folderName', 'id', 'mode', 'model', 'pid', 'shortPath', 'source', 'startedAt', 'workdir'
      ])
    }
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

function mockWorkerApi(results) {
  const handlers = new Map()
  const commands = new Map()
  const listeners = new Map()
  const posts = []
  const calls = []
  const logs = []
  const register = (map, key, fn) => {
    map.set(key, fn)
    return { dispose() { if (map.get(key) === fn) map.delete(key) } }
  }
  const orca = {
    host: {
      has: (method) => Object.hasOwn(results, method),
      async call(method, params) {
        calls.push({ method, params })
        const r = results[method]
        return typeof r === 'function' ? r(params) : structuredClone(r)
      }
    },
    panels: {
      handle: (name, fn) => register(handlers, name, fn),
      post: (event, payload) => posts.push({ event, payload })
    },
    commands: { register: (id, fn) => register(commands, id, fn) },
    events: { on: (event, fn) => register(listeners, event, fn) },
    log: (message) => logs.push(message)
  }
  return { orca, handlers, commands, listeners, posts, calls, logs }
}

const workerContext = { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] }
const demoWorkspace = '/fixture/workspaces'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function workerWs(id, state = 'working', terminalCount = 1, lastActivityAt = 0) {
  return { id, name: id, kind: 'worktree', path: demoWorkspace + '/' + id, project: 'Snow', branch: 'main', status: { state, terminalCount, lastActivityAt, unread: false } }
}

function workerAgent(terminalId, state = 'working', stateStartedAt = 1) {
  return { terminalId, title: terminalId, agent: 'codex', state, stateStartedAt }
}

function testWorker(name, run) {
  test(name, async (t) => {
    const worker = await import('../worker/index.ts')
    worker.setDelegatedScanner(() => [])
    worker.setWorkflowScanner(() => new Map())
    try {
      await run(worker, t)
    } finally {
      worker.deactivate()
      worker.setDelegatedScanner(null)
      worker.setWorkflowScanner(null)
      worker.setPollIntervalMs(null)
      worker.setIdlePollIntervalMs(null)
    }
  })
}

testWorker('context.path alone associates a delegated subdirectory with Here when the workspace list is empty', async (worker) => {
  const currentPath = demoWorkspace + '/현장 자료'
  const m = mockWorkerApi({
    'workspace.readContext': { path: currentPath },
    'workspace.list': { workspaces: [], truncated: false }
  })
  let knownPaths
  worker.setDelegatedScanner(paths => {
    knownPaths = paths
    return parseDelegatedWorkers(
      '310 1 01:10 /opt/bin/codex exec --sandbox read-only --cd "' + currentPath.normalize('NFD') + '/child" build',
      paths,
      100000
    )
  })
  const result = await worker.buildRosterSnapshot(m.orca)
  assert.deepEqual(knownPaths, [currentPath])
  assert.equal(result.items.length, 1)
  const [item] = result.items
  assert.equal(item.id, 'delegated:310')
  assert.equal(item.isCurrentWorkspace, true)
  assert.equal(item.isDelegated, true)
  assert.equal(item.taskTitle, 'readonly · 1m')
  assert.deepEqual([item.pid, item.workerModel, item.workerSource, item.shortPath], [310, null, 'cli', '현장 자료/child'])
  assert.ok(!JSON.stringify(item).includes(currentPath))
  assert.equal(result.counts.hereActive, 1)
  assert.equal(result.counts.hereDelegated, 1)
})

testWorker('worker registers panel requests, commands and events, and marks workers, tasks and remote rows', async (worker) => {
  const m = mockWorkerApi({
    'workspace.readContext': workerContext,
    'workspace.list': { workspaces: [{ ...workerWs('child'), branch: 'feature/worker/docs' }, { ...workerWs('here', 'inactive', 0), name: 'Here' }], truncated: false },
    'agents.list': ({ workspaceId }) => ({
      agents: workspaceId === 'here'
        ? [workerAgent('finished', 'done', 99), { ...workerAgent('job'), task: { title: ' Review icons ' } }, workerAgent('local', 'working', 5)]
        : [workerAgent('approval', 'blocked', 23)]
    })
  })
  worker.default(m.orca)
  assert.deepEqual([...m.handlers.keys()].sort(), ['roster.focus', 'roster.snapshot'])
  assert.deepEqual([...m.commands.keys()].sort(), [
    'snow-miku.cycleScene', 'snow-miku.focusWaiting', 'snow-miku.statusBarAction', 'snow-miku.toggleSnow'
  ])
  assert.deepEqual([...m.listeners.keys()], ['workspace.created', 'workspace.removed', 'workspace.changed', 'agent.status.changed'])
  const snap = await m.handlers.get('roster.snapshot')(undefined, {})
  assert.deepEqual(snap.currentWorkspace, { workspaceId: 'here', displayName: 'Here', branch: 'main' })
  assert.deepEqual(snap.items.map((i) => i.id), ['here:job', 'here:local', 'child:approval', 'here:finished'])
  assert.equal(snap.items[0].taskTitle, 'Review icons')
  assert.equal(snap.items[0].isWorker, true)
  assert.equal(snap.items[1].isWorker, false)
  assert.equal(snap.items[2].isCurrentWorkspace, false)
  assert.equal(snap.items[2].isWorker, true)
  assert.deepEqual(snap.counts, {
    allTotal: 4, allActive: 3, hereTotal: 3, hereActive: 2,
    allWorkers: 2, hereWorkers: 1, allDelegated: 0, hereDelegated: 0
  })
})

test('worker settings use documented defaults and clamp the completion threshold to integer seconds', async () => {
  const { normalizeSettings } = await import('../worker/index.ts')
  const defaults = { notificationsEnabled: true, notifyMinSeconds: 30, statusBarEnabled: true, parallaxEnabled: true }
  assert.deepEqual(normalizeSettings(null), defaults)
  assert.deepEqual(normalizeSettings({
    notificationsEnabled: 'false', notifyMinSeconds: NaN, statusBarEnabled: 0, parallaxEnabled: null
  }), defaults)
  for (const [raw, expected] of [[-5, 0], [24.9, 24], [4000, 3600]]) {
    const disabled = { notificationsEnabled: false, statusBarEnabled: false, parallaxEnabled: false }
    assert.deepEqual(normalizeSettings({ ...disabled, notifyMinSeconds: raw }), { ...disabled, notifyMinSeconds: expected })
  }
})

testWorker('worker reads settings lazily and updates stage preferences through host calls without service objects', async (worker) => {
  const prefsKey = 'snow-miku-stage-prefs'
  let prefs = { snowEnabled: true, backdropMode: 'day', rosterScope: 'here' }
  const m = mockWorkerApi({
    'settings.get': { settings: { statusBarEnabled: false } },
    'statusBar.update': { ok: true },
    'storage.get': ({ key }) => {
      assert.equal(key, prefsKey)
      return { value: prefs }
    },
    'storage.set': ({ key, value }) => {
      assert.equal(key, prefsKey)
      prefs = value
      return { ok: true }
    }
  })
  worker.default(m.orca)
  assert.deepEqual(m.calls, [])
  await m.handlers.get('roster.snapshot')(undefined, {})
  await m.handlers.get('roster.snapshot')(undefined, {})
  assert.deepEqual(m.calls.filter(c => c.method === 'settings.get').map(c => c.params), [{}])
  assert.deepEqual(m.calls.filter(c => c.method === 'statusBar.update').map(c => c.params),
    [{ id: 'snow-miku-status', visible: false }])
  assert.equal(await m.commands.get('snow-miku.toggleSnow')(), 'Snow Off')
  assert.equal(await m.commands.get('snow-miku.cycleScene')(), 'Scene: auto')
  assert.deepEqual(prefs, { snowEnabled: false, backdropMode: 'auto', rosterScope: 'here' })
})

testWorker('worker snapshot reads the top 16 workspaces with at most 4 concurrent calls and keeps partial results', async (worker) => {
  const busy = Array.from({ length: 14 }, (_, i) => workerWs('job' + String(i).padStart(2, '0')))
  const workspaces = [workerWs('idle', 'inactive', 0), workerWs('done-a', 'done', 2), workerWs('done-b', 'done', 1), ...busy]
  let running = 0
  let peak = 0
  const m = mockWorkerApi({
    'workspace.readContext': workerContext,
    'workspace.list': { workspaces, truncated: false },
    'agents.list': async ({ workspaceId }) => {
      peak = Math.max(peak, ++running)
      try {
        await sleep(5)
        if (workspaceId === 'job03') throw Object.assign(new Error('boom'), { code: 'action_failed' })
        return { agents: [workerAgent(workspaceId)] }
      } finally {
        running--
      }
    }
  })
  worker.default(m.orca)
  const snap = await m.handlers.get('roster.snapshot')(undefined, {})
  const queried = m.calls.filter((c) => c.method === 'agents.list').map((c) => c.params.workspaceId)
  assert.equal(queried.length, 16)
  assert.equal(queried[0], 'here')
  assert.ok(!queried.includes('idle'))
  assert.ok(!queried.includes('done-b'))
  assert.ok(peak <= 4 && peak > 1, `peak concurrency ${peak}`)
  assert.equal(snap.truncated, true)
  assert.equal(snap.items.length, 15)
  assert.ok(!snap.items.some((i) => i.workspaceId === 'job03'))
})

testWorker('worker debounces event bursts into one roster.updated post and deactivate() cleans up', async (worker) => {
  const m = mockWorkerApi({
    'workspace.readContext': workerContext,
    'workspace.list': { workspaces: [], truncated: false },
    'agents.list': { agents: [workerAgent('first')] }
  })
  worker.default(m.orca)
  for (const event of m.listeners.keys()) m.listeners.get(event)({})
  assert.equal(m.posts.length, 0)
  await sleep(320)
  assert.equal(m.posts.length, 1)
  assert.equal(m.posts[0].event, 'roster.updated')
  assert.deepEqual(m.posts[0].payload.items.map((i) => i.id), ['here:first'])
  assert.equal(m.calls.filter((c) => c.method === 'agents.list').length, 1)

  m.listeners.get('agent.status.changed')({})
  const callsBefore = m.calls.length
  worker.deactivate()
  assert.equal(m.handlers.size, 0)
  assert.equal(m.commands.size, 0)
  assert.equal(m.listeners.size, 0)
  await sleep(320)
  assert.equal(m.posts.length, 1, 'deactivate must cancel the pending refresh')
  assert.equal(m.calls.length, callsBefore)
})

testWorker('worker polls for delegated arrivals and departures and cancels polling and pending posts on deactivation', async (worker, t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const m = mockWorkerApi({
    'workspace.readContext': workerContext,
    'workspace.list': { workspaces: [workerWs('here')], truncated: false },
    'agents.list': { agents: [workerAgent('local')] }
  })
  const delegatedProcess = {
    pid: 710, id: 'delegated:710', engine: 'codex', mode: 'write', source: 'wrapper',
    model: 'local', workdir: demoWorkspace + '/here', shortPath: 'workspaces/here', folderName: 'here', elapsedSec: 10, startedAt: 1000
  }
  let processes = []
  let scans = 0
  worker.setPollIntervalMs(1000)
  worker.setDelegatedScanner(() => {
    scans++
    return processes
  })
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await flushMicrotasks()
  }
  worker.default(m.orca)
  await m.handlers.get('roster.snapshot')(undefined, {})
  const initialScans = scans
  await advance(1000)
  assert.ok(scans > initialScans)
  assert.equal(m.posts.length, 0)

  processes = [delegatedProcess]
  await advance(1000)
  assert.equal(m.posts.length, 0, 'poll changes must use the debounced refresh')
  await advance(250)
  assert.deepEqual(m.posts.map(post => post.event), ['roster.updated'])
  assert.ok(m.posts[0].payload.items.some(item => item.isDelegated && item.isCurrentWorkspace))
  assert.deepEqual(m.posts[0].payload.counts, {
    allTotal: 2, allActive: 2, hereTotal: 2, hereActive: 2,
    allWorkers: 1, hereWorkers: 1, allDelegated: 1, hereDelegated: 1
  })

  const agentReads = () => m.calls.filter(c => c.method === 'agents.list').length
  const initialReads = agentReads()
  for (const elapsedSec of [20, 180]) {
    processes = [{ ...delegatedProcess, elapsedSec }]
    await advance(1000)
    await advance(250)
    assert.equal(m.posts.length, 1, 'elapsed time alone must not refresh the roster')
    assert.equal(agentReads(), initialReads)
  }
  processes = [{ ...delegatedProcess, model: 'local-next', elapsedSec: 180 }]
  await advance(1000)
  await advance(250)
  assert.equal(m.posts[1].payload.items.find(item => item.isDelegated).workerModel, 'local-next')
  assert.equal(agentReads(), initialReads + 1)
  processes = []
  await advance(1000)
  await advance(250)
  assert.deepEqual(m.posts.map(post => post.event), ['roster.updated', 'roster.updated', 'roster.updated'])
  assert.deepEqual(m.posts[2].payload.items.map(item => item.id), ['here:local'])

  processes = [delegatedProcess]
  await advance(1000)
  worker.deactivate()
  const finalScans = scans
  await advance(4000)
  assert.equal(scans, finalScans, 'deactivation must stop the polling interval')
  assert.equal(m.posts.length, 3, 'deactivation must cancel the debounced poll refresh')
})

test('README, docs, and plugin files follow formatting and attribution rules', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  assert.ok(readme.includes('## Changes in v0.4.15'))
  assert.ok(readme.includes('Settings -> Appearance -> Terminal -> Advanced -> Window -> Background opacity'))
  assert.ok(readme.includes('## Changes in v0.4.14'))
  assert.ok(readme.includes('## Changes in v0.4.13'))
  assert.ok(readme.includes('## Changes in v0.4.12'))
  assert.ok(!readme.includes('quote the prompt'))
  assert.ok(readme.includes('## Changes in v0.4.11'))
  assert.ok(readme.includes('## Changes in v0.4.10'))
  assert.ok(readme.includes('Settings -> Terminal -> Window -> Background opacity'))
  assert.ok(readme.includes('## Changes in v0.4.9'))
  assert.ok(readme.includes('## Changes in v0.4.8'))
  assert.ok(readme.includes('## Changes in v0.4.7'))
  assert.ok(readme.includes('## Changes in v0.4.6'))
  assert.ok(readme.includes('## Changes in v0.4.5'))
  assert.ok(readme.includes('## Changes in v0.4.4'))
  assert.ok(readme.includes('## Changes in v0.4.3'))
  assert.ok(readme.includes('## Changes in v0.4.2'))
  assert.ok(readme.includes('## Changes in v0.4.1'))
  assert.ok(readme.includes('## Changes in v0.4.0'))
  assert.match(readme, /^## Changes in v0\.4\.0$[\s\S]*^## Changes in v0\.3\.6$/m)
  const installation = readme.split('## Installation\n')[1]?.split('\n## ')[0]
  assert.ok(installation)
  assert.ok(installation.includes('trusted-worker'))
  for (const capability of ['agent:read', 'workspace:read', 'workspace:write', 'notifications:show', 'storage:own', 'settings:own']) {
    assert.ok(installation.includes(capability), capability)
  }
  for (const engine of ['gemini', 'opencode', 'aider', 'amp']) {
    assert.ok(readme.includes('`' + engine + '`'), engine)
  }
  const replacingArtwork = readme.split('## Replacing Artwork with ComfyUI or Local Assets\n')[1]?.split('\n## ')[0]
  assert.ok(replacingArtwork)
  assert.match(replacingArtwork, /^npm test$/m)
  assert.ok(!replacingArtwork.includes('node --test tests/validate-plugin.test.mjs'))
  assert.ok(readme.includes('LICENSE-ASSETS.md'))
  assert.ok(readme.includes(artworkLicenseUrl))
  assert.ok(readme.includes('#worker-badge'))
  assert.ok(readme.includes('orca plugin install conlabx1/snow-miku-orca'))
  assert.ok(readme.includes('## Artwork Notice'))
  assert.ok(readme.includes('© Crypton Future Media, INC. www.piapro.net'))
  assert.ok(readme.includes('registered trademarks of Crypton Future Media, INC.'))
  assert.ok(readme.includes('初音ミク'))
  assert.ok(readme.includes('雪ミク'))
  assert.ok(readme.includes('ComfyUI'))
  assert.ok(readme.includes('--approve'))
  assert.ok(readme.includes('assets/screenshots/snow-miku-dark.png'))
  assert.ok(readme.includes('assets/screenshots/snow-miku-light.png'))

  const forbiddenVendorTerms = [
    new RegExp('Anthro' + 'pic|Open' + 'AI', 'i'),
    new RegExp('co-authored' + '-by', 'i'),
    /(?:generated (?:by|with)|powered by)\s*(?:claude|codex|chatgpt|gemini|copilot)\b/i
  ]

  const filesToCheck = [
    'README.md', 'LICENSE', 'LICENSE-ASSETS.md', 'orca-plugin.json', 'package.json', 'package-lock.json', 'tsconfig.json',
    ...['panel', 'editor', 'shared', 'worker', 'tests', 'themes', 'terminal', 'icons', 'scripts', 'types', '.github'].flatMap(filesUnder)
      .filter((rel) => /\.(?:html|css|js|mjs|ts|json|md|snowmiku|svg|ya?ml)$/i.test(rel))
  ]
  const boldRe = new RegExp('\\*\\*')
  const dashRe = new RegExp('[\\u2013\\u2014]')
  assert.ok(filesToCheck.includes('worker/delegated.ts'))

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const prose = /\.(?:m?js|ts)$/.test(rel) ? content.replace(/\/\*\*(?=\s)/g, '/*') : content
    assert.doesNotMatch(prose, boldRe, `Bold markdown forbidden in ${rel}`)
    assert.doesNotMatch(content, dashRe, `Em/en-dash forbidden in ${rel}`)
    for (const pattern of forbiddenVendorTerms) {
      assert.doesNotMatch(content, pattern, `Unexpected vendor attribution in ${rel}`)
    }
  }
})
