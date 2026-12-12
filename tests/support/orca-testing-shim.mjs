import manifest from '../../orca-plugin.json' with { type: 'json' }

export { test, describe, beforeEach, afterEach } from 'node:test'
export { default as assert } from 'node:assert/strict'

/** @import {MockHost, MockHostOptions, MockHostRefusal, MountWorkerOptions, TestWorker, MockEditorFile, MockEditorHost, MockEditorHostOptions, MockEditorEdit} from 'orca/testing' */
/** @import {OrcaWorkerApi, PluginEvents, PanelRequestContext} from 'orca/worker' */
/** @import {EditorContent, EditorDocument, EditorDocumentApi, EditorSessionOptions, EditorSession, OrcaFrameApi} from 'orca/frame' */
/** @import {HostMethodName, HostParams, HostCallOptions, JsonValue} from 'orca/host' */
/** @typedef {Pick<OrcaWorkerApi, 'host' | 'grantedCapabilities' | 'settings' | 'storage' | 'secrets'>} HostServices */
/** @typedef {string | ArrayBuffer | Uint8Array} EditorInput */

/** @param {string} code @param {string} [message] @param {number} [retryAfterMs] */
export function hostError(code, message = code, retryAfterMs) {
  const retryable = ['rate_limited', 'timeout', 'unavailable'].includes(code)
  return Object.assign(new Error(message), { code, retryable }, retryAfterMs === undefined ? {} : { retryAfterMs })
}

/** @template T */
function listeners() {
  /** @type {Set<(value: T) => unknown>} */
  const handlers = new Set()
  return {
    /** @param {(value: T) => unknown} handler */
    on(handler) {
      handlers.add(handler)
      return { dispose: () => handlers.delete(handler) }
    },
    /** @param {T} value */
    async emit(value) { await Promise.all([...handlers].map(handler => handler(value))) },
    clear() { handlers.clear() }
  }
}

/** @type {WeakMap<MockHost, HostServices & {replayWorkspace(handler: (event: PluginEvents['workspace.changed']) => unknown): Promise<unknown> | undefined}>} */
const hostInternals = new WeakMap()

/** @param {MockHostOptions} options */
export function mockHost(options = {}) {
  const defaults = Object.fromEntries(manifest.contributes.settings.map(setting => [setting.key, setting.default]))
  const storage = new Map(Object.entries(options.storage ?? {}))
  const settings = new Map(Object.entries({ ...defaults, ...options.settings }))
  const secrets = new Map(Object.entries(options.secrets ?? {}))
  const capabilities = [...(options.capabilities ?? manifest.capabilities.map(entry => entry.kind))]
  const results = new Map(Object.entries(options.results ?? {}))
  const storageChanges = listeners()
  const settingChanges = listeners()
  /** @type {{method: string, params: unknown}[]} */
  const calls = []
  /** @type {MockHostRefusal[]} */
  const refusals = []

  /** @template T @param {Map<string, T>} store @param {{key: string, value?: T}} params @param {ReturnType<typeof listeners<{key: string}>>} [changes] */
  async function write(store, params, changes) {
    if (Object.hasOwn(params, 'value')) store.set(params.key, structuredClone(/** @type {T} */ (params.value)))
    else store.delete(params.key)
    await changes?.emit({ key: params.key })
    return { ok: true }
  }

  /** @satisfies {{[K in HostMethodName]?: [string | null, (params: HostParams<K>) => unknown]}} */
  const defaultsByMethod = {
    'workspace.readContext': ['workspace:read', () => null],
    'workspace.list': ['workspace:read', () => ({ workspaces: [], truncated: false })],
    'workspace.open': ['workspace:write', () => ({ opened: true })],
    'agents.list': ['agent:read', () => ({ agents: [] })],
    'terminal.focus': ['workspace:write', () => ({ focused: true })],
    'commands.run': ['workspace:write', () => ({ ran: true })],
    'notifications.show': ['notifications:show', () => ({ delivered: true })],
    'statusBar.update': [null, () => ({ ok: true })],
    'storage.get': ['storage:own', ({ key }) => ({ value: storage.get(key) ?? null })],
    'storage.keys': ['storage:own', () => ({ keys: [...storage.keys()] })],
    'storage.set': ['storage:own', params => write(storage, params, storageChanges)],
    'storage.delete': ['storage:own', params => write(storage, params, storageChanges)],
    'settings.get': ['settings:own', () => ({ settings: Object.fromEntries(settings) })],
    'settings.set': ['settings:own', params => write(settings, params, settingChanges)],
    'secrets.get': ['secrets:own', ({ key }) => ({ value: secrets.get(key) ?? null })],
    'secrets.set': ['secrets:own', params => write(secrets, params)],
    'secrets.delete': ['secrets:own', params => write(secrets, params)]
  }
  const methods = new Map(Object.entries(defaultsByMethod))

  /** @param {string} method @param {string} code @returns {never} */
  function refuse(method, code) {
    const message = method + ': ' + code
    refusals.push({ method, code, message })
    throw hostError(code, message)
  }
  /** @param {string} method @param {object} params */
  function answer(method, params) {
    const result = results.has(method) ? results.get(method) : methods.get(method)?.[1]
    return typeof result === 'function' ? result(params) : result
  }
  /** @param {string} method @param {object} params @param {HostCallOptions} options */
  async function call(method, params = {}, { signal } = {}) {
    if (signal?.aborted) throw hostError('cancelled')
    calls.push({ method, params: structuredClone(params) })
    const entry = methods.get(method)
    if (!entry) refuse(method, 'unknown_method')
    const capability = entry[0]
    if (capability && !capabilities.includes(capability)) refuse(method, 'capability_denied')
    return structuredClone(await answer(method, params))
  }

  /** @type {MockHost} */
  const host = {
    calls, refusals,
    callsOf: name => calls.filter(entry => entry.method === name).map(entry => entry.params),
    respond: (method, result) => results.set(method, result),
    data: () => structuredClone({
      storage: Object.fromEntries(storage), settings: Object.fromEntries(settings), secrets: Object.fromEntries(secrets)
    })
  }
  hostInternals.set(host, {
    host: { has: method => methods.has(method), call },
    grantedCapabilities: capabilities,
    replayWorkspace(handler) {
      if (results.has('workspace.readContext')) {
        return Promise.resolve(answer('workspace.readContext', {})).then(context => handler({ context }))
      }
    },
    settings: {
      /** @param {string} [key] */
      async get(key) {
        const { settings } = await call('settings.get')
        return key === undefined ? settings : settings[key]
      },
      async set(key, value) { await call('settings.set', { key, value }) },
      onDidChange: settingChanges.on
    },
    storage: {
      async get(key) { return (await call('storage.get', { key })).value },
      async keys() { return (await call('storage.keys')).keys },
      async set(key, value) { await call('storage.set', { key, value }) },
      async delete(key) { await call('storage.delete', { key }) },
      onDidChange: storageChanges.on
    },
    secrets: {
      async get(key) { return (await call('secrets.get', { key })).value },
      async set(key, value) { await call('secrets.set', { key, value }) },
      async delete(key) { await call('secrets.delete', { key }) }
    }
  })
  return host
}

/** @param {{default?: (api: Omit<OrcaWorkerApi, 'hooks'>) => unknown, deactivate?: () => unknown}} module
 * @param {MountWorkerOptions} options @returns {Promise<Omit<TestWorker, 'hooks'>>} */
export async function mountWorker(module, options = {}) {
  const host = options.host ?? mockHost()
  const internals = hostInternals.get(host)
  if (!internals) throw new TypeError('Expected a mock host')
  const { replayWorkspace, ...services } = internals
  const commands = new Map()
  const handlers = new Map()
  const events = new Map()
  const allowedEvents = options.events ?? manifest.contributes.events.map(entry => entry.on)
  const allowedCommands = options.commands ?? manifest.contributes.commands.map(entry => entry.id)
  const controller = new AbortController()
  /** @type {TestWorker['posts'][number][]} */
  const posts = []
  /** @type {string[]} */
  const logs = []
  /** @type {(Promise<unknown> | undefined)[]} */
  const replays = []

  /** @template T @param {Map<string, T>} map @param {string} name @param {T} handler */
  function register(map, name, handler) {
    map.set(name, handler)
    return { dispose() { if (map.get(name) === handler) map.delete(name) } }
  }

  /** @type {Omit<OrcaWorkerApi, 'hooks'>} */
  const api = {
    ...services,
    api: { major: 1, minor: 10 },
    log: message => logs.push(message),
    commands: {
      register(name, handler) {
        if (!allowedCommands.includes(name)) throw hostError('not_permitted', 'undeclared command: ' + name)
        return register(commands, name, handler)
      }
    },
    events: {
      on(name, handler) {
        if (!allowedEvents.includes(name)) throw hostError('not_permitted', 'undeclared event: ' + name)
        if (!events.has(name)) events.set(name, listeners())
        const subscription = events.get(name).on(handler)
        if (name === 'workspace.changed') replays.push(replayWorkspace(/** @type {(event: PluginEvents['workspace.changed']) => unknown} */ (handler)))
        return subscription
      }
    },
    panels: {
      /** @param {string} name @param {(input: JsonValue | undefined, context: PanelRequestContext) => unknown} handler */
      handle: (name, handler) => register(handlers, name, handler),
      /** @param {string} event @param {JsonValue} [payload] @param {{panel?: string}} [options] */
      post(event, payload, options) { posts.push(structuredClone({ event, payload, ...options })) }
    }
  }
  await module.default?.(api)
  await Promise.all(replays)
  return {
    host, logs, posts, refusals: host.refusals,
    async emit(event, payload) { await events.get(event)?.emit(payload) },
    async command(name, args) {
      const handler = commands.get(name)
      if (!handler) throw hostError('unknown_method', 'no command handler: ' + name)
      return handler(args, { signal: controller.signal })
    },
    /** @param {string} name @param {JsonValue} [input] @param {{panel?: string}} caller */
    async request(name, input, caller = {}) {
      const handler = handlers.get(name)
      if (!handler) throw hostError('unknown_method', 'no panel handler: ' + name)
      const contributionId = caller.panel ?? manifest.contributes.panels[0].id
      const panel = { id: contributionId, contributionId, surface: 'panel' }
      return handler(input, { panel, signal: controller.signal })
    },
    async deactivate() {
      if (controller.signal.aborted) return
      controller.abort()
      try { await module.deactivate?.() } finally {
        commands.clear()
        handlers.clear()
        events.clear()
      }
    }
  }
}

/** @param {EditorInput} value @returns {EditorContent} */
function editorContent(value) {
  if (typeof value === 'string') return { kind: 'text', text: value }
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
  return { kind: 'bytes', bytes: bytes.slice().buffer }
}

/** @template T @param {EditorDocumentApi} document @param {EditorDocument} initial
 * @param {EditorSessionOptions<T>} options @param {ReturnType<typeof listeners<undefined>>} flushes @returns {EditorSession<T>} */
function editorSession(document, initial, options, flushes) {
  /** @type {(content: EditorContent) => T} */
  const decode = options.decode ?? (content => /** @type {T} */ (content.kind === 'text' ? content.text : undefined))
  /** @type {(value: T) => EditorContent} */
  const encode = options.encode ?? (value => ({ kind: 'text', text: /** @type {string} */ (value) }))
  /** @type {ReturnType<typeof listeners<T>>} */
  const replacements = listeners()
  let base = decode(initial.content)
  let value = base
  let version = initial.version
  let generation = 0
  let dirty = false
  let disposed = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** @type {Promise<void> | undefined} */
  let sending

  const updates = document.onDidChange(next => {
    if (next.version === version) return
    version = next.version
    const outside = decode(next.content)
    dirty = dirty && Boolean(options.merge) && !next.readOnly
    value = dirty && options.merge ? options.merge(base, outside, value) : outside
    base = outside
    void replacements.emit(value)
  })

  async function writePending() {
    while (dirty && !disposed) {
      const mine = value
      const submitted = generation
      const baseVersion = version
      try {
        await document.applyEdit({ baseVersion, content: encode(mine) })
      } catch (error) {
        if (/** @type {{code?: string} | null} */ (error)?.code === 'conflict' && version !== baseVersion) continue
        throw error
      }
      if (version === baseVersion) {
        base = mine
        dirty = generation !== submitted
      }
    }
  }

  function flush() {
    clearTimeout(timer)
    sending ??= writePending().finally(() => { sending = undefined })
    return sending
  }
  const flushListener = flushes.on(flush)
  return {
    get value() { return value },
    get readOnly() { return initial.readOnly },
    change(next) {
      if (disposed || initial.readOnly) return
      value = next
      generation++
      dirty = true
      clearTimeout(timer)
      timer = setTimeout(() => { void flush().catch(() => {}) }, options.debounceMs ?? 250)
    },
    flush,
    onReplace: replacements.on,
    dispose() {
      disposed = true
      clearTimeout(timer)
      updates.dispose()
      flushListener.dispose()
      replacements.clear()
    }
  }
}

/** @type {Pick<MockEditorHost, 'dispose'> | undefined} */
let activeEditor
/** @param {MockEditorFile} file @param {MockEditorHostOptions} options */
export function mockEditorHost(file, options = {}) {
  activeEditor?.dispose()
  let content = editorContent('text' in file ? file.text : file.bytes)
  let version = 1
  /** @type {{outside?: EditorInput} | null} */
  let nextConflict = null
  /** @type {MockEditorEdit[]} */
  const edits = []
  /** @type {ReturnType<typeof listeners<EditorDocument>>} */
  const updates = listeners()
  /** @type {ReturnType<typeof listeners<import('orca/frame').FrameTheme>>} */
  const themes = listeners()
  /** @type {ReturnType<typeof listeners<undefined>>} */
  const flushes = listeners()
  /** @type {Set<{dispose(): void}>} */
  const sessions = new Set()
  const snapshot = () => ({
    content: structuredClone(content), version, readOnly: options.readOnly ?? false, fileType: options.fileType
  })
  /** @param {EditorInput} [next] */
  function replace(next) {
    if (next !== undefined) content = editorContent(next)
    version++
    void updates.emit(snapshot())
  }
  /** @type {EditorDocumentApi} */
  const document = {
    async get() { return snapshot() },
    onDidChange(handler) {
      handler(snapshot())
      return updates.on(handler)
    },
    async applyEdit(edit) {
      /** @type {MockEditorEdit} */
      const record = structuredClone(edit)
      edits.push(record)
      if (nextConflict) {
        const { outside } = nextConflict
        nextConflict = null
        replace(outside)
      }
      if (options.readOnly || edit.baseVersion !== version) {
        record.refused = options.readOnly ? 'not_permitted' : 'conflict'
        throw hostError(record.refused)
      }
      content = structuredClone(edit.content)
      return null
    },
    async session(settings = {}) {
      const session = editorSession(document, snapshot(), settings, flushes)
      sessions.add(session)
      return session
    }
  }
  /** @satisfies {Partial<OrcaFrameApi>} */
  const orca = {
    api: { major: 1, minor: 10 }, locale: options.locale ?? 'en-US', document,
    on(event, handler) {
      if (event === 'theme') return themes.on(/** @type {(value: import('orca/frame').FrameTheme) => unknown} */ (handler))
      if (event === 'editor.flush') return flushes.on(/** @type {() => unknown} */ (handler))
      if (event === 'editor.document') return document.onDidChange(/** @type {(value: EditorDocument) => unknown} */ (handler))
      throw hostError('unknown_method', 'no editor event: ' + event)
    }
  }
  /** @type {{orca?: Partial<OrcaFrameApi>}} */
  const scope = globalThis
  /** @satisfies {Omit<MockEditorHost, 'orca'> & {orca: typeof orca}} */
  const host = {
    orca, edits, replace,
    get text() { return content.kind === 'text' ? content.text : undefined },
    get bytes() { return content.kind === 'bytes' ? new Uint8Array(content.bytes.slice(0)) : undefined },
    get version() { return version },
    conflictNext(outside) { nextConflict = { outside } },
    flush: () => flushes.emit(undefined),
    setTheme(colorScheme) { void themes.emit({ colorScheme }) },
    dispose() {
      for (const session of sessions) session.dispose()
      sessions.clear()
      updates.clear()
      flushes.clear()
      themes.clear()
      if (scope.orca === orca) delete scope.orca
      if (activeEditor === host) activeEditor = undefined
    }
  }
  scope.orca = orca
  activeEditor = host
  return host
}
