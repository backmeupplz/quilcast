// Rooms Quilcast hosts (server/roomhost.mjs with src/roomhost.ts): a room made, joined, banned and rotated by three
// accounts with real keys, against a stand-in node, and what the server can't do (seal to a device of its own choosing).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { b64u, openSealed } from '../src/rooms.ts'
import { bannedAt, fullSigners, hostedSlug, newKey, plan, proofBody, sealTo, verifyDevice } from '../src/roomhost.ts'
import { connect, descriptor, dropRoomHost, hostOp, loadRoomHost, roomInfo } from './roomhost.mjs'
import { signed } from './testkit.mjs'

const SITE = 'https://quilcast.test'
const hex = (b) => Buffer.from(b).toString('hex')
const acct = (fid) => {
  const sk = ed25519.utils.randomSecretKey()
  return { fid, sk, pub: '0x' + hex(ed25519.getPublicKey(sk)) }
}
const [A, B, C] = [acct(1), acct(2), acct(3)]
// B has X crossposting on: a cast-only key Quilcast's server holds, which must never vouch for a device
const Bx = acct(2)
const signersAnswer = (fid) => ({ signers: [...[A, B, C].filter((a) => a.fid === fid).map((a) => ({ key: a.pub })), ...(fid === 2 ? [{ key: Bx.pub, scopes: ['MESSAGE_TYPE_CAST_ADD'] }] : [])] })
const roots = new Map()
const node = createServer((q, r) => {
  const u = new URL(q.url, 'http://x')
  r.setHeader('content-type', 'application/json')
  const fid = Number(u.searchParams.get('fid'))
  if (u.pathname === '/v1/signersByFid') return r.end(JSON.stringify(signersAnswer(fid)))
  if (u.pathname === '/v1/castById') {
    const c = roots.get(`${fid}:${u.searchParams.get('hash')}`)
    return c ? r.end(JSON.stringify({ data: { fid, type: 'MESSAGE_TYPE_CAST_ADD', castAddBody: c } })) : ((r.statusCode = 404), r.end('{}'))
  }
  r.statusCode = 404
  r.end('{}')
})
await new Promise((ok) => node.listen(0, '127.0.0.1', ok))
const NODE = `http://127.0.0.1:${node.address().port}`
await loadRoomHost(await mkdtemp(join(tmpdir(), 'qc-rooms-')), SITE)
test.after(() => node.close())

const req = (body, headers = {}) => Object.assign([JSON.stringify(body)], { headers })
const op = (a, name, body) => hostOp(req(body, { 'x-fid': String(a.fid), ...signed(a.sk, `quilcast-room-${name}`, a.fid, JSON.stringify(body)) }), name, NODE)
const device = async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['encrypt', 'decrypt'])
  return { pair, spki: b64u(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))) }
}
const proof = (a, room, spki, sk = a.sk) => {
  const ts = Date.now()
  return { key: '0x' + hex(ed25519.getPublicKey(sk)), ts, sig: hex(ed25519.sign(Buffer.from(`quilcast-room-device:${a.fid}:${ts}:${proofBody(room, spki)}`), sk)) }
}
const signersOf = async (fid) => fullSigners(signersAnswer(fid))
const start = async (a, room, d, p = proof(a, room, d.spki)) => connect(req({ action: 'start', room, fid: a.fid, deviceKey: d.spki, proof: p }), NODE)
const claim = (s) => connect(req({ action: 'claim', id: s.body.id, claimToken: s.body.claimToken }), NODE)

/** A room by A: reserved, cast (on the stand-in node), activated with A's first device and its first key. */
async function makeRoom(open, n) {
  const { slug, descriptor: url } = await op(A, 'reserve', { name: 'Test room', open })
  assert.equal(url, `${SITE}/farcaster-rooms/v1/${slug}.json`)
  assert.equal(descriptor(slug), null, 'no descriptor before the cast')
  const hash = '0x' + String(n).repeat(40).slice(0, 40)
  roots.set(`1:${hash}`, { text: 'Vibeshift room: Test room', embeds: [{ url }], parentCastId: null })
  const room = `1.${hash}`
  const d = await device()
  // a cast that isn't this room's is refused: someone else's descriptor, a reply, another account's cast
  roots.set(`1:0x${'e'.repeat(40)}`, { text: 'Vibeshift room: Test room', embeds: [{ url: `${SITE}/farcaster-rooms/v1/${'x'.repeat(22)}.json` }] })
  await assert.rejects(op(A, 'activate', { slug, hash: '0x' + 'e'.repeat(40), device: d.spki, proof: proof(A, `1.0x${'e'.repeat(40)}`, d.spki) }), /isn't this room's/)
  await op(A, 'activate', { slug, hash, device: d.spki, proof: proof(A, room, d.spki) })
  assert.deepEqual(descriptor(slug), { type: 'farcaster-room', version: 1, roomId: room, currentKeyVersion: 1, joinUrl: `${SITE}/rooms/${room}`, connectUrl: `${SITE}/api/roomhost/connect` })
  // the room page finds it from the root cast's one descriptor embed on our own origin
  assert.equal(hostedSlug({ embeds: [{ url }] }, SITE), slug)
  assert.equal(hostedSlug({ embeds: [{ url }] }, 'https://elsewhere.example'), undefined)
  assert.equal(hostedSlug({ embeds: [{ url }, { url }] }, SITE), undefined)
  return { room, d, ks: { 1: newKey() } }
}

test('an open room: a verified join is let in by the creator’s device, the member opens the same key', async () => {
  const { room, d: a1, ks } = await makeRoom(true, 1)
  const b1 = await device()
  const s = await start(B, room, b1)
  assert.equal(s.body.kind, 'join')
  assert.equal((await claim(s)).status, 202, 'waits for the creator')
  const inbox = await op(A, 'inbox', { room, device: a1.spki })
  assert.equal(inbox.creator, true)
  const p = await plan(inbox, ks, true, room, signersOf)
  assert.deepEqual([p.grants.length, p.deny, p.ask], [1, [], []])
  await op(A, 'grant', { room, ...p })
  const c = await claim(s)
  assert.equal(c.status, 200)
  assert.deepEqual(await openSealed(b1.pair.privateKey, c.body.sealedKeys), ks)
  await assert.rejects(claim(s), /no such request/, 'a claim is used once')
  assert.equal(roomInfo(room).members, 2)
})

test('the server can’t get a key sealed to a device of its choosing', async () => {
  const { room, ks } = await makeRoom(true, 2)
  const mine = await device()
  const theirs = await device()
  const p = proof(B, room, mine.spki)
  // the right signature over another device key, a key the node doesn't list for the account, another account's key
  const stranger = ed25519.utils.randomSecretKey()
  for (const [deviceKey, pr, fid] of [[theirs.spki, p, B.fid], [mine.spki, proof(B, room, mine.spki, stranger), B.fid], [mine.spki, proof(C, room, mine.spki), B.fid]])
    assert.equal(await verifyDevice(fid, room, deviceKey, pr, await signersOf(fid)), false)
  assert.equal(await verifyDevice(B.fid, room, mine.spki, p, await signersOf(B.fid)), true)
  assert.equal(await verifyDevice(B.fid, room + 'x', mine.spki, p, await signersOf(B.fid)), false, 'bound to its room')
  // an inbox the server made up (a swapped device, a stale entry for anyone): nothing is sealed, the request is denied
  const forged = { version: 1, member: true, creator: true, sealed: [], requests: [{ id: 'x', fid: B.fid, deviceKey: theirs.spki, proof: p, kind: 'join', at: 0 }], stale: [{ fid: B.fid, deviceKey: theirs.spki, proof: p, have: [] }] }
  const out = await plan(forged, ks, true, room, signersOf)
  assert.deepEqual([out.grants, out.deny], [[], ['x']])
  // and a device key that isn't an RSA-OAEP key of the right size gets nothing sealed to it
  assert.deepEqual(await sealTo('AAAA', ks), [])
  // B's cast-only key (X crossposting's, held by Quilcast's server) vouches for nothing, here or at the server
  const byCastKey = proof(B, room, theirs.spki, Bx.sk)
  assert.equal(await verifyDevice(B.fid, room, theirs.spki, byCastKey, await signersOf(B.fid)), false)
  await assert.rejects(start(B, room, theirs, byCastKey), /doesn't belong/)
  const viaCastKey = await plan({ ...forged, requests: [{ ...forged.requests[0], proof: byCastKey }], stale: [{ fid: B.fid, deviceKey: theirs.spki, proof: byCastKey, have: [] }] }, ks, true, room, signersOf)
  assert.deepEqual([viaCastKey.grants, viaCastKey.deny], [[], ['x']])
  // a node that can't be asked: nothing granted, nothing denied, it waits for the next round
  const real = { ...forged, requests: [{ ...forged.requests[0], deviceKey: mine.spki }] }
  const later = await plan(real, ks, true, room, async () => Promise.reject(new Error('down')))
  assert.deepEqual([later.grants, later.deny, later.ask], [[], [], []])
})

test('a ban moves the key on: the others get the new version, the banned account gets nothing and can’t ask again', async () => {
  const { room, d: a1, ks } = await makeRoom(true, 3)
  const [b1, c1] = [await device(), await device()]
  const [sb, sc] = [await start(B, room, b1), await start(C, room, c1)]
  await op(A, 'grant', { room, ...(await plan(await op(A, 'inbox', { room, device: a1.spki }), ks, true, room, signersOf)) })
  assert.equal((await claim(sb)).status, 200)
  assert.equal((await claim(sc)).status, 200)
  // the creator's device makes key 2, then bans
  ks[2] = newKey()
  assert.deepEqual(await op(A, 'ban', { room, fid: C.fid, device: a1.spki }), { version: 2 })
  const inbox = await op(A, 'inbox', { room, device: a1.spki })
  assert.deepEqual(inbox.stale.map((d) => d.fid), [B.fid], 'C is out; A’s own device has key 2')
  // even if the server listed C's device as short of key 2, the creator's own ban list keeps it from C
  const lying = { ...inbox, stale: [...inbox.stale, { fid: C.fid, deviceKey: c1.spki, proof: proof(C, room, c1.spki), have: [1] }] }
  const p = await plan(lying, ks, true, room, signersOf, [C.fid])
  assert.deepEqual(p.grants.map((g) => [g.fid, g.sealed.map((s) => s.version)]), [[B.fid, [2]]])
  await op(A, 'grant', { room, ...p })
  const bi = await op(B, 'inbox', { room, device: b1.spki })
  assert.deepEqual(await openSealed(b1.pair.privateKey, bi.sealed), { 2: ks[2] })
  await op(B, 'grant', { room, collected: b1.spki })
  assert.deepEqual((await op(B, 'inbox', { room, device: b1.spki })).sealed, [], 'collected')
  await assert.rejects(start(C, room, c1), /can’t join/)
  assert.deepEqual(roomInfo(room).banned.map((b) => b.fid), [C.fid])
  // readers leave out what a banned account posts after its ban (it can still sign with key 1), not what came before
  const ban = roomInfo(room).banned
  const now = Math.floor(Date.now() / 1000) - 1609459200
  assert.deepEqual([bannedAt(ban, C.fid, now + 5), bannedAt(ban, C.fid, now - 600), bannedAt(ban, B.fid, now + 5)], [true, false, false])
  // only the creator bans
  await assert.rejects(op(B, 'ban', { room, fid: A.fid }), /Only the room/)
})

test('an approval room asks the creator; a no ends the request; a new device is let in by you or the creator', async () => {
  const { room, d: a1, ks } = await makeRoom(false, 4)
  const b1 = await device()
  const s = await start(B, room, b1)
  const p = await plan(await op(A, 'inbox', { room, device: a1.spki }), ks, false, room, signersOf)
  assert.deepEqual([p.grants, p.ask.map((q) => q.fid)], [[], [B.fid]])
  await op(A, 'grant', { room, deny: [p.ask[0].id] })
  assert.equal((await claim(s)).status, 403)
  // asked again and let in by hand
  const s2 = await start(B, room, b1)
  const q = (await op(A, 'inbox', { room, device: a1.spki })).requests[0]
  await op(A, 'grant', { room, grants: [{ id: q.id, sealed: await sealTo(q.deviceKey, ks) }] })
  assert.equal((await claim(s2)).status, 200)
  // B's second device: a device request, which B's first device sees and the creator doesn't
  const b2 = await device()
  const s3 = await start(B, room, b2)
  assert.equal(s3.body.kind, 'device')
  // both B's own device and the creator see it (B may have no keyed device left); in an approval room neither lets it in
  // on its own
  assert.deepEqual((await op(A, 'inbox', { room, device: a1.spki })).requests.map((r) => [r.fid, r.kind]), [[B.fid, 'device']])
  const own = (await op(B, 'inbox', { room, device: b1.spki })).requests
  assert.deepEqual(own.map((r) => r.kind), ['device'])
  assert.deepEqual((await plan(await op(B, 'inbox', { room, device: b1.spki }), ks, false, room, signersOf)).ask.length, 1, 'asks B, never automatic')
  // another member can't let B's device in for B
  await op(C, 'grant', { room, grants: [{ id: own[0].id, sealed: await sealTo(own[0].deviceKey, ks) }] })
  assert.equal((await claim(s3)).status, 202)
  await op(B, 'grant', { room, grants: [{ id: own[0].id, sealed: await sealTo(own[0].deviceKey, ks) }] })
  const c = await claim(s3)
  assert.deepEqual(await openSealed(b2.pair.privateKey, c.body.sealedKeys), ks)
  assert.equal((await op(B, 'inbox', { room, device: b1.spki })).known, true)
  // B lost its keys (signed out of both devices): a new device asks, which the creator can answer, since B can't
  const b3 = await device()
  assert.equal((await op(B, 'inbox', { room, device: b3.spki })).known, false, 'the room doesn’t know this device')
  const s4 = await start(B, room, b3)
  assert.equal(s4.body.kind, 'device')
  const forCreator = await plan(await op(A, 'inbox', { room, device: a1.spki }), ks, false, room, signersOf)
  assert.deepEqual(forCreator.ask.map((q) => [q.fid, q.kind]), [[B.fid, 'device']])
  await op(A, 'grant', { room, grants: [{ id: forCreator.ask[0].id, sealed: await sealTo(b3.spki, ks) }] })
  assert.deepEqual(await openSealed(b3.pair.privateKey, (await claim(s4)).body.sealedKeys), ks)
  // one account can't fill a room's requests: three waiting at most
  for (let i = 0; i < 3; i++) await start(C, room, await device())
  await assert.rejects(start(C, room, await device()), /Too many/)
  // B leaves; the creator can't
  await op(B, 'leave', { room })
  assert.equal(roomInfo(room).members, 1)
  await assert.rejects(op(A, 'leave', { room }), /can’t leave/)
})

test('signed calls only, and deleting the account closes its rooms', async () => {
  const { room } = await makeRoom(true, 5)
  // a call signed for another account, or by a key the node doesn't list
  await assert.rejects(hostOp(req({ room }, { 'x-fid': '1', ...signed(B.sk, 'quilcast-room-inbox', 1, JSON.stringify({ room })) }), 'inbox', NODE), /doesn't belong|Bad signature/)
  await assert.rejects(hostOp(req({ room }, { 'x-fid': '1' }), 'inbox', NODE), /missing auth/)
  await dropRoomHost(A.fid)
  assert.throws(() => roomInfo(room), /No such room/)
})
