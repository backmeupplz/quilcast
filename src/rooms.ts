// Vibeshift Rooms: encrypted group chat kept as ordinary signed Farcaster casts. A room is a root cast starting
// with `Vibeshift room: ` (shared.ts ROOM_PREFIX) and its messages are replies whose text is an AES-256-GCM
// envelope, `base64url(nonce || ciphertext || tag)`, with room, author and parent bound in as authenticated data.
// Room rules, membership and the room keys live on Vibeshift's backend; the casts themselves ride any node, so
// this client reads the room like any other thread and publishes through the ordinary signed write. Keys reach a
// device through Vibeshift's connected-clients flow: an RSA-OAEP key generated here and never extractable gets the
// room's AES keys sealed to it once the member approves in Vibeshift, or at once when the account's signer vouches
// for the device and the room's rules let it in (join; a room's password, when it has one, rides along once). The
// calls relay through server/rooms.mjs, since Vibeshift's API answers only origins it knows. Room keys are secrets: they're sealed in the vault
// (keys.ts), one entry per account and room, and nothing about them goes to localStorage.
import { fromNode, type Part } from './article.ts'
import { hex, kv, seal, unseal } from './keys.ts'
import { MENTION_NAME, ROOM_ID, ROOM_PREFIX } from './shared.ts'

/** Vibeshift's site, where rooms are joined, approved and created. */
export const VIBESHIFT = 'https://vibeshift.onchain.cooking'
/** Encrypted media inside a message: a plaintext starting with this prefix carries a JSON object after it. */
export const CONTENT_PREFIX = 'vs-room-content:v1:'
/** Vibeshift takes this much plaintext when composing; readers open envelopes up to the 10,000-byte cast text. */
export const PLAINTEXT_BYTES = 7400
/** Mentions ride along publicly, after the envelope, at most ten, each FID once. */
export const MAX_MENTIONS = 10

// --- base64url, unpadded, as the wire format writes every binary field ---

export const b64u = (b: Uint8Array) => {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export const unb64u = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0))
/** The UTF-8 byte length the wire formats count. */
export const bytes = (s: string) => new TextEncoder().encode(s).length

// --- envelopes ---

export type Envelope = { v: 1 | 2; room?: string; payload: string; key: number }

/** The envelope in a cast's text. Every mention went in after the complete envelope behind an ASCII space, so the
 *  tail holds spaces and `@name`s — old casts even repeat one handle — and all of it comes off before decoding. */
export function parseEnvelope(text: string): Envelope | null {
  let s = text
  for (;;) {
    const next = s.replace(new RegExp(`\\s+@${MENTION_NAME}$`), '').replace(/\s+$/, '')
    if (next === s) break
    s = next
  }
  const p = s.split(':')
  const k = /^k(\d+)$/.exec(p[p.length - 1] || '')?.[1]
  const parts = k !== undefined ? p.slice(0, -1) : p
  const v = parts[1] === 'v1' ? 1 : parts[1] === 'v2' ? 2 : 0
  if (!v || parts.length !== v + 2) return null
  const payload = parts[v + 1]
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return null
  const room = v === 2 ? parts[2] : undefined
  // a v2 envelope carries the room ID itself, and it has to be a canonical one
  if (v === 2 && (!room || !ROOM_ID.test(room))) return null
  return { v: v as 1 | 2, room, payload, key: k !== undefined ? +k : 1 }
}

/** The room a message belongs to: a v2 envelope names it, a v1 message answers the room's root. '' when that can't
 *  be told (a v1 envelope whose parent isn't known). */
export const roomOfMessage = (e: Envelope, c: { parent_hash?: string | null; parent_author?: { fid: number | null } | null }) =>
  e.room ?? (c.parent_hash && c.parent_author?.fid ? `${c.parent_author.fid}.${lower0x(c.parent_hash)}` : '')

const lower0x = (h: string) => (h.startsWith('0x') ? h : '0x' + h).toLowerCase()
/** The authenticated data the envelope is bound to: the room, who signed the reply and, for v2, the room message it
 *  answers. A rotated key adds its version, so a seal made for key 2 never opens under key 3. */
const aadOf = (e: Envelope, room: string, authorFid: number, parent?: { fid: number; hash: string }) =>
  `vibeshift:room:v${e.v}:${e.room ?? room}:${authorFid}` + (e.v === 2 && parent ? `:${parent.fid}.${lower0x(parent.hash)}` : '') + (e.key > 1 ? `:key:${e.key}` : '')

const aes = async (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])

export type RoomMedia = { type: 'image' | 'video'; url: string; sticker?: true }

/** The JSON behind the content prefix: text and, when it checks out, one direct HTTPS media URL. JSON that won't
 *  parse is a literal message that happens to start with the prefix; a `media` that doesn't is dropped. */
export function parseContent(json: string): { text: string; media?: RoomMedia } | null {
  let o: any
  try {
    o = JSON.parse(json)
  } catch {
    return { text: CONTENT_PREFIX + json }
  }
  if (typeof o?.text !== 'string') return null
  const m = o.media
  const media: RoomMedia | undefined =
    m && (m.type === 'image' || m.type === 'video') && typeof m.url === 'string' && m.url.startsWith('https://') && !m.url.includes('@') && m.url.length < 2048
      ? { type: m.type, url: m.url, ...(m.type === 'image' && m.sticker === true ? { sticker: true as const } : {}) }
      : undefined
  return { text: o.text, ...(media && { media }) }
}

/** Decrypt one envelope with `ks` (the room's keys, versions as decimal strings). Null when the key is missing or
 *  the seal doesn't open: the reader shows "Encrypted room message" for those. */
export async function decrypt(e: Envelope, room: string, authorFid: number, parent: { fid: number; hash: string } | undefined, ks: Record<string, string>): Promise<{ text: string; media?: RoomMedia } | null> {
  const raw = ks[String(e.key)]
  if (!raw || (e.v === 2 && !parent)) return null
  const body = unb64u(e.payload)
  if (body.length < 29) return null
  try {
    const pt = new TextDecoder().decode(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.subarray(0, 12), additionalData: new TextEncoder().encode(aadOf(e, room, authorFid, parent)), tagLength: 128 }, await aes(unb64u(raw)), body.subarray(12)),
    )
    return pt.startsWith(CONTENT_PREFIX) ? parseContent(pt.slice(CONTENT_PREFIX.length)) : { text: pt }
  } catch {
    return null
  }
}

/** Seal `plain` for `room` with key version `key` (the raw 32 bytes) under a fresh 12-byte nonce. `parent` is the
 *  room message being answered, which makes a v2 envelope; without one it's a v1 reply to the room root. */
export async function encrypt(room: string, authorFid: number, key: number, raw: Uint8Array<ArrayBuffer>, plain: string, parent?: { fid: number; hash: string }): Promise<string> {
  const e: Envelope = { v: parent ? 2 : 1, room: parent ? room : undefined, payload: '', key }
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(aadOf(e, room, authorFid, parent)), tagLength: 128 }, await aes(raw), new TextEncoder().encode(plain)))
  return `vs-room:v${e.v}:${parent ? room + ':' : ''}${b64u(new Uint8Array([...nonce, ...ct]))}${key > 1 ? `:k${key}` : ''}`
}

/** The public half of a message with mentions: each goes behind the envelope with a space of its own, the handle
 *  kept in the text where every client can show it, the FID in `mentions` and the byte offset right after its space
 *  in `positions`. A FID named twice counts once. */
export function withMentions(env: string, picked: { fid: number; name: string }[]) {
  let text = env
  let at = bytes(env)
  const mentions: number[] = []
  const positions: number[] = []
  const names: string[] = []
  for (const { fid, name } of picked) {
    if (mentions.length >= MAX_MENTIONS || mentions.includes(fid)) continue
    const add = ` @${name}`
    positions.push(at + 1)
    text += add
    at += bytes(add)
    mentions.push(fid)
    names.push(name)
  }
  return { text, mentions, positions, names }
}

// --- the room keys of this browser's accounts, sealed in the vault ---

const vaultName = (fid: number, room: string) => `room:${fid}:${room}`
const held = new Map<string, Promise<Record<string, string>>>()
/** The keys held for `fid`'s account in `room`, newest versions included. `{}` when this browser has none. */
export const roomKeys = (fid: number | undefined, room: string): Promise<Record<string, string>> => {
  if (!fid) return Promise.resolve({})
  const k = `${fid}:${room}`
  if (!held.has(k))
    held.set(k, unseal(vaultName(fid, room)).then((v) => (v ? JSON.parse(v) : {}), () => ({})))
  return held.get(k)!
}
/** Put keys in the vault; kept only once it gives the same value back. */
export async function keepRoomKeys(fid: number, room: string, keys: Record<string, string>) {
  const v = JSON.stringify(keys)
  await seal(vaultName(fid, room), v)
  if ((await unseal(vaultName(fid, room))) !== v) throw new Error(`vault read back something else`)
  held.delete(`${fid}:${room}`)
}
/** Take a room's keys off this device (leaving a room Quilcast hosts, or a creator's keys once they're kept under the
 *  room's own id). */
export async function dropRoomKeys(fid: number, room: string) {
  await kv('readwrite', (s) => s.delete(vaultName(fid, room)))
  held.delete(`${fid}:${room}`)
}
/** The newest key version `ks` holds, 0 when none. */
export const newestKey = (ks: Record<string, string>) => Math.max(0, ...Object.keys(ks).map(Number))
/** The raw bytes of the newest key, for encrypting. */
export const newestRaw = (ks: Record<string, string>): Uint8Array<ArrayBuffer> | undefined => {
  const v = newestKey(ks)
  return v ? unb64u(ks[String(v)]) : undefined
}

// --- the per-device RSA-OAEP key that receives the room keys ---

const RSA = { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' } as RsaHashedKeyGenParams
export type DeviceKey = { pair: CryptoKeyPair; spki: string }
const devices = new Map<number, Promise<DeviceKey>>()
/** This browser's receiving key for `fid`'s rooms: generated here, the private half never extractable and never
 *  leaving the vault, the public half exported as unpadded base64url SPKI for the connect request. */
export const deviceKey = (fid: number): Promise<DeviceKey> => {
  if (!devices.has(fid))
    devices.set(
      fid,
      (async () => {
        const got = await kv<{ pair?: CryptoKeyPair } | undefined>('readonly', (s) => s.get(`roomdev:${fid}`))
        const pair = got?.pair ?? (await crypto.subtle.generateKey(RSA, false, ['encrypt', 'decrypt']))
        if (!got?.pair) await kv('readwrite', (s) => s.put({ pair }, `roomdev:${fid}`))
        return { pair, spki: b64u(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))) }
      })(),
    )
  return devices.get(fid)!
}

// --- Vibeshift's connected-clients flow, through our relay (server/rooms.mjs) ---

const post = (body: object) => fetch('/api/rooms/connect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const said = (r: Response) => r.json().catch(() => ({} as any))
/** Vibeshift's answer as a Refusal: its words, and its status and `code` when the answer came over HTTP. */
const refused = (j: any, r?: Response): Refusal =>
  Object.assign(new Error(typeof j?.error === 'string' && j.error ? j.error : 'Vibeshift refused the request.'), {
    status: r?.status,
    code: typeof j?.code === 'string' ? j.code : undefined,
    joinUrl: typeof j?.joinUrl === 'string' && j.joinUrl.startsWith(VIBESHIFT + '/') ? j.joinUrl : undefined,
  })

/** Why a room keeps this account out for good, as far as trying again here goes: 'client' when the creator hasn't
 *  enabled Quilcast (nothing here can get in, not even an approval on Vibeshift), the rest by Vibeshift's codes.
 *  Undefined for what can pass or be answered here: a password, a wait, a 503, a dropped connection. */
export type Lock = 'client' | 'invite' | 'wallet' | 'gated' | 'closed' | 'banned' | 'paused'
const LOCKS: Record<string, Lock> = { room_invite_only: 'invite', room_wallet_requirement: 'wallet', room_host_join_required: 'gated', room_signups_closed: 'closed', room_banned: 'banned', room_moderation_paused: 'paused' }
export const lockOf = (r: Refusal): Lock | undefined =>
  (r.code && Object.hasOwn(LOCKS, r.code) ? LOCKS[r.code] : undefined) ??
  // ponytail: Vibeshift sends this one with no code, so its English words are all there is to tell it by (a bad
  // proof is a code-less 403 too); match a code instead once Vibeshift sends one
  (r.status === 403 && !r.code && /not enabled this client/i.test(r.message) ? 'client' : undefined)

export type Listed = { id: string; fid: number; hash: string; title?: string; memberCount?: number; messageCount?: number; gated?: boolean }
/** The rooms Vibeshift features, no sign-in anywhere. */
export const discover = async (): Promise<Listed[]> => {
  const r = await fetch('/api/rooms/discover?discover=1').then(said, () => ({} as any))
  return Array.isArray(r?.rooms) ? r.rooms.filter((x: any) => typeof x?.id === 'string' && ROOM_ID.test(x.id) && Number.isSafeInteger(x.fid)) : []
}

/** Ask Vibeshift to release `room`'s keys to this device for `fid`: `open` gets the approval URL (open it in a
 *  top-level tab), the member approves there within five minutes, and the sealed keys that come back unwrap here.
 *  When the room's creator enabled this origin for every member, Vibeshift answers `approved` and no tab is needed.
 *  Resolves null when no approval came in time; throws when Vibeshift refused outright (the room's creator never
 *  enabled this origin, say). A claim consumes its request: connecting again means approving again. */
export async function claim(fid: number, room: string, open: (url: string) => void): Promise<Record<string, string> | null> {
  const start = await post({ action: 'start', room, fid, deviceKey: (await deviceKey(fid)).spki })
  const s = await said(start)
  if (!start.ok || typeof s?.id !== 'string' || typeof s?.claimToken !== 'string' || (!s.approved && typeof s?.approvalUrl !== 'string')) throw refused(s, start)
  // only ever Vibeshift's page: its answer has named other hosts (https://0.0.0.0:3000/rooms/connect…)
  if (!s.approved) open(onVibeshift(s.approvalUrl))
  return collect(fid, s.id, s.claimToken, !!s.approved)
}

/** `url`'s path and query on Vibeshift's own origin, whatever host it named; refused when the path would still lead
 *  elsewhere (`x:.evil.example` has no leading slash, so it would run on into the host name). */
export const onVibeshift = (url: string) => {
  const u = new URL(url, VIBESHIFT)
  const to = VIBESHIFT + u.pathname + u.search
  if (new URL(to).origin !== VIBESHIFT) throw refused({})
  return to
}

/** Claim an approved (or soon approved) request and open its sealed keys; null when approval never came. */
async function collect(fid: number, id: string, claimToken: string, now: boolean, tries = 110) {
  // approval expires in five minutes; three seconds a ask covers it, and the clock here may run behind
  for (let i = 0; i < tries; i++) {
    if (!now || i) await new Promise((r) => setTimeout(r, 3000))
    const r = await post({ action: 'claim', id, claimToken }).catch(() => null)
    if (!r || r.status === 202) continue
    const j = await said(r)
    if (!r.ok) throw refused(j, r)
    const keys = await openSealed((await deviceKey(fid)).pair.privateKey, Array.isArray(j?.sealedKeys) && j.sealedKeys.length ? j.sealedKeys : j?.sealedKey ? [{ version: 1, sealedKey: j.sealedKey }] : [])
    if (!Object.keys(keys).length) throw new Error("Vibeshift's answer held no key this device could open.")
    return keys
  }
  return null
}

/** What the account's signer signs to join a room straight from here (Vibeshift's `join`, purpose
 *  `vibeshift-room-admit-v1`): this origin, the room, the account and the device key, a fresh nonce and an expiry. */
export const admitMessage = (origin: string, room: string, fid: number, deviceKey: string, signer: string, nonce: string, expiresAt: number) =>
  JSON.stringify(['vibeshift-room-admit-v1', VIBESHIFT, origin, room, fid, deviceKey, 'hypersnap', signer, nonce, expiresAt])

/** A refusal from a direct join: Vibeshift's own words, its `code` (room_password_required, room_invite_only…) and,
 *  when only Vibeshift's own page can admit the account, that page. */
export type Refusal = Error & { code?: string; joinUrl?: string; status?: number }

/** Join `room` as `fid` (or connect another device of a member) with no stop at Vibeshift: the account's Hypersnap
 *  signer vouches for this device's key and Vibeshift checks the room's rules on the spot — invites, linked wallets'
 *  tokens, and `password` when it asks for one (sent once, never kept). Works only in rooms whose creator enabled this
 *  origin; throws a Refusal otherwise. Every try signs a new nonce. */
export async function join(fid: number, room: string, signer: { pub: Uint8Array; sign: (m: Uint8Array) => Promise<Uint8Array> }, password?: string) {
  const d = (await deviceKey(fid)).spki
  const pub = '0x' + hex(signer.pub)
  const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)))
  // Vibeshift takes at most two minutes ahead; one leaves room for a clock that runs fast
  const expiresAt = Date.now() + 60_000
  const signature = '0x' + hex(await signer.sign(new TextEncoder().encode(admitMessage(location.origin, room, fid, d, pub, nonce, expiresAt))))
  const r = await post({ action: 'join', room, fid, deviceKey: d, ...(password && { password }), proof: { signer: pub, signature, keyOn: 'hypersnap', nonce, expiresAt } })
  const j = await said(r)
  if (!r.ok || typeof j?.id !== 'string' || typeof j?.claimToken !== 'string')
    throw refused(j, r)
  // admitted means approved already: a few asks, not the five minutes an approval in a tab gets
  const keys = await collect(fid, j.id, j.claimToken, true, 5)
  if (!keys) throw new Error("Vibeshift didn't release the room's keys. Try again.")
  return keys
}

/** Room keys sealed to this device (RSA-OAEP, SHA-256), opened: versions as decimal strings, 32-byte keys as unpadded
 *  base64url. A key that won't open or isn't 32 bytes is left out. */
export async function openSealed(key: CryptoKey, sealed: { version?: number; sealedKey?: string }[]) {
  const keys: Record<string, string> = {}
  for (const x of sealed) {
    if (typeof x?.sealedKey !== 'string') continue
    try {
      const raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, key, unb64u(x.sealedKey)))
      if (raw.length === 32) keys[String(x.version || 1)] = b64u(raw)
    } catch {}
  }
  return keys
}

/** A room message ready to show: the envelope parsed, the plaintext opened with the keys at hand. `undefined` when
 *  the text isn't an envelope at all (an ordinary reply under a root), null when it is but doesn't open. */
export async function openMessage(room: string, c: { text?: string; author: { fid: number }; parent_author?: { fid: number | null } | null; parent_hash?: string | null }, ks: Record<string, string>) {
  const e = parseEnvelope(c.text || '')
  if (!e) return undefined
  const parent = e.v === 2 ? { fid: c.parent_author?.fid ?? 0, hash: c.parent_hash ?? '' } : undefined
  const pt = await decrypt(e, room, c.author.fid, parent, ks)
  return pt ? { e, ...pt } : null
}

// --- a room's messages, read off the node ---

/** The node's message about a room reply, with the parent a v2 envelope is bound to (fromNode leaves it off). */
export type RoomReply = { p: Part; parent?: { fid: number; hash: string }; local?: boolean }
const lowerHash = (h: string) => h.replace(/^0x/, '').toLowerCase()

/** Every reply of `hash` (the room root), all pages, and the answers v2 messages had, oldest first. `known` is what the
 *  room showed so far: messages found before stay (an answer to an older message isn't asked after every time), and
 *  one this tab just sent stays until the node has it, two minutes at most. */
export async function repliesOf(fid: number, hash: string, known: RoomReply[], get: (path: string, q: Record<string, string | number | undefined>) => Promise<any>): Promise<RoomReply[]> {
  const now = Date.now() / 1000 - 1609459200
  const out = new Map(known.filter((x) => !x.local || now - x.p.at < 120).map((x) => [lowerHash(x.p.hash), x]))
  const page = async (pf: number, ph: string) => {
    for (let token: string | undefined, i = 0; i < 40; i++) {
      const r = await get('/v1/castsByParent', { fid: pf, hash: ph, pageSize: 500, ...(token && { pageToken: token }) }).catch(() => null)
      if (!r) break
      for (const m of r.messages || []) {
        const p = fromNode(m)
        const b = m?.data?.castAddBody
        const parent = b?.parentCastId && p ? { fid: Number(b.parentCastId.fid), hash: String(b.parentCastId.hash) } : undefined
        if (p && (!out.has(p.hash) || out.get(p.hash)!.local)) out.set(p.hash, { p, parent })
      }
      token = r.nextPageToken
      if (!token || !(r.messages || []).length) return
    }
  }
  await page(fid, hash)
  // what this tab sent answers a message that may be further back than the newest: ask after that one too
  const sent = [...out.values()].flatMap((x) => (x.local && x.parent && lowerHash(x.parent.hash) !== lowerHash(hash) ? [x.parent] : []))
  await Promise.all(sent.map((x) => page(x.fid, lowerHash(x.hash))))
  // a v2 message answers a message (or an answer), so the room's tree goes deeper than the root's direct replies:
  // ask after the answers of the newest messages: the newest 400 when the room opens, then the newest 40 (and the
  // next 40 while that turns up new ones) each refresh
  // ponytail: an answer to a message older than that doesn't show; a thread endpoint on the node would cover it
  const asked = new Set<string>()
  for (let round = 0; round < (known.length ? 4 : 10); round++) {
    const next = [...out.values()].filter((x) => !x.local && !asked.has(x.p.hash)).sort((a, b) => b.p.at - a.p.at).slice(0, 40)
    if (!next.length) break
    const before = out.size
    await Promise.all(next.map((x) => (asked.add(x.p.hash), page(x.p.fid, x.p.hash))))
    if (known.length && out.size === before) break
  }
  return [...out.values()].sort((a, b) => a.p.at - b.p.at)
}

/** A room's activity from the node's conversation tree (v2 cast/conversation, its root cast with nested
 *  direct_replies): the newest message's time, or the root's while nobody has written, and how many messages are
 *  newer than `seen`. `newest` are the times of the newest direct replies (v1 castsByParent, reverse), which the tree
 *  misses once it is full. Times are Farcaster epoch seconds, like `seen`. */
export function activityOf(root: { timestamp: string; direct_replies?: any[] | null } | undefined, seen?: number, newest: number[] = []) {
  // ponytail: the node builds the tree from the oldest 500 casts and five replies deep; past that, `newest` covers
  // the direct messages but an answer nested under a recent one is missed. A newest-first option on the node fixes it
  const at = (c: { timestamp: string }) => Date.parse(c.timestamp) / 1000 - 1609459200
  // a time that doesn't parse, or no tree at all (the node didn't answer), leaves the others; none at all gives -Infinity
  let last = Math.max(...[root ? at(root) : NaN, ...newest].filter(Number.isFinite)), unread = 0
  const walk = (cs?: any[] | null) => {
    for (const c of cs || []) {
      if (!c) continue
      const t = at(c)
      if (t > last) last = t
      if (seen !== undefined && t > seen) unread++
      walk(c.direct_replies)
    }
  }
  walk(root?.direct_replies)
  if (seen !== undefined) unread = Math.max(unread, newest.filter((t) => t > seen).length)
  return { last, unread }
}

// --- rooms this device has opened: one tap back, whatever Vibeshift features ---

export type Own = { id: string; title?: string; at: number; seen?: number }
const OWN = 'quilcast:rooms'
/** The rooms opened on this device, newest first, at most 50. Ids and names only, and both are public — which is
 *  why these sit in localStorage rather than the vault. `seen` is the newest message's time when last read. */
export const ownRooms = (): Own[] => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OWN) || '[]')
    return Array.isArray(v) ? v.filter((x): x is Own => typeof x?.id === 'string' && !!x.id && ROOM_ID.test(x.id)).slice(0, 50) : []
  } catch {
    return []
  }
}
/** Remember a room just opened, so it stays one tap away whether or not Vibeshift features it. Other tabs hear
 *  the event and update their lists. */
export const rememberRoom = (id: string, title?: string) => {
  const old = ownRooms().find((x) => x.id === id)
  const list = ownRooms().filter((x) => x.id !== id)
  list.unshift({ id, title: title || old?.title, at: Date.now(), ...(old?.seen !== undefined && { seen: old.seen }) })
  try {
    localStorage.setItem(OWN, JSON.stringify(list.slice(0, 50)))
    dispatchEvent(new Event('rooms'))
  } catch {}
}
/** Note the newest message read while the room is open (Farcaster epoch seconds), which is what "new" counts
 *  against later. Only moves forward, and stays quiet when there's nothing to advance. */
export const markSeen = (id: string, at: number) => {
  const list = ownRooms()
  const old = list.find((x) => x.id === id)
  if (!old || (old.seen !== undefined && old.seen >= at)) return
  const out = list.map((x) => (x.id === id ? { ...x, seen: at } : x))
  try {
    localStorage.setItem(OWN, JSON.stringify(out))
    dispatchEvent(new Event('rooms'))
  } catch {}
}
// --- a gated room made on Vibeshift: it can't be made from here (Vibeshift creates rooms only on its own site), so
// /rooms remembers when the account went there and picks the new room's root cast up off the node on the way back ---

const HANDOFF = 'quilcast:roomhandoff'
/** When `fid` went to Vibeshift to make a room (ms), or 0: none, another account's, or a day old. */
const handoffOf = (fid: number) => {
  try {
    const [f, at] = (localStorage.getItem(HANDOFF) || '').split(':').map(Number)
    return f === fid && Date.now() - at <= 864e5 ? at : 0
  } catch {
    return 0
  }
}
/** Note that `fid` went to Vibeshift to make a room; a trip still being waited on keeps its start, so a room made on
 *  the first one still counts. */
export const noteHandoff = (fid?: number) => {
  try {
    if (fid && !handoffOf(fid)) localStorage.setItem(HANDOFF, `${fid}:${Date.now()}`)
  } catch {}
}
/** The rooms among `messages` (the node's casts of `fid`) whose root went out from `since` on (ms, five minutes'
 *  slack for clocks), newest first. */
export const roomsSince = (messages: any[], fid: number, since: number) =>
  messages.flatMap((m) => {
    const p = fromNode(m)
    if (!p || p.fid !== fid || m.data.castAddBody.parentCastId || !p.text.startsWith(ROOM_PREFIX) || (p.at + 1609459200) * 1000 < since - 300e3) return []
    return [{ id: `${fid}.0x${p.hash}`, title: p.text.slice(ROOM_PREFIX.length).trim(), at: p.at }]
  }).sort((a, b) => b.at - a.at)
/** After `fid`'s trip to Vibeshift, look at its newest casts for the room made there and put it under Your rooms.
 *  Done once a new room turns up, or after a day of none. */
export async function pickUpRooms(fid: number, get: (path: string, q: Record<string, string | number>) => Promise<any>) {
  const since = handoffOf(fid)
  if (!since) return
  const found = roomsSince((await get('/v1/castsByFid', { fid, pageSize: 100, reverse: 'true' }).catch(() => null))?.messages || [], fid, since)
  // a room already listed (a Quilcast room made a moment before) isn't the one being waited for
  const known = new Set(ownRooms().map((x) => x.id))
  const fresh = found.filter((r) => !known.has(r.id))
  if (!fresh.length) return
  for (const r of fresh.reverse()) rememberRoom(r.id, r.title)
  try {
    localStorage.removeItem(HANDOFF)
  } catch {}
}
/** Take a room off the device's list (opening it again puts it back). */
export const forgetRoom = (id: string) => {
  const list = ownRooms().filter((x) => x.id !== id)
  try {
    localStorage.setItem(OWN, JSON.stringify(list))
    dispatchEvent(new Event('rooms'))
  } catch {}
}
