import { mountStage } from '../shared/stage.js'
import { connectStoredPrefs } from '../shared/storage.js'
import { normalizeStageDoc } from '../editor/sync.js'

function decodePrefs(stored) {
  const { scene, snowEnabled, snowIntensity, rosterScope, hudCollapsed, rosterHeight } =
    normalizeStageDoc({ ...stored, scene: stored?.backdropMode })
  return { scene, snowEnabled, snowIntensity, rosterScope, hudCollapsed, rosterHeight: rosterHeight ?? null }
}

function encodePrefs({ scene, rosterHeight, ...rest }) {
  const stored = { ...rest, backdropMode: scene }
  if (typeof rosterHeight === 'number') stored.rosterHeight = rosterHeight
  return stored
}

export function mountPanel(window, document) {
  const stage = mountStage(window, document, {
    initial: decodePrefs(null),
    nightIds: ['backdrop-night'],
    dayId: 'backdrop-day',
    deferAnimation: Boolean(window.orca?.storage?.get),
    setPrefs: patch => {
      stage.enableAnimation()
      prefs.change(patch)
    }
  })
  const prefs = connectStoredPrefs(
    window.orca?.storage, 'snow-miku-stage-prefs', decodePrefs, encodePrefs,
    stage.replace, undefined, () => stage.enableAnimation()
  )
  function onPageHide(event) {
    if (event.persisted) return
    window.removeEventListener?.('pagehide', onPageHide)
    prefs.dispose()
    stage.dispose()
  }
  window.addEventListener('pagehide', onPageHide)
}

if (typeof window !== 'undefined') mountPanel(window, document)
