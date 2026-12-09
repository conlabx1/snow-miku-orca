export const DEFAULT_STAGE_DOC = Object.freeze({
  schemaVersion: 1,
  title: 'Snow Miku Stage',
  scene: 'auto',
  snowEnabled: true,
  snowIntensity: 'normal',
  rosterScope: 'all',
  hudCollapsed: false,
  note: ''
})

function limitText(value, maxLength) {
  // HTML inputs measure UTF-16 units. Keep a clipped character intact at the boundary.
  if (value.length <= maxLength) return value
  const last = value.charCodeAt(maxLength - 1)
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength)
}

export function normalizeRosterHeight(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(48, Math.min(600, Math.round(value)))
}

export function normalizeHudOpacity(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function normalizeStageDoc(doc) {
  const source = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {}
  const defaults = DEFAULT_STAGE_DOC
  const title = typeof source.title === 'string' ? limitText(source.title.trim(), 80).trimEnd() : ''
  const normalized = {
    ...defaults,
    ...source,
    schemaVersion: 1,
    title: title || defaults.title,
    scene: ['auto', 'night', 'day'].includes(source.scene) ? source.scene : defaults.scene,
    snowEnabled: typeof source.snowEnabled === 'boolean' ? source.snowEnabled : defaults.snowEnabled,
    snowIntensity: ['light', 'normal', 'heavy'].includes(source.snowIntensity) ? source.snowIntensity : defaults.snowIntensity,
    rosterScope: ['all', 'here', 'workers'].includes(source.rosterScope) ? source.rosterScope : defaults.rosterScope,
    hudCollapsed: typeof source.hudCollapsed === 'boolean' ? source.hudCollapsed : defaults.hudCollapsed,
    note: typeof source.note === 'string' ? limitText(source.note, 240) : defaults.note
  }
  const height = normalizeRosterHeight(source.rosterHeight)
  if (height === undefined) delete normalized.rosterHeight
  else normalized.rosterHeight = height
  const opacity = normalizeHudOpacity(source.hudOpacity)
  if (opacity === undefined) delete normalized.hudOpacity
  else normalized.hudOpacity = opacity
  if (source.controlsCollapsed === true) normalized.controlsCollapsed = true
  else delete normalized.controlsCollapsed
  return normalized
}

export function decodeStageDoc(content) {
  if (content?.kind !== 'text' || typeof content.text !== 'string') return normalizeStageDoc()
  try {
    return normalizeStageDoc(JSON.parse(content.text))
  } catch {
    return normalizeStageDoc()
  }
}

export function encodeStageDoc(doc) {
  return { kind: 'text', text: JSON.stringify(normalizeStageDoc(doc), null, 2) + '\n' }
}

function sameJson(left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
}

export function mergeStageDoc(base, outside, mine) {
  const previous = normalizeStageDoc(base)
  const remote = normalizeStageDoc(outside)
  const local = normalizeStageDoc(mine)
  const keys = new Set([...Object.keys(remote), ...Object.keys(local)])
  const entries = []
  for (const key of keys) {
    const unchanged = Object.hasOwn(previous, key) === Object.hasOwn(local, key) &&
      sameJson(previous[key], local[key])
    const chosen = unchanged ? remote : local
    if (Object.hasOwn(chosen, key)) entries.push([key, chosen[key]])
  }
  return Object.fromEntries(entries)
}

export function startStageSession(documentApi) {
  return documentApi.session({ decode: decodeStageDoc, encode: encodeStageDoc, merge: mergeStageDoc })
}
