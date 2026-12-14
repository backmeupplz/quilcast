// What a snap card (src/snap.tsx) keeps and sends, apart from drawing it, so the tests can run it: its state (the
// fields' values), the params a tap resolves from it, and the payload a submit signs.

export type Press = { action: string; params: Record<string, any> }
export type El = { type: string; props: Record<string, any>; children?: string[]; on?: { press: Press } }
/** A snap as server/snap.mjs cleaned it: ids e0…, known elements and actions only. `url`: where unfurl.mjs got it,
 *  after redirects, which is whose card it is (its taps' consent is asked per that origin). */
export type Snap = { version: string; accent: string; effects: string[]; root: string; elements: Record<string, El>; inputs: Record<string, unknown>; state?: Record<string, unknown>; url?: string }

/** A value in the card's state by its JSON pointer (`/inputs/name`), own properties only. */
export function pick(state: unknown, path: string) {
  let v: any = state
  for (const k of path.replace(/^\//, '').split('/').filter(Boolean).map((x) => x.replace(/~1/g, '/').replace(/~0/g, '~')))
    v = v && typeof v === 'object' && Object.hasOwn(v, k) ? v[k] : undefined
  return v
}
/** A button's param as the tap sees it: a literal, { $state: path } or { $template: '…${/path}…' } over the card's state. */
export function resolve(v: unknown, state: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => resolve(x, state))
  if (v && typeof v === 'object') {
    if (Object.hasOwn(v, '$state')) return pick(state, String((v as any).$state))
    if (Object.hasOwn(v, '$template')) return String((v as any).$template).replace(/\$\{(\/[^}]*)\}/g, (_, p) => String(pick(state, p) ?? ''))
  }
  return v
}

const FIELDS = new Set(['input', 'slider', 'switch', 'toggle_group'])
/** Every field's value as a submit sends it: what was picked, else its default (the spec has untouched fields sent
 *  with theirs), plus anything else in the card's state (a cell grid's taps). */
export function inputsOf(snap: Snap, vals: Map<string, unknown>) {
  const out = new Map<string, unknown>(Object.entries(snap.inputs || {}))
  for (const e of Object.values(snap.elements)) {
    if (!FIELDS.has(e.type)) continue
    const p = e.props
    const d = e.type === 'input' ? p.defaultValue ?? '' : e.type === 'slider' ? p.defaultValue ?? (p.min + p.max) / 2 : e.type === 'switch' ? !!p.defaultChecked : p.multiple ? p.defaultValue || [] : p.defaultValue
    if (d !== undefined && !out.has(p.name)) out.set(p.name, d)
  }
  for (const [k, v] of vals) out.set(k, v)
  return out
}

/** What a tap signs (docs.farcaster.xyz/snap/auth): every top-level key is ours, and what the snap chose only goes
 *  under `inputs`, so the signature can't pass for anything else this key signs (webhook events, cast actions). */
export const payloadOf = (target: string, fid: number, inputs: Map<string, unknown>, c?: { hash: string; author: { fid: number } }, now = Date.now()) => ({
  fid, user: { fid }, inputs: Object.fromEntries(inputs), timestamp: Math.floor(now / 1000), audience: new URL(target).origin, target,
  nonce: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''),
  surface: c ? { type: 'cast', cast: { hash: '0x' + c.hash.replace(/^0x/, ''), author: { fid: c.author.fid } } } : { type: 'standalone' },
})

