import { DEFAULT_STAGE_DOC, normalizeStageDoc, startStageSession } from './sync.js'
import { mountStage } from '../shared/stage.js'
import { connectStoredPrefs } from '../shared/storage.js'

export async function mountEditor(window, document) {
  const orca = window.orca
  const note = document.getElementById('stage-note')
  const title = document.getElementById('stage-title')
  const feedback = document.getElementById('stage-feedback')
  const controls = [
    note, document.getElementById('snow-toggle'), document.getElementById('hud-collapse'),
    ...document.querySelectorAll('[data-intensity]'), ...document.querySelectorAll('[data-backdrop]'),
    ...document.querySelectorAll('[data-scope]')
  ]
  let session
  let storedPrefs
  let closed = false

  const stage = mountStage(window, document, {
    initial: DEFAULT_STAGE_DOC,
    nightIds: ['backdrop-night-wide', 'backdrop-night-portrait'],
    dayId: 'backdrop-day-portrait',
    setPrefs: change
  })

  function showError(message) {
    feedback.textContent = message
    feedback.hidden = false
  }

  function setReadOnly(readOnly) {
    for (const control of controls) control.disabled = readOnly
  }

  function replace(value) {
    title.textContent = value.title
    document.title = value.title
    if (note.value !== value.note) note.value = value.note
    stage.replace(value)
  }

  function change(patch) {
    if (closed) return
    if (session && !session.readOnly) {
      const next = normalizeStageDoc({ ...session.value, ...patch })
      session.change(next)
      replace(next)
    } else if (storedPrefs) {
      storedPrefs.change(patch)
    }
  }

  note.addEventListener('input', () => change({ note: note.value }))
  replace(DEFAULT_STAGE_DOC)
  if (!orca?.document) {
    storedPrefs = connectStoredPrefs(
      orca?.storage, 'snow-miku-main-stage-prefs', normalizeStageDoc, normalizeStageDoc,
      replace, () => showError('Stage preferences could not be synchronized.')
    )
    window.addEventListener('pagehide', event => { if (!event.persisted) storedPrefs.dispose() })
    return
  }

  setReadOnly(true)
  let replaced
  let metadata
  window.addEventListener('pagehide', event => {
    if (event.persisted) return
    closed = true
    replaced?.dispose()
    metadata?.dispose()
    if (session) void session.flush().catch(() => {}).finally(() => session.dispose())
  })

  try {
    session = await startStageSession(orca.document)
    if (closed) {
      session.dispose()
      return
    }
    const renderDocument = value => {
      replace(value)
      setReadOnly(session.readOnly)
    }
    renderDocument(session.value)
    replaced = session.onReplace(renderDocument)
    metadata = orca.document.onDidChange?.(doc => setReadOnly(doc.readOnly))
  } catch {
    setReadOnly(true)
    showError('Could not open the stage document.')
  }
}

if (typeof window !== 'undefined') void mountEditor(window, document)
