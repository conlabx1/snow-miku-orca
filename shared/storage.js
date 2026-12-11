/**
 * @template {object} T
 * @typedef {{change(patch: Partial<T>): void, dispose(): void}} PrefsConnection
 */

/**
 * Read and merge existing settings before writing a change made during startup.
 * @template {object} T
 * @param {Partial<import('orca/host').StorageApi> | undefined} storage
 * @param {string} key
 * @param {(stored: unknown) => T} decode
 * @param {(value: T) => import('orca/host').JsonValue} encode
 * @param {(value: T) => void} replace
 * @param {() => void} [onError]
 * @param {() => void} [onReady]
 * @returns {PrefsConnection<T>}
 */
export function connectStoredPrefs(storage, key, decode, encode, replace, onError = () => {}, onReady = () => {}) {
  let value = decode(null)
  let loading = Boolean(storage?.get)
  /** @type {Partial<T>} */
  let earlyChanges = {}
  let retryRead = false
  let disposed = false
  let ready = false
  let readVersion = 0
  let writing = false
  let pendingWrite = false
  let refreshAfterWrite = false

  function markReady() {
    if (!ready && !disposed) {
      ready = true
      onReady()
    }
  }

  async function save() {
    pendingWrite = true
    if (writing || !storage?.set) return
    writing = true
    try {
      while (pendingWrite) {
        pendingWrite = false
        await storage.set(key, encode(value))
      }
    } catch {
      if (!disposed) onError()
    } finally {
      writing = false
      if (pendingWrite) void save()
      else if (refreshAfterWrite && !disposed) {
        refreshAfterWrite = false
        void read()
      }
    }
  }

  async function read() {
    if (!storage?.get) return
    retryRead = false
    const version = ++readVersion
    let stored
    try {
      stored = await storage.get(key)
    } catch {
      if (version !== readVersion) return
      retryRead = loading
      if (!disposed) onError()
      markReady()
      return
    }
    if (version !== readVersion) return
    const needsWrite = loading && Object.keys(earlyChanges).length > 0
    if (loading || stored !== undefined) {
      value = { ...decode(stored), ...earlyChanges }
      if (!disposed) replace(value)
    }
    loading = false
    earlyChanges = {}
    if (needsWrite) void save()
    markReady()
  }

  if (loading) void read()
  else markReady()
  const listener = storage?.onDidChange?.(event => {
    if (disposed) return
    const changedKey = typeof event === 'string' ? event : event?.key
    if ((changedKey !== undefined && changedKey !== key) || !storage?.get) return
    if (writing) refreshAfterWrite = true
    else void read()
  })

  return {
    change(patch) {
      if (disposed) return
      value = { ...value, ...patch }
      replace(value)
      if (loading) {
        Object.assign(earlyChanges, patch)
        if (retryRead) void read()
      } else {
        readVersion += 1
        void save()
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      listener?.dispose?.()
    }
  }
}
