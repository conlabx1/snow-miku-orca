import { DEFAULT_STAGE_DOC, normalizeStageDoc, startStageSession } from './sync.js'
import { mountStage } from '../shared/stage.js'
import { connectStoredPrefs } from '../shared/storage.js'

/** @typedef {import('./sync.js').StageDoc} StageDoc */
/** @typedef {import('orca/host').Disposable} Disposable */
/** @typedef {HTMLInputElement | HTMLButtonElement} Control */

/** @param {Window} window @param {Document} document */
export async function mountEditor(window, document) {
  const orca = window.orca
  const note = /** @type {HTMLInputElement} */ (document.getElementById('stage-note'))
  const title = /** @type {HTMLElement} */ (document.getElementById('stage-title'))
  const titleInput = /** @type {HTMLInputElement} */ (document.getElementById('stage-title-input'))
  const resizeHandle = document.getElementById('roster-resize')
  const feedback = /** @type {HTMLElement} */ (document.getElementById('stage-feedback'))
  const controls = /** @type {Control[]} */ ([
    note, titleInput, document.getElementById('snow-toggle'), document.getElementById('hud-collapse'),
    document.getElementById('controls-toggle'), document.getElementById('hud-opacity'),
    ...document.querySelectorAll('[data-intensity]'), ...document.querySelectorAll('[data-backdrop]'),
    ...document.querySelectorAll('[data-scope]')
  ])
  /** @type {import('orca/frame').EditorSession<StageDoc> | undefined} */
  let session
  /** @type {import('../shared/storage.js').PrefsConnection<StageDoc> | undefined} */
  let storedPrefs
  let closed = false
  let currentTitle = DEFAULT_STAGE_DOC.title
  let editingTitle = false
  let isReadOnly = Boolean(orca?.document)
  /** @type {Disposable | undefined} */
  let replaced
  /** @type {Disposable | undefined} */
  let metadata
  /** @type {Array<() => void>} */
  const listeners = []

  const stage = mountStage(window, document, {
    initial: DEFAULT_STAGE_DOC,
    nightIds: ['backdrop-night-wide', 'backdrop-night-portrait'],
    dayId: 'backdrop-day-portrait',
    maxRosterRatio: 0.55,
    defaultHudOpacity: 90,
    maxHudBlur: 16,
    setPrefs: change
  })

  /** @param {string} message */
  function showError(message) {
    if (closed) return
    feedback.textContent = message
    feedback.hidden = false
  }

  /** @param {boolean} readOnly */
  function setReadOnly(readOnly) {
    isReadOnly = readOnly
    if (isReadOnly) {
      if (editingTitle) finishTitle(false)
      stage.cancelControlPreviews()
    }
    for (const control of controls) control.disabled = isReadOnly
    if (resizeHandle) {
      resizeHandle.classList.toggle('is-disabled', isReadOnly)
      if (isReadOnly) {
        resizeHandle.setAttribute('aria-disabled', 'true')
        resizeHandle.tabIndex = -1
        resizeHandle.removeAttribute?.('tabindex')
      } else {
        if (resizeHandle.removeAttribute) resizeHandle.removeAttribute('aria-disabled')
        else resizeHandle.setAttribute('aria-disabled', 'false')
        resizeHandle.tabIndex = 0
      }
    }
    title.classList.toggle('is-editable', !isReadOnly)
    title.tabIndex = isReadOnly ? -1 : 0
    if (isReadOnly) {
      title.removeAttribute?.('tabindex')
      title.removeAttribute?.('role')
    } else {
      title.setAttribute('role', 'button')
    }
  }

  /** @param {StageDoc} value */
  function replace(value) {
    if (closed) return
    currentTitle = value.title
    title.textContent = value.title
    document.title = value.title
    if (!editingTitle) titleInput.value = value.title
    if (note.value !== value.note) note.value = value.note
    stage.replace(value)
  }

  /** @param {Partial<StageDoc>} patch */
  function change(patch) {
    if (closed || isReadOnly) return
    if (session && !session.readOnly) {
      const next = normalizeStageDoc({ ...session.value, ...patch })
      session.change(next)
      replace(next)
    } else if (storedPrefs) {
      storedPrefs.change('title' in patch ? { ...patch, title: normalizeStageDoc(patch).title } : patch)
    }
  }

  function startTitle() {
    if (closed || isReadOnly || editingTitle) return
    editingTitle = true
    titleInput.value = currentTitle
    title.hidden = true
    titleInput.hidden = false
    titleInput.focus?.()
    titleInput.select?.()
  }

  /** @param {boolean} commit */
  function finishTitle(commit) {
    if (!editingTitle) return
    editingTitle = false
    if (commit) change({ title: titleInput.value })
    titleInput.value = currentTitle
    titleInput.hidden = true
    title.hidden = false
  }

  /**
   * @template {keyof WindowEventMap} K
   * @param {EventTarget} target
   * @param {K} type
   * @param {(event: WindowEventMap[K]) => void} handler
   */
  function listen(target, type, handler) {
    const listener = /** @type {EventListener} */ (handler)
    target.addEventListener(type, listener)
    listeners.push(() => target.removeEventListener?.(type, listener))
  }
  listen(title, 'click', startTitle)
  listen(title, 'keydown', event => {
    if (isReadOnly || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault?.()
    startTitle()
  })
  listen(titleInput, 'keydown', event => {
    if (!editingTitle || event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault?.()
    finishTitle(event.key === 'Enter')
    title.focus?.()
  })
  listen(titleInput, 'blur', () => finishTitle(true))
  listen(note, 'input', () => change({ note: note.value }))
  listen(window, 'pagehide', event => {
    if (event.persisted || closed) return
    closed = true
    for (const remove of listeners.splice(0)) remove()
    stage.dispose()
    storedPrefs?.dispose()
    replaced?.dispose()
    metadata?.dispose()
    if (session) void session.flush().catch(() => {}).finally(() => session?.dispose())
  })
  setReadOnly(isReadOnly)
  replace(DEFAULT_STAGE_DOC)
  if (!orca?.document) {
    storedPrefs = connectStoredPrefs(
      orca?.storage, 'snow-miku-main-stage-prefs', normalizeStageDoc, normalizeStageDoc,
      replace, () => showError('Stage preferences could not be synchronized.')
    )
    return
  }

  try {
    const opened = await startStageSession(orca.document)
    session = opened
    if (closed) {
      session.dispose()
      return
    }
    /** @param {StageDoc} value */
    const renderDocument = value => {
      if (closed) return
      replace(value)
      setReadOnly(opened.readOnly)
    }
    renderDocument(session.value)
    replaced = session.onReplace(renderDocument)
    metadata = orca.document.onDidChange?.(doc => { if (!closed) setReadOnly(doc.readOnly) })
  } catch {
    if (closed) return
    setReadOnly(true)
    showError('Could not open the stage document.')
  }
}

if (typeof window !== 'undefined') void mountEditor(window, document)
