// Rooms Quilcast hosts itself (server/roomhost.mjs): the same encrypted messages as Vibeshift's rooms (src/rooms.ts),
// with no Vibeshift in the way. The creator's browser makes the room's keys and seals them to each member's device;
// the server only passes requests and sealed keys along. It can't slip in a device of its own: every device key is
// signed by its account's Farcaster key, and this browser checks that signature, and that the node lists the key for
// that account, before sealing anything to it. No DOM here, so node:test runs it (src/roomhost.test.ts).
import { b64u, unb64u } from './rooms.ts'

/** The slug of the room's descriptor on `origin` (Quilcast's own), when the root cast carries exactly one descriptor. */
export function hostedSlug(c: { embeds?: { url?: string }[] } | null | undefined, origin: string): string | undefined {
  const urls = (c?.embeds || []).flatMap((e) => (typeof e?.url === 'string' && e.url.includes('/farcaster-rooms/') ? [e.url] : []))
  if (urls.length !== 1) return undefined
  const m = urls[0].match(/^(https?:\/\/[^/]+)\/farcaster-rooms\/v1\/([A-Za-z0-9_-]{22})\.json$/)
  return m && m[1] === origin ? m[2] : undefined
}

/** What a device's account signs to have its key sealed to: the room and the device key. */
export const proofBody = (room: string, deviceKey: string) => JSON.stringify({ room, deviceKey })
export type Proof = { key: string; ts: number; sig: string }

/** The keys a node's /v1/signersByFid answer lists for vouching: not expired, and not cast-only (X crossposting's key,
 *  which Quilcast's own server holds, so it could sign for the account with it). */
export const fullSigners = (r: { signers?: { key?: string; expiresAt?: number; scopes?: unknown[] }[] } | null | undefined) =>
  (r?.signers || []).filter((s) => (!s.expiresAt || s.expiresAt * 1000 > Date.now()) && !(Array.isArray(s.scopes) && s.scopes.length === 1 && (s.scopes[0] === 'MESSAGE_TYPE_CAST_ADD' || s.scopes[0] === 1))).map((s) => String(s.key).toLowerCase())

/** Whether `proof` is `fid`'s signature over (room, deviceKey) with a key the node lists for `fid` (`signers`). */
export async function verifyDevice(fid: number, room: string, deviceKey: string, proof: Proof | undefined, signers: string[]) {
  if (!proof || !/^0x[0-9a-f]{64}$/.test(proof.key) || !/^[0-9a-f]{128}$/.test(proof.sig) || !signers.includes(proof.key)) return false
  const { ed25519 } = await import('@noble/curves/ed25519.js')
  const hex = (s: string) => Uint8Array.from(s.match(/../g)!, (x) => parseInt(x, 16))
  try {
    return ed25519.verify(hex(proof.sig), new TextEncoder().encode(`quilcast-room-device:${fid}:${proof.ts}:${proofBody(room, deviceKey)}`), hex(proof.key.slice(2)))
  } catch {
    return false
  }
}

/** A device's public key, only when it's what the connect flow says: RSA-OAEP, SHA-256, 2048–4096 bits, e = 65537. */
export async function devicePublic(spki: string): Promise<CryptoKey | null> {
  try {
    const k = await crypto.subtle.importKey('spki', unb64u(spki), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
    const a = k.algorithm as RsaHashedKeyAlgorithm
    return a.modulusLength >= 2048 && a.modulusLength <= 4096 && [...a.publicExponent].join() === '1,0,1' ? k : null
  } catch {
    return null
  }
}

/** The room keys of `versions` (all held when not given), each sealed to the device `spki`. */
export async function sealTo(spki: string, ks: Record<string, string>, versions?: number[]) {
  const pub = await devicePublic(spki)
  if (!pub) return []
  const out: { version: number; sealedKey: string }[] = []
  for (const v of versions ?? Object.keys(ks).map(Number)) {
    if (!ks[String(v)]) continue
    out.push({ version: v, sealedKey: b64u(new Uint8Array(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, unb64u(ks[String(v)])))) })
  }
  return out
}

export type Request = { id: string; fid: number; deviceKey: string; proof: Proof; kind: 'join' | 'device'; at: number }
export type Inbox = { version: number; member: boolean; known?: boolean; creator: boolean; sealed: { version: number; sealedKey: string }[]; requests: Request[]; stale: { fid: number; deviceKey: string; proof: Proof; have: number[] }[]; people?: { fid: number; at: number }[] }

/** What this device does with its inbox on its own: in a room anyone can join, the creator lets each verified request
 *  in (an account's, or a member's new device); devices that lack a key version get it. Requests that need a person
 *  (an approval room's, your own other device) come back in `ask`; ones that fail their check are denied, and ones
 *  whose account the node couldn't be asked about wait for the next round. `banned` is this device's own list of the
 *  accounts its creator removed, not the server's: nothing is sealed to them whatever the server lists. */
export async function plan(inbox: Inbox, ks: Record<string, string>, open: boolean, room: string, signersOf: (fid: number) => Promise<string[]>, banned: number[] = []) {
  const grants: { id?: string; fid?: number; deviceKey?: string; sealed: { version: number; sealedKey: string }[] }[] = []
  const deny: string[] = []
  const ask: Request[] = []
  const held = Object.keys(ks).map(Number)
  // undefined: the node couldn't say, so neither yes nor no yet
  const ok = async (fid: number, deviceKey: string, proof: Proof) => {
    const signers = await signersOf(fid).catch(() => undefined)
    return signers && verifyDevice(fid, room, deviceKey, proof, signers)
  }
  for (const q of inbox.requests) {
    const good = banned.includes(q.fid) ? false : await ok(q.fid, q.deviceKey, q.proof)
    if (good === undefined) continue
    if (!good) deny.push(q.id)
    else if (open && inbox.creator) {
      const sealed = await sealTo(q.deviceKey, ks)
      sealed.length ? grants.push({ id: q.id, sealed }) : deny.push(q.id)
    } else ask.push(q)
  }
  for (const d of inbox.stale) {
    const need = held.filter((v) => !d.have.includes(v))
    // checked again now: a key the account has since removed gets nothing new
    if (need.length && !banned.includes(d.fid) && (await ok(d.fid, d.deviceKey, d.proof))) grants.push({ fid: d.fid, deviceKey: d.deviceKey, sealed: await sealTo(d.deviceKey, ks, need) })
  }
  return { grants: grants.filter((g) => g.sealed.length), deny, ask }
}

/** A new room key: 32 random bytes, unpadded base64url. */
export const newKey = () => b64u(crypto.getRandomValues(new Uint8Array(32)))

/** Whether a message by `fid` at `at` (Farcaster seconds) is from after that account's ban, which readers don't show:
 *  a banned member can still sign casts with a key they kept, and the network takes them. */
export const bannedAt = (banned: { fid: number; at: number }[], fid: number, at: number) => banned.some((b) => b.fid === fid && (at + 1609459200) * 1000 >= b.at)
