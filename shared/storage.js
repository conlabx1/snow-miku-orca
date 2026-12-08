// Read and merge existing settings before writing a change made during startup.
export function connectStoredPrefs(storage, key, decode, encode, replace, onError = () => {}) {
  let value = decode(null)
  let loading = Boolean(storage?.get)
  let earlyChanges = {}
  let retryRead = false
  let disposed = false
  let readVersion = 0
  let writing = false
  let pendingWrite = false
  let refreshAfterWrite = false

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
      onError()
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
    retryRead = false
    const version = ++readVersion
    let stored
    try {
      stored = await storage.get(key)
    } catch {
      if (version !== readVersion) return
      retryRead = loading
      onError()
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
  }

  if (loading) void read()
  const listener = storage?.onDidChange?.(event => {
    const changedKey = typeof event === 'string' ? event : event?.key
    if ((changedKey !== undefined && changedKey !== key) || !storage?.get) return
    if (writing) refreshAfterWrite = true
    else void read()
  })

  return {
    change(patch) {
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
      disposed = true
      listener?.dispose()
    }
  }
}
