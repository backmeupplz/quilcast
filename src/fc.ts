// Farcaster protocol bits: protobuf messages, signing, EIP-712.
// Field numbers follow hypersnap/proto/definitions/message.proto; the KEY_ADD
// layout is adapted from QuilibriumNetwork/quorum-shared (MIT).
import { ed25519 } from '@noble/curves/ed25519.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { blake3 } from '@noble/hashes/blake3.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { HDKey } from '@scure/bip32'
import { hex, type Ed } from './keys.ts'
import { asEmojis, MAX_EMBEDS, MENTION_NAME, mentionTries, SEND_EMOJIS } from './shared.ts'

export { hex }
export const unhex = (s: string) => {
  s = s.replace(/^0x/, '')
  return Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16))
}
const utf8 = (s: string) => new TextEncoder().encode(s)
export const concat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0))
  let o = 0
  for (const x of a) out.set(x, (o += x.length) - x.length)
  return out
}

// --- protobuf writer: varints and length-delimited fields are all we need ---

const varint = (v: number | bigint) => {
  let n = BigInt(v)
  const out: number[] = []
  while (n >= 0x80n) out.push(Number((n & 0x7fn) | 0x80n)), (n >>= 7n)
  out.push(Number(n))
  return Uint8Array.from(out)
}
type Field = [number, number | bigint | string | Uint8Array | number[] | undefined]
// numbers → varint, strings/bytes → length-delimited, arrays → packed varints
export const pb = (...fields: Field[]) =>
  concat(
    ...fields.flatMap(([f, v]) => {
      if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) return []
      if (typeof v === 'number' || typeof v === 'bigint') return [varint(f << 3), varint(v)]
      const b = typeof v === 'string' ? utf8(v) : Array.isArray(v) ? concat(...v.map(varint)) : v
      return [varint((f << 3) | 2), varint(b.length), b]
    }),
  )

export const MT = { CAST_ADD: 1, CAST_REMOVE: 2, REACTION_ADD: 3, REACTION_REMOVE: 4, LINK_ADD: 5, LINK_REMOVE: 6, VERIFICATION_ADD: 7, VERIFICATION_REMOVE: 8, USER_DATA_ADD: 11, KEY_ADD: 16, KEY_REMOVE: 17 }
// every message type a non-custody signer may sign (KEY_ADD/REMOVE excluded)
// the browser's signer may only do what the app does: casts, reactions, follows and profile edits
// (no verifications, username proofs, frame actions or storage lending)
export const SCOPES = [MT.CAST_ADD, MT.CAST_REMOVE, MT.REACTION_ADD, MT.REACTION_REMOVE, MT.LINK_ADD, MT.LINK_REMOVE, MT.USER_DATA_ADD]
export const SCOPES_VERSION = 2
/** What the signer may do once someone verifies a wallet address (write.ts ensureVerifier): asked for only then, so
 *  everyone else's key stays as narrow as above. */
export const VERIFY_SCOPES = [...SCOPES, MT.VERIFICATION_ADD, MT.VERIFICATION_REMOVE]

const castId = (fid: number, hash: string) => pb([1, fid], [2, unhex(hash)])
const BODY_FIELD: Record<number, number> = { 1: 5, 2: 6, 3: 7, 4: 7, 5: 14, 6: 14, 7: 9, 8: 10, 11: 12, 16: 19, 17: 20 }
// message timestamps and key deadlines count seconds from the Farcaster epoch (2021-01-01)
const fcNow = () => Math.floor(Date.now() / 1000) - 1609459200

export type CastRef = { fid: number; hash: string }
// parent is a cast (reply) or a channel URL; embeds are URLs or a quoted cast. `format` and `chain` are an article's
// (article.ts): format_version (field 9) and ChainCast (field 10; root absent at index 0). Nodes before the ChainedCasts
// feature take them as unknown fields of data_bytes, which envelope() always sends.
/** The most bytes a cast's text may take (a TEN_K_CAST). */
export const MAX_CAST_BYTES = 10_000
const castType = (n: number) => (n > 1024 ? 2 : n > 320 ? 1 : undefined)
export const castBody = (c: { text: string; mentions?: number[]; positions?: number[]; embeds?: (string | CastRef)[]; parent?: CastRef | string; format?: number; chain?: { root?: CastRef; index: number; count: number } }) => {
  // the composer's stickers in the text go out as inline custom emojis (url embeds, shared.ts emojiOf), in the slots
  // left (not in an article)
  if (SEND_EMOJIS && !c.format) {
    const e = asEmojis(c.text, c.positions || [], MAX_EMBEDS - (c.embeds?.length || 0), (c.embeds || []).flatMap((x) => (typeof x === 'string' ? [x] : [])))
    c = { ...c, text: e.text, positions: c.positions && e.positions, embeds: [...(c.embeds || []), ...e.emojis] }
  }
  return pb(
    [2, c.mentions],
    [3, typeof c.parent === 'object' ? castId(c.parent.fid, c.parent.hash) : undefined],
    [7, typeof c.parent === 'string' ? c.parent : undefined], // same position as @farcaster/core's oneof
    [4, c.text],
    [5, c.positions],
    ...(c.embeds || []).map((e): Field => [6, typeof e === 'string' ? pb([1, e]) : pb([2, castId(e.fid, e.hash)])]),
    // over 320 bytes must be marked LONG_CAST (up to 1024), over 1024 TEN_K_CAST (up to 10,000; Pro-only on Snapchain,
    // open to every fid on Hypersnap since its V21, 2026-10-23)
    [8, castType(new TextEncoder().encode(c.text).length)],
    // zeros left out, as protobuf writes them
    [9, c.format || undefined],
    [10, c.chain && pb([1, c.chain.root && castId(c.chain.root.fid, c.chain.root.hash)], [2, c.chain.index || undefined], [3, c.chain.count || undefined])],
  )
}
export const reactionBody = (type: 1 | 2, fid: number, hash: string) => pb([1, type], [2, castId(fid, hash)])
/** A reaction to a URL (a channel or a page) rather than a cast. */
export const reactionUrlBody = (type: 1 | 2, url: string) => pb([1, type], [3, url])
export const followBody = (fid: number) => pb([1, 'follow'], [3, fid])
export const userDataBody = (type: number, value: string) => pb([1, type], [2, value])
export const castRemoveBody = (hash: string) => pb([1, unhex(hash)])
/** An address linked to the account, with the address's own signature of verificationClaim(). The fields left out are
 *  zeros: a plain wallet (not a contract), on Ethereum. */
export const verificationAddBody = (addr: string, claimSig: string, blockHash: string) => pb([1, unhex(addr)], [2, unhex(claimSig)], [3, unhex(blockHash)])
export const verificationRemoveBody = (addr: string) => pb([1, unhex(addr)])

/** A raw ed25519 key as a signing key (tests, and accounts whose key the vault couldn't take). */
export const rawEd = (priv: Uint8Array): Ed => ({ pub: ed25519.getPublicKey(priv), sign: async (m) => ed25519.sign(m, priv) })

/** Sign MessageData with an ed25519 key, return the Message envelope and its hash. `after`: a Farcaster timestamp the
 *  message has to be newer than (a like, follow or profile field is replaced by the newest message about it, so a
 *  remove from a clock that runs behind would lose); nodes take up to 10 minutes ahead. A reaction, follow or verified
 *  address is also newer than the one signed before it: a like and its undo in the same second would tie, and a tie goes to the remove. */
let lastToggle = 0
// apart, as taking back a verification made on a clock that runs ahead mustn't push likes and follows ahead too
let lastVerification = 0
export async function envelope(type: number, fid: number, body: Uint8Array, key: Ed, after = 0) {
  const now = fcNow()
  let at = Math.min(Math.max(now, after + 1), now + 590)
  if (type >= MT.REACTION_ADD && type <= MT.LINK_REMOVE) at = lastToggle = Math.min(Math.max(at, lastToggle + 1), now + 590)
  if (type === MT.VERIFICATION_ADD || type === MT.VERIFICATION_REMOVE) at = lastVerification = Math.min(Math.max(at, lastVerification + 1), now + 590)
  return seal(type, fid, at, body, key)
}
async function seal(type: number, fid: number, at: number, body: Uint8Array, key: Ed) {
  const data = pb([1, type], [2, fid], [3, at], [4, 1], [BODY_FIELD[type], body])
  const hash = blake3(data, { dkLen: 20 })
  // hypersnap merges read `data` while hashing uses `data_bytes`: send both
  const msg = pb([1, data], [2, hash], [3, 1], [4, await key.sign(hash)], [5, 1], [6, key.pub], [7, data])
  return { msg, hash: hex(hash) }
}
/** A CastAdd signed with `at` (Unix ms, whole seconds) as its own timestamp, however far ahead: a scheduled cast, which
 *  our server submits once that time comes (server/scheduled.mjs). A node takes it from ten minutes before. */
export const castAt = (fid: number, body: Uint8Array, key: Ed, at: number) => seal(MT.CAST_ADD, fid, Math.floor(at / 1000) - 1609459200, body, key)

// --- Ethereum-style signing ---

const keys = new Map<string, Promise<Uint8Array>>()
/** Custody key derived the way Warpcast and Quorum do it (BIP-39 seed, m/44'/60'/0'/0/0), so phrases
 *  move between apps. The seed's PBKDF2 runs in WebCrypto: native, async, and cached per phrase, unless `keep` is
 *  false (a phrase someone typed in for one action). */
export function custodyKey(phrase: string, keep = true) {
  const p = phrase.trim().toLowerCase().split(/\s+/).join(' ').normalize('NFKD')
  const derive = async () => {
    const enc = new TextEncoder()
    const key = await crypto.subtle.importKey('raw', enc.encode(p), 'PBKDF2', false, ['deriveBits'])
    const seed = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-512', salt: enc.encode('mnemonic'), iterations: 2048 }, key, 512)
    return HDKey.fromMasterSeed(new Uint8Array(seed)).derive("m/44'/60'/0'/0/0").privateKey!
  }
  if (!keep) return keys.get(p) || derive()
  if (!keys.has(p)) keys.set(p, derive())
  return keys.get(p)!
}

const word = (v: number | bigint) => unhex(BigInt(v).toString(16).padStart(64, '0'))
const kstr = (s: string) => keccak_256(utf8(s))
export const address = (priv: Uint8Array) => '0x' + hex(keccak_256(secp256k1.getPublicKey(priv, false).slice(1)).slice(12))

export function ecSign(digest: Uint8Array, priv: Uint8Array) {
  const sig = secp256k1.Signature.fromBytes(secp256k1.sign(digest, priv, { prehash: false, format: 'recovered' }), 'recovered')
  return { rs: sig.toBytes('compact'), v: sig.recovery! }
}
const sign65 = (digest: Uint8Array, priv: Uint8Array) => {
  const { rs, v } = ecSign(digest, priv)
  return concat(rs, Uint8Array.of(v + 27))
}

// EIP-712 for the flat structs Farcaster signs (no nested structs), so a key here and an external wallet
// sign the very same object
type Member = { name: string; type: string }
export type Typed = { domain: { name: string; version: string; chainId?: number; verifyingContract?: string; salt?: string }; types: Record<string, Member[]>; primaryType: string; message: Record<string, any> }
const DOMAIN: Member[] = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }, { name: 'salt', type: 'bytes32' }]
const enc = (type: string, v: any): Uint8Array =>
  type.endsWith('[]') ? keccak_256(concat(...v.map((x: unknown) => enc(type.slice(0, -2), x))))
    : type === 'string' ? kstr(v) : type === 'bytes' ? keccak_256(unhex(v)) : word(BigInt(v))
const struct = (name: string, fields: Member[], v: Record<string, any>) =>
  keccak_256(concat(kstr(`${name}(${fields.map((f) => `${f.type} ${f.name}`).join(',')})`), ...fields.map((f) => enc(f.type, v[f.name]))))
export const hashTyped = (t: Typed) =>
  keccak_256(concat(Uint8Array.of(0x19, 1), struct('EIP712Domain', DOMAIN.filter((f) => f.name in t.domain), t.domain), struct(t.primaryType, t.types[t.primaryType], t.message)))

/** Whoever signs for the custody address: a key in this browser, or an external wallet. Signatures are 65 bytes, v = 27/28. */
/** `message`'s `local`: check a wallet's signature only on this device, never with the RPC (a secret like the drafts key,
 *  or a bearer token). `chain`: where the signature is checked, which a wallet switches to before it signs. */
export type Custody = { address: string; typed: (t: Typed) => Promise<Uint8Array>; message: (m: Uint8Array, o?: { local?: boolean; chain?: 10 }) => Promise<Uint8Array> }
export const keyCustody = (priv: Uint8Array): Custody => ({
  address: address(priv),
  typed: async (t) => sign65(hashTyped(t), priv),
  message: async (m) => sign65(keccak_256(concat(utf8(`\x19Ethereum Signed Message:\n${m.length}`), m)), priv),
})

const n = (name: string, type: string) => ({ name, type })
/** What Hypersnap's gasless key add signs (guard.ts keyRequest lets a mini app ask for exactly the KeyAdd, nothing more). */
export const KEY_ADD_DOMAIN = { name: 'Farcaster KeyAdd', version: '1', chainId: 1 }
export const KEY_ADD_TYPES: Record<string, Member[]> = {
  SignedKeyRequest: [n('requestFid', 'uint256'), n('key', 'bytes'), n('deadline', 'uint256')],
  KeyAdd: [n('fid', 'uint256'), n('key', 'bytes'), n('keyType', 'uint32'), n('scopes', 'uint32[]'), n('ttl', 'uint32'), n('nonce', 'uint32'), n('deadline', 'uint256')],
}

/** What a wallet signs to be linked to `fid` (hypersnap src/core/validations/verification.rs): no chain in the domain, a
 *  fixed salt instead. `blockHash` is a recent Ethereum block's. */
export const verificationClaim = (fid: number, addr: string, blockHash: string): Typed => ({
  domain: { name: 'Farcaster Verify Ethereum Address', version: '2.0.0', salt: '0xf2d857f4a3edcb9b78b4d503bfe733db1e3f6cdc2b7971ee739626c97e86a558' },
  primaryType: 'VerificationClaim',
  types: { VerificationClaim: [n('fid', 'uint256'), n('address', 'address'), n('blockHash', 'bytes32'), n('network', 'uint8')] },
  message: { fid, address: addr, blockHash, network: 1 },
})

export type KeyAuth = { nonce: number; deadline: number; ttl: number; scopes: number[]; metadata: Uint8Array; custodySig: Uint8Array }
/** KEY_ADD that registers `signer` for `fid` without an on-chain tx (Hypersnap gasless signers). */
export const keyAdd = async (fid: number, custody: Custody, signer: Ed, nonce: number, scopes = SCOPES) => keyAddMsg(fid, signer, await keyAddAuth(fid, custody, signer.pub, nonce, scopes))
/** The KEY_ADD itself: Hypersnap takes it only signed by the key it adds, so whoever holds that key sends it (this
 *  browser, or Quilcast's crossposting service, server/crosspost.mjs), with the custody's signatures from keyAddAuth. */
export const keyAddMsg = (fid: number, signer: Ed, a: KeyAuth) =>
  envelope(MT.KEY_ADD, fid, pb([1, signer.pub], [2, 1], [3, a.custodySig], [4, a.deadline], [5, a.nonce], [6, a.metadata], [7, 1], [9, a.scopes], [10, a.ttl]), signer)
/** The custody's say-so for adding `key` to `fid` with `scopes`, which a KEY_ADD carries. */
export async function keyAddAuth(fid: number, custody: Custody, key: Uint8Array, nonce: number, scopes = SCOPES): Promise<KeyAuth> {
  // Hypersnap checks the key request's deadline against the message timestamp (not the KeyAdd's), so it counts from the same epoch
  const deadline = fcNow() + 3600
  const ttl = 90 * 86400
  const skr = await custody.typed({
    domain: KEY_ADD_DOMAIN, primaryType: 'SignedKeyRequest',
    types: { SignedKeyRequest: KEY_ADD_TYPES.SignedKeyRequest },
    message: { requestFid: fid, key: '0x' + hex(key), deadline },
  })
  // abi.encode((uint256 requestFid, address requestSigner, bytes signature, uint256 deadline))
  const metadata = concat(word(32), word(fid), word(BigInt(custody.address)), word(128), word(deadline), word(65), skr, new Uint8Array(31))
  const custodySig = await custody.typed({
    domain: KEY_ADD_DOMAIN, primaryType: 'KeyAdd',
    types: { KeyAdd: KEY_ADD_TYPES.KeyAdd },
    message: { fid, key: '0x' + hex(key), keyType: 1, scopes, ttl, nonce, deadline },
  })
  return { nonce, deadline, ttl, scopes, metadata, custodySig }
}

// Farcaster's key contracts on Optimism, for the one on-chain key mini app webhooks are signed with
export const KEY_GATEWAY = '0x00000000fc56947c7e7183f8ca4b62398caadf0b'
export const KEY_REGISTRY = '0x00000000fc1237824fb747abde0ff18990e59b7e'
const selector = (sig: string) => keccak_256(utf8(sig)).slice(0, 4)

/** KeyGateway.add calldata registering `key` for the custody's own fid, with a SignedKeyRequest the custody
 *  signs for itself (requestFid = fid). `deadline` is in Unix seconds. */
export async function keyGatewayAdd(fid: number, custody: Custody, key: Uint8Array, deadline: number) {
  const sig = await custody.typed({
    domain: { name: 'Farcaster SignedKeyRequestValidator', version: '1', chainId: 10, verifyingContract: '0x00000000fc700472606ed4fa22623acf62c60553' },
    primaryType: 'SignedKeyRequest',
    types: { SignedKeyRequest: [n('requestFid', 'uint256'), n('key', 'bytes'), n('deadline', 'uint256')] },
    message: { requestFid: fid, key: '0x' + hex(key), deadline },
  })
  const metadata = concat(word(32), word(fid), word(BigInt(custody.address)), word(128), word(deadline), word(65), sig, new Uint8Array(31))
  // add(uint32 keyType = 1, bytes key, uint8 metadataType = 1, bytes metadata)
  return '0x' + hex(concat(selector('add(uint32,bytes,uint8,bytes)'), word(1), word(128), word(1), word(192), word(32), key, word(metadata.length), metadata))
}
/** KeyRegistry.remove calldata for a 32-byte key. */
export const keyRegistryRemove = (key: Uint8Array) => '0x' + hex(concat(selector('remove(bytes)'), word(32), word(32), key))

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** Base58 (Bitcoin alphabet), as Solana writes keys and signatures. */
export function base58(b: Uint8Array) {
  let s = ''
  for (let x = BigInt('0x0' + hex(b)); x > 0n; x /= 58n) s = B58[Number(x % 58n)] + s
  for (const byte of b) {
    if (byte) break
    s = '1' + s
  }
  return s
}

/** What the proof of work hashes, before its nonce. */
export const powPrefix = (custody: string, anchor: string) => concat(utf8('hyper.onboard.pow:'), unhex(custody), unhex(anchor))

/** Hypersnap native registration (NATIVE_ONBOARD, type 160): fid 0 and no signer; the custody signs a recent shard-0
 *  block and the proof of work, and the network assigns an FID from 2^32 (hypersnap docs/native-registration.md). */
export async function nativeOnboard(custody: Custody, height: number, anchor: string, nonce: Uint8Array, bits: number) {
  const commitment = sha256(concat(utf8('hyper.onboard.pow.commitment:'), nonce, word(bits).slice(28)))
  const sig = await custody.typed({
    domain: { name: 'HypersnapNativeOnboard', version: '1', chainId: 10 },
    primaryType: 'HyperNativeOnboard',
    types: { HyperNativeOnboard: [n('custody', 'address'), n('anchor_block_height', 'uint64'), n('anchor_block_hash', 'bytes32'), n('gate_commitment', 'bytes32')] },
    message: { custody: custody.address, anchor_block_height: height, anchor_block_hash: anchor, gate_commitment: '0x' + hex(commitment) },
  })
  const body = pb([1, unhex(custody.address)], [2, sig], [3, height], [4, unhex(anchor)], [5, pb([1, nonce], [2, bits])])
  const data = pb([1, 160], [3, fcNow()], [4, 1], [1160, body])
  const hash = blake3(data, { dkLen: 20 })
  return { msg: pb([1, data], [2, hash], [3, 1], [7, data]), hash: hex(hash) }
}

/** KEY_REMOVE signed by the signer itself (Hypersnap self-revocation): no custody signature needed. */
export const keyRemoveSelf = (fid: number, signer: Ed, nonce: number) =>
  envelope(MT.KEY_REMOVE, fid, pb([1, signer.pub], [3, 2], [4, fcNow() + 3600], [5, nonce]), signer)

/** Turn "@alice hi" into mention-free text plus byte positions (and the names as typed), resolving names via `lookup`: undefined means no such
 *  user, and a rejection (the node failed) leaves the whole "@name" as text rather than mentioning a shorter name. */
export async function mentions(text: string, lookup: (name: string) => Promise<number | undefined>, max = Infinity) {
  const out = { text: '', mentions: [] as number[], positions: [] as number[], names: [] as string[] }
  // each name is asked once per cast, however many mentions try it
  const asked = new Map<string, Promise<number | undefined>>()
  const ask = (n: string) => {
    n = n.toLowerCase()
    if (!asked.has(n)) asked.set(n, lookup(n))
    return asked.get(n)!
  }
  let last = 0
  for (const m of text.matchAll(new RegExp(`(^|\\s)@(${MENTION_NAME})`, 'g'))) {
    // past `max` mentions (a node takes 10 a cast), the rest stay as text
    if (out.mentions.length >= max) break
    // "@adam-" is adam- when that name exists, else adam followed by a "-"; never adam when asking about adam- failed
    let fid: number | undefined, name = ''
    try {
      for (name of mentionTries(m[2])) if ((fid = await ask(name))) break
    } catch {
      continue
    }
    if (!fid) continue
    const at = m.index! + m[1].length
    out.text += text.slice(last, at)
    out.mentions.push(fid)
    out.names.push(name)
    out.positions.push(utf8(out.text).length)
    last = at + name.length + 1
  }
  out.text += text.slice(last)
  return out
}
