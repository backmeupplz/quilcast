// The Rooms envelope against Vibeshift's own interoperability fixtures (their integration guide, "Interoperability
// test vectors"): both wire versions decrypt with the exact AAD the spec pins, mentions ride along the way their
// writer puts them, and everything that isn't an envelope doesn't parse.
import { strict as a } from 'node:assert'
import { test } from 'node:test'
import { activityOf, CONTENT_PREFIX, roomOfMessage, decrypt, encrypt, newestKey, newestRaw, openMessage, parseContent, parseEnvelope, noteHandoff, ownRooms, pickUpRooms, rememberRoom, repliesOf, roomsSince, withMentions, type RoomReply } from './rooms.ts'
import { isRoomMessage, isRoomRoot, ROOM_ID, ROOM_PREFIX, roomIdOf, roomName } from './shared.ts'

const ROOM = '7.0xabababababababababababababababababababab'
const KEY1 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
const KEY2 = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8'
const enc = new TextEncoder()

test('the spec fixtures decrypt with the pinned AAD', async () => {
  const e1 = parseEnvelope('vs-room:v1:AAECAwQFBgcICQoLD2e6d6rFpGniLLfZ3oYVHrM9zuDvqxbbGVMlzRjb0Ro')
  a.equal(e1?.v, 1)
  a.equal(e1?.key, 1)
  a.equal(e1?.room, undefined)
  a.deepEqual(await decrypt(e1!, ROOM, 42, undefined, { 1: KEY1 }), { text: 'Hello from Rooms' })

  const e2 = parseEnvelope(`vs-room:v2:${ROOM}:EBESExQVFhcYGRobaLiTfiBjc-AHPVUEpqfUQBnkuzZPcJSbVGH25jMtseoQAlnt:k2`)
  a.equal(e2?.v, 2)
  a.equal(e2?.key, 2)
  a.equal(e2?.room, ROOM)
  a.deepEqual(await decrypt(e2!, ROOM, 42, { fid: 11, hash: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, { 2: KEY2 }), { text: 'Hello after rotation' })
  // the AAD is over the canonical parent hash, however a node spelled it: without the 0x, or upper-case, still opens
  a.deepEqual(await decrypt(e2!, ROOM, 42, { fid: 11, hash: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, { 2: KEY2 }), { text: 'Hello after rotation' })
  a.deepEqual(await decrypt(e2!, ROOM, 42, { fid: 11, hash: '0xCDCDCDCDCDCDCDCDCDCDCDCDCDCDCDCDCDCDCDCD' }, { 2: KEY2 }), { text: 'Hello after rotation' })
  // v2 is bound to the cast it answers: another parent doesn't open, and neither does the wrong version
  a.equal(await decrypt(e2!, ROOM, 42, { fid: 12, hash: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, { 2: KEY2 }), null)
  a.equal(await decrypt(e2!, ROOM, 42, { fid: 11, hash: '0xddcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, { 2: KEY2 }), null)
  // the wrong version, or none, doesn't open either
  a.equal(await decrypt(e2!, ROOM, 42, { fid: 11, hash: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, { 1: KEY1 }), null)
  a.equal(await decrypt(e2!, ROOM, 42, { fid: 11, hash: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' }, {}), null)
  a.equal(await decrypt(e2!, ROOM, 42, undefined, { 2: KEY2 }), null)
})

test('v2 and rotated seals round-trip, v1 takes no parent', async () => {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const key = (b: Uint8Array) => Buffer.from(b).toString('base64url')
  const parent = { fid: 11, hash: '0x' + 'cd'.repeat(20) }
  const env2 = await encrypt(ROOM, 42, 3, raw, 'hello', parent)
  const e2 = parseEnvelope(env2)
  a.equal(e2?.v, 2)
  a.equal(e2?.key, 3)
  a.equal(e2?.room, ROOM)
  a.equal(env2.endsWith(':k3'), true)
  a.equal((await decrypt(e2!, ROOM, 42, parent, { 3: key(raw) }))?.text, 'hello')

  const env1 = await encrypt(ROOM, 42, 1, raw, 'plain')
  const e1 = parseEnvelope(env1)
  a.equal(e1?.v, 1)
  a.equal(e1?.room, undefined)
  // no key suffix (a payload may itself start with k, so only `:k<digits>` at the end counts)
  a.equal(/:k\d+$/.test(env1), false)
  a.equal((await decrypt(e1!, ROOM, 42, undefined, { 1: key(raw) }))?.text, 'plain')
  // the same plaintext seals differently each time (a fresh nonce), and both open
  const again = parseEnvelope(await encrypt(ROOM, 42, 1, raw, 'plain'))
  a.notEqual(again!.payload, e1!.payload)
  a.equal((await decrypt(again!, ROOM, 42, undefined, { 1: key(raw) }))?.text, 'plain')
  // a v1 envelope's authenticated data never names a parent, so one handed in changes nothing
  a.equal((await decrypt(e1!, ROOM, 42, parent, { 1: key(raw) }))?.text, 'plain')
})

test('mentions ride behind the envelope, and the reader strips them again', async () => {
  const e = parseEnvelope('vs-room:v1:AAECAwQFBgcICQoLD2e6d6rFpGniLLfZ3oYVHrM9zuDvqxbbGVMlzRjb0Ro')!
  const said = withMentions(e.payload ? 'vs-room:v1:AAECAwQFBgcICQoLD2e6d6rFpGniLLfZ3oYVHrM9zuDvqxbbGVMlzRjb0Ro' : '', [
    { fid: 2904, name: 'wake' },
    { fid: 4163, name: 'kmacb.eth' },
    { fid: 2904, name: 'wake' },
  ])
  a.equal(said.text, 'vs-room:v1:AAECAwQFBgcICQoLD2e6d6rFpGniLLfZ3oYVHrM9zuDvqxbbGVMlzRjb0Ro @wake @kmacb.eth')
  a.deepEqual(said.mentions, [2904, 4163])
  const head = enc.encode(said.text.split(' @')[0]).length
  a.deepEqual(said.positions, [head + 1, head + 1 + ' @wake'.length])
  // a repeated FID counts once, and ten is the ceiling
  const ten = withMentions('vs-room:v1:AAAA', Array.from({ length: 12 }, (_, i) => ({ fid: i + 1, name: `u${i}` })))
  a.equal(ten.mentions.length, 10)
  a.equal(ten.text.endsWith('@u11'), false)
  // everything the writer added comes off again, however it was stacked (old casts repeat a handle)
  a.deepEqual(parseEnvelope(said.text), e)
  a.deepEqual(parseEnvelope(said.text + '  @wake @wake '), e)
  a.deepEqual(parseEnvelope('vs-room:v1:AAAA   '), parseEnvelope('vs-room:v1:AAAA'))
})

test("text that isn't an envelope doesn't parse", () => {
  a.equal(parseEnvelope('Vibeshift room: OG'), null)
  a.equal(parseEnvelope('hello'), null)
  a.equal(parseEnvelope('vs-room:v1:'), null)
  a.equal(parseEnvelope('vs-room:v1:not!base64url'), null)
  a.equal(parseEnvelope('vs-room:v3:AAAA'), null)
  a.equal(parseEnvelope('vs-room:v1:AAAA:kx'), null)
  a.equal(parseEnvelope('vs-room:v2:notaroom:AAAA'), null)
  a.equal(parseEnvelope('vs-room:v2:7.0xshort:AAAA'), null)
  // a key version tag is fine on its own terms (readers pick the key by version)
  a.equal(parseEnvelope('vs-room:v1:AAAA:k1')?.key, 1)
  a.equal(parseEnvelope('vs-room:v1:AAAA:k9')?.key, 9)
  // a payload that carries a colon in its mention tail is still one envelope: the tail is only @handles and spaces
  a.equal(parseEnvelope('vs-room:v1:AAAA @a:b'), null)
})

test('media content: JSON behind the prefix, literal otherwise', () => {
  const img = { text: 'First draft', media: { type: 'image', url: 'https://example.com/draft.webp', sticker: true } }
  a.deepEqual(parseContent(JSON.stringify(img)), { text: 'First draft', media: { type: 'image', url: 'https://example.com/draft.webp', sticker: true } })
  a.deepEqual(parseContent(JSON.stringify({ text: '', media: { type: 'video', url: 'https://example.com/d.mp4', sticker: true } })), { text: '', media: { type: 'video', url: 'https://example.com/d.mp4' } })
  // credentials, plain http, a junk type, an unmet sticker: media dropped, text kept
  a.equal(parseContent(JSON.stringify({ text: 'hi', media: { type: 'image', url: 'https://user@example.com/x.png' } }))?.media, undefined)
  a.equal(parseContent(JSON.stringify({ text: 'hi', media: { type: 'image', url: 'http://example.com/x.png' } }))?.media, undefined)
  a.equal(parseContent(JSON.stringify({ text: 'hi', media: { type: 'audio', url: 'https://example.com/x.mp3' } }))?.media, undefined)
  a.equal(parseContent(JSON.stringify({ text: 'hi', media: { type: 'image', url: 'https://example.com/x.png' } }))?.media?.sticker, undefined)
  a.equal(parseContent(JSON.stringify({ media: { type: 'image', url: 'https://example.com/x.png' } })), null)
  // no JSON: a literal message starting with the prefix
  a.deepEqual(parseContent('not json'), { text: CONTENT_PREFIX + 'not json' })
})

test('room roots and their IDs', () => {
  const root = { text: ROOM_PREFIX + 'OG', parent_hash: null, author: { fid: 230238 }, hash: '0xBCC893A29FDBE80EEB514DBD2F9F9E4319E149EF' }
  a.equal(isRoomRoot(root), true)
  a.equal(roomName(root), 'OG')
  a.equal(roomIdOf(root), '230238.0xbcc893a29fdbe80eeb514dbd2f9f9e4319e149ef')
  a.equal(ROOM_ID.test(roomIdOf(root)), true)
  a.equal(isRoomRoot({ ...root, parent_hash: '0xbcc893a29fdbe80eeb514dbd2f9f9e4319e149ef' }), false)
  a.equal(isRoomRoot({ text: 'Vibeshift room: ', parent_hash: null }), true)
  a.equal(isRoomRoot({ text: 'vibeshift room: OG', parent_hash: null }), false)
  a.equal(isRoomRoot({ text: ROOM_PREFIX + 'OG' }), true)
})

test('openMessage sorts out what is and isn\'t a message', async () => {
  const root = { text: ROOM_PREFIX + 'OG', parent_hash: null, author: { fid: 7 }, hash: '0x' + 'ab'.repeat(20) }
  const cast = { text: 'vs-room:v1:AAECAwQFBgcICQoLD2e6d6rFpGniLLfZ3oYVHrM9zuDvqxbbGVMlzRjb0Ro', author: { fid: 42 }, parent_author: { fid: 7 }, parent_hash: root.hash }
  const open = await openMessage(ROOM, cast, { 1: KEY1 })
  a.equal(open?.text, 'Hello from Rooms')
  a.equal(open?.e.v, 1)
  // someone's ordinary reply under the root isn't an envelope
  a.equal(await openMessage(ROOM, { ...cast, text: 'Is this thing on?' }, { 1: KEY1 }), undefined)
  // and a member-less browser sees the placeholder shape (null), not the message
  a.equal(await openMessage(ROOM, cast, {}), null)
})

test('key picks come out of a held set', () => {
  const raw = Buffer.alloc(32, 7).toString('base64url')
  a.equal(newestKey({}), 0)
  a.equal(newestKey({ 1: 'AA' }), 1)
  a.equal(newestKey({ 1: 'AA', 3: 'BB', 2: 'CC' }), 3)
  a.equal(newestRaw({ 2: raw })!.length, 32)
  a.equal(newestRaw({}), undefined)
})

test("a room's messages: answers to recent messages and to answers show, and stay; a sent one waits for the node", async () => {
  const h = (n: number) => n.toString(16).padStart(40, '0')
  const ROOT = h(0xfff)
  // the room: 45 messages to the root, an answer to the newest, an answer to that answer, and one to the oldest
  const casts = [
    ...Array.from({ length: 45 }, (_, i) => ({ hash: h(i + 1), parent: ROOT, at: 100 + i })),
    { hash: h(0xa1), parent: h(45), at: 200 },
    { hash: h(0xa2), parent: h(0xa1), at: 201 },
    { hash: h(0xa3), parent: h(1), at: 202 },
  ]
  let asks = 0
  const node = async (_: string, q: Record<string, string | number | undefined>) => {
    asks++
    const messages = casts.filter((c) => c.parent === String(q.hash).replace(/^0x/, '')).map((c) => ({ hash: '0x' + c.hash, data: { type: 'MESSAGE_TYPE_CAST_ADD', fid: 5, timestamp: c.at, castAddBody: { text: 'x', parentCastId: { fid: 5, hash: '0x' + c.parent } } } }))
    return { messages }
  }
  const first = await repliesOf(5, '0x' + ROOT, [], node)
  a.equal(first.length, 48)
  a.deepEqual(first.slice(-3).map((x) => x.p.hash), [h(0xa1), h(0xa2), h(0xa3)])
  // a refresh asks after the newest 40, not all of them again, and keeps what it found before
  asks = 0
  const again = await repliesOf(5, '0x' + ROOT, first, node)
  a.equal(again.length, 48)
  a.ok(asks <= 41, `${asks} asks`)
  // one this tab just sent stays until the node has it, then it's the node's
  const now = Math.floor(Date.now() / 1000) - 1609459200
  const sent: RoomReply = { p: { fid: 5, hash: h(0xb1), at: now, text: 'hi', mentions: [], positions: [], embeds: [], format: 0 }, parent: { fid: 5, hash: ROOT }, local: true }
  const stale: RoomReply = { ...sent, p: { ...sent.p, hash: h(0xb2), at: now - 600 } }
  const waiting = await repliesOf(5, '0x' + ROOT, [...again, sent, stale], node)
  a.ok(waiting.some((x) => x.p.hash === h(0xb1) && x.local))
  a.ok(!waiting.some((x) => x.p.hash === h(0xb2)))
  casts.push({ hash: h(0xb1), parent: ROOT, at: now })
  const landed = await repliesOf(5, '0x' + ROOT, waiting, node)
  a.equal(landed.filter((x) => x.p.hash === h(0xb1)).length, 1)
  a.ok(!landed.find((x) => x.p.hash === h(0xb1))!.local)
  // an answer this tab sent to the oldest message, far behind the newest 40, lands too
  const reply: RoomReply = { ...sent, p: { ...sent.p, hash: h(0xb3) }, parent: { fid: 5, hash: h(1) } }
  casts.push({ hash: h(0xb3), parent: h(1), at: now })
  const answered = await repliesOf(5, '0x' + ROOT, [...landed, reply], node)
  a.ok(!answered.find((x) => x.p.hash === h(0xb3))!.local)
})

test('a message out in a feed finds its room: v2 names it, v1 answers the root', () => {
  const v1 = 'vs-room:v1:AAECAwQFBgcICQoLD2e6d6rFpGniLLfZ3oYVHrM9zuDvqxbbGVMlzRjb0Ro'
  const v2 = 'vs-room:v2:7.0xabababababababababababababababababababab:EBESExQVFhcYGRobaLiTfiBjc-AHPVUEpqfUQBnkuzZPcJSbVGH25jMtseoQAlnt:k2'
  a.equal(roomOfMessage(parseEnvelope(v1)!, { parent_hash: '0xABABABABABABABABABABABABABABABABABABABAB', parent_author: { fid: 7 } }), '7.0xabababababababababababababababababababab')
  a.equal(roomOfMessage(parseEnvelope(v2)!, { parent_hash: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd', parent_author: { fid: 11 } }), '7.0xabababababababababababababababababababab')
  a.equal(roomOfMessage(parseEnvelope(v1)!, {}), '')
  a.equal(isRoomMessage({ text: v1 }), true)
  a.equal(isRoomMessage({ text: 'vs-room: hi' }), false)
})

test('a room made on Vibeshift is picked up from the account\'s own newest casts', () => {
  const cast = (fid: number, hash: string, text: string, at: number, parent?: object) => ({ hash: '0x' + hash.repeat(40), data: { type: 'MESSAGE_TYPE_CAST_ADD', fid, timestamp: at, castAddBody: { text, ...(parent && { parentCastId: parent }) } } })
  const since = (1609459200 + 1000) * 1000
  const msgs = [
    cast(7, 'a', 'Vibeshift room: Old one', 600), // before the trip (past the five minutes' slack)
    cast(7, 'b', 'Vibeshift room:  Token holders ', 990), // within the slack
    cast(7, 'c', 'Vibeshift room: Later', 1200),
    cast(7, 'd', 'Vibeshift room: a reply', 1300, { fid: 1, hash: '0x' + '1'.repeat(40) }),
    cast(7, 'e', 'just a cast', 1400),
    cast(8, 'f', 'Vibeshift room: someone else', 1500),
    { hash: 'nope', data: {} },
  ]
  a.deepEqual(roomsSince(msgs, 7, since).map((r) => [r.id, r.title]), [['7.0x' + 'c'.repeat(40), 'Later'], ['7.0x' + 'b'.repeat(40), 'Token holders']])
})

test('the wait for a gated room outlasts a room already listed, and ends with the new one', async () => {
  const store = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } })
  const now = Math.floor(Date.now() / 1000) - 1609459200
  const root = (h: string, name: string) => ({ hash: '0x' + h.repeat(40), data: { type: 'MESSAGE_TYPE_CAST_ADD', fid: 7, timestamp: now, castAddBody: { text: 'Vibeshift room: ' + name } } })
  let casts = [root('a', 'Made here')]
  const get = async () => ({ messages: casts })
  rememberRoom('7.0x' + 'a'.repeat(40), 'Made here')
  noteHandoff(7)
  // the first trip a minute ago: a second one keeps its start
  const started = `7:${Date.now() - 60e3}`
  store.set('quilcast:roomhandoff', started)
  noteHandoff(7)
  a.equal(store.get('quilcast:roomhandoff'), started)
  // another account's trip isn't this one's: its casts aren't searched
  let asked = 0
  await pickUpRooms(8, async () => (asked++, { messages: [] }))
  a.equal(asked, 0)
  await pickUpRooms(7, get)
  a.ok(store.has('quilcast:roomhandoff'), 'still waiting: the only room found was listed already')
  casts = [root('b', 'Token holders'), ...casts]
  await pickUpRooms(7, get)
  a.deepEqual(ownRooms().map((r) => r.title), ['Token holders', 'Made here'])
  a.ok(!store.has('quilcast:roomhandoff'))
})

// activityOf: a room's last activity and unread count from the node's conversation tree (the Rooms list)
const fcAt = (s: number) => new Date((s + 1609459200) * 1000).toISOString()
test('activityOf finds the newest message wherever it sits in the tree, and unread counts nested answers', () => {
  const root = { timestamp: fcAt(100), direct_replies: [
    { timestamp: fcAt(300), direct_replies: [] },
    { timestamp: fcAt(200), direct_replies: [{ timestamp: fcAt(250), direct_replies: [{ timestamp: fcAt(400) }] }] },
  ] }
  a.deepEqual(activityOf(root, 260), { last: 400, unread: 2 })
  a.deepEqual(activityOf(root), { last: 400, unread: 0 })
  // nobody has written yet: the root cast's time
  a.deepEqual(activityOf({ timestamp: fcAt(123), direct_replies: [] }, 0), { last: 123, unread: 0 })
  // a room past the node's 500-cast tree: the newest direct messages come from the reverse page instead
  a.deepEqual(activityOf(root, 260, [900, 800, 300]), { last: 900, unread: 3 })
  a.deepEqual(activityOf(root, 260, [900, 800, 700, 600]), { last: 900, unread: 4 })
  // a node that sends null where it means none doesn't throw
  a.deepEqual(activityOf({ timestamp: fcAt(5), direct_replies: null }, 0, []), { last: 5, unread: 0 })
  a.deepEqual(activityOf({ timestamp: fcAt(5), direct_replies: [null, { timestamp: fcAt(9) }] }, 0, []), { last: 9, unread: 1 })
  // no tree (the node didn't answer it): the newest direct messages alone; nothing at all gives no time
  a.deepEqual(activityOf(undefined, 50, [70, 60, 40]), { last: 70, unread: 2 })
  a.equal(Number.isFinite(activityOf(undefined, 50, []).last), false)
})
