// X crossposting (server/crosspost.mjs): what a post becomes, and how the rounds cast each one once.
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { before, test } from 'node:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { hex, keyAddAuth, keyCustody, MT } from '../src/fc.ts'
import { castParent, castTexts, getCrosspost, idAt, loadCrosspost, mediaUrl, newKey, PER_DAY, read, revoke, round, step, toCast, turnOff, turnOn } from './crosspost.mjs'
import { fields } from './scheduled.mjs'
import { signed } from './testkit.mjs'

const T0 = Date.parse('2026-11-19T12:00:00Z')
let n = 0
/** A post as fxtwitter's /2/profile/<handle>/statuses lists it, made `s` seconds after T0. */
const post = (s, o = {}) => {
  const id = String(BigInt(idAt(T0 + s * 1000)) + BigInt(++n))
  return { id, url: `https://x.com/me/status/${id}`, text: `post ${s}`, created_timestamp: T0 / 1000 + s, author: { screen_name: 'Me' }, replying_to: null, media: {}, ...o }
}
const priv = hex(ed25519.utils.randomSecretKey())
const account = (o = {}) => ({ fid: 7, handle: 'me', priv, pub: '', on: true, since: idAt(T0), casts: {}, day: '', n: 0, ...o })
/** An account that's on, as Turn on leaves it on disk. */
const stored = async (o = {}) => {
  const c = account(o)
  await writeFile(join(dir, `${c.fid}.json`), JSON.stringify(c))
  return c
}
// the cast's text and parent, read back from the signed bytes
const textOf = (b) => Buffer.from(fields(fields(fields(b).get(7)).get(5), [1, 2, 5, 6]).get(4) || []).toString()
// 1: LONG_CAST, 2: TEN_K_CAST
const typeOf = (b) => Number(fields(fields(fields(b).get(7)).get(5), [1, 2, 5, 6]).get(8) || 0)
const parentOf = (b) => {
  const p = fields(fields(fields(b).get(7)).get(5), [1, 2, 5, 6]).get(3)
  return p && Buffer.from(fields(p).get(2)).toString('hex')
}
const embedsOf = (b) => (fields(fields(fields(b).get(7)).get(5), [1, 2, 5, 6]).get(6) || []).map((e) => Buffer.from(fields(e).get(1)).toString())
const fake = () => {
  const sent = []
  return { sent, submit: async (b) => void sent.push(Buffer.from(b)), upload: async (c, url) => `https://quilcast.test/m/${url.split('/').pop()}` }
}

let dir
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'crosspost-'))
  await loadCrosspost(dir)
})

test("an X post's id says when it was made", () => {
  // a real one: 2123469478923321681, posted 1795109550 (fxtwitter's created_timestamp)
  assert.ok(BigInt(idAt(1795109550e3)) <= 2123469478923321681n && 2123469478923321681n < BigInt(idAt(1795109551e3)))
})

test('own posts, quotes and threads go over; replies to others and reposts stay on X', () => {
  const casts = { 100: 'aa'.repeat(20) }
  assert.equal(castParent(post(1), 'me', casts), '')
  assert.equal(castParent(post(1, { quote: { url: 'https://x.com/a/status/1' } }), 'ME', casts), '')
  assert.equal(castParent(post(1, { replying_to: { screen_name: 'me', status: '100' } }), 'me', casts), 'aa'.repeat(20))
  // a thread whose first post wasn't cast, a reply to someone else, a repost and someone else's post: nowhere
  assert.equal(castParent(post(1, { replying_to: { screen_name: 'me', status: '99' } }), 'me', casts), null)
  assert.equal(castParent(post(1, { replying_to: { screen_name: 'other', status: '100' } }), 'me', casts), null)
  assert.equal(castParent(post(1, { reposted_by: { screen_name: 'me' } }), 'me', casts), null)
  assert.equal(castParent(post(1, { author: { screen_name: 'other' } }), 'me', casts), null)
})

// a long X post (~2 KB, as the one that came over as a cast and a reply): paragraphs, then the link it's about; and
// one past a 10k cast's 10,000 bytes
const paras = (n) => [...Array.from({ length: n }, (_, i) => `paragraph ${i}: ${'words that go on '.repeat(5).trimEnd()}`), 'read more at https://blog.example/post'].join('\n\n')
const LONG = paras(20)
const HUGE = paras(240)

test("a cast's text: the quote's link; a long post as one cast; a longer one as several, whole, at paragraph breaks", () => {
  assert.deepEqual(castTexts(post(1, { text: 'look', quote: { url: 'https://x.com/a/status/1' } })), ['look\n\nhttps://x.com/a/status/1'])
  assert.deepEqual(castTexts(post(1, { text: LONG })), [LONG])
  assert.deepEqual(castTexts(post(1, { text: 'x'.repeat(10000) })), ['x'.repeat(10000)])
  const parts = castTexts(post(1, { text: HUGE }))
  assert.ok(parts.length === 3 && parts.every((t) => Buffer.byteLength(t) <= 10000), parts.map((t) => Buffer.byteLength(t)).join())
  assert.equal(parts.join('\n\n'), HUGE)
  assert.ok(parts.at(-1).endsWith('https://blog.example/post') && !parts.join().includes('x.com'))
  // a paragraph longer than a cast breaks at spaces, and one long word anywhere
  const wide = castTexts(post(1, { text: 'ж '.repeat(4000) + 'y'.repeat(15000) }))
  assert.ok(wide.every((t) => Buffer.byteLength(t) <= 10000) && wide.join('').replace(/\s/g, '') === 'ж'.repeat(4000) + 'y'.repeat(15000))
})

test("an X article's post casts its own link, which shows the article's card, in place of the article's", () => {
  const article = { id: '5', title: 'T' }
  const p = post(1, { text: 'https://x.com/i/article/5', article })
  assert.deepEqual(castTexts(p), [p.url])
  assert.deepEqual(castTexts(p, p.url), [p.url])
  assert.deepEqual(castTexts(post(1, { text: 'new piece https://x.com/i/article/5', article, url: 'https://x.com/me/status/9' })), ['new piece\n\nhttps://x.com/me/status/9'])
})

test("a quoted post's link isn't added again when the post's text has it already", () => {
  const quote = { url: 'https://x.com/a/status/123' }
  assert.deepEqual(castTexts(post(1, { text: 'see https://x.com/a/status/123?s=20 here', quote })), ['see https://x.com/a/status/123?s=20 here'])
  assert.deepEqual(castTexts(post(1, { text: 'see https://twitter.com/A/status/123', quote })), ['see https://twitter.com/A/status/123'])
  // another post whose id starts the same is another post, and a link that wouldn't show as its card doesn't count
  assert.deepEqual(castTexts(post(1, { text: 'see https://x.com/a/status/1234', quote })), ['see https://x.com/a/status/1234\n\nhttps://x.com/a/status/123'])
  assert.deepEqual(castTexts(post(1, { text: 'see https://x.com/i/web/status/123', quote })), ['see https://x.com/i/web/status/123\n\nhttps://x.com/a/status/123'])
  assert.deepEqual(castTexts(post(1, { text: 'see https://s.example/?u=https://x.com/a/status/123', quote })), ['see https://s.example/?u=https://x.com/a/status/123\n\nhttps://x.com/a/status/123'])
})

test('media: photos at the large size, videos at the best quality under the upload cap', () => {
  assert.deepEqual(mediaUrl({ type: 'photo', url: 'https://pbs.twimg.com/media/A.png?name=orig' }), { url: 'https://pbs.twimg.com/media/A.png?name=large', max: 10e6 })
  const formats = [{ url: 'https://v/a.m3u8', container: 'm3u8' }, { url: 'https://v/low.mp4', bitrate: 832000, container: 'mp4' }, { url: 'https://v/high.mp4', bitrate: 10368000, container: 'mp4' }]
  assert.equal(mediaUrl({ type: 'video', duration: 15, formats }).url, 'https://v/high.mp4')
  // ten minutes at 10 Mbit/s is ~780 MB: the smaller one
  assert.equal(mediaUrl({ type: 'video', duration: 600, formats }).url, 'https://v/low.mp4')
  assert.equal(mediaUrl({ type: 'gif', url: 'https://v/g.mp4' }).url, 'https://v/g.mp4')
  // a photo fxtwitter gave no address for is lost (the post goes over with a link to it), rather than stalling the account
  assert.equal(mediaUrl({ type: 'photo' }), null)
})

test('the same post always makes the same cast, signed with its own time', async () => {
  const s = post(5, { media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/A.jpg?name=orig' }] } })
  const { upload } = fake()
  const [a] = await toCast(s, account(), '', (u) => upload(null, u))
  const [b] = await toCast(s, account(), '', (u) => upload(null, u))
  assert.equal(a.hash, b.hash)
  assert.equal(fields(fields(a.msg).get(7)).get(3), BigInt(s.created_timestamp - 1609459200))
  // a photo that can't be uploaded is a link to the post instead
  const [lost] = await toCast(s, account(), '', async () => null)
  assert.equal(textOf(lost.msg), `post 5\n\n${s.url}`)
  const [noUrl] = await toCast(post(6, { media: { all: [{ type: 'photo' }] } }), account(), '', (u) => upload(null, u))
  assert.match(textOf(noUrl.msg), /^post 6\n\nhttps:\/\/x\.com\/me\/status\/\d+$/)
})

test("the text's links (its own, a quote's, an article's, a lost photo's post) are embeds too, while there's a slot", async () => {
  const { upload } = fake()
  const up = (u) => upload(null, u)
  const photo = (i) => ({ type: 'photo', url: `https://pbs.twimg.com/media/${i}.jpg` })
  const quote = { url: 'https://x.com/a/status/123' }
  const one = async (s, u = up) => (await toCast(s, account(), '', u))[0]
  const q = await one(post(1, { text: 'look', quote }))
  assert.deepEqual([textOf(q.msg), embedsOf(q.msg)], ['look\n\nhttps://x.com/a/status/123', [quote.url]])
  // after the media, in the text's order, each once as the text has it; never one longer than the hub takes
  const long = `https://blog.example/${'a'.repeat(300)}`
  const m = await one(post(2, { text: `see https://x.com/a/status/123?s=20 and blog.example/p ${long} https://blog.example/p`, quote, media: { all: [photo('A')] } }))
  assert.deepEqual(embedsOf(m.msg), ['https://quilcast.test/m/A.jpg', 'https://x.com/a/status/123?s=20', 'https://blog.example/p'])
  // a long one takes no slot from the links after it
  assert.deepEqual(embedsOf((await one(post(8, { text: `a.com ${long} b.com c.com d.com` }))).msg), ['https://a.com', 'https://b.com', 'https://c.com', 'https://d.com'])
  // the post's own link keeps its card next to the quote's, which goes first, so 3 photos leave its slot to the quote
  assert.deepEqual(embedsOf((await one(post(7, { text: 'new https://blog.example/q', quote }))).msg), [quote.url, 'https://blog.example/q'])
  const three = await one(post(9, { text: 'new https://blog.example/q', quote, media: { all: ['A', 'B', 'C'].map(photo) } }))
  assert.deepEqual(embedsOf(three.msg).slice(3), [quote.url])
  // four media leave no slot: the quote's link is in the text only
  assert.deepEqual(embedsOf((await one(post(3, { quote, media: { all: ['A', 'B', 'C', 'D'].map(photo) } }))).msg).length, 4)
  // a lost photo's link to the post, and an X article's post's own link
  const lost = post(4, { quote, media: { all: [photo('A')] } })
  assert.deepEqual(embedsOf((await one(lost, async () => null)).msg), [quote.url, lost.url])
  const a = post(5, { text: 'https://x.com/i/article/5', article: { id: '5' } })
  assert.deepEqual(embedsOf((await one(a)).msg), [a.url])
  // a long post's cards go with its first cast, with the media
  const [first, next] = await toCast(post(6, { text: 'x'.repeat(10000) + '\n\n' + 'y'.repeat(100), quote }), account(), '', up)
  assert.deepEqual([embedsOf(first.msg), embedsOf(next.msg)], [[quote.url], []])
})

test('off by default: nothing is cast for an account that never turned it on', async () => {
  const { sent, submit, upload } = fake()
  let asked = 0
  await writeFile(join(dir, '8.json'), JSON.stringify(account({ fid: 8, on: false, at: Date.now() })))
  await round({ posts: async () => (asked++, [post(10)]), upload, submit })
  assert.equal(asked, 0)
  assert.equal(sent.length, 0)
})

test('only posts after turning on go over, each once, threads under their first cast', async () => {
  const { sent, submit, upload } = fake()
  const c = await stored()
  const old = post(-60)
  const first = post(10)
  const reply = post(20, { replying_to: { screen_name: 'me', status: first.id } })
  const other = post(30, { replying_to: { screen_name: 'someone', status: '1' } })
  const list = [reply, old, other, first]
  await step(c, { posts: async () => list, upload, submit, now: T0 })
  assert.deepEqual(sent.map(textOf), ['post 10', 'post 20'])
  assert.equal(parentOf(sent[1]), c.casts[first.id])
  assert.equal(c.since, other.id)
  // the next round finds nothing new, and neither does a restart (the state on disk)
  await step(await read(7), { posts: async () => list, upload, submit, now: T0 })
  assert.equal(sent.length, 2)
})

test('a long post goes over as one 10k cast; one past that as the first cast, then each part replying to the one before; its thread goes on under the last', async () => {
  const { sent, submit, upload } = fake()
  const one = await stored({ fid: 20 })
  const texts = ['x'.repeat(320), 'x'.repeat(321), 'x'.repeat(1024), 'x'.repeat(1025), LONG]
  await step(one, { posts: async () => texts.map((text, i) => post(5 + i, { text })), upload, submit, now: T0 })
  assert.deepEqual([sent.map(textOf), sent.map(typeOf), sent.map(parentOf)], [texts, [0, 1, 1, 2, 2], texts.map(() => undefined)])
  sent.length = 0
  const c = await stored({ fid: 21 })
  const long = post(10, { text: HUGE, media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/C.jpg?name=orig' }] } })
  const next = post(20, { replying_to: { screen_name: 'me', status: long.id } })
  await step(c, { posts: async () => [long, next], upload, submit, now: T0 })
  assert.deepEqual(sent.map(textOf).slice(0, 3).join('\n\n'), HUGE)
  assert.deepEqual(sent.map(typeOf), [2, 2, 2, 0])
  assert.equal(textOf(sent[3]), 'post 20')
  const hash = (b) => Buffer.from(fields(b).get(2)).toString('hex')
  assert.deepEqual(sent.map(parentOf), [undefined, hash(sent[0]), hash(sent[1]), hash(sent[2])])
  assert.equal(c.n, 2)
  // the node refuses the second part for good: the post is skipped, and the round goes on
  const bad = fake()
  const d = await stored({ fid: 22 })
  let i = 0
  await step(d, { posts: async () => [long], upload, submit: async (b) => { if (i++ === 1) throw new Error('nope'); bad.sent.push(b) }, now: T0 })
  assert.deepEqual([bad.sent.length, d.since, d.error, d.pending], [1, long.id, 'skipped', undefined])
})

test('a cast signed before a restart goes again as the same bytes, not as a second cast', async () => {
  const s = post(40)
  const c = await stored({ since: idAt(T0 + 30e3) })
  let crash = true
  const { sent, upload } = fake()
  // the node took it, then the service died before it could write that down
  const submit = async (b) => {
    sent.push(Buffer.from(b))
    if (crash) throw Object.assign(new Error('socket hang up'), { retry: true })
  }
  await step(c, { posts: async () => [s], upload, submit, now: T0 })
  const kept = await read(7)
  assert.equal(kept.pending.id, s.id)
  // still being tried: Settings doesn't call it failed
  assert.equal(kept.error, undefined)
  crash = false
  await step(kept, { posts: async () => [s], upload: async () => assert.fail('nothing to upload again'), submit, now: T0 })
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[0], sent[1])
  assert.equal((await read(7)).since, s.id)
})

test("media that can't be uploaded just now holds its post for the next round, for about an hour", async () => {
  const photo = { media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/B.jpg?name=orig' }] } }
  const down = async () => { throw Object.assign(new Error("Couldn't reach the Farcaster node. Try again."), { retry: true }) }
  const s = post(80, photo)
  const since = idAt(T0 + 70e3)
  const { sent, submit, upload } = fake()
  await step(await stored({ fid: 9, since }), { posts: async () => [s], upload: down, submit, now: T0 })
  assert.equal(sent.length, 0)
  assert.equal((await read(9)).since, since)
  // the next round it's up: the photo is in the cast, no link to the post
  await step(await read(9), { posts: async () => [s], upload, submit, now: T0 })
  assert.deepEqual(sent.map(textOf), ['post 80'])
  assert.equal((await read(9)).since, s.id)
  // one that stays down: after an hour of rounds the post goes over with a link to it after all
  const t = post(90, photo)
  const late = fake()
  await stored({ fid: 10, since })
  let rounds = 0
  while (!late.sent.length && rounds < 20) rounds++, await step(await read(10), { posts: async () => [t], upload: down, submit: late.submit, now: T0 })
  assert.equal(rounds, 13)
  assert.deepEqual(late.sent.map(textOf), [`post 90\n\n${t.url}`])
})

test('a removed key stops it; a post the node refuses is skipped; a daily cap', async () => {
  const { upload } = fake()
  const gone = await stored({ since: idAt(T0) })
  await step(gone, { posts: async () => [post(50)], upload, submit: async () => { throw new Error('invalid signer') }, now: T0 })
  assert.deepEqual([gone.on, gone.error, gone.pending], [false, 'key', undefined])
  // a gasless key unused for 90 days, as the node words it
  const quiet = await stored({ fid: 8 })
  await step(quiet, { posts: async () => [post(55)], upload, submit: async () => { throw new Error('bad_request.validation_failure/key last_used_at expired') }, now: T0 })
  assert.deepEqual([quiet.on, quiet.error], [false, 'key'])
  const bad = await stored()
  const s = post(60)
  await step(bad, { posts: async () => [s], upload, submit: async () => { throw new Error('embed url too long') }, now: T0 })
  // the node's own words stay in the log; Settings says the post wasn't cast
  assert.deepEqual([bad.on, bad.since, bad.error], [true, s.id, 'skipped'])
  const { sent, submit } = fake()
  const busy = await stored()
  await step(busy, { posts: async () => Array.from({ length: PER_DAY + 5 }, (_, i) => post(100 + i)), upload, submit, now: T0 })
  assert.equal(sent.length, PER_DAY)
})

test('a refused KEY_REMOVE counts as revoked only when the node no longer lists the key', async () => {
  const c = account()
  const refuse = async () => { throw new Error('signer is expired') }
  // expired, revoked or never added: the node doesn't list it
  await revoke(c, refuse, async () => false, 0)
  // still listed: tried again later, and the reason stays out of Settings
  await assert.rejects(revoke(c, refuse, async () => true, 0), (e) => e.status === 502 && e.message === 'unavailable')
  // a KEY_ADD sent just now that the node lists a moment later is no reason to forget the key
  let looks = 0
  await assert.rejects(revoke(c, refuse, async () => ++looks > 1, 0), /unavailable/)
  // the node can't be asked: not revoked
  await assert.rejects(revoke(c, refuse, async () => { throw Object.assign(new Error('node down'), { status: 502 }) }, 0), /node down/)
})

test("a round that read the account before it was turned off doesn't bring it back", async () => {
  const c = await stored({ fid: 21 })
  const { upload, submit } = fake()
  let release
  const slow = new Promise((ok) => (release = ok))
  const going = step(c, { posts: () => slow.then(() => [post(70)]), upload, submit, now: T0 })
  // Turn off (or Delete account) lands while the round waits on X
  await rm(join(dir, '21.json'))
  release()
  await assert.rejects(going, (e) => e.stopped)
  assert.equal(await read(21), null)
})

test("an X account that can't be read shows in Settings after a few rounds, and clears once it can", async () => {
  const c = await stored({ fid: 22 })
  const { upload, submit } = fake()
  // fxtwitter having a bad moment doesn't count; the account being gone from X does
  await step(c, { posts: async () => { throw new Error('no posts list for me') }, upload, submit, now: T0 }).catch(() => {})
  assert.equal((await read(22)).fails, 0)
  const down = async () => { throw Object.assign(new Error('no X account me'), { gone: true }) }
  for (let i = 0; i < 3; i++) await step(c, { posts: down, upload, submit, now: T0 }).catch(() => {})
  assert.deepEqual([(await read(22)).error, (await read(22)).on], ['gone', true])
  await step(await read(22), { posts: async () => [], upload, submit, now: T0 })
  assert.equal((await read(22)).error, undefined)
})

test('a round that stops at a rate limit goes on from the next account', async () => {
  const keepDir = dir
  await loadCrosspost((dir = await mkdtemp(join(tmpdir(), 'crosspost-round-'))))
  try {
    for (const fid of [31, 32, 33]) await stored({ fid, handle: `h${fid}` })
    const seen = []
    const { upload, submit } = fake()
    const posts = (limit) => async (h) => {
      seen.push(h)
      if (seen.length === limit) throw Object.assign(new Error('rate limit'), { busy: true })
      return []
    }
    await round({ posts: posts(2), upload, submit, now: T0 })
    await round({ posts: posts(99), upload, submit, now: T0 })
    // stopped at h32: the next round starts with h33, not h31 again
    assert.deepEqual(seen, ['h31', 'h32', 'h33', 'h31', 'h32'])
  } finally {
    await loadCrosspost((dir = keepDir))
  }
})

test("a Turn off whose revoke failed is tried again each round, and the account goes once it lands", async () => {
  const keepDir = dir
  await loadCrosspost((dir = await mkdtemp(join(tmpdir(), 'crosspost-off-'))))
  try {
    await stored({ fid: 41, on: false, off: true })
    const { sent, submit, upload } = fake()
    const posts = async () => assert.fail('an account being turned off is never read')
    await round({ posts, upload, submit: async () => { throw new Error('node down') }, listed: async () => true, now: T0 })
    assert.equal((await read(41)).off, true)
    await round({ posts, upload, submit, listed: async () => true, now: T0 })
    assert.equal(fields(fields(sent[0]).get(7)).get(1), BigInt(MT.KEY_REMOVE))
    assert.equal(await read(41), null)
  } finally {
    await loadCrosspost((dir = keepDir))
  }
})

test('only accounts that turned it on take one of the places, not unfinished Turn ons', async () => {
  const keepDir = dir
  await loadCrosspost((dir = await mkdtemp(join(tmpdir(), 'crosspost-cap-'))))
  process.env.CROSSPOST_MAX = '2'
  const { MAX_ACCOUNTS: max, newKey: fresh, loadCrosspost: load } = await import('./crosspost.mjs?cap')
  await load(dir)
  try {
    assert.equal(max, 2)
    await stored({ fid: 51 })
    await stored({ fid: 52, on: false, off: undefined, at: Date.now() })
    await stored({ fid: 53, on: false, off: undefined, at: Date.now() })
    const signer = ed25519.utils.randomSecretKey()
    const signerHex = '0x' + hex(ed25519.getPublicKey(signer))
    const node = createServer((q, r) => r.end(JSON.stringify({ signers: [{ key: signerHex }] })))
    await new Promise((ok) => node.listen(0, ok))
    const ask = (fid) => {
      const body = '{"handle":"me"}'
      const r = Object.assign(Readable.from([Buffer.from(body)]), { headers: signed(signer, 'quilcast-crosspost-key', fid, body) })
      return fresh(r, fid, `http://127.0.0.1:${node.address().port}`, { profile: async () => ({ screen_name: 'me' }) })
    }
    try {
      // one on and two unfinished: a place is still free
      assert.match((await ask(54)).pub, /^0x[0-9a-f]{64}$/)
      await stored({ fid: 55, on: false, off: true })
      await assert.rejects(ask(56), (e) => e.status === 503 && e.message === 'full')
      // an account whose key expired keeps its own place when it turns it on again
      await stored({ fid: 51, on: false, error: 'key' })
      assert.match((await ask(51)).pub, /^0x[0-9a-f]{64}$/)
    } finally {
      node.close()
    }
  } finally {
    delete process.env.CROSSPOST_MAX
    await loadCrosspost((dir = keepDir))
  }
})

// --- the account's settings, against a stand-in node ---

test('turning it on adds a cast-only key; turning it off revokes it and forgets the account', async () => {
  const signer = ed25519.utils.randomSecretKey()
  const signerHex = '0x' + hex(ed25519.getPublicKey(signer))
  const submitted = []
  const node = createServer((q, r) => {
    if (q.url.startsWith('/v1/signersByFid')) return r.end(JSON.stringify({ signers: [{ key: signerHex }] }))
    r.statusCode = 404
    r.end('{}')
  })
  await new Promise((ok) => node.listen(0, ok))
  const NODE = `http://127.0.0.1:${node.address().port}`
  const req = (what, body = '') => Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { headers: signed(signer, what, 11, body) })
  const submit = async (b) => void submitted.push(Buffer.from(b))
  try {
    assert.deepEqual(await getCrosspost(req('quilcast-crosspost-read'), 11, NODE), {})
    // the browser's key can't ask for someone else's settings
    await assert.rejects(getCrosspost(req('quilcast-crosspost-read'), 12, NODE), /Bad signature/)
    await assert.rejects(newKey(req('quilcast-crosspost-key', '{"handle":"bad handle!"}'), 11, NODE), /bad handle/)
    await assert.rejects(newKey(req('quilcast-crosspost-key', '{"handle":"nobody"}'), 11, NODE, { profile: async () => null }), /no such account/)
    const { pub } = await newKey(req('quilcast-crosspost-key', '{"handle":"@Me"}'), 11, NODE, { profile: async () => ({ screen_name: 'Me' }) })
    // the key never leaves this service, and only the service may read its file
    assert.equal((await stat(join(dir, '11.json'))).mode & 0o777, 0o600)
    assert.deepEqual(await getCrosspost(req('quilcast-crosspost-read'), 11, NODE), {})
    const custody = keyCustody(ed25519.utils.randomSecretKey().slice(0, 32))
    const a = await keyAddAuth(11, custody, Buffer.from(pub.slice(2), 'hex'), 5, [MT.CAST_ADD])
    const body = JSON.stringify({ nonce: a.nonce, deadline: a.deadline, ttl: a.ttl, metadata: hex(a.metadata), custodySig: hex(a.custodySig) })
    assert.deepEqual(await turnOn(req('quilcast-crosspost', body), 11, NODE, { submit, now: T0 }), { handle: 'Me', on: true })
    // a KEY_ADD for the service's key, signed by it, for casts only
    const m = fields(submitted[0])
    const data = fields(m.get(7))
    assert.equal(data.get(1), BigInt(MT.KEY_ADD))
    assert.equal('0x' + hex(m.get(6)), pub)
    const keyAdd = fields(data.get(19), [9])
    // scopes, packed: CAST_ADD alone
    assert.deepEqual([...keyAdd.get(9)[0]], [MT.CAST_ADD])
    assert.deepEqual(await getCrosspost(req('quilcast-crosspost-read'), 11, NODE), { handle: 'Me', on: true, off: undefined, error: undefined })
    assert.equal((await read(11)).since, idAt(T0))
    // turned off: the key revokes itself and the file goes
    assert.deepEqual(await turnOff(req('quilcast-crosspost-off'), 11, NODE, { submit }), { was: 'Me' })
    const rm = fields(fields(submitted[1]).get(7))
    assert.equal(rm.get(1), BigInt(MT.KEY_REMOVE))
    assert.ok(!(await readdir(dir)).includes('11.json'))
    // deleting the account turns it off too, with the deletion's own signature
    await newKey(req('quilcast-crosspost-key', '{"handle":"me"}'), 11, NODE, { profile: async () => ({ screen_name: 'me' }) })
    assert.deepEqual(await turnOff(req('quilcast-delete'), 11, NODE, { submit }), { was: 'me' })
    // a key never added is revoked all the same (one whose Turn on lost its answer may be live): the node says it has none
    assert.equal(submitted.length, 3)
    await assert.rejects(turnOff(req('quilcast-look'), 11, NODE, { submit }), /Bad signature/)
    // a KEY_REMOVE the node refuses while it still lists the key: the account stays, off, for Turn off to try again
    await newKey(req('quilcast-crosspost-key', '{"handle":"me"}'), 11, NODE, { profile: async () => ({ screen_name: 'me' }) })
    const refuse = async () => { throw new Error('signer is expired') }
    await assert.rejects(turnOff(req('quilcast-crosspost-off'), 11, NODE, { submit: refuse, listed: async () => true }), /unavailable/)
    assert.equal((await read(11)).off, true)
    assert.deepEqual(await turnOff(req('quilcast-crosspost-off'), 11, NODE, { submit: refuse, listed: async () => false }), { was: 'me' })
    assert.equal(await read(11), null)
  } finally {
    node.close()
  }
})
