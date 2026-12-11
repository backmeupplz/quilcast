// rooms.ts join: a direct join against a stand-in Vibeshift that checks the signed proof the way the integration doc
// describes it (https://vibeshift.onchain.cooking/rooms/INTEGRATION.md, "Check access requirements"), then seals a
// room key to the device key for the claim.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ed25519 } from '@noble/curves/ed25519.js'

// just enough IndexedDB for the device key (as in keys.test.ts)
const vault = new Map<string, any>()
const db = {
  createObjectStore() {},
  transaction() {
    const t: any = {}
    let open = 0
    const run = (f: () => unknown) => {
      const r: any = {}
      open++
      setTimeout(() => ((r.result = f()), r.onsuccess?.(), --open === 0 && setTimeout(() => open === 0 && t.oncomplete?.())))
      return r
    }
    t.objectStore = () => ({ get: (k: string) => run(() => vault.get(k)), put: (v: unknown, k: string) => run(() => void vault.set(k, v)) })
    return t
  },
}
const calls: any[] = []
let answer: (body: any) => [number, object]
Object.assign(globalThis, {
  location: { origin: 'https://quilcast.com' },
  indexedDB: { open: () => { const r: any = { result: db }; setTimeout(() => (r.onupgradeneeded?.(), r.onsuccess?.())); return r } },
  fetch: async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/rooms/connect')
    const body = JSON.parse(String(init.body))
    calls.push(body)
    const [status, j] = await answer(body)
    return new Response(JSON.stringify(j), { status })
  },
})
const { claim, join, lockOf, onVibeshift, b64u, unb64u } = await import('./rooms.ts')

const priv = new Uint8Array(32).fill(7)
const signer = { pub: ed25519.getPublicKey(priv), sign: async (m: Uint8Array) => ed25519.sign(m, priv) }
const room = '7.0xabababababababababababababababababababab'
const roomKey = new Uint8Array(32).fill(9)
const unhex = (s: string) => Uint8Array.from(Buffer.from(s.slice(2), 'hex'))

/** Vibeshift's side: the proof checked as documented; `password` when the room has one. */
const vibeshift = (password?: string) => async (b: any): Promise<[number, object]> => {
  if (b.action === 'claim') {
    const dev = await crypto.subtle.importKey('spki', unb64u(calls[0].deviceKey), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
    const sealedKey = b64u(new Uint8Array(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, dev, roomKey)))
    return [200, { sealedKeys: [{ version: 1, sealedKey }], sealedKey }]
  }
  assert.equal(b.action, 'join')
  const p = b.proof
  const signed = JSON.stringify(['vibeshift-room-admit-v1', 'https://vibeshift.onchain.cooking', 'https://quilcast.com', b.room, b.fid, b.deviceKey, p.keyOn, p.signer, p.nonce, p.expiresAt])
  assert.ok(ed25519.verify(unhex(p.signature), new TextEncoder().encode(signed), unhex(p.signer)), 'the proof verifies')
  assert.equal(p.keyOn, 'hypersnap')
  assert.equal(typeof b.fid, 'number')
  assert.ok(Number.isInteger(p.expiresAt) && p.expiresAt > Date.now() && p.expiresAt <= Date.now() + 120_000)
  assert.equal(unb64u(p.nonce).length, 16)
  assert.ok(!JSON.stringify(p).includes('hunter2'), 'the password stays out of the proof')
  if (password && b.password !== password) return [403, { error: b.password ? 'Wrong password.' : 'This room needs a password.', code: b.password ? 'room_password_incorrect' : 'room_password_required' }]
  return [201, { id: 'r1', claimToken: 'ct', expiresIn: 300, approved: true }]
}

test('an open room joins straight away: the signed proof checks out and the key unwraps here', async () => {
  calls.length = 0
  answer = vibeshift()
  assert.deepEqual(await join(42, room, signer), { 1: b64u(roomKey) })
  assert.deepEqual(calls.map((c) => c.action), ['join', 'claim'])
  assert.deepEqual([calls[1].id, calls[1].claimToken], ['r1', 'ct'])
})

test('a password room asks, turns a wrong one away, and takes the right one; each try signs a new nonce', async () => {
  calls.length = 0
  answer = vibeshift('hunter2')
  await assert.rejects(join(42, room, signer), (e: any) => e.code === 'room_password_required')
  await assert.rejects(join(42, room, signer, 'nope'), (e: any) => e.code === 'room_password_incorrect' && e.message === 'Wrong password.')
  assert.deepEqual(await join(42, room, signer, 'hunter2'), { 1: b64u(roomKey) })
  assert.equal(new Set(calls.filter((c) => c.action === 'join').map((c) => c.proof.nonce)).size, 3)
})

test("a gated room points at Vibeshift's page, and only at Vibeshift", async () => {
  answer = async () => [403, { error: 'Join on Vibeshift first.', code: 'room_host_join_required', joinUrl: 'https://vibeshift.onchain.cooking/rooms?room=x' }]
  await assert.rejects(join(42, room, signer), (e: any) => e.joinUrl === 'https://vibeshift.onchain.cooking/rooms?room=x')
  answer = async () => [403, { error: 'Nope.', code: 'room_host_join_required', joinUrl: 'https://evil.example/rooms' }]
  await assert.rejects(join(42, room, signer), (e: any) => e.code === 'room_host_join_required' && e.joinUrl === undefined)
})

test("the approval page opens on Vibeshift, whatever host its answer named", async () => {
  calls.length = 0
  const sealing = vibeshift()
  answer = async (b) => (b.action === 'start' ? [201, { id: 'r2', claimToken: 'ct', expiresIn: 300, approvalUrl: 'https://0.0.0.0:3000/rooms/connect?id=r2' }] : sealing(b))
  const opened: string[] = []
  assert.deepEqual(await claim(42, room, (u) => opened.push(u)), { 1: b64u(roomKey) })
  assert.deepEqual(opened, ['https://vibeshift.onchain.cooking/rooms/connect?id=r2'])
})

test('an approval URL that would still lead off Vibeshift is refused', () => {
  assert.equal(onVibeshift('https://0.0.0.0:3000//evil.example/x?id=1'), 'https://vibeshift.onchain.cooking//evil.example/x?id=1')
  assert.throws(() => onVibeshift('x:.evil.example/phish'))
  assert.throws(() => onVibeshift('mailto:a@evil.example'))
})

// #1498: what Vibeshift actually answers (probed 2026-12-11). "Not enabled" comes with no code, on join and on start
// alike, so both in-app ways in are shut; a bad proof is a code-less 403 as well, and stays an ordinary refusal
test('a room whose creator never enabled Quilcast is told apart from refusals that can pass', async () => {
  const notEnabled = async (): Promise<[number, object]> => [403, { error: 'The creator has not enabled this client for this room.' }]
  answer = notEnabled
  await assert.rejects(join(42, room, signer), (e: any) => lockOf(e) === 'client')
  await assert.rejects(claim(42, room, () => assert.fail('no approval page')), (e: any) => e.status === 403 && lockOf(e) === 'client')
  for (const [status, body, want] of [
    [403, { error: 'This room connection is unavailable for your account.' }, undefined],
    [403, { error: 'This room is invite-only.', code: 'room_invite_only' }, 'invite'],
    [403, { error: 'No.', code: 'room_wallet_requirement' }, 'wallet'],
    [403, { error: 'No.', code: 'room_host_join_required', joinUrl: 'https://vibeshift.onchain.cooking/rooms?room=x' }, 'gated'],
    [409, { error: 'Closed.', code: 'room_signups_closed' }, 'closed'],
    [403, { error: 'Banned.', code: 'room_banned' }, 'banned'],
    [409, { error: 'Paused.', code: 'room_moderation_paused' }, 'paused'],
    [403, { error: 'Wrong password.', code: 'room_password_incorrect' }, undefined],
    [429, { error: 'Slow down.', code: 'room_password_rate_limited' }, undefined],
    [503, { error: 'Try later.', code: 'room_wallet_verification_unavailable' }, undefined],
    [503, { error: 'The creator has not enabled this client for this room.' }, undefined],
    [403, { error: 'Odd.', code: 'toString' }, undefined],
  ] as const) {
    answer = async () => [status, body]
    await assert.rejects(join(42, room, signer), (e: any) => lockOf(e) === want, `${status} ${JSON.stringify(body)}`)
  }
  // a dropped connection has no status at all
  assert.equal(lockOf(new Error('Failed to fetch')), undefined)
})
