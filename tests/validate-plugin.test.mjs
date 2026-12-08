import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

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
  assert.equal(manifest.version, '0.2.0')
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

  const iconInfo = parseImageByExtension(manifest.icon, ['.png', '.webp'])
  assert.ok(iconInfo.size <= 256 * 1024, `Icon exceeds 256 KB (${iconInfo.size} bytes)`)
  assert.equal(iconInfo.width, iconInfo.height, 'Icon must be square')
  assert.ok(iconInfo.width >= 128, `Icon too small: ${iconInfo.width}x${iconInfo.height}`)

  assert.ok(manifest.cover.alt && manifest.cover.alt.length > 5, 'Cover alt required')
  const coverInfo = parseImageByExtension(manifest.cover.path, ['.png', '.jpg', '.jpeg', '.webp'])
  assert.ok(coverInfo.size <= 1024 * 1024, `Cover exceeds 1024 KB (${coverInfo.size} bytes)`)
  assert.ok(coverInfo.width >= 800 && coverInfo.height >= 500, 'Cover dimensions too small')
  const aspect = coverInfo.width / coverInfo.height
  assert.ok(Math.abs(aspect - 1.6) <= 0.02, `Cover aspect ratio ${aspect.toFixed(3)} not 16:10`)

  let totalImageBytes = iconInfo.size + coverInfo.size

  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length >= 2, 'Expected dark and light screenshots')
  assert.ok(manifest.screenshots.length <= 6, 'At most 6 screenshots allowed')
  const seenThemes = new Set()
  for (const shot of manifest.screenshots) {
    assert.ok(shot.alt && shot.alt.length > 5 && shot.alt.length <= 160, `Screenshot alt invalid length for ${shot.path}`)
    assert.ok(shot.caption && shot.caption.length > 5 && shot.caption.length <= 120, `Screenshot caption invalid length for ${shot.path}`)
    assert.ok(shot.theme === 'dark' || shot.theme === 'light', `Screenshot theme must be dark or light: ${shot.path}`)
    seenThemes.add(shot.theme)
    const info = parseImageByExtension(shot.path, ['.png', '.jpg', '.jpeg', '.webp'])
    assert.ok(info.size <= 1536 * 1024, `Screenshot ${shot.path} exceeds 1536 KB (${info.size} bytes)`)
    assert.ok(
      info.width >= 1280 && info.width <= 2560 && info.height >= 800 && info.height <= 1600,
      `Screenshot ${shot.path} dimensions ${info.width}x${info.height} outside 1280x800..2560x1600`
    )
    const shotAspect = info.width / info.height
    assert.ok(Math.abs(shotAspect - 1.6) <= 0.02, `Screenshot ${shot.path} aspect ${shotAspect.toFixed(3)} not 16:10`)
    totalImageBytes += info.size
  }
  assert.ok(seenThemes.has('dark') && seenThemes.has('light'), 'Screenshots must include both dark and light themes')

  const panelHtml = fs.readFileSync(path.join(ROOT, manifest.contributes.panels[0].entry), 'utf8')
  const imgSrcs = [...panelHtml.matchAll(/<img[^>]+src="\.\/([^"]+)"/g)].map((m) => path.join('panel', m[1]))
  assert.equal(imgSrcs.length, 2, 'Expected night and day panel backdrop images')
  for (const sceneFile of imgSrcs) {
    const info = parseImageByExtension(sceneFile, ['.webp', '.png', '.jpg', '.jpeg'])
    assert.ok(info.size <= 1024 * 1024, `${sceneFile} exceeds 1024 KB`)
    assert.ok(info.width >= 400 && info.height >= 500, `${sceneFile} dimensions ${info.width}x${info.height} too small`)
    totalImageBytes += info.size
  }

  assert.ok(totalImageBytes <= 8 * 1024 * 1024, `Total plugin images ${totalImageBytes} exceed 8 MB`)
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

test('panel HTML/CSS/JS and worker avoid external network access, unsafe eval/innerHTML, and configure pause CSS', () => {
  const manifest = readJson('orca-plugin.json')
  const entryRel = manifest.contributes.panels[0].entry
  const html = fs.readFileSync(path.join(ROOT, entryRel), 'utf8')
  const css = fs.readFileSync(path.join(ROOT, 'panel/panel.css'), 'utf8')
  const js = fs.readFileSync(path.join(ROOT, 'panel/panel.js'), 'utf8')
  const workerTs = fs.readFileSync(path.join(ROOT, 'worker/index.ts'), 'utf8')
  const combined = `${html}\n${css}\n${js}\n${workerTs}`

  assert.match(html, /href="\.\/panel\.css"/, 'panel/index.html must load ./panel.css')
  assert.match(html, /src="\.\/panel\.js"/, 'panel/index.html must load ./panel.js')
  assert.match(css, /\.is-paused\s*\*[^{]*\{[^}]*animation-play-state:\s*paused/i, 'panel.css must pause animations on .is-paused *')

  assert.doesNotMatch(combined, /https?:\/\//i, 'External HTTP/HTTPS URL forbidden in panel and worker')
  assert.doesNotMatch(combined, /\/\/[a-z0-9.-]+\.[a-z]{2,}/i, 'Protocol-relative URL forbidden in panel and worker')
  assert.doesNotMatch(`${js}\n${workerTs}`, /\b(eval|Function|XMLHttpRequest|WebSocket|fetch|sendBeacon)\b/, 'Network/eval APIs forbidden')
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML/, 'HTML injection sinks forbidden')

  for (const match of html.matchAll(/(?:src|href)="\.\/([^"]+)"/g)) {
    const rel = path.join('panel', match[1])
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Missing panel asset ${rel}`)
  }
})

function mountPanelVm({ visibility = 'visible', isDark = true, plugin = false } = {}) {
  const html = fs.readFileSync(path.join(ROOT, 'panel/index.html'), 'utf8')
  const js = fs.readFileSync(path.join(ROOT, 'panel/panel.js'), 'utf8')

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
        return new Promise((resolve) => { storageReads.push({ key, resolve }) })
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

  vm.runInNewContext(js, {
    document: doc,
    window: { orca: orcaMock, matchMedia: () => ({ matches: isDark }) },
    setTimeout(fn, delay) {
      const id = nextTimerId++
      timers.set(id, { fn, delay })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    Map,
    Promise,
    Object,
    Array,
    Math
  })

  return {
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
  let p = mountPanelVm({ isDark: true })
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
  p = mountPanelVm()
  p.hostCalls[0].resolve({ workspaceId: 'identity:abc', displayName: 'snow-miku', branch: 'main', terminals: [{ id: 'T1' }] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: 'T1', title: 'Codex', state: 'waiting' }] })
  await flushMicrotasks()
  assert.equal(p.mood(), 'Waiting')
  p.emit('agent.status.changed', { workspaceId: 'raw-1', workspaceListId: 'identity:abc', paneKey: 'p1', terminalId: 'T1', state: 'working', receivedAt: 2 })
  assert.equal(p.mood(), 'Working')
  p.emit('agent.status.changed', { workspaceId: null, paneKey: 'foreign-pane', terminalId: 'T99', title: 'Foreign', state: 'waiting', receivedAt: 3 })
  assert.deepEqual(p.agentTexts(), ['Codex working'])

  // 3. Stale readContext and stale agents.list cannot overwrite newer events
  p = mountPanelVm()
  p.emit('workspace.changed', { context: { workspaceId: 'B', displayName: 'Workspace B', branch: 'feat', terminals: [] } })
  p.hostCalls[2].resolve({ agents: [{ terminalId: 'TB', title: 'Claude B', state: 'done' }] })
  await flushMicrotasks()
  p.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'Workspace A', branch: 'main', terminals: [] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: 'TA', title: 'Claude A', state: 'working' }] })
  await flushMicrotasks()
  assert.equal(p.ids['workspace-name'].textContent, 'Workspace B')
  assert.deepEqual(p.agentTexts(), ['Claude B done'])

  // 4. agents.list row with terminalId: null still renders and drives mood
  p = mountPanelVm()
  p.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'A', branch: 'main', terminals: [] })
  p.hostCalls[1].resolve({ agents: [{ terminalId: null, title: 'Unnamed Worker', agent: 'codex', state: 'working' }] })
  await flushMicrotasks()
  assert.equal(p.mood(), 'Working')
  assert.deepEqual(p.agentTexts(), ['Unnamed Worker working'])

  // 5. whenHidden: "keep" pauses CSS, defers hidden startup/sync, and refreshes once visible
  p = mountPanelVm({ visibility: 'hidden' })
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
  p = mountPanelVm()
  p.ids['snow-toggle'].listeners.click()
  p.storageReads[0].resolve({ snowEnabled: true, snowIntensity: ['heavy'] })
  await flushMicrotasks()
  assert.equal(p.ids['snow-toggle'].textContent, 'Snow Off')
  assert.equal(p.storageWrites[0].val.snowEnabled, false)

  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  p.storageReads[1].resolve({ snowEnabled: true, snowIntensity: ['heavy'], backdropMode: 'day', hudCollapsed: true })
  await flushMicrotasks()
  assert.equal(p.intensityBtns[1].getAttribute('aria-pressed'), 'true', 'malformed array intensity must fall back to normal')
  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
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

test('panel worker mode: roster.snapshot, worker badge, task subline, remote chip, urgency sorting, and roster.updated push', async () => {
  const p = mountPanelVm({ plugin: true })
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

  const q = mountPanelVm({ plugin: true })
  q.push('roster.updated', snowSnapshot([SNOW_ITEMS[1]]))
  q.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.deepEqual(q.agentTexts(), ['Approver worker child-wt waiting'], 'stale roster.snapshot must not overwrite a newer push')

  const r = mountPanelVm({ plugin: true })
  r.emit('workspace.changed', { context: { workspaceId: 'other', displayName: 'Other', terminals: [] } })
  r.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.equal(r.ids['workspace-name'].textContent, 'Other', 'stale roster.snapshot must not overwrite workspace.changed')
  assert.equal(r.pluginRequests.length, 2)
})

test('panel scope toggle: All and Here filtering, per-scope count and mood, and rosterScope persistence', async () => {
  const p = mountPanelVm({ plugin: true })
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
  p.storageReads[1].resolve({ rosterScope: 'all' })
  await flushMicrotasks()
  assert.deepEqual(p.agentTexts(), ['Builder child-wt working'])
  assert.equal(p.mood(), 'Working')

  p.triggerStorageChange({ key: 'snow-miku-stage-prefs' })
  p.storageReads[2].resolve({ rosterScope: 'everywhere' })
  await flushMicrotasks()
  assert.equal(p.scopeBtns[0].getAttribute('aria-pressed'), 'true', 'invalid rosterScope must fall back to all')

  const q = mountPanelVm({ plugin: true })
  q.storageReads[0].resolve({ rosterScope: 'here' })
  await flushMicrotasks()
  q.pluginRequests[0].resolve(snowSnapshot())
  await flushMicrotasks()
  assert.equal(q.scopeBtns[1].getAttribute('aria-pressed'), 'true', 'stored rosterScope must be applied on startup')
  assert.equal(q.count(), '2/3')
  assert.deepEqual(q.agentTexts(), ['Job worker working Review icons', 'Plain working', 'Finished done'])

  const race = mountPanelVm({ plugin: true })
  race.ids['snow-toggle'].listeners.click()
  race.storageReads[0].resolve({ snowEnabled: true, rosterScope: 'here', backdropMode: 'day' })
  await flushMicrotasks()
  assert.equal(race.ids['snow-toggle'].textContent, 'Snow Off')
  assert.equal(race.scopeBtns[1].getAttribute('aria-pressed'), 'true', 'early click must preserve other stored prefs')
  assert.equal(race.storageWrites.at(-1).val.rosterScope, 'here')

  const staleTest = mountPanelVm({ plugin: true })
  staleTest.pluginRequests[0].resolve(snowSnapshot([{ id: 'here:S1', terminalId: null, sessionId: 'S1', title: 'SessionAgent', state: 'working', stateStartedAt: 5, isCurrentWorkspace: true }]))
  await flushMicrotasks()
  staleTest.emit('workspace.changed', { context: { workspaceId: 'here', displayName: 'Here', branch: 'main', terminals: [] } })
  staleTest.emit('agent.status.changed', { workspaceId: 'here', paneKey: 'pane-1', sessionId: 'S1', state: 'done', receivedAt: 9 })
  assert.deepEqual(staleTest.agentTexts(), ['SessionAgent done'], 'paneKey + sessionId event must update existing sessionId row without duplicating')
  assert.equal(staleTest.count(), '0/1')

  const staleSnap = mountPanelVm({ plugin: true })
  staleSnap.push('roster.updated', snowSnapshot([{ id: 'here:t1', terminalId: 't1', title: 'Worker', state: 'waiting', stateStartedAt: 1, isCurrentWorkspace: true }]))
  const reqPromise = staleSnap.pluginRequests[0]
  assert.ok(reqPromise)
  staleSnap.emit('workspace.changed', { context: { workspaceId: 'other', displayName: 'Other', branch: 'feat', terminals: [] } })
  staleSnap.push('roster.updated', { updatedAt: 2, currentWorkspace: { workspaceId: 'here', displayName: 'Here', branch: 'main' }, items: [], truncated: false })
  assert.equal(staleSnap.ids['workspace-name'].textContent, 'Other', 'stale roster.updated from previous workspace must be ignored')

  const degradedSnap = mountPanelVm({ plugin: true })
  degradedSnap.push('roster.updated', { updatedAt: 3, currentWorkspace: null, items: [], truncated: false, degraded: true })
  assert.deepEqual(degradedSnap.agentTexts(), ['Agent status unavailable.'])
  assert.equal(degradedSnap.ids['workspace-name'].textContent, 'Snow Miku')
})

test('panel fallback: absent bridge, failed or invalid roster.snapshot, cross-workspace events, and hidden startup', async () => {
  const legacy = mountPanelVm()
  assert.deepEqual(legacy.hostCalls.map((c) => c.method), ['workspace.readContext', 'agents.list'])
  assert.equal(legacy.pluginRequests.length, 0)

  const hidden = mountPanelVm({ visibility: 'hidden', plugin: true })
  assert.equal(hidden.pluginRequests.length + hidden.hostCalls.length, 0, 'hidden startup must defer plugin requests')
  hidden.setVisibility('visible')
  assert.deepEqual(hidden.pluginRequests.map((r) => r.method), ['roster.snapshot'])
  assert.equal(hidden.hostCalls.length, 0)

  const invalid = mountPanelVm({ plugin: true })
  invalid.pluginRequests[0].resolve({ items: 'nope' })
  await flushMicrotasks()
  assert.deepEqual(invalid.hostCalls.map((c) => c.method), ['workspace.readContext', 'agents.list'])

  const p = mountPanelVm({ plugin: true })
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

  const preCtx = mountPanelVm()
  preCtx.emit('agent.status.changed', { workspaceId: 'B', workspaceName: 'Bravo', terminalId: 'TB', title: 'EarlyRemote', state: 'working', receivedAt: 1 })
  preCtx.hostCalls[0].resolve({ workspaceId: 'A', displayName: 'Alpha', branch: 'main', terminals: [] })
  preCtx.hostCalls[1].resolve({ agents: [{ terminalId: 'TA', title: 'LocalA', state: 'done' }] })
  await flushMicrotasks()
  preCtx.scopeBtns[1].listeners.click()
  assert.deepEqual(preCtx.agentTexts(), ['LocalA done'], 'remote event arriving before readContext resolves must not leak into Here scope')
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

test('worker activate registers roster.snapshot and four events, and snapshot marks workers, tasks and remote rows', async () => {
  const worker = await import('../worker/index.ts')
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
  try {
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
    assert.deepEqual(snap.counts, { allTotal: 4, allActive: 3, hereTotal: 3, hereActive: 2 })
  } finally {
    worker.deactivate()
  }
})

test('worker snapshot reads the top 16 workspaces with at most 4 concurrent calls and keeps partial results', async () => {
  const worker = await import('../worker/index.ts')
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
  try {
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
  } finally {
    worker.deactivate()
  }
})

test('worker debounces event bursts into one roster.updated post and deactivate() cleans up', async () => {
  const worker = await import('../worker/index.ts')
  const m = mockWorkerApi({
    'workspace.readContext': workerContext,
    'workspace.list': { workspaces: [], truncated: false },
    'agents.list': { agents: [workerAgent('first')] }
  })
  worker.default(m.orca)
  try {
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
  } finally {
    worker.deactivate()
  }
})

test('README, docs, and plugin files follow formatting and attribution rules', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  assert.ok(readme.includes('orca plugin install conlabx1/snow-miku-orca'))
  assert.ok(readme.includes('## Artwork Notice'))
  assert.ok(readme.includes('ComfyUI'))
  assert.ok(readme.includes('--approve'))
  assert.ok(readme.includes('assets/screenshots/snow-miku-dark.png'))
  assert.ok(readme.includes('assets/screenshots/snow-miku-light.png'))

  const forbiddenVendorTerms = [
    new RegExp('Anthro' + 'pic', 'i'),
    new RegExp('Generated by Cla' + 'ude', 'i'),
    new RegExp('Co-Authored-By:\\s*Cla' + 'ude', 'i')
  ]

  const filesToCheck = [
    'README.md',
    'orca-plugin.json',
    'panel/index.html',
    'panel/panel.css',
    'panel/panel.js',
    'worker/index.ts',
    'worker/index.test.ts',
    'tests/validate-plugin.test.mjs',
    ...fs.readdirSync(path.join(ROOT, 'themes')).map((f) => path.join('themes', f)),
    ...fs.readdirSync(path.join(ROOT, 'terminal')).map((f) => path.join('terminal', f)),
    ...fs.readdirSync(path.join(ROOT, 'icons')).map((f) => path.join('icons', f))
  ]

  const boldRe = new RegExp('\\*\\*')
  const dashRe = new RegExp('[\\u2013\\u2014]')

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    if (
      rel === 'README.md' ||
      rel === 'orca-plugin.json' ||
      rel.startsWith('panel/') ||
      rel.startsWith('worker/') ||
      rel === 'tests/validate-plugin.test.mjs'
    ) {
      assert.doesNotMatch(content, boldRe, `Bold markdown forbidden in ${rel}`)
      assert.doesNotMatch(content, dashRe, `Em/en-dash forbidden in ${rel}`)
    }
    for (const pattern of forbiddenVendorTerms) {
      assert.doesNotMatch(content, pattern, `Unexpected vendor attribution in ${rel}`)
    }
  }
})
