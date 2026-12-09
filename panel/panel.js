import { mountStage } from '../shared/stage.js'
import { connectStoredPrefs } from '../shared/storage.js'
import { normalizeStageDoc } from '../editor/sync.js'

function decodePrefs(stored) {
  const source = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  const { scene, snowEnabled, snowIntensity, rosterScope, hudCollapsed, rosterHeight, hudOpacity, controlsCollapsed } =
    normalizeStageDoc({ ...source, scene: source.backdropMode })
  return {
    ...source, scene, snowEnabled, snowIntensity, rosterScope, hudCollapsed,
    rosterHeight: rosterHeight ?? null, hudOpacity: hudOpacity ?? null,
    controlsCollapsed: controlsCollapsed === true
  }
}

function encodePrefs({ scene, rosterHeight, hudOpacity, controlsCollapsed, ...rest }) {
  const stored = { ...rest, backdropMode: scene }
  if (typeof rosterHeight === 'number') stored.rosterHeight = rosterHeight
  if (typeof hudOpacity === 'number') stored.hudOpacity = hudOpacity
  if (controlsCollapsed === true) stored.controlsCollapsed = true
  return stored
}

export function mountPanel(window, document) {
  const stage = mountStage(window, document, {
    initial: decodePrefs(null),
    nightIds: ['backdrop-night'],
    dayId: 'backdrop-day',
    defaultHudOpacity: 85,
    maxHudBlur: 14,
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
