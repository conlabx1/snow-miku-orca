import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { decodePsVis, psEnvironment, parseDelegatedWorkers, parseEtime, formatElapsed } from '../worker/delegated.ts'
import { mountPanel } from '../panel/panel.js'
import { mountEditor } from '../editor/editor.js'
import { DEFAULT_STAGE_DOC, normalizeStageDoc, decodeStageDoc, encodeStageDoc, mergeStageDoc } from '../editor/sync.js'

const ROOT = path.resolve(import.meta.dirname, '..')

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
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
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
  assert.equal(manifest.version, '0.3.6')
  assert.equal(readJson('package.json').scripts?.test, 'node --test tests/validate-plugin.test.mjs')
  assert.deepEqual(
    (manifest.contributes?.events || []).map((e) => e.on),
    ['workspace.created', 'workspace.removed', 'workspace.changed', 'agent.status.changed']
  )
  assert.equal(manifest.id, 'snow-miku')
  assert.equal(manifest.publisher, undefined)
  assert.equal(manifest.name, 'Snow Miku')
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.pluginApi, 1)
  assert.equal(manifest.engines?.orca, '>=1.4.291')
  assert.equal(manifest.repository, 'https://github.com/conlabx1/snow-miku-orca')
  assert.equal(manifest.author?.name, 'conlabx1')
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')), 'LICENSE file must exist')
  const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8')
  assert.ok(license.includes('MIT License'))
  assert.ok(license.includes('LICENSE-ASSETS.md'))
  const assetLicense = fs.readFileSync(path.join(ROOT, 'LICENSE-ASSETS.md'), 'utf8')
  for (const credit of [
    'https://piapro.jp/license/pcl/summary', 'Crypton Future Media, INC.',
    '初音ミク', '雪ミク', 'registered trademarks of Crypton Future Media, INC.',
    'Hatsune Miku', 'Snow Miku', 'non-commercial'
  ]) {
    assert.ok(assetLicense.includes(credit), `LICENSE-ASSETS.md must include ${credit}`)
  }

  assert.equal(manifest.contributes?.themes?.length, 4)
  assert.equal(manifest.contributes?.terminalThemes?.length, 4)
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
  assert.deepEqual([...caps].sort(), ['agent:read', 'storage:own', 'workspace:read'])
})

test('all 4 app theme JSONs are distinct and satisfy size, tokens, hex, text and border contrast', () => {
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
      const edgeTarget = isHighContrast ? 4.5 : 3.0
      assert.ok(
        ratio >= edgeTarget,
        `${entry.path} non-text ${edgeKey} on ${bgKey} ratio ${ratio.toFixed(2)} < ${edgeTarget}`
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
  }

  assert.equal(signatures.size, 4, 'All 4 app themes must have distinct base/background/primary identities')
})

test('all 4 terminal theme JSONs satisfy size, keys, hex format, and ANSI contrast', () => {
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

  assert.equal(termSignatures.size, 4, 'All 4 terminal themes must have distinct palettes')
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
      assert.match(tag, /\balt="[^"]+"/, `Missing illustration description on ${id}`)
      checkImage(path.join(dir, 'assets', file), width, height, dir === 'panel' ? 250_000 : 350_000)
    }
  }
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

test('sidebar places a self-contained celestial sky beneath the portrait and selects it by scene', () => {
  const html = fs.readFileSync(path.join(ROOT, 'panel/index.html'), 'utf8')
  const css = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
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
  const scripts = ['worker/index.ts', 'worker/delegated.ts', 'editor/sync.js', ...filesUnder('shared').filter((rel) => rel.endsWith('.js'))]
  const files = [...scripts]
  for (const dir of ['panel', 'editor']) {
    const markup = path.join(dir, 'index.html')
    const style = path.join(dir, dir + '.css')
    const script = path.join(dir, dir + '.js')
    files.push(markup, style, script)
    const html = fs.readFileSync(path.join(ROOT, markup), 'utf8')
    const css = fs.readFileSync(path.join(ROOT, style), 'utf8')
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
  for (const file of files) {
    const content = fs.readFileSync(path.join(ROOT, file), 'utf8')
    assert.doesNotMatch(content, /(?:https?|wss?|ftp):\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}/i, `External URL in ${file}`)
    assert.doesNotMatch(content, /\b(eval|Function|XMLHttpRequest|WebSocket|fetch|sendBeacon)\b/, `Network or eval API in ${file}`)
    assert.doesNotMatch(content, /innerHTML|outerHTML|insertAdjacentHTML/, `HTML injection sink in ${file}`)
  }
})

function mountFrame({ frame = 'panel', visibility = 'visible', isDark = true, plugin = false, documentApi } = {}) {
  const html = fs.readFileSync(path.join(ROOT, frame, 'index.html'), 'utf8')

  class MockEl {
    constructor(tag) {
      this.tag = tag
      this.children = []
      this.textContent = ''
      this.attrs = {}
      this.listeners = {}
      this.hidden = false
      this.title = ''
      this._classes = new Set()
      this._className = ''
      this.style = {
        vars: {},
        setProperty: (k, v) => { this.style.vars[k] = v }
      }
      this.classList = {
        add: (c) => this._classes.add(c),
        remove: (c) => this._classes.delete(c),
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
      this._className = val
      this._classes = new Set(String(val).split(/\s+/).filter(Boolean))
    }
    get className() { return this._className }
    get firstChild() { return this.children[0] || null }
    appendChild(node) {
      if (node.tag === 'frag') this.children.push(...node.children)
      else this.children.push(node)
    }
    removeChild(node) {
      const i = this.children.indexOf(node)
      if (i >= 0) this.children.splice(i, 1)
    }
    addEventListener(type, fn) { this.listeners[type] = fn }
    setAttribute(k, v) { this.attrs[k] = String(v) }
    getAttribute(k) { return this.attrs[k] ?? null }
  }

  const ids = {}
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    ids[m[1]] = new MockEl(m[1])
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
  let nextTimerId = 1
  let onStorageChange = null

  const orcaMock = {
    on(ev, handler) { events[ev] = handler; return { dispose() {} } },
    host: {
      has: () => true,
      call(method, params) {
        return new Promise((resolve, reject) => {
          hostCalls.push({ method, params, resolve, reject })
        })
      }
    },
    storage: {
      get(key) {
        return new Promise((resolve, reject) => { storageReads.push({ key, resolve, reject }) })
      },
      set(key, val) {
        storageWrites.push({ key, val })
        return Promise.resolve()
      },
      onDidChange(fn) { onStorageChange = fn; return { dispose() {} } }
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
      on(ev, handler) { pluginEvents[ev] = handler; return { dispose() {} } },
      post(ev, payload) { pluginPosts.push({ ev, payload }) }
    }
  }
  const textOf = (node) => (node.children.length ? node.children.map(textOf).join(' ') : node.textContent)

  if (documentApi) orcaMock.document = documentApi
  const frameListeners = {}
  const window = {
    orca: orcaMock,
    addEventListener(event, fn) { frameListeners[event] = fn },
    matchMedia: () => ({ matches: isDark }),
    setTimeout(fn, delay) {
      const id = nextTimerId++
      timers.set(id, { fn, delay })
      return id
    },
    clearTimeout(id) { timers.delete(id) }
  }
  const ready = frame === 'panel' ? mountPanel(window, doc) : mountEditor(window, doc)
  return {
    ready,
    close() { frameListeners.pagehide?.({ persisted: false }) },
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
    triggerStorageChange(ev) { return onStorageChange?.(ev) },
    setVisibility(v) { doc.visibilityState = v; doc.listeners.visibilitychange?.() },
    mood() { return ids['mood-badge'].textContent },
    count() { return ids['roster-count'].textContent },
    rows() { return ids['agent-list'].children },
    agentTexts() { return ids['agent-list'].children.map(textOf) }
  }
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve))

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
  assert.equal(p.scopeBtns.length, 2)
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
      '34680  3989       06:46 /bin/bash /tools/run-worker.sh codex write /Users/demo/Workspace/M-jM-0M^\\M-lM^]M-8 M-lM^^M^PM-kM-#M^L/sample/M-jM-0M^\\M-lM^]M-8M-mM^LM^PM-jM-0\\240 /tmp/scratch/task_prompt.txt',
      '/Users/demo/Workspace/개인 자료/sample/개인판갠', '개인판갠'
    ],
    [
      '34681  3989       02:15 /bin/bash /tools/run-worker.sh claude readonly /work/M-mM^TM^DM-k\\240M^HM-l\\240\\240M-mM^EM^LM-lM^]M-4M-lM^EM^X /tmp/prompt.md',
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
    const ps = '  101  1  01:05  /bin/bash /tools/run-worker.sh claude readonly ' + commandPath + ' /tmp/prompt.md'
    const [worker, ...rest] = parseDelegatedWorkers(ps, [base, known], now)
    assert.deepEqual(rest, [])
    assert.ok(worker)
    assert.equal(worker.workdir.normalize('NFC'), project)
    assert.equal(worker.folderName.normalize('NFC'), '개인 자료 복사본')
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
    '102 1 00:01 /tools/run-worker.sh codex write /work/unknown project /tmp/prompt.txt',
    '103 1 00:01 /tools/run-worker.sh claude readonly "/elsewhere/새 폴더" "/tmp/prompt file.md"'
  ].join('\n')
  const workers = parseDelegatedWorkers(ps, ['/work/different'], 1000).sort((a, b) => a.pid - b.pid)
  assert.deepEqual(workers.map(w => [w.workdir, w.folderName]), [
    ['/work/unknown project', 'unknown project'], ['/elsewhere/새 폴더', '새 폴더']
  ])
  assert.ok(!JSON.stringify(workers).includes('/tmp/'))
})

test('delegated wrapper accepts its supported engines and rejects unknown engines or modes', () => {
  const engines = ['codex', 'claude', 'mythos', 'carbon', 'gemini', 'opencode', 'aider', 'amp']
  for (const engine of engines) {
    const [worker] = parseDelegatedWorkers('150 1 00:04 /tools/run-worker.sh ' + engine + ' write', [], 10000)
    assert.equal(worker.engine, engine)
    assert.equal(worker.mode, 'write')
    assert.equal(worker.workdir, null)
    assert.equal(worker.folderName, null)
  }
  assert.deepEqual(parseDelegatedWorkers([
    '151 1 00:04 /tools/run-worker.sh other readonly',
    '152 1 00:04 /tools/run-worker.sh claude invalid'
  ].join('\n'), []), [])
})

test('a flattened wrapper script path can contain spaces and a relative prompt stays out of the label', () => {
  const [worker] = parseDelegatedWorkers(
    '200 1 01:30 /bin/bash /projects/개인 데이터/tools/run-worker.sh codex readonly /music/new stage review.md', [])
  assert.equal(worker.folderName, 'new stage')
  assert.equal(worker.workdir, '/music/new stage')
})

test('delegated process ancestry promotes model names while preserving wrapper metadata and independent CLI jobs', () => {
  for (const [wrapperEngine, cli, model] of [
    ['claude', '/usr/bin/claude -p --permission-mode plan --model claude-mythos', 'mythos'],
    ['gemini', '/usr/bin/agy --print --mode plan --model carbon-preview', 'carbon']
  ]) {
    const lines = [
      '205 204 00:02 ' + cli + ' run',
      '203 202 00:04 /usr/bin/codex exec --sandbox read-only --cd /work/child job',
      '206 1 00:01 /usr/bin/claude -p independent',
      '202 201 00:06 /bin/sh /tools/launch.sh',
      '204 203 00:03 /bin/sh /tools/other.sh',
      '201 1 00:08 /bin/bash /tools/run-worker.sh ' + wrapperEngine + ' write /work/app /tmp/prompt.md'
    ]
    for (const order of [lines, [...lines].reverse()]) {
      const workers = parseDelegatedWorkers(order.join('\n'), ['/work/app'], 10000)
      assert.deepEqual(workers.map(w => w.pid).sort((a, b) => a - b), [201, 206])
      assert.equal(workers.find(w => w.pid === 206).source, 'cli')
      assert.deepEqual(workers.find(w => w.pid === 201), {
        id: 'delegated:201', pid: 201, engine: model, mode: 'write', source: 'wrapper',
        workdir: '/work/app', folderName: 'app', elapsedSec: 8, startedAt: 2000
      })
    }
  }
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

function mockWorkerApi(results) {
  const handlers = new Map()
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
    events: { on: (event, fn) => register(listeners, event, fn) },
    log: (message) => logs.push(message)
  }
  return { orca, handlers, listeners, posts, calls, logs }
}

const workerContext = { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function workerWs(id, state = 'working', terminalCount = 1, lastActivityAt = 0) {
  return { id, name: id, kind: 'worktree', path: '/project/' + id, project: 'Snow', branch: 'main', status: { state, terminalCount, lastActivityAt, unread: false } }
}

function workerAgent(terminalId, state = 'working', stateStartedAt = 1) {
  return { terminalId, title: terminalId, agent: 'codex', state, stateStartedAt }
}

function testWorker(name, run) {
  test(name, async (t) => {
    const worker = await import('../worker/index.ts')
    worker.setDelegatedScanner(() => [])
    try {
      await run(worker, t)
    } finally {
      worker.deactivate()
      worker.setDelegatedScanner(null)
      worker.setPollIntervalMs(null)
    }
  })
}

testWorker('context.path alone associates a delegated subdirectory with Here when the workspace list is empty', async (worker) => {
  const currentPath = '/project/현장 자료'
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
  assert.equal(result.counts.hereActive, 1)
  assert.equal(result.counts.hereDelegated, 1)
})

testWorker('worker activate registers roster.snapshot and four events, and snapshot marks workers, tasks and remote rows', async (worker) => {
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
  assert.deepEqual([...m.handlers.keys()], ['roster.snapshot'])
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
  assert.equal(m.listeners.size, 0)
  await sleep(320)
  assert.equal(m.posts.length, 1, 'deactivate must cancel the pending refresh')
  assert.equal(m.calls.length, callsBefore)
})

testWorker('worker polls for delegated arrivals and departures and cancels polling and pending posts on deactivation', async (worker, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const m = mockWorkerApi({
    'workspace.readContext': workerContext,
    'workspace.list': { workspaces: [workerWs('here')], truncated: false },
    'agents.list': { agents: [workerAgent('local')] }
  })
  const delegatedProcess = {
    pid: 710, id: 'delegated:710', engine: 'codex', mode: 'write', source: 'wrapper',
    workdir: '/project/here', folderName: 'here', elapsedSec: 10, startedAt: 1000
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

  processes = [{ ...delegatedProcess, elapsedSec: 20 }]
  await advance(1000)
  await advance(250)
  assert.equal(m.posts.length, 1, 'elapsed seconds in the same minute should not refresh the roster')
  processes = [{ ...delegatedProcess, elapsedSec: 70 }]
  await advance(1000)
  await advance(250)
  assert.equal(m.posts.length, 2)
  assert.equal(m.posts[1].payload.items.find(item => item.isDelegated).taskTitle, 'write · 1m')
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
  assert.ok(readme.includes('## Changes in v0.3.6'))
  assert.ok(readme.includes('LICENSE-ASSETS.md'))
  assert.ok(readme.includes('https://piapro.jp/license/pcl/summary'))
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
    /(?:generated (?:by|with)|powered by|co-authored-by:)\s*(?:claude|codex|chatgpt|gemini|copilot)\b/i
  ]

  const filesToCheck = [
    'README.md', 'LICENSE', 'LICENSE-ASSETS.md', 'orca-plugin.json', 'package.json',
    ...['panel', 'editor', 'shared', 'worker', 'tests', 'themes', 'terminal', 'icons'].flatMap(filesUnder)
      .filter((rel) => /\.(?:html|css|js|mjs|ts|json|md|snowmiku|svg)$/i.test(rel))
  ]
  const boldRe = new RegExp('\\*\\*')
  const dashRe = new RegExp('[\\u2013\\u2014]')
  assert.ok(filesToCheck.includes('worker/delegated.ts'))

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.doesNotMatch(content, boldRe, `Bold markdown forbidden in ${rel}`)
    assert.doesNotMatch(content, dashRe, `Em/en-dash forbidden in ${rel}`)
    for (const pattern of forbiddenVendorTerms) {
      assert.doesNotMatch(content, pattern, `Unexpected vendor attribution in ${rel}`)
    }
  }
})
