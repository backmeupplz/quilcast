// Farcaster Snaps (public/developers/snaps.html): a cast's link that answers `Accept: application/vnd.farcaster.snap+json`
// with a card of JSON (docs.farcaster.xyz/snap). The server reads it (unfurl.mjs) and relays the person's signed taps
// (/api/snap), and both answers pass through snapOf() first: the app only ever draws a tree that's known, bounded and
// free of anything that could run or load from elsewhere (pictures go through /api/img like any other).
import { fail, safeGet } from './net.mjs'
import { jfs as readJfs } from './notify.mjs'
import { holdsKey } from './remind.mjs'

export const SNAP = 'application/vnd.farcaster.snap+json'
export const isSnap = (type) => type.split(';')[0].trim().toLowerCase() === SNAP

const PALETTE = ['gray', 'blue', 'red', 'amber', 'green', 'teal', 'purple', 'pink']
const COLORS = ['accent', ...PALETTE]
const ICONS = ['arrow-right', 'arrow-left', 'external-link', 'chevron-right', 'check', 'x', 'alert-triangle', 'info', 'clock', 'heart', 'message-circle', 'repeat', 'share', 'user', 'users', 'star', 'trophy', 'zap', 'flame', 'gift', 'image', 'play', 'pause', 'wallet', 'coins', 'plus', 'minus', 'refresh-cw', 'bookmark', 'thumbs-up', 'thumbs-down', 'trending-up', 'trending-down']
const GAPS = ['none', 'sm', 'md', 'lg']
// the spec's limits (docs.farcaster.xyz/snap/constraints): a tree past them is cut off there rather than refused
const MAX_ELEMENTS = 64, ROOT_CHILDREN = 7, CHILDREN = 6, DEPTH = 5
// a cleaned snap bigger than this isn't drawn; what's fetched for one is held to SNAP_MAX
const MAX_BYTES = 64e3
export const SNAP_MAX = 256e3

const own = (o, k) => o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined
const str = (v, max) => (typeof v === 'string' && v.length ? [...v].slice(0, max).join('') : undefined)
const one = (v, list, d) => (list.includes(v) ? v : d)
const bool = (v) => (typeof v === 'boolean' ? v : undefined)
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined)
const hex = (v) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim() : undefined)
/** https only (the spec's http://localhost is for its emulator; our server can't reach it anyway) */
export const snapUrl = (v) => {
  if (typeof v !== 'string' || v.length > 2048) return
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : undefined
  } catch {}
}
// a literal, a value from the card's state ({ $state: '/inputs/name' }) or a template over it, resolved when tapped
const dyn = (v, max = 2048) => {
  if (typeof v === 'string') return str(v, max)
  const s = str(own(v, '$state'), 200)
  if (s) return { $state: s }
  const t = str(own(v, '$template'), 2048)
  if (t) return { $template: t }
}
const dynNum = (v) => num(v) ?? dyn(v)
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
const named = (v) => str(v, 64)

/** What a button (or a tappable cell) does: an action the app supports, with its params checked; undefined otherwise. */
function actionOf(on) {
  const press = own(on, 'press')
  const action = own(press, 'action')
  const p = own(press, 'params') || {}
  const target = () => dyn(own(p, 'target'))
  const params = {
    // the only one signed and sent: a literal https address, so what the prompt names is where it goes
    submit: () => snapUrl(own(p, 'target')) && { target: snapUrl(own(p, 'target')) },
    open_url: () => target() && { target: target() },
    open_snap: () => target() && { target: target() },
    open_mini_app: () => target() && { target: target() },
    view_cast: () => dyn(own(p, 'hash'), 66) && { hash: dyn(own(p, 'hash'), 66) },
    view_profile: () => dynNum(own(p, 'fid')) !== undefined && { fid: dynNum(own(p, 'fid')) },
    view_channel: () => dyn(own(p, 'channelKey'), 64) && { channelKey: dyn(own(p, 'channelKey'), 64) },
    compose_cast: () => clean({
      text: dyn(own(p, 'text'), 1024), channelKey: dyn(own(p, 'channelKey'), 64),
      embeds: Array.isArray(own(p, 'embeds')) ? own(p, 'embeds').slice(0, 2).map((e) => dyn(e)).filter(Boolean) : dyn(own(p, 'embeds')),
    }),
    view_token: () => dyn(own(p, 'token'), 200) && { token: dyn(own(p, 'token'), 200) },
    send_token: () => dyn(own(p, 'token'), 200) && clean({ token: dyn(own(p, 'token'), 200), amount: dyn(own(p, 'amount'), 80), recipientFid: dynNum(own(p, 'recipientFid')), recipientAddress: dyn(own(p, 'recipientAddress'), 80) }),
    swap_token: () => clean({ sellToken: dyn(own(p, 'sellToken'), 200), buyToken: dyn(own(p, 'buyToken'), 200) }),
    paginator_next: () => ({}),
    paginator_prev: () => ({}),
    paginator_go_to: () => int(own(p, 'page'), 0, 63) !== undefined && { page: own(p, 'page') },
  }
  const got = Object.hasOwn(params, action) && params[action]()
  return got ? { action, params: got } : undefined
}

// each element's props, kept to what the spec defines and the app draws; undefined drops the element
const PROPS = {
  stack: (p) => ({ direction: one(p.direction, ['vertical', 'horizontal'], 'vertical'), gap: one(p.gap, GAPS), justify: one(p.justify, ['start', 'center', 'end', 'between', 'around']), equalWidth: bool(p.equalWidth), columns: int(p.columns, 2, 6) }),
  text: (p) => str(p.content, 320) && { content: str(p.content, 320), size: one(p.size, ['md', 'sm'], 'md'), weight: one(p.weight, ['bold', 'normal'], 'normal'), align: one(p.align, ['left', 'center', 'right'], 'left'), maxLines: int(p.maxLines, 1, 6) },
  button: (p) => str(p.label, 30) && { label: str(p.label, 30), variant: one(p.variant, ['primary', 'secondary'], 'secondary'), icon: one(p.icon, ICONS), disabled: bool(p.disabled) },
  badge: (p) => str(p.label, 30) && { label: str(p.label, 30), variant: one(p.variant, ['default', 'outline'], 'default'), color: one(p.color, COLORS, 'accent'), icon: one(p.icon, ICONS) },
  icon: (p) => ICONS.includes(p.name) && { name: p.name, color: one(p.color, COLORS, 'accent'), size: one(p.size, ['sm', 'md'], 'md') },
  image: (p) => snapUrl(p.url) && { url: snapUrl(p.url), aspect: one(p.aspect, ['1:1', '16:9', '4:3', '9:16', '4:1'], '16:9'), alt: str(p.alt, 120), title: str(p.title, 80), subtitle: str(p.subtitle, 120) },
  item: (p) => {
    const m = p.media
    const media = own(m, 'variant') === 'icon' ? ICONS.includes(own(m, 'name')) && { variant: 'icon', name: m.name, color: one(m.color, COLORS, 'accent') }
      : own(m, 'variant') === 'image' ? snapUrl(own(m, 'url')) && { variant: 'image', url: snapUrl(m.url), alt: str(m.alt, 120), round: bool(m.round) } : undefined
    return str(p.title, 100) && { title: str(p.title, 100), description: str(p.description, 160), media: media ? clean(media) : undefined }
  },
  item_group: (p) => ({ border: bool(p.border), separator: bool(p.separator), gap: one(p.gap, GAPS) }),
  progress: (p) => {
    const max = num(p.max) > 0 ? p.max : undefined
    return max && { value: Math.min(max, Math.max(0, num(p.value) ?? 0)), max, label: str(p.label, 60) }
  },
  separator: (p) => ({ orientation: one(p.orientation, ['horizontal', 'vertical'], 'horizontal') }),
  bar_chart: (p) => {
    const bars = (Array.isArray(p.bars) ? p.bars : []).slice(0, 6).flatMap((b) => (str(own(b, 'label'), 40) && num(own(b, 'value')) >= 0 ? [clean({ label: str(b.label, 40), value: b.value, color: one(b.color, PALETTE) })] : []))
    return bars.length && { bars, max: num(p.max) >= 0 ? p.max : undefined, color: one(p.color, COLORS, 'accent') }
  },
  cell_grid: (p) => {
    const cols = int(p.cols, 2, 32), rows = int(p.rows, 2, 16)
    if (!cols || !rows) return
    const color = (c) => one(c, PALETTE) || hex(c)
    const cells = (Array.isArray(p.cells) ? p.cells : []).slice(0, rows * cols).flatMap((c) =>
      int(own(c, 'row'), 0, rows - 1) !== undefined && int(own(c, 'col'), 0, cols - 1) !== undefined ? [clean({ row: c.row, col: c.col, color: color(c.color), textColor: color(c.textColor), content: str(c.content, 30), value: str(c.value, 30) })] : [])
    return { name: named(p.name) || 'grid_tap', cols, rows, cells, gap: one(p.gap, GAPS, 'sm'), cellAspectRatio: one(p.cellAspectRatio, ['auto', 'square'], 'auto'), rowHeight: int(p.rowHeight, 8, 64) ?? 28, maxWidth: one(p.maxWidth, ['sm', 'md', 'lg'], 'lg'), select: one(p.select, ['off', 'single', 'multiple'], 'off') }
  },
  paginator: (p) => ({ initialPage: int(p.initialPage, 0, 63) ?? 0, showIndicators: p.showIndicators !== false, showControls: p.showControls !== false, controlsPosition: one(p.controlsPosition, ['top', 'bottom'], 'bottom'), transition: one(p.transition, ['slide', 'fade', 'scale', 'none'], 'slide') }),
  input: (p) => named(p.name) && { name: named(p.name), type: one(p.type, ['text', 'number'], 'text'), label: str(p.label, 60), placeholder: str(p.placeholder, 60), defaultValue: str(p.defaultValue, 280), maxLength: int(p.maxLength, 1, 280) ?? 280 },
  slider: (p) => {
    const [min, max] = [num(p.min), num(p.max)]
    if (!named(p.name) || min === undefined || max === undefined || min > max) return
    const d = num(p.defaultValue)
    return { name: named(p.name), min, max, step: num(p.step) > 0 ? p.step : 1, defaultValue: d === undefined ? undefined : Math.min(max, Math.max(min, d)), label: str(p.label, 60), showValue: bool(p.showValue) }
  },
  switch: (p) => named(p.name) && { name: named(p.name), label: str(p.label, 60), defaultChecked: bool(p.defaultChecked) },
  toggle_group: (p) => {
    const options = [...new Set((Array.isArray(p.options) ? p.options : []).map((o) => str(o, 30)).filter(Boolean))].slice(0, 6)
    if (!named(p.name) || options.length < 2) return
    const multiple = p.multiple === true
    const d = Array.isArray(p.defaultValue) ? p.defaultValue : typeof p.defaultValue === 'string' ? [p.defaultValue] : []
    const picked = d.filter((x) => options.includes(x))
    return { name: named(p.name), label: str(p.label, 60), multiple, orientation: one(p.orientation, ['horizontal', 'vertical'], 'horizontal'), options, variant: one(p.variant, ['default', 'outline'], 'default'), defaultValue: multiple ? picked : picked[0] }
  },
}
const CONTAINERS = new Set(['stack', 'item_group', 'paginator', 'item'])
const TAPPABLE = new Set(['button', 'cell_grid'])

/** A snap response as the app may draw it, or null when it isn't one. Element ids are renamed e0, e1, … in the order
 *  they're drawn, so no id from the page reaches the app (`__proto__`, `constructor`); an element is drawn at most once
 *  (a loop or a shared child ends there), and children past the spec's limits are left out. */
export function snapOf(j) {
  const ui = own(j, 'ui')
  const version = own(j, 'version')
  const src = own(ui, 'elements')
  if ((version !== '1.0' && version !== '2.0') || !src || typeof src !== 'object' || typeof own(ui, 'root') !== 'string') return null
  const out = {}
  const ids = new Map()
  let paginators = 0
  const walk = (id, depth) => {
    const e = typeof id === 'string' && !ids.has(id) ? own(src, id) : undefined
    const type = own(e, 'type')
    if (!Object.hasOwn(PROPS, type) || ids.size >= MAX_ELEMENTS || (type === 'paginator' && paginators)) return
    const p = own(e, 'props')
    const props = PROPS[type](p && typeof p === 'object' && !Array.isArray(p) ? p : {})
    if (!props) return
    if (type === 'paginator') paginators++
    const key = `e${ids.size}`
    ids.set(id, key)
    const el = { type, props: clean(props) }
    if (TAPPABLE.has(type)) {
      const a = actionOf(own(e, 'on'))
      // a button whose action the app doesn't do (send_transaction, or one it couldn't read) shows, but can't be tapped
      if (a) el.on = { press: a }
      else if (type === 'button') el.props.disabled = true
    }
    const kids = own(e, 'children')
    if (CONTAINERS.has(type) && Array.isArray(kids) && depth < DEPTH) {
      // a paginator's pages don't count against the per-container limit, the root's either (the total still does)
      const cap = type === 'paginator' ? MAX_ELEMENTS : depth === 0 ? ROOT_CHILDREN : CHILDREN
      // an item group holds only items
      el.children = kids.slice(0, cap).map((k) => (type === 'item_group' && own(own(src, k), 'type') !== 'item' ? undefined : walk(k, depth + 1))).filter(Boolean)
    }
    out[key] = el
    return key
  }
  const root = walk(ui.root, 0)
  if (!root) return null
  const accent = one(own(own(j, 'theme'), 'accent'), PALETTE, 'purple')
  const fx = own(j, 'effects')
  const effects = (Array.isArray(fx) ? fx : []).filter((x, i, a) => (x === 'confetti' || x === 'fireworks') && a.indexOf(x) === i)
  // the page's own starting values for its fields (ui.state.inputs), when they're plain
  const given = own(own(ui, 'state'), 'inputs')
  const inputs = Object.fromEntries(Object.entries(given && typeof given === 'object' ? given : {}).slice(0, 32).flatMap(([k, v]) =>
    named(k) && (['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.length <= 32 && v.every((x) => typeof x === 'string'))) ? [[named(k), typeof v === 'string' ? str(v, 280) ?? '' : Array.isArray(v) ? v.map((x) => x.slice(0, 280)) : v]] : []))
  // the rest of its state, for { $state } params outside /inputs: plain JSON, small
  const st = own(ui, 'state')
  const { inputs: _, ...rest } = st && typeof st === 'object' && !Array.isArray(st) ? st : {}
  const state = JSON.stringify(rest).length <= 8000 ? rest : {}
  const snap = { version, accent, effects, root, elements: out, inputs, state }
  // a bound on the whole, for the unfurl cache and every reader who loads it (512-cell grids add up)
  return JSON.stringify(snap).length <= MAX_BYTES ? snap : null
}

const b64json = (s) => {
  try {
    return JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
  } catch {}
}
const SKEW = 300

/** POST /api/snap: { target, jfs } from the app, where jfs is the JSON Farcaster Signature it made of a tap (src/snap.tsx).
 *  It goes to `target` only when it's a snap payload for exactly that address, signed moments ago by a key its FID
 *  holds (on Hypersnap or Snapchain: `nodes`), so the server relays nothing else, for no one else. Answers { snap }
 *  with the next page, or { status, error } with what the snap said. */
export async function relay(b, { nodes = [], isKey = holdsKey, now = Date.now(), get = safeGet } = {}) {
  const target = snapUrl(own(b, 'target'))
  const jfs = own(b, 'jfs')
  const parts = ['header', 'payload', 'signature'].map((k) => own(jfs, k))
  if (!target || !parts.every((x) => typeof x === 'string' && /^[\w-]{1,60000}$/.test(x))) throw fail(400, 'bad request')
  const [h, p] = [b64json(parts[0]), b64json(parts[1])]
  const fid = own(own(p, 'user'), 'fid')
  if (own(h, 'type') !== 'app_key' || own(h, 'fid') !== fid || !Number.isSafeInteger(fid) || own(p, 'fid') !== fid || own(p, 'audience') !== new URL(target).origin ||
    own(p, 'target') !== target || !(Math.abs(own(p, 'timestamp') - now / 1000) <= SKEW) || !own(own(p, 'surface'), 'type'))
    throw fail(400, 'bad request')
  const j = readJfs({ header: parts[0], payload: parts[1], signature: parts[2] }, true)
  if (!j?.signed || !(await isKey(fid, j.key, nodes).catch(() => false))) throw fail(403, 'Could not check who you are.')
  const r = await get(target, { method: 'POST', max: SNAP_MAX, timeout: 8000, headers: { 'content-type': 'application/json', accept: SNAP }, body: JSON.stringify({ header: parts[0], payload: parts[1], signature: parts[2] }) }).catch(() => {
    throw fail(502, "Couldn't reach the snap.")
  })
  return answerOf(r)
}

/** What the app gets from a snap's answer to a tap (safeGet's { status, type, body }): the next page, or what went wrong. */
export function answerOf(r) {
  let j
  try {
    j = JSON.parse(r.body.toString('utf8'))
  } catch {}
  if (r.status >= 200 && r.status < 300) {
    const snap = isSnap(r.type) || /json/i.test(r.type) ? snapOf(j) : null
    // `ours`: our words, which the app translates and doesn't put after the snap's host
    return snap ? { snap } : { status: 502, error: "The snap's answer couldn't be shown.", ours: true }
  }
  return { status: r.status, error: str(own(j, 'error'), 200) || str(own(j, 'message'), 200) }
}
