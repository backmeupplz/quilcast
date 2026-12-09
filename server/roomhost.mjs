// Rooms Quilcast hosts itself (src/roomhost.ts): Vibeshift's room wire format (src/rooms.ts) with Quilcast as the room
// host, after Vibeshift's "independent room hosting" draft (vibeshift.onchain.cooking/miniapps/vibeshift/rooms/INTEGRATION.md).
// The room's keys never come here: the creator's browser makes them and seals them to each member's device itself.
// This server only keeps who's in the room, which devices asked, and the sealed keys waiting for a device to collect.
// What it can't do is swap a device: each device key comes with its owner's signature (their Farcaster key, over the
// room and the device key), and the browser that seals checks that signature and that key against the node itself.
//
//   GET  /farcaster-rooms/v1/<slug>.json   the room's descriptor, the URL the root cast embeds (public, no-cache)
//   GET  /api/roomhost/room/<room-id>      public: creator, name, who can join, key version, bans
//   POST /api/roomhost/connect             the draft's connect API: start (signed device key) and claim
//   POST /api/roomhost/<op>                signed by the account (x-key, x-ts, x-sig, as server/looks.mjs keySigned):
//        reserve {name, open}                  a descriptor for a room about to be cast
//        activate {slug, hash, device, proof}   the root cast is out: bind it, the creator's device is the first
//        inbox {room, device}                   what this account's device has to do or collect in the room
//        grant {room, grants, deny}             sealed keys for devices (the creator's, or your own other device)
//        ban {room, fid, device, unban?}        creator only: out of the room, and the key version moves on
//        leave {room}                           out of the room
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ed25519 } from '@noble/curves/ed25519.js'
import { ROOM_ID, ROOM_PREFIX } from '../src/shared.ts'
import { fail, fetchJson, parseJson, readJsonFile, readText, writeAtomic } from './net.mjs'
import { fullKeysOf, keySigned } from './looks.mjs'

let dir = ''
let SITE = ''
/** slug → room record; room id → slug */
const rooms = new Map()
const byRoom = new Map()
// one write at a time per room
const lines = new Map()
const locked = (slug, f) => {
  const run = (lines.get(slug) || Promise.resolve()).then(f, f)
  lines.set(slug, run.catch(() => {}))
  return run
}

const MAX_ROOMS = 20 // rooms an account can host
const MAX_PENDING = 200 // join and device requests waiting in one room
const MAX_MEMBERS = 500
const MAX_DEVICES = 5 // devices of one member
const TTL = 30 * 864e5 // a request (and its answer, until claimed) waits a month at most
const RESERVED_TTL = 864e5 // a descriptor not cast within a day goes
const SLUG = /^[A-Za-z0-9_-]{22}$/
const SPKI = /^[A-Za-z0-9_-]{200,1100}$/ // RSA 2048–4096 SPKI, unpadded base64url
const SEALED = /^[A-Za-z0-9_-]{300,700}$/ // an RSA-OAEP ciphertext of 256–512 bytes

export async function loadRoomHost(dataDir, site) {
  SITE = site
  await mkdir((dir = join(dataDir, 'roomhost')), { recursive: true })
  for (const f of await readdir(dir)) {
    const r = f.endsWith('.json') && (await readJsonFile(join(dir, f)))
    if (r?.slug) rooms.set(r.slug, r), r.room && byRoom.set(r.room, r.slug)
  }
}
const save = (r) => writeAtomic(join(dir, `${r.slug}.json`), JSON.stringify(r))
export const descriptorUrl = (slug) => `${SITE}/farcaster-rooms/v1/${slug}.json`
const roomOf = (id) => {
  const r = rooms.get(byRoom.get(id))
  if (!r) throw fail(404, 'No such room here.')
  return r
}
const hashOf = (s) => createHash('sha256').update(s).digest('base64url')

/** The draft's descriptor for a room that has its root cast; null while it doesn't. */
export function descriptor(slug) {
  const r = SLUG.test(slug) && rooms.get(slug)
  return r?.room ? { type: 'farcaster-room', version: 1, roomId: r.room, currentKeyVersion: r.version, joinUrl: `${SITE}/rooms/${r.room}`, connectUrl: `${SITE}/api/roomhost/connect` } : null
}

/** What anyone may know about a room: it's public on the network anyway, apart from the member count. */
export function roomInfo(id) {
  const r = roomOf(id)
  return { room: r.room, creator: r.creator, name: r.name, open: r.open, version: r.version, members: Object.keys(r.members).length, banned: Object.entries(r.banned).map(([fid, b]) => ({ fid: +fid, at: b.at })) }
}

/** A device's key, signed by its account: "quilcast-room-device:<fid>:<ts>:<body>", body {"room","deviceKey"}. The
 *  browser that seals checks it again on its own (src/roomhost.ts verifyDevice), so this only keeps junk out. */
async function checkProof(node, fid, room, deviceKey, p) {
  const key = String(p?.key || '').toLowerCase()
  const sig = String(p?.sig || '')
  const ts = Number(p?.ts)
  if (!SPKI.test(String(deviceKey)) || !/^0x[0-9a-f]{64}$/.test(key) || !/^[0-9a-f]{128}$/.test(sig) || !Number.isSafeInteger(ts)) throw fail(400, 'bad device')
  if (Math.abs(Date.now() - ts) > 300e3) throw fail(401, 'This request is out of date. Try again.')
  const body = JSON.stringify({ room, deviceKey })
  let ok = false
  try {
    ok = ed25519.verify(Buffer.from(sig, 'hex'), Buffer.from(`quilcast-room-device:${fid}:${ts}:${body}`), Buffer.from(key.slice(2), 'hex'))
  } catch {}
  if (!ok) throw fail(401, 'Bad signature.')
  if (!(await fullKeysOf(node, fid)).includes(key)) throw fail(403, "That key doesn't belong to this account.")
  return { key, ts, sig }
}

// a request waits its time; an answered one stays until it's claimed, a month at most
const sweep = (r) => {
  const now = Date.now()
  r.requests = r.requests.filter((q) => now - q.at < TTL)
}
const PER_ACCOUNT = 3 // requests one account may have waiting in a room

// --- the creator's ---

async function reserve(fid, b) {
  const name = typeof b?.name === 'string' ? b.name.replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, 80) : ''
  if (!name) throw fail(400, 'Give the room a name.')
  const now = Date.now()
  for (const [s, r] of rooms) if (!r.room && now - r.at > RESERVED_TTL) rooms.delete(s), await rm(join(dir, `${s}.json`), { force: true })
  if ([...rooms.values()].filter((r) => r.creator === fid).length >= MAX_ROOMS) throw fail(400, 'You host as many rooms as an account can.')
  const r = { slug: randomBytes(16).toString('base64url'), creator: fid, name, open: b.open !== false, at: now, version: 1, members: {}, banned: {}, requests: [] }
  await save(r)
  rooms.set(r.slug, r)
  return { slug: r.slug, descriptor: descriptorUrl(r.slug) }
}

async function activate(fid, b, node) {
  const r = rooms.get(String(b?.slug))
  if (!r || r.creator !== fid) throw fail(404, 'No such room here.')
  const hash = String(b.hash || '').toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(hash)) throw fail(400, 'bad hash')
  const room = `${fid}.${hash}`
  if (r.room) {
    if (r.room !== room) throw fail(409, 'This room is already cast.')
    return descriptor(r.slug)
  }
  // the root cast has to be the creator's, a room root, and carry this descriptor (and only it): the node says so
  const m = await fetchJson(`${node}/v1/castById?fid=${fid}&hash=${hash}`, 6000).catch(() => null)
  const body = m?.data?.castAddBody
  if (!body) throw fail(409, "The network hasn't got the room's cast yet. Try again in a moment.")
  const urls = (body.embeds || []).flatMap((e) => (typeof e?.url === 'string' ? [e.url] : []))
  if (Number(m.data.fid) !== fid || body.parentCastId || body.parentUrl || !String(body.text || '').startsWith(ROOM_PREFIX) || urls.filter((u) => u.includes('/farcaster-rooms/')).length !== 1 || !urls.includes(descriptorUrl(r.slug)))
    throw fail(400, "That cast isn't this room's.")
  if (byRoom.has(room)) throw fail(409, 'This room is already cast.')
  const proof = await checkProof(node, fid, room, b.device, b.proof)
  return locked(r.slug, async () => {
    Object.assign(r, { room, at: Date.now(), members: { [fid]: { at: Date.now(), devices: [{ key: b.device, proof, at: Date.now(), sealed: [], have: [1] }] } } })
    await save(r)
    byRoom.set(room, r.slug)
    return descriptor(r.slug)
  })
}

async function ban(fid, b) {
  const r = roomOf(String(b?.room))
  if (r.creator !== fid) throw fail(403, 'Only the room’s creator can do that.')
  const who = Number(b.fid)
  if (!Number.isSafeInteger(who) || who <= 0 || who === fid) throw fail(400, 'bad account')
  return locked(r.slug, async () => {
    if (b.unban === true) delete r.banned[who]
    else {
      // the key moves on with the ban, together, so nothing sealed after it reaches the banned account
      r.version++
      r.banned[who] = { at: Date.now(), version: r.version }
      // the creator's device that banned made the new key: it has it
      const d = r.members[fid].devices.find((d) => d.key === b.device)
      if (d) d.have = [...(d.have || []), r.version]
      delete r.members[who]
      r.requests = r.requests.filter((q) => q.fid !== who)
    }
    await save(r)
    return { version: r.version }
  })
}

// --- any account's ---

/** What `fid`'s device `device` has to do or collect in the room: the creator gets join requests and the devices that
 *  lack a key version, every member gets their own other devices' requests, and every device its sealed keys. */
async function inbox(fid, b) {
  const r = roomOf(String(b?.room))
  sweep(r)
  const me = r.members[fid]
  const creator = r.creator === fid
  const dev = me?.devices.find((d) => d.key === b.device)
  // the creator answers joins and members' new devices (a member who lost their keys); a member answers their own
  const want = (q) => q.state === 'pending' && (creator || (q.kind === 'device' && q.fid === fid && !!me))
  return {
    version: r.version,
    member: !!me,
    // whether this device is one the room knows (a member's device that lost its keys and asks again isn't)
    known: !!dev,
    creator,
    sealed: dev?.sealed || [],
    requests: r.requests.filter(want).map(({ id, fid, deviceKey, proof, kind, at }) => ({ id, fid, deviceKey, proof, kind, at })),
    // devices short of a key version: the creator seals those (after a ban's rotation, say)
    stale: creator ? Object.entries(r.members).flatMap(([f, m]) => m.devices.filter((d) => !(d.have || []).includes(r.version) && d.key !== b.device).map((d) => ({ fid: +f, deviceKey: d.key, proof: d.proof, have: d.have || [] }))) : [],
    people: creator ? Object.entries(r.members).map(([f, m]) => ({ fid: +f, at: m.at })) : undefined,
  }
}

const sealedList = (s) => (Array.isArray(s) ? s : []).filter((x) => Number.isSafeInteger(x?.version) && x.version > 0 && SEALED.test(String(x.sealedKey))).slice(0, 50).map((x) => ({ version: x.version, sealedKey: x.sealedKey }))

async function grant(fid, b) {
  const r = roomOf(String(b?.room))
  return locked(r.slug, async () => {
    sweep(r)
    const creator = r.creator === fid
    let n = 0
    for (const g of (Array.isArray(b.grants) ? b.grants : []).slice(0, 100)) {
      const sealed = sealedList(g?.sealed)
      if (!sealed.length) continue
      const q = g.id && r.requests.find((x) => x.id === g.id && x.state === 'pending')
      if (q) {
        // the creator lets accounts and their devices in; a member lets in only their own other devices
        if (!(creator || (q.kind === 'device' && q.fid === fid && r.members[fid]))) continue
        if (r.banned[q.fid] || (!r.members[q.fid] && Object.keys(r.members).length >= MAX_MEMBERS)) continue
        const m = (r.members[q.fid] ||= { at: Date.now(), devices: [] })
        m.devices = [...m.devices.filter((d) => d.key !== q.deviceKey), { key: q.deviceKey, proof: q.proof, origin: q.origin, at: Date.now(), sealed: [], have: sealed.map((x) => x.version) }].slice(-MAX_DEVICES)
        Object.assign(q, { state: 'granted', sealed })
        n++
      } else if (creator) {
        // a key version for a member's device that lacks it
        const d = r.members[Number(g.fid)]?.devices.find((d) => d.key === g.deviceKey)
        if (!d) continue
        d.sealed = [...d.sealed.filter((x) => !sealed.some((s) => s.version === x.version)), ...sealed].slice(-50)
        d.have = [...new Set([...(d.have || []), ...sealed.map((x) => x.version)])]
        n++
      }
    }
    for (const id of (Array.isArray(b.deny) ? b.deny : []).slice(0, 100)) {
      const q = r.requests.find((x) => x.id === id && x.state === 'pending')
      if (q && (creator || (q.kind === 'device' && q.fid === fid))) q.state = 'denied', n++
    }
    // a device that took its sealed keys has them; they can go
    if (typeof b.collected === 'string') {
      const d = r.members[fid]?.devices.find((d) => d.key === b.collected)
      if (d) d.sealed = []
    }
    await save(r)
    return { done: n }
  })
}

async function leave(fid, b) {
  const r = roomOf(String(b?.room))
  if (r.creator === fid) throw fail(400, 'The creator can’t leave their room.')
  return locked(r.slug, async () => {
    delete r.members[fid]
    r.requests = r.requests.filter((q) => q.fid !== fid)
    await save(r)
    return { left: true }
  })
}

// --- the draft's connect API ---

/** start: a device asks for the room's keys, its key signed by its account (src/roomhost.ts deviceProof); claim: the
 *  sealed keys once granted, which consumes the request. */
export async function connect(req, node) {
  const b = parseJson(await readText(req, 8000))
  if (b?.action === 'claim') {
    const r = rooms.get(byRoom.get(String(b.room || ''))) || [...rooms.values()].find((r) => r.requests.some((q) => q.id === b.id))
    const q = r?.requests.find((q) => q.id === b.id)
    if (!q || q.claim !== hashOf(String(b.claimToken || ''))) throw fail(404, 'no such request')
    if (q.state === 'pending') return { status: 202, body: { pending: true } }
    if (q.state === 'denied') return locked(r.slug, async () => ((r.requests = r.requests.filter((x) => x !== q)), await save(r), { status: 403, body: { error: 'The room’s creator said no.', code: 'room_join_denied' } }))
    return locked(r.slug, async () => {
      r.requests = r.requests.filter((x) => x !== q)
      await save(r)
      const top = Math.max(...q.sealed.map((x) => x.version))
      if (top < r.version) return { status: 409, body: { error: 'The room’s key changed. Ask again.', code: 'room_key_changed' } }
      return { status: 200, body: { sealedKeys: q.sealed, sealedKey: q.sealed.find((x) => x.version === top).sealedKey, currentKeyVersion: r.version } }
    })
  }
  if (b?.action !== 'start') throw fail(400, 'action is start or claim')
  const room = String(b.room || '')
  if (!ROOM_ID.test(room)) throw fail(400, 'bad room')
  const r = roomOf(room)
  const fid = Number(b.fid)
  if (!Number.isSafeInteger(fid) || fid <= 0) throw fail(400, 'bad fid')
  if (r.banned[fid]) throw fail(403, 'You can’t join this room.')
  const proof = await checkProof(node, fid, room, b.deviceKey, b.proof)
  return locked(r.slug, async () => {
    sweep(r)
    // asking again from the same device replaces the earlier ask
    r.requests = r.requests.filter((q) => !(q.fid === fid && q.deviceKey === b.deviceKey && q.state === 'pending'))
    if (r.requests.length >= MAX_PENDING || r.requests.filter((q) => q.fid === fid && q.state === 'pending').length >= PER_ACCOUNT) throw fail(429, 'Too many changes, try again in a few minutes.')
    const kind = r.members[fid] ? 'device' : 'join'
    const claimToken = randomBytes(24).toString('base64url')
    const q = { id: randomBytes(12).toString('base64url'), claim: hashOf(claimToken), fid, deviceKey: b.deviceKey, proof, origin: String(req.headers.origin || '').slice(0, 200), kind, state: 'pending', at: Date.now() }
    r.requests.push(q)
    await save(r)
    return { status: 200, body: { id: q.id, claimToken, kind, expiresIn: TTL / 1000, approvalUrl: `${SITE}/rooms/${room}` } }
  })
}

const OPS = { reserve, activate, inbox, grant, ban, leave }
/** POST /api/roomhost/<op>, signed by the account it names in x-fid. */
export async function hostOp(req, op, node) {
  if (!Object.hasOwn(OPS, op)) throw fail(404, 'not found')
  const fid = Number(req.headers['x-fid'])
  if (!Number.isSafeInteger(fid) || fid <= 0) throw fail(400, 'bad fid')
  const body = await readText(req, 300e3)
  await keySigned(req, `quilcast-room-${op}`, fid, body, node)
  return OPS[op](fid, parseJson(body), node)
}

/** Account deletion: the rooms it hosts close (their descriptors go), and it leaves the others. */
export async function dropRoomHost(fid) {
  let n = 0
  for (const r of [...rooms.values()]) {
    if (r.creator === fid) {
      rooms.delete(r.slug), byRoom.delete(r.room), await rm(join(dir, `${r.slug}.json`), { force: true }), n++
    } else if (r.members[fid] || r.requests.some((q) => q.fid === fid)) {
      await locked(r.slug, async () => {
        delete r.members[fid]
        r.requests = r.requests.filter((q) => q.fid !== fid)
        await save(r)
      })
    }
  }
  return n
}
