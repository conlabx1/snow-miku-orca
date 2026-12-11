/**
 * @typedef {object} StagePrefs
 * @property {'night' | 'day' | 'auto'} scene
 * @property {'light' | 'normal' | 'heavy'} snowIntensity
 * @property {'all' | 'here' | 'workers'} rosterScope
 * @property {boolean} snowEnabled
 * @property {boolean} hudCollapsed
 * @property {boolean} [controlsCollapsed]
 * @property {number | null} [rosterHeight]
 * @property {number | null} [hudOpacity]
 */
/** @typedef {Record<string, import('orca/host').JsonValue>} JsonObject */
/** @typedef {StagePrefs & {schemaVersion: 1, title: string, note: string} & JsonObject} StageDoc */

/** @type {Readonly<StageDoc>} */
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

/** @param {string} value @param {number} maxLength */
function limitText(value, maxLength) {
  // HTML inputs measure UTF-16 units. Keep a clipped character intact at the boundary.
  if (value.length <= maxLength) return value
  const last = value.charCodeAt(maxLength - 1)
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength)
}

/** @param {unknown} value */
export function normalizeRosterHeight(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(48, Math.min(600, Math.round(value)))
}

/** @param {unknown} value */
export function normalizeHudOpacity(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

/**
 * @template {string} T
 * @param {readonly T[]} choices
 * @param {unknown} value
 * @param {T} fallback
 */
function choice(choices, value, fallback) {
  return choices.find(option => option === value) ?? fallback
}

/** @param {unknown} [doc] @returns {StageDoc} */
export function normalizeStageDoc(doc) {
  const source = doc && typeof doc === 'object' && !Array.isArray(doc) ? /** @type {JsonObject} */ (doc) : {}
  const defaults = DEFAULT_STAGE_DOC
  const title = typeof source.title === 'string' ? limitText(source.title.trim(), 80).trimEnd() : ''
  /** @type {StageDoc} */
  const normalized = {
    ...defaults,
    ...source,
    schemaVersion: 1,
    title: title || defaults.title,
    scene: choice(['auto', 'night', 'day'], source.scene, defaults.scene),
    snowEnabled: typeof source.snowEnabled === 'boolean' ? source.snowEnabled : defaults.snowEnabled,
    snowIntensity: choice(['normal', 'light', 'heavy'], source.snowIntensity, defaults.snowIntensity),
    rosterScope: choice(['all', 'here', 'workers'], source.rosterScope, defaults.rosterScope),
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

/** @param {import('orca/frame').EditorContent} content */
export function decodeStageDoc(content) {
  if (content?.kind !== 'text' || typeof content.text !== 'string') return normalizeStageDoc()
  try {
    return normalizeStageDoc(JSON.parse(content.text))
  } catch {
    return normalizeStageDoc()
  }
}

/** @param {unknown} doc @returns {{kind: 'text', text: string}} */
export function encodeStageDoc(doc) {
  return { kind: 'text', text: JSON.stringify(normalizeStageDoc(doc), null, 2) + '\n' }
}

/** @param {unknown} left @param {unknown} right @returns {boolean} */
function sameJson(left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameJson(Reflect.get(left, key), Reflect.get(right, key)))
}

/** @param {unknown} base @param {unknown} outside @param {unknown} mine @returns {StageDoc} */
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
  return /** @type {StageDoc} */ (Object.fromEntries(entries))
}

/** @param {import('orca/frame').EditorDocumentApi | undefined} documentApi */
export function startStageSession(documentApi) {
  if (!documentApi) throw new TypeError('Stage editor document unavailable')
  return documentApi.session({ decode: decodeStageDoc, encode: encodeStageDoc, merge: mergeStageDoc })
}
