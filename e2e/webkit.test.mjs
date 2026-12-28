// The app in WebKit, Safari's engine, starting on the home page the server draws (#273). Over a slow line the page's
// body arrives well after its head, and the head's script must not start the app before there's a #app to draw in:
// a browser with its own account hides the server's page, so that left Safari with a blank, dark page.
// Needs a build (dist/) and WebKit for Playwright: npm run build && npx playwright install webkit && npm run test:e2e
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { webkit } from 'playwright'
import { until } from '../server/testkit.mjs'
import { own, tmpDir } from '../scripts/tmp.mjs'

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))
const cast = (n, extra = {}) => ({ hash: '0x' + String(n).repeat(40), text: `cast number ${n}`, timestamp: '2026-01-02T00:00:00Z', embeds: [], author: { fid: n, username: `user${n}` }, reactions: { likes_count: 5, recasts_count: 0 }, replies: { count: 0 }, ...extra })
// a stand-in Hypersnap node: the trending feed the home page is drawn from; its first cast's pictures make the first one the
// page's lead (index.html waits for it before loading the app)
// page; the app asks it too when its settings point at it (the phone tests), for Following and Trending: one cast in a
// channel with a long name, a long link and big counts, the widest a card gets
const busy = cast(4, { text: 'see https://example.com/a/very/long/path/that/keeps/going/and/going?with=query&and=more on /base', parent_url: 'https://farcaster.xyz/~/channel/a-channel-with-a-rather-long-name', reactions: { likes_count: 12345, recasts_count: 6789 }, replies: { count: 4321 } })
const seven = { fid: 7, username: 'user7', display_name: 'Seven', follower_count: 1, following_count: 2 }
const sevens = [cast(8, { text: 'a RAD feature', author: seven }), cast(9, { text: 'nothing to see', author: seven, parent_hash: 'a'.repeat(40) })]
// 3 pages of 25 casts by the page's ?cursor, each cast's hash all f's but its number (#502)
const longFeed = (q, text) => {
  const page = Number(q.get('cursor') || 0)
  const casts = Array.from({ length: 25 }, (_, i) => page * 25 + i + 1).map((n) => cast(n, { hash: '0x' + n.toString(16).padStart(40, 'f'), text: `${text} ${n}` }))
  return JSON.stringify({ casts, next: { cursor: page < 2 ? String(page + 1) : null } })
}
const reader = { fid: 13, username: 'reader', display_name: 'Reader', follower_count: 1, following_count: 75 }
const slowpoke = { fid: 14, username: 'slowpoke', display_name: 'Slowpoke', follower_count: 1, following_count: 75 }
// @looky has a profile look, with a mood and an About me box above their casts; the look comes from the app's server
const looky = { fid: 12, username: 'looky', display_name: 'Looky', follower_count: 1, following_count: 1 }
const LOOK = { mood: 'in a mood', about: Array.from({ length: 8 }, (_, i) => `About line ${i + 1}`).join('\n\n') }
// the [fid, viewer_fid] of every Following feed asked for
const followingAsked = []
// how many new casts /channel/live… has on top of its long feed by now (#640), by @newbie and @other; a channel each
// for the tests that run at once
const liveNews = {}
const newCast = (i) => cast(30 + i, { hash: '0x' + i.toString(16).padStart(40, 'e'), text: `brand new cast ${i}`, author: i % 2 ? { fid: 21, username: 'newbie' } : { fid: 22, username: 'other' } })
// #643: a Farcaster Article by @writer: its first cast 0xa7… (title, opening, cover) and its second part 0xa8…, which
// replies to it like a thread; /v2 knows nothing of them being one, /v1 does. 0xa9… is a real reply.
const writer = { fid: 31, username: 'writer', display_name: 'Writer' }
const ART = { root: 'a7'.repeat(20), part: 'a8'.repeat(20), reply: 'a9'.repeat(20) }
const COVER = 'https://imagedelivery.net/abc/cover/original'
const artRoot = cast(31, { hash: ART.root, text: 'Gardens on Mars\n\n## Soil\nIt is **red** dust.', embeds: [{ url: COVER }], author: writer, replies: { count: 2 } })
const artPart = cast(31, { hash: ART.part, parent_hash: ART.root, parent_author: { fid: 31 }, text: 'The second part, with ++underline++.\n- one\n- two', author: writer })
const artReply = cast(32, { hash: ART.reply, parent_hash: ART.root, parent_author: { fid: 31 }, text: 'what a read', author: { fid: 32, username: 'fan' } })
const v1 = (c, body) => ({ hash: '0x' + c.hash, data: { type: 'MESSAGE_TYPE_CAST_ADD', fid: c.author.fid, timestamp: 185079816, castAddBody: { text: c.text, embeds: c.embeds, mentions: [], mentionsPositions: [], formatVersion: 1, ...body } } })
const artMessages = [v1(artRoot, { chain: { index: 0, count: 2 } }), v1(artPart, { parentCastId: { fid: 31, hash: '0x' + ART.root }, chain: { root: { fid: 31, hash: '0x' + ART.root }, index: 1, count: 2 } })]
// #705: casts in Spanish (someone translated the first before) and one in French
const SPANISH = [
  cast(41, { hash: '0x' + '41'.repeat(20), text: 'Hoy es un gran día para construir en Farcaster, ¿qué están haciendo ustedes?' }),
  cast(42, { hash: '0x' + '42'.repeat(20), text: 'Me gusta mucho este cliente, pero no sé cómo se cambia el tema' }),
  cast(43, { hash: '0x' + '43'.repeat(20), text: "Je pense que c'est une très bonne idée pour la communauté, merci à vous" }),
]
const KEPT = { ['0x' + '41'.repeat(20)]: { from: 'es', text: 'Today is a great day to build on Farcaster' } }
const SONG = cast(61, { hash: '0x' + '61'.repeat(20), text: 'a song', embeds: [{ url: 'https://audio.invalid/01_My%20Song.mp3' }] })
const node = createServer((q, r) => {
  r.setHeader('content-type', 'application/json')
  r.setHeader('access-control-allow-origin', '*')
  const art = new URL(q.url, 'http://x')
  if (art.pathname === '/v1/castById' && art.searchParams.get('fid') === '31') return r.end(JSON.stringify(artMessages.find((m) => m.hash === art.searchParams.get('hash')) || {}))
  if (art.pathname === '/v1/castsByFid' && art.searchParams.get('fid') === '31') return r.end(JSON.stringify({ messages: artMessages, nextPageToken: '' }))
  if (art.pathname === '/v2/farcaster/cast' && [ART.root, ART.part].includes(art.searchParams.get('identifier'))) return r.end(JSON.stringify({ cast: art.searchParams.get('identifier') === ART.root ? artRoot : artPart }))
  if (art.pathname === '/v2/farcaster/cast/conversation' && art.searchParams.get('identifier') === ART.root) return r.end(JSON.stringify({ conversation: { cast: { ...artRoot, direct_replies: [artPart, artReply] } } }))
  if (art.pathname === '/v2/farcaster/cast/conversation' && art.searchParams.get('identifier') === ART.part) return r.end(JSON.stringify({ conversation: { cast: { ...artPart, direct_replies: [] } } }))
  if (q.url.startsWith('/v2/farcaster/feed/trending')) return r.end(JSON.stringify({ casts: [cast(1, { embeds: [{ url: 'https://imagedelivery.net/abc/one/original' }, { url: 'https://imagedelivery.net/abc/two/original' }] }), cast(2), cast(3), busy] }))
  // @user7, browsed as (#490), follows the authors of casts 5 and 6
  if (q.url.startsWith('/v2/farcaster/feed/following')) {
    const u = new URL(q.url, 'http://x').searchParams
    followingAsked.push([u.get('fid'), u.get('viewer_fid')])
    // @reader follows enough people for 3 pages (#502)
    if (u.get('fid') === '13') return r.end(longFeed(u, 'following cast'))
    // and @slowpoke's second page takes 2 s
    if (u.get('fid') === '14') return void setTimeout(() => r.end(longFeed(u, 'following cast')), u.get('cursor') === '1' ? 2000 : 0)
    return r.end(JSON.stringify({ casts: u.get('fid') === '7' ? [cast(5), cast(6)] : [busy, cast(2)] }))
  }
  const at = new URL(q.url, 'http://x')
  const live = at.pathname === '/v2/farcaster/feed/parent_urls' && !at.searchParams.get('cursor') && at.searchParams.get('parent_urls').match(/\/(live\w*)$/)?.[1]
  if (live) {
    const page = JSON.parse(longFeed(at.searchParams, 'long feed cast')), n = liveNews[live] || 0
    return r.end(JSON.stringify({ ...page, casts: [...Array.from({ length: n }, (_, i) => newCast(n - i)), ...page.casts] }))
  }
  // #705: a channel in Spanish, with one cast in French
  if (at.pathname === '/v2/farcaster/feed/parent_urls' && at.searchParams.get('parent_urls').endsWith('/espanol')) return r.end(JSON.stringify({ casts: SPANISH }))
  // a long channel feed, and @looky's casts (#502)
  if (at.pathname === '/v2/farcaster/feed/parent_urls') return r.end(longFeed(at.searchParams, 'long feed cast'))
  if (at.pathname === '/v2/farcaster/feed/user/casts' && at.searchParams.get('fid') === '12') return r.end(longFeed(at.searchParams, 'looky cast'))
  if (at.pathname === '/v2/farcaster/feed/user/replies_and_recasts' && at.searchParams.get('fid') === '12') return r.end(JSON.stringify({ casts: [] }))
  for (const u of [reader, slowpoke, looky]) if ((at.pathname === '/v2/farcaster/user/by-username' && at.searchParams.get('username') === u.username) || (at.pathname === '/v2/farcaster/user' && at.searchParams.get('fid') === String(u.fid))) return r.end(JSON.stringify({ user: u }))
  if (at.pathname === '/v2/farcaster/cast/quotes') return r.end(JSON.stringify({ casts: [] }))
  // #1943: a cast with an audio file
  if (at.pathname === '/v2/farcaster/cast/conversation' && at.searchParams.get('identifier') === SONG.hash.slice(2)) return r.end(JSON.stringify({ conversation: { cast: { ...SONG, direct_replies: [] } } }))
  // and one of them opened
  if (at.pathname === '/v2/farcaster/cast/conversation' && at.searchParams.get('identifier').startsWith('fff')) {
    const n = parseInt(at.searchParams.get('identifier').replace(/^f+/, ''), 16)
    return r.end(JSON.stringify({ conversation: { cast: cast(n, { hash: at.searchParams.get('identifier'), text: `long feed cast ${n}`, direct_replies: [] } ) } }))
  }
  // "seven" is an fname whose account goes by another username, like vbuterin's vitalik.eth
  if ((at.pathname === '/v2/farcaster/user/by-username' && ['user7', 'seven'].includes(at.searchParams.get('username'))) || (at.pathname === '/v2/farcaster/user' && at.searchParams.get('fid') === '7')) return r.end(JSON.stringify({ user: seven }))
  // #1497: @maker's newest casts: the gated room they just made on Vibeshift
  if (at.pathname === '/v1/castsByFid' && at.searchParams.get('fid') === '51') return r.end(JSON.stringify({ messages: [{ hash: '0x' + '51'.repeat(20), data: { type: 'MESSAGE_TYPE_CAST_ADD', fid: 51, timestamp: Math.floor(Date.now() / 1000) - 1609459200, castAddBody: { text: 'Vibeshift room: Token holders', parentCastId: null } } }], nextPageToken: '' }))
  // @user7's casts as the hub lists them (0x hashes), for searching a profile (#495), and in full (bare hashes)
  if (at.pathname === '/v1/castsByFid' && at.searchParams.get('fid') === '7') return r.end(JSON.stringify({ messages: sevens.map((c) => ({ data: { type: 'MESSAGE_TYPE_CAST_ADD', fid: 7, castAddBody: { text: c.text } }, hash: c.hash })), nextPageToken: '' }))
  if (at.pathname === '/v2/farcaster/casts') {
    const hs = at.searchParams.get('casts').split(',')
    return r.end(JSON.stringify({ casts: sevens.filter((c) => hs.includes(c.hash.slice(2))).map((c) => ({ ...c, hash: c.hash.slice(2) })) }))
  }
  r.end('{}')
})
const nodePort = await listen(node)
const spare = createServer()
const port = await listen(spare)
spare.close()
// home page bodies held back until their test lets them through, by the page's ?held= number (open's `held`)
const gates = new Map()
// between the browser and the server: the home page's head at once, its body when its test lets it through (?held=) or
// right after; the page's first picture (through the server's /i/, which would ask Farcaster's CDN for it) never comes
// (but see open's `held`)
const proxy = createServer((q, r) => {
  const url = new URL(q.url, 'http://x')
  if (url.pathname.startsWith('/i/')) return
  // (a second and a half late, so the casts draw before it)
  if (url.pathname === `/api/look/${looky.fid}`) return void setTimeout(() => r.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(LOOK)), 1500)
  const up = request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: { ...q.headers, host: `127.0.0.1:${port}`, 'accept-encoding': 'identity' } }, async (u) => {
    const h = { ...u.headers }
    delete h['content-length']
    r.writeHead(u.statusCode, h)
    if (url.pathname !== '/' || !String(u.headers['content-type']).includes('html')) return u.pipe(r)
    let s = ''
    for await (const c of u) s += c
    const i = s.indexOf('</head>') + 7
    r.write(s.slice(0, i))
    await gates.get(url.searchParams.get('held'))?.promise
    r.end(s.slice(i))
  })
  // a page closed mid-request, or the server stopped at the end
  up.on('error', () => r.destroy())
  q.pipe(up)
})
const proxyPort = await listen(proxy)
let srv, browser
// one of our portable lists (server/lists.mjs), kept before the server starts: looky's casts
const LIST = '0c0ffee0-1111-4222-8333-444455556666'
before(async () => {
  const media = join(tmpDir('qc-'), 'media') // in a folder of its own: uploads arrive next to it
  await mkdir(media)
  await mkdir(join(media, 'lists'))
  await writeFile(join(media, 'lists', `${LIST}.json`), JSON.stringify({ list: { format: 'caster-list', version: 1, id: LIST, revision: 1, name: 'Lookers', emoji: '👀', network: 'combined', accounts: [looky.fid], curator: { network: 'farcaster', fid: looky.fid } }, listed: true, at: 1 }))
  srv = own(spawn(process.execPath, [new URL('../server/index.mjs', import.meta.url).pathname], { env: { ...process.env, PORT: String(port), NODE_URL: `http://127.0.0.1:${nodePort}`, FC_URL: `http://127.0.0.1:${nodePort}`, MEDIA_DIR: media, SITE_URL: 'https://quilcast.test', QUORUM_URL: `http://127.0.0.1:${nodePort}` }, stdio: 'ignore' }))
  // the server draws the home page in the background: wait until it serves it
  await until(async () => (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => '')).includes('id="app-js"'))
  browser = await webkit.launch()
})
after(async () => (await browser?.close(), proxy.closeAllConnections(), proxy.close(), srv.kill(), node.close()))

// a 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
/**
 * Open the home page through the slow line, with `storage` in localStorage; its errors are collected. `edit` changes
 * the page, `held` holds its body back until `release()` (and its pictures come then), `clock` fakes the page's timers (ctx.clock), `fail` is a glob
 * for requests that fail, `phone` makes it a 390 px phone (or a phone of the size it gives), and `path` opens another page than the home page.
 */
let gated = 0
async function open(storage = {}, { edit, held, clock, fail, phone, path = '/', when } = {}) {
  const ctx = await browser.newContext(phone ? { viewport: phone === true ? { width: 390, height: 844 } : phone, isMobile: true, hasTouch: true } : {})
  // a page with nothing stored is opened in June (or `when`), so a holiday's theme (Oct 24 to Nov 1, Dec 18 to Dec 31)
  // never changes what the tests see (#1230)
  const out = !Object.keys(storage).length
  if (clock || out || when) await ctx.clock.install(out || when ? { time: new Date(when || '2026-06-15T12:00') } : undefined)
  // nothing leaves this machine: the app's node, avatars and pictures elsewhere don't answer
  await ctx.route((u) => !['127.0.0.1', 'localhost'].includes(u.hostname), (r) => r.abort())
  if (fail) await ctx.route(fail, (r) => r.fulfill({ status: 404, body: 'gone' }))
  await ctx.addInitScript((s) => Object.entries(s).forEach(([k, v]) => localStorage.setItem(k, v)), storage)
  const page = await ctx.newPage()
  // (not waiting for the page's load, which waits for that picture)
  const id = String(++gated)
  if (held) {
    const gate = Promise.withResolvers()
    gates.set(id, gate)
    await ctx.route('**/i/**', async (r) => (await gate.promise, r.fulfill({ body: PNG, contentType: 'image/png' })))
  }
  const url = `http://127.0.0.1:${proxyPort}${held ? `/?held=${id}` : path}`
  if (edit) await page.route(url, async (r) => {
    const res = await r.fetch()
    await r.fulfill({ response: res, body: edit(await res.text()) })
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(url, { waitUntil: 'commit' })
  return { page, errors, ctx, release: () => gates.get(id)?.resolve(), close: () => ctx.close() }
}

// the app's own page, in place of the server's (which has a tab bar of its own)
const drawn = (page) => page.waitForFunction(() => document.querySelector('#app nav.tabbar') && !document.querySelector('.ssr-home'), null, { timeout: 30e3 })

// #502: scrolled down past the first page of a feed; a link, as the app follows one (go() in api.ts); Back's spot
const deep = (page) => page.waitForFunction(() => (scrollTo(0, document.documentElement.scrollHeight), document.querySelectorAll('#app article.cast').length > 25), null, { polling: 100, timeout: 30e3 })
const link = (page, path) => page.evaluate((p) => (history.pushState(null, '', p), dispatchEvent(new PopStateEvent('popstate'))), path)
// the page's clock goes on a minute at a time until `until` holds (a look still on its way when the clock jumps waits for
// the next minute), for up to a minute of real time rather than a count of jumps, which a loaded runner's slow looks run out of
const minutesUntil = async (page, ctx, until) => {
  for (const end = Date.now() + 60e3; Date.now() < end; ) {
    await ctx.clock.fastForward(61e3)
    if (await page.waitForFunction(until, null, { timeout: 3000 }).then(() => true, () => false)) return
  }
  assert.fail(`never: ${until}`)
}
const spot = (page, at, y) => page.waitForFunction(([at, y]) => location.pathname + location.search === at && Math.abs(scrollY - y) < 2, [at, y], { timeout: 10e3 })

// each test has a page of its own, so they all run at once
describe('the app in WebKit', { concurrency: true }, () => {
  test('signed in, the app draws its own home page once the server\'s page is parsed', async () => {
    const { page, errors, release, close } = await open({ 'quilcast:settings': '{}' }, { held: true })
    // the head's script has seen the account (data-own) with the page's body still on its way
    await page.locator('html[data-own]').waitFor({ state: 'attached' })
    release()
    await drawn(page)
    assert.equal(await page.locator('.crash').count(), 0)
    assert.deepEqual(errors, [])
    await close()
  })

  test('signed out, the server\'s page shows its other pictures when its first one and the page itself take over 3 s, and the app comes on the first key', async () => {
    // the head's script shows the other pictures 3 s in without that picture, with the page's body still on its way: once
    // it asked for the picture, the page's clock jumps those 3 s, and only then do the body and the picture come
    const { page, errors, ctx, release, close } = await open({}, { held: true, clock: true })
    await page.locator('meta[name="quilcast:lead"]').waitFor({ state: 'attached' })
    await page.locator('link[rel="preload"][as="image"]').waitFor({ state: 'attached' })
    await ctx.clock.fastForward(3000)
    release()
    await page.waitForFunction(() => document.readyState === 'complete' && document.querySelector('.ssr-home') && !document.querySelector('img[data-src]:not([src])'), null, { timeout: 30e3 })
    // nothing has started the app: no visitor has touched the page
    await ctx.clock.fastForward(10e3)
    assert.equal(await page.locator('html[data-up]').count(), 0)
    assert.equal(await page.locator('script[src*="/assets/"]').count(), 0)
    await page.keyboard.press('Tab')
    await drawn(page)
    assert.deepEqual(errors, [])
    await close()
  })

  test('signed out, a pointer move that stays put doesn\'t start the app, and one that goes somewhere does (#1229)', async () => {
    // PageSpeed Insights' browser sends a single move at 0,0 that no one made
    const { page, errors, close } = await open({})
    await page.waitForFunction(() => document.readyState !== 'loading' && document.querySelector('.ssr-home'), null, { timeout: 30e3 })
    await page.mouse.move(0, 0)
    await page.waitForTimeout(500)
    assert.equal(await page.locator('script[src*="/assets/"]').count(), 0)
    await page.mouse.move(200, 200, { steps: 2 })
    await drawn(page)
    assert.deepEqual(errors, [])
    await close()
  })

  test('signed out on a holiday, the server\'s page wears its theme\'s colors and the app still waits for the first key (#1679)', async () => {
    const { page, errors, ctx, close } = await open({}, { when: '2026-12-20T12:00' })
    await page.waitForFunction(() => document.readyState !== 'loading' && document.querySelector('.ssr-home'), null, { timeout: 30e3 })
    // Christmas: dark, its background color and its name effect, but not its picture, which comes with the app
    assert.deepEqual(await page.evaluate(() => {
      const r = document.documentElement
      return [r.dataset.theme, r.dataset.thName, getComputedStyle(document.body).backgroundColor, getComputedStyle(document.querySelector('.ssr-home .name')).textShadow !== 'none', r.hasAttribute('data-own'), r.hasAttribute('data-th-img')]
    }), ['dark', 'glow', 'rgb(18, 8, 6)', true, false, false])
    await ctx.clock.fastForward(10e3)
    assert.equal(await page.locator('script[src*="/assets/"]').count(), 0)
    await page.keyboard.press('Tab')
    await drawn(page)
    // the app wears all of it
    await page.locator('html[data-th-img][data-th-fx]').waitFor({ state: 'attached' })
    assert.deepEqual(errors, [])
    await close()
  })

  test('signed out, a holiday that ends before the app starts comes off the server\'s page with it (#1679)', async () => {
    // a minute before midnight: a slow machine (CI) can take over 10 s to get the page to its head script
    const { page, errors, ctx, close } = await open({}, { when: '2026-12-31T23:59:00' })
    await page.waitForFunction(() => document.readyState !== 'loading' && document.querySelector('.ssr-home'), null, { timeout: 30e3 })
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--bg')), '#120806')
    await ctx.clock.fastForward(80e3)
    await page.keyboard.press('Tab')
    await drawn(page)
    assert.deepEqual(await page.evaluate(() => [document.documentElement.style.getPropertyValue('--bg'), document.documentElement.dataset.theme ?? null]), ['', null])
    assert.deepEqual(errors, [])
    await close()
  })

  test('signed out, a tap on a cast before the app is up opens that cast once the app has drawn the page', async () => {
    const { page, errors, close } = await open({}, { phone: true })
    const card = page.locator('#app .ssr-home article.cast').first()
    await card.waitFor({ timeout: 30e3 })
    const href = await card.getAttribute('data-href')
    await card.locator('time').tap()
    await page.waitForFunction((h) => location.pathname === h, href, { timeout: 30e3 })
    assert.deepEqual(errors, [])
    await close()
  })

  test('signed out, a tap on a cast\'s button before the app is up is made again on that button once the app has drawn the page', async () => {
    const { page, errors, close } = await open({}, { phone: true })
    // Like, which asks a visitor to join (the app's footer has buttons the server's doesn't, so it's found by its icon)
    const like = page.locator('#app .ssr-home article.cast button.act.lk').first()
    await like.waitFor({ timeout: 30e3 })
    await like.tap()
    await page.waitForFunction(() => location.pathname === '/join', null, { timeout: 30e3 })
    assert.deepEqual(errors, [])
    await close()
  })

  test('an app that fails to start says so, with a Reload button, instead of leaving a blank page', async () => {
    // no #app to draw in: the app's start throws
    const { page, close } = await open({ 'quilcast:settings': '{}' }, { edit: (html) => html.replace('<div id="app">', '<div id="elsewhere">') })
    const crash = page.locator('.crash[role="alert"]')
    await crash.waitFor({ timeout: 30e3 })
    assert.match(await crash.innerText(), /Something went wrong/)
    assert.equal(await crash.getByRole('button', { name: 'Reload' }).count(), 1)
    await close()
  })

  test('signed in, app code that fails to load says so, with a Reload button, instead of leaving a blank page', async () => {
    // one of the files the app's first file needs is gone (a deploy, a cache): the app's own code never runs
    const { page, close } = await open({ 'quilcast:settings': '{}' }, { fail: '**/assets/ui-*.js' })
    const crash = page.locator('.crash[role="alert"]')
    await crash.waitFor({ timeout: 30e3 })
    assert.match(await crash.innerText(), /Something went wrong/)
    assert.equal(await crash.getByRole('button', { name: 'Reload' }).count(), 1)
    await close()
  })

  // a phone's page never scrolls sideways: 0.46.0's sixth cast action made every page with casts 30 px too wide
  const me = JSON.stringify([{ phrase: '', custody: '0x' + '0'.repeat(39) + '1', fid: 9, username: 'me', done: true }])
  const nodeAt = { node: `http://127.0.0.1:${nodePort}` }
  for (const [who, storage] of [
    ['signed out', { 'quilcast:settings': JSON.stringify(nodeAt) }],
    ['signed in', { 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt) }],
    ['in Quorum mode', { 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ ...nodeAt, quorum: true }) }],
  ]) test(`on a phone, the page with casts and the tab bar fits the screen, ${who}`, async () => {
    const { page, close } = await open(storage, { phone: true })
    await drawn(page)
    await page.locator('#app article.cast footer').first().waitFor({ timeout: 30e3 })
    const { wide, page: w } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, page: innerWidth }))
    assert.ok(wide <= w, `the page is ${wide} px wide on a ${w} px screen`)
    await close()
  })

  // #1403: on a narrow phone a profile's buttons wrap inside the card, not off its edge,
  // and on your own in Russian, where Редактировать профиль alone can't fit beside the avatar
  for (const [whose, fid, path, name, lang] of [['someone\'s', 9, '/u/user7', 'Seven', 'en'], ['your own, in Russian,', 12, '/u/looky', 'Looky', 'ru']]) test(`signed in on a 320 px phone, ${whose} profile's buttons all stay inside its card`, async () => {
    const me = JSON.stringify([{ phrase: '', custody: '0x' + '0'.repeat(39) + '1', fid, username: 'me', done: true }])
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ ...nodeAt, lang }) }, { path, phone: { width: 320, height: 640 } })
    await page.locator('#app .profile h2', { hasText: name }).waitFor({ timeout: 30e3 })
    const out = await page.evaluate(() => {
      const card = document.querySelector('#app .profile').getBoundingClientRect()
      return [...document.querySelectorAll('#app .profile .row-top .btns > *')].map((b) => b.getBoundingClientRect()).filter((b) => b.right > card.right - 16 || b.left < card.left).length
    })
    assert.equal(out, 0)
    await close()
  })

  // #1943: nothing is asked of an audio file's host until it's played, and one that won't play is an ordinary link card
  test('an audio file has a player, which gives way to its link when it can\'t play', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: `/c/${SONG.hash.slice(2)}` })
    const asked = []
    page.on('request', (r) => r.url().startsWith('https://audio.invalid') && asked.push(r.url()))
    const player = page.locator('#app .lc-inline audio')
    await player.waitFor({ timeout: 30e3 })
    assert.equal(await page.locator('#app .lc-inline .lc-title').innerText(), '01 My Song')
    assert.deepEqual(asked, [])
    await player.evaluate((a) => void a.play().catch(() => {}))
    await player.waitFor({ state: 'detached', timeout: 30e3 })
    assert.equal(await page.locator('#app a.linkcard').getAttribute('href'), SONG.embeds[0].url)
    await close()
  })

  // #490: browsing as someone shows their Following feed, read-only, with a way out
  const feedText = (page) => page.locator('#app article.cast').allInnerTexts().then((ts) => ts.join('\n'))
  test('signed out, a profile\'s Browse as shows their Following feed, and Exit goes back to Trending', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/u/user7' })
    await page.locator('#app .profile h2', { hasText: 'Seven' }).waitFor({ timeout: 30e3 })
    await page.locator('#app .profile button[aria-label="More"]').click()
    await page.getByRole('menuitem', { name: 'Browse as @user7' }).click()
    const banner = page.locator('#app .banner.browsing')
    await banner.getByText('Browsing as @user7').waitFor({ timeout: 30e3 })
    await page.locator('#app article.cast', { hasText: 'cast number 5' }).waitFor({ timeout: 30e3 })
    assert.equal(await page.evaluate(() => location.pathname + location.search), '/?as=user7')
    const text = await feedText(page)
    assert.ok(text.includes('cast number 6') && !text.includes('cast number 2'), text)
    assert.ok(followingAsked.some(([fid, viewer]) => fid === '7' && viewer === null))
    // a signed-out visitor can join from here, and the last account browsed as is remembered
    assert.equal(await banner.getByRole('link', { name: 'Join' }).count(), 1)
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('quilcast:browsed')).map((r) => r.fid)), [7])
    await banner.getByRole('link', { name: 'Exit' }).click()
    await page.locator('#app article.cast', { hasText: 'cast number 3' }).waitFor({ timeout: 30e3 })
    assert.equal(await page.locator('#app .banner.browsing').count(), 0)
    assert.equal(await page.evaluate(() => location.search), '')
    // the signed-out banner offers the account again
    assert.equal(await page.locator('#app .banner .recents a', { hasText: '@user7' }).getAttribute('href'), '/?as=user7')
    await close()
  })

  // #495: a profile's search finds only that account's casts, and is a link
  test('signed out, a profile\'s search shows only their matching casts, keeps ?q= in the address, and Escape ends it', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/u/user7' })
    await page.locator('#app .profile h2', { hasText: 'Seven' }).waitFor({ timeout: 30e3 })
    await page.locator('#app .profile button[aria-label="Search @user7\'s casts"]').click()
    const box = page.locator('#app .profile-search input')
    // opened with the button, the box takes focus
    await page.waitForFunction(() => document.activeElement === document.querySelector('#app .profile-search input'))
    await box.fill('rad')
    await page.locator('#app article.cast', { hasText: 'a RAD feature' }).waitFor({ timeout: 30e3 })
    assert.ok(!(await feedText(page)).includes('nothing to see'))
    assert.equal(await page.locator('#app .lk-feed [role="tablist"], #app .lk-feed .tabs').count(), 0, 'no Casts/Replies tabs while searching')
    await page.waitForFunction(() => location.search === '?q=rad')
    await box.fill('zebra')
    await page.locator('#app .note', { hasText: 'No casts by @user7 match “zebra”.' }).waitFor({ timeout: 30e3 })
    await box.press('Escape')
    await page.waitForFunction(() => location.search === '' && !document.querySelector('#app .profile-search'))
    await close()
  })

  test('a profile link with ?q= opens with its search', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/u/user7?q=see' })
    await page.locator('#app article.cast', { hasText: 'nothing to see' }).waitFor({ timeout: 30e3 })
    assert.equal(await page.locator('#app .profile-search input').inputValue(), 'see')
    // a link doesn't focus the box, so a phone's keyboard stays down
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('#app .profile-search input')), false)
    assert.ok(!(await feedText(page)).includes('a RAD feature'))
    // the profile's own link (no ?q=) ends the search; Back brings it back
    await page.evaluate(() => (history.pushState(null, '', '/u/user7'), dispatchEvent(new PopStateEvent('popstate'))))
    await page.waitForFunction(() => !document.querySelector('#app .profile-search') && document.querySelector('#app .lk-feed [role="tablist"]'))
    await page.evaluate(() => history.back())
    await page.waitForFunction(() => location.search === '?q=see' && document.querySelector('#app .profile-search input')?.value === 'see')
    await page.locator('#app article.cast', { hasText: 'nothing to see' }).waitFor({ timeout: 30e3 })
    await close()
  })

  // #643: a Farcaster Article reads as one: its page has the cover, the title and every part in article Markdown, and its
  // parts aren't listed again as replies; a part's page leads back to it, above which the first cast is the article's card
  test('a Farcaster Article opens whole on its page, and a part of it leads back to it', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: `/c/${ART.root}` })
    const full = page.locator('#app .fc-article.full')
    await full.locator('ul li', { hasText: 'two' }).waitFor({ timeout: 30e3 })
    assert.equal(await full.locator('h1.fa-title').innerText(), 'Gardens on Mars')
    assert.equal(await full.locator('h3').first().innerText(), 'Soil')
    assert.equal(await full.locator('strong').first().innerText(), 'red')
    assert.equal(await full.locator('u').innerText(), 'underline')
    assert.ok(await full.locator('img.fa-cover').count())
    // the real reply is listed, the part isn't
    await page.locator('#app article.cast', { hasText: 'what a read' }).waitFor({ timeout: 10e3 })
    assert.equal(await page.locator('#app article.cast:not(.focus)', { hasText: 'The second part' }).count(), 0)
    // the part's own page
    await link(page, `/c/${ART.part}`)
    await page.locator('#app .fc-article.full a.fa-more', { hasText: '2' }).waitFor({ timeout: 30e3 })
    assert.equal(await page.locator('#app .fc-article.full a.fa-more').getAttribute('href'), `/c/${ART.root}`)
    const card = page.locator('#app article.cast:not(.focus) .fc-article')
    await card.waitFor({ timeout: 10e3 })
    assert.equal(await card.locator('.fa-title').innerText(), 'Gardens on Mars')
    assert.ok(!(await card.innerText()).includes('## Soil'))
    assert.deepEqual(errors, [])
    await close()
  })

  // #502: Back from a cast goes back to the spot in the feed, with the pages loaded by scrolling still there
  test('on a desktop, Back from a cast keeps the feed\'s place and its later pages; a link starts at the top', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/channel/longfeed' })
    const cards = page.locator('#app article.cast')
    await cards.first().waitFor({ timeout: 30e3 })
    // scrolled down into the second page
    await page.waitForFunction(() => (scrollTo(0, document.documentElement.scrollHeight), document.querySelectorAll('#app article.cast').length > 25), null, { polling: 100, timeout: 30e3 })
    const target = page.locator('#app article.cast', { hasText: 'long feed cast 40' }).first()
    await target.scrollIntoViewIfNeeded()
    await page.evaluate(() => scrollBy(0, -100))
    const before = await page.evaluate(() => ({ y: scrollY, n: document.querySelectorAll('#app article.cast').length }))
    assert.ok(before.y > 1000, `scrolled to ${before.y}`)
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    // a cast opened by a link starts at the top
    assert.equal(await page.evaluate(() => scrollY), 0)
    await page.goBack({ waitUntil: 'commit' })
    await page.waitForFunction((y) => location.pathname === '/channel/longfeed' && Math.abs(scrollY - y) < 2, before.y, { timeout: 10e3 })
    assert.ok(await cards.count() >= before.n, 'the later pages are gone')
    await target.waitFor()
    // the app's own Back does the same
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.evaluate(() => history.back())
    await page.waitForFunction((y) => location.pathname === '/channel/longfeed' && Math.abs(scrollY - y) < 2, before.y, { timeout: 10e3 })
    // after a refresh, Back finds the refreshed list, not the one before it
    await page.locator('#app button[aria-label="Refresh"]').click()
    await page.waitForFunction(() => scrollY === 0 && document.querySelectorAll('#app article.cast').length <= 25, null, { polling: 100, timeout: 10e3 })
    await page.waitForFunction(() => (scrollTo(0, document.documentElement.scrollHeight), document.querySelectorAll('#app article.cast').length > 25), null, { polling: 100, timeout: 30e3 })
    await target.scrollIntoViewIfNeeded()
    const again = await page.evaluate(() => scrollY)
    assert.ok(again > 1000, `scrolled to ${again}`)
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.goBack({ waitUntil: 'commit' })
    await page.waitForFunction((y) => location.pathname === '/channel/longfeed' && Math.abs(scrollY - y) < 2, again, { timeout: 10e3 })
    // a link to the feed starts it over at the top
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.evaluate(() => (history.pushState(null, '', '/channel/longfeed'), dispatchEvent(new PopStateEvent('popstate'))))
    await page.waitForFunction(() => location.pathname === '/channel/longfeed' && document.querySelector('#app article.cast') && document.querySelectorAll('#app article.cast').length <= 25, null, { polling: 100, timeout: 10e3 })
    assert.equal(await page.evaluate(() => scrollY), 0)
    assert.deepEqual(errors, [])
    await close()
  })

  test('a feed offers its new posts in a pill that puts them on top, scrolled down or at the top (#640, #857)', async () => {
    const { page, errors, ctx, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/channel/livefeed', clock: true })
    const first = () => page.evaluate(() => document.querySelector('#app article.cast')?.innerText || '')
    await page.locator('#app article.cast', { hasText: 'long feed cast 1' }).first().waitFor({ timeout: 30e3 })
    await page.evaluate(() => scrollTo(0, 1500))
    const pill = page.locator('#app .new-posts')
    // a few minutes go by with nothing new: no pill
    for (let i = 0; i < 2; i++) await ctx.clock.fastForward(61e3), await page.waitForTimeout(1000)
    assert.equal(await pill.count(), 0)
    // two new casts by two people: the pill says so with both faces, and the list stays where it was
    liveNews.livefeed = 2
    await minutesUntil(page, ctx, () => document.querySelector('#app .new-posts'))
    assert.match(await pill.innerText(), /2 new posts\s*$/)
    assert.equal(await pill.locator('.avatar').count(), 2)
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - 1500) < 2)
    assert.match(await first(), /long feed cast 1\b/)
    // a tap puts them on top and goes up to them
    await pill.click()
    await page.waitForFunction(() => scrollY === 0 && document.querySelector('#app article.cast')?.innerText.includes('brand new cast 2'), null, { timeout: 10e3 })
    assert.equal(await pill.count(), 0)
    // at the top, a new one waits behind the pill too, and a nudge of the page doesn't let it in
    liveNews.livefeed = 3
    await minutesUntil(page, ctx, () => document.querySelector('#app .new-posts'))
    assert.match(await pill.innerText(), /1 new post\s*$/)
    await page.evaluate(() => (scrollTo(0, 1), scrollTo(0, 0)))
    await page.waitForTimeout(300)
    assert.match(await first(), /brand new cast 2\b/)
    await pill.click()
    await page.waitForFunction(() => document.querySelector('#app article.cast')?.innerText.includes('brand new cast 3'), null, { timeout: 10e3 })
    assert.equal(await pill.count(), 0)
    assert.equal(await page.evaluate(() => scrollY), 0)
    const shown = await page.$$eval('#app article.cast', (as) => as.map((a) => a.innerText.match(/(brand new|long feed) cast \d+/)?.[0]).filter(Boolean))
    assert.deepEqual(shown.slice(0, 4), ['brand new cast 3', 'brand new cast 2', 'brand new cast 1', 'long feed cast 1'])
    assert.equal(new Set(shown).size, shown.length, `repeated: ${shown}`)
    assert.deepEqual(errors, [])
    await close()
  })

  test('Home opened on its cached page keeps it, and offers what\'s new above it in the pill; a reload just replaces it (#857)', async () => {
    // the cache from the last visit starts at the page's third cast: the first two are new
    const cached = JSON.parse(longFeed(new URLSearchParams(), 'following cast')).casts.slice(2, 22)
    const storage = { 'quilcast:accounts': JSON.stringify([{ phrase: '', custody: '0x' + '0'.repeat(39) + '1', fid: 13, username: 'reader', done: true }]), 'quilcast:settings': JSON.stringify(nodeAt), 'quilcast:feed:13:following': JSON.stringify(cached) }
    // (signed in, the stand-in node has no notifications or casts by fid for the nav's dots, so the page logs errors)
    const { page, close } = await open(storage)
    const pill = page.locator('#app .new-posts')
    const first = () => page.evaluate(() => document.querySelector('#app article.cast')?.innerText.match(/following cast \d+/)?.[0])
    await pill.waitFor({ timeout: 30e3 })
    assert.match(await pill.innerText(), /2 new posts\s*$/)
    assert.equal(await first(), 'following cast 3')
    await pill.click()
    await page.waitForFunction(() => document.querySelector('#app article.cast')?.innerText.includes('following cast 1'), null, { timeout: 10e3 })
    assert.equal(await pill.count(), 0)
    const shown = await page.$$eval('#app article.cast', (as) => as.map((a) => a.innerText.match(/following cast \d+/)?.[0]))
    assert.deepEqual(shown.slice(0, 4), ['following cast 1', 'following cast 2', 'following cast 3', 'following cast 4'])
    assert.equal(new Set(shown).size, shown.length, `repeated: ${shown}`)
    // a reload (Home tapped again) reads the cache too, but replaces it with what's new, no pill
    await page.evaluate((c) => (localStorage.setItem('quilcast:feed:13:following', c), dispatchEvent(new Event('refresh'))), JSON.stringify(cached))
    await page.waitForTimeout(500)
    await page.waitForFunction(() => document.querySelector('#app article.cast')?.innerText.includes('following cast 1'), null, { timeout: 10e3 })
    assert.equal(await pill.count(), 0)
    await close()
  })

  test('a channel Back brings back still looks for new posts (#640)', async () => {
    const { page, errors, ctx, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/channel/liveback', clock: true })
    const card = (text) => page.locator('#app article.cast', { hasText: text }).first().waitFor({ timeout: 30e3 })
    await card('long feed cast 1')
    // on to another channel in the same page, and Back
    await link(page, '/channel/longfeed')
    await page.waitForFunction(() => location.pathname === '/channel/longfeed')
    await card('long feed cast 1')
    await page.evaluate(() => history.back())
    await page.waitForFunction(() => location.pathname === '/channel/liveback')
    await card('long feed cast 1')
    await page.evaluate(() => scrollTo(0, 1500))
    liveNews.liveback = 1
    await minutesUntil(page, ctx, () => document.querySelector('#app .new-posts'))
    assert.match(await page.locator('#app .new-posts').innerText(), /1 new post\s*$/)
    assert.deepEqual(errors, [])
    await close()
  })

  test('Back to a page visited twice finds each visit\'s own place and pages', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/channel/longfeed' })
    const cards = page.locator('#app article.cast')
    await cards.first().waitFor({ timeout: 30e3 })
    await deep(page)
    const target = page.locator('#app article.cast', { hasText: 'long feed cast 40' }).first()
    await target.scrollIntoViewIfNeeded()
    const first = await page.evaluate(() => ({ y: scrollY, n: document.querySelectorAll('#app article.cast').length }))
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    // the feed again by a link, which starts it over, scrolled a little way into its first page
    await link(page, '/channel/longfeed')
    await page.locator('#app article.cast', { hasText: 'long feed cast 20' }).first().waitFor({ timeout: 10e3 })
    const second = await page.evaluate(() => (scrollTo(0, 600), scrollY))
    assert.ok(second > 0 && first.y - second > 1000, `${second} vs ${first.y}`)
    await page.locator('#app article.cast', { hasText: 'long feed cast 9' }).first().click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.goBack({ waitUntil: 'commit' })
    await spot(page, '/channel/longfeed', second)
    await page.goBack({ waitUntil: 'commit' })
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    // the first visit comes back as it was: its spot and its 2 pages, not the second visit's
    await page.goBack({ waitUntil: 'commit' })
    await spot(page, '/channel/longfeed', first.y)
    assert.ok(await cards.count() >= first.n, 'the later pages are gone')
    assert.deepEqual(errors, [])
    await close()
  })

  test('Back to a channel reached from another channel that was refreshed finds its place', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/channel/longfeed' })
    const cards = page.locator('#app article.cast')
    await cards.first().waitFor({ timeout: 30e3 })
    await page.locator('#app button[aria-label="Refresh"]').click()
    await page.locator('#app article.cast', { hasText: 'long feed cast 20' }).first().waitFor({ timeout: 10e3 })
    // the same page, drawn for another channel
    await link(page, '/channel/second')
    await page.locator('#app article.cast', { hasText: 'long feed cast 20' }).first().waitFor({ timeout: 10e3 })
    await deep(page)
    const target = page.locator('#app article.cast', { hasText: 'long feed cast 40' }).first()
    await target.scrollIntoViewIfNeeded()
    const before = await page.evaluate(() => ({ y: scrollY, n: document.querySelectorAll('#app article.cast').length }))
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.goBack({ waitUntil: 'commit' })
    await spot(page, '/channel/second', before.y)
    assert.ok(await cards.count() >= before.n, 'the later pages are gone')
    assert.deepEqual(errors, [])
    await close()
  })

  // #669: a wallet account whose setup is stuck (the registration failed, and only its wallet's Try again would go on)
  // has a way out, and Add account opens the join choices instead of that setup
  test('a stuck account setup can be set aside from Add account, resumed, and started over', async () => {
    const mine = '0x' + '0'.repeat(39) + '1', wallet = '0x' + '0'.repeat(39) + '2'
    const accounts = JSON.stringify([{ phrase: '', custody: mine, fid: 9, username: 'me', done: true }, { phrase: '', wallet, display: 'Stuck' }])
    const { page, close } = await open({ 'quilcast:accounts': accounts, 'quilcast:current': wallet, 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/join' })
    const h1 = page.locator('#app .join h1')
    const stuck = () => page.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 30e3 })
    await h1.filter({ hasText: 'Setting up your account' }).waitFor({ timeout: 30e3 })
    await stuck()
    // Add account, from Settings → Account's list: the choices, with a way back to the unfinished one
    await link(page, '/settings/account')
    await page.locator('#app .acct.add').click()
    await h1.filter({ hasText: 'Add an account' }).waitFor()
    await page.getByRole('button', { name: 'Finish setting up Stuck' }).click()
    await h1.filter({ hasText: 'Setting up your account' }).waitFor()
    await stuck()
    // Start over: the unfinished account leaves this browser, and the choices come back as the other account
    await page.getByRole('button', { name: 'Start over' }).click()
    await h1.filter({ hasText: 'Add an account' }).waitFor()
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('quilcast:accounts')).map((a) => a.wallet || a.custody)), [mine])
    assert.equal(await page.evaluate(() => localStorage.getItem('quilcast:current')), mine)
    await close()
  })

  // #1302: farcaster.xyz's compose link, on our host
  test('a compose link opens the composer with its draft, and signed out it waits through joining', async () => {
    const path = `/~/compose?text=${encodeURIComponent('hello there')}&embeds[]=https://example.com/`
    const composed = async (page, at = '/') => {
      const sheet = page.getByRole('dialog', { name: 'New cast' })
      await sheet.waitFor({ timeout: 30e3 })
      assert.equal(await sheet.locator('textarea').first().inputValue(), 'hello there')
      assert.equal(await sheet.locator('.embed-preview').count(), 1)
      // the link is gone from the address, so a reload or Back doesn't bring it back
      assert.equal(await page.evaluate(() => location.pathname + location.search), at)
    }
    const signedIn = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt) }, { path })
    await composed(signedIn.page)
    await signedIn.close()
    // a first visit, with nothing stored
    const { page, close } = await open({}, { path })
    await page.waitForFunction(() => location.pathname === '/join', null, { timeout: 30e3 })
    assert.equal(await page.getByRole('dialog', { name: 'New cast' }).count(), 0)
    // signed in in this tab, the draft opens
    await page.evaluate((a) => localStorage.setItem('quilcast:accounts', a), me)
    await page.reload({ waitUntil: 'commit' })
    await composed(page, '/join')
    await close()
  })

  test('a reload stays where the page was', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/channel/longfeed' })
    await page.locator('#app article.cast', { hasText: 'long feed cast 20' }).first().waitFor({ timeout: 30e3 })
    const y = await page.evaluate(() => (scrollTo(0, 1000), scrollY))
    assert.equal(y, 1000)
    await page.reload({ waitUntil: 'commit' })
    await page.waitForFunction((y) => document.querySelector('#app article.cast') && Math.abs(scrollY - y) < 2, y, { timeout: 15e3 })
    assert.deepEqual(errors, [])
    await close()
  })

  test('Home\'s threaded Following comes back with its pages and goes on without repeats; its tab comes back too', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/?as=reader' })
    const cards = page.locator('#app article.cast')
    await page.locator('#app article.cast', { hasText: 'following cast 1' }).first().waitFor({ timeout: 30e3 })
    await deep(page)
    const target = page.locator('#app article.cast', { hasText: 'following cast 40' }).first()
    await target.scrollIntoViewIfNeeded()
    const before = await page.evaluate(() => ({ y: scrollY, n: document.querySelectorAll('#app article.cast').length }))
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.goBack({ waitUntil: 'commit' })
    await spot(page, '/?as=reader', before.y)
    assert.ok(await cards.count() >= before.n, 'the later pages are gone')
    // scrolling on loads the third page, and nothing shows twice
    await page.waitForFunction(() => (scrollTo(0, document.documentElement.scrollHeight), document.querySelector('#app').innerText.includes('following cast 75')), null, { polling: 100, timeout: 30e3 })
    const shown = await page.$$eval('#app article.cast', (as) => as.map((a) => a.innerText.match(/following cast \d+/)?.[0]).filter(Boolean))
    assert.equal(new Set(shown).size, shown.length, `repeated: ${shown}`)
    // Trending, left for a cast, is the tab Back comes back to
    await page.getByRole('tab', { name: 'Trending' }).click()
    await page.locator('#app article.cast', { hasText: 'cast number 3' }).first().click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.goBack({ waitUntil: 'commit' })
    await page.waitForFunction(() => location.search === '?as=reader' && document.querySelector('#app [role="tab"][aria-selected="true"]')?.textContent === 'Trending', null, { timeout: 10e3 })
    await close()
  })

  test('Back after leaving while Following\'s next page was loading shows that page in full', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/?as=slowpoke' })
    await page.locator('#app article.cast', { hasText: 'following cast 25' }).first().waitFor({ timeout: 30e3 })
    // the next page is asked for (it takes 2 s), and a cast is opened meanwhile; that page arrives after the feed is left
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight))
    await page.locator('#app .spinner').waitFor({ timeout: 5e3 })
    await page.locator('#app article.cast', { hasText: 'following cast 24' }).first().click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.waitForTimeout(2500)
    await page.goBack({ waitUntil: 'commit' })
    await page.locator('#app article.cast', { hasText: 'following cast 24' }).first().waitFor({ timeout: 10e3 })
    await page.waitForFunction(() => (scrollTo(0, document.documentElement.scrollHeight), document.querySelector('#app').innerText.includes('following cast 26')), null, { polling: 100, timeout: 15e3 })
    await close()
  })

  test('Back to a profile, or a reload of it whose look draws late, keeps the casts where they were; its tab comes back too', async () => {
    const { page, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { path: '/u/looky' })
    await page.locator('#app').getByText('About line 8').waitFor({ timeout: 30e3 })
    await page.locator('#app article.cast', { hasText: 'looky cast 1' }).first().waitFor({ timeout: 30e3 })
    await deep(page)
    const target = page.locator('#app article.cast', { hasText: 'looky cast 40' }).first()
    await target.scrollIntoViewIfNeeded()
    const top = (await target.boundingBox()).y
    await target.click()
    await page.waitForFunction(() => location.pathname.startsWith('/c/'))
    await page.goBack({ waitUntil: 'commit' })
    await page.locator('#app').getByText('About line 8').waitFor({ timeout: 10e3 })
    await page.waitForTimeout(500)
    assert.ok(Math.abs((await target.boundingBox()).y - top) < 2, `${(await target.boundingBox()).y} vs ${top}`)
    // after a reload the look comes a second and a half after the casts, and pushes them down: the page keeps them in
    // place until it has settled
    const near = page.locator('#app article.cast', { hasText: 'looky cast 15' }).first()
    await near.scrollIntoViewIfNeeded()
    const nearTop = (await near.boundingBox()).y
    await page.reload({ waitUntil: 'commit' })
    await page.locator('#app').getByText('About line 8').waitFor({ timeout: 10e3 })
    await page.waitForTimeout(1000)
    assert.ok(Math.abs((await near.boundingBox()).y - nearTop) < 2, `${(await near.boundingBox()).y} vs ${nearTop}`)
    await page.getByRole('tab', { name: 'Replies' }).click()
    await link(page, '/channel/longfeed')
    await page.locator('#app article.cast', { hasText: 'long feed cast 1' }).first().waitFor({ timeout: 10e3 })
    await page.goBack({ waitUntil: 'commit' })
    await page.waitForFunction(() => location.pathname === '/u/looky' && document.querySelector('#app [role="tab"][aria-selected="true"]')?.textContent === 'Replies', null, { timeout: 10e3 })
    await close()
  })

  test('signed in, a ?as= link shows their feed without the composer, and Exit goes back to your own', async () => {
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ ...nodeAt, quorum: true }) }, { path: '/?as=seven' })
    await page.locator('#app .banner.browsing').getByText('Browsing as @user7').waitFor({ timeout: 30e3 })
    await page.locator('#app article.cast', { hasText: 'cast number 5' }).waitFor({ timeout: 30e3 })
    assert.ok(followingAsked.some(([fid, viewer]) => fid === '7' && viewer === '9'))
    assert.equal(await page.locator('#app .q-sub').innerText().then((t) => t.includes('From people @user7 follows')), true)
    assert.equal(await page.locator('#app .banner.browsing').getByRole('link', { name: 'Join' }).count(), 0)
    assert.equal(await page.locator('#app .q-compose').count(), 0)
    await page.locator('#app .banner.browsing').getByRole('link', { name: 'Exit' }).click()
    // your own Following (casts 4 and 2), not Trending (which also has 1 and 3) and not @user7's (5 and 6)
    await page.locator('#app article.cast', { hasText: 'cast number 2' }).waitFor({ timeout: 30e3 })
    const own = await feedText(page)
    assert.ok(!/cast number [1356]/.test(own), own)
    assert.ok((await page.locator('#app .q-sub').innerText()).includes('From people you follow'))
    assert.equal(await page.locator('#app .q-compose').count(), 1)
    await close()
  })

  // #417: Back closes the image viewer and stays on the page, and a double tap zooms in on the spot and back out
  test('on a phone, Back closes the image viewer, which zooms on a double tap', async () => {
    const { page, ctx, errors, close } = await open({ 'quilcast:settings': JSON.stringify(nodeAt) }, { phone: true })
    // the cast's pictures, 800×600
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#48c"/></svg>'
    await ctx.route('https://imagedelivery.net/**', (r) => r.fulfill({ body: svg, contentType: 'image/svg+xml' }))
    await drawn(page)
    const pics = page.locator('#app article.cast button.img')
    await pics.first().waitFor({ timeout: 30e3 })
    const where = await page.evaluate(() => location.href)
    const box = page.locator('.lightbox')
    const img = box.locator('img')
    const scale = () => img.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a)
    const scaled = (a) => page.waitForFunction((a) => Math.abs(new DOMMatrix(getComputedStyle(document.querySelector('.lightbox img')).transform).a - a) < 1e-6, a)
    const openIt = async () => (await pics.first().click(), await box.waitFor(), await img.evaluate((el) => el.decode()))
    const dbl = async (p) => (await page.touchscreen.tap(p.x, p.y), await page.waitForTimeout(80), await page.touchscreen.tap(p.x, p.y))
    // fingers on the picture: [type, finger, x, y] (pointer events, which the viewer's gestures go by)
    const touch = (steps) => page.evaluate((steps) => {
      const el = document.querySelector('.lightbox img')
      for (const [type, id, x, y] of steps) el.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: id === 1 }))
    }, steps)
    const swipe = (x, y, dx) => touch([['pointerdown', 1, x, y], ['pointermove', 1, x + dx / 3, y], ['pointermove', 1, x + dx, y], ['pointerup', 1, x + dx, y]])
    const count = () => box.locator('.lb-count').innerText()
    // the page's own listeners, after the app's: the router hears a pop only if this does
    await page.evaluate(() => ((window.pops = 0), addEventListener('popstate', () => window.pops++)))
    const pops = () => page.evaluate(() => window.pops)
    // the backdrop, below the picture even when zoomed
    const backdrop = { x: 20, y: 830 }

    await page.evaluate(() => scrollTo(0, 60))
    await openIt()
    const y = await page.evaluate(() => scrollY)
    const r = await img.boundingBox()
    const mid = { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    // a swipe at 1× goes to the next picture
    assert.equal(await count(), '1 / 2')
    await swipe(mid.x, mid.y, -120)
    await box.locator('.lb-count', { hasText: '2 / 2' }).waitFor()
    await img.evaluate((el) => el.decode())

    // a double tap on the picture's right half zooms in there: that spot stays under the finger
    const at = { x: r.x + r.width * 0.75, y: mid.y }
    await dbl(at)
    await scaled(2.5)
    const z = await img.boundingBox()
    assert.ok(Math.abs(z.x + z.width * 0.75 - at.x) < 2, 'the tapped spot moved')
    // zoomed, a swipe pans it instead of moving on, and a tap on the backdrop doesn't close it
    const x0 = z.x
    await swipe(mid.x, mid.y, 60)
    await page.waitForFunction((x0) => document.querySelector('.lightbox img').getBoundingClientRect().x > x0 + 30, x0)
    assert.equal(await count(), '2 / 2')
    await page.touchscreen.tap(backdrop.x, backdrop.y)
    await page.waitForTimeout(400)
    assert.equal(await box.count(), 1)
    assert.equal(await scale(), 2.5)
    // and a double tap zooms back out
    await dbl(mid)
    await scaled(1)
    await page.waitForTimeout(400)

    // two fingers spread twice as far apart zoom it in twice; 0 fits it again, + zooms in
    await touch([['pointerdown', 1, mid.x - 50, mid.y], ['pointerdown', 2, mid.x + 50, mid.y], ['pointermove', 2, mid.x + 100, mid.y], ['pointermove', 2, mid.x + 150, mid.y], ['pointerup', 2, mid.x + 150, mid.y], ['pointerup', 1, mid.x - 50, mid.y]])
    await scaled(2)
    assert.equal(await count(), '2 / 2')
    await page.keyboard.press('0')
    await scaled(1)
    await page.keyboard.press('+')
    await scaled(1.5)

    // Back closes it on the same page, where it was (the router, which scrolls a page it goes to to the top, never
    // heard it); Forward opens it again, on the picture it was left on; Back once more
    await page.waitForTimeout(600)
    await page.evaluate(() => history.back())
    await box.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => location.href), where)
    assert.equal(await page.evaluate(() => scrollY), y)
    await page.evaluate(() => history.forward())
    await box.waitFor()
    assert.equal(await count(), '2 / 2')
    // closed right after a swipe, Forward still opens it on the picture it was left on
    await img.evaluate((el) => el.decode())
    await swipe(mid.x, mid.y, 120)
    await box.locator('.lb-count', { hasText: '1 / 2' }).waitFor()
    await box.getByRole('button', { name: 'Close' }).click()
    await box.waitFor({ state: 'detached' })
    await page.waitForFunction(() => !history.state?.['quilcast:viewing'])
    await page.evaluate(() => history.forward())
    await box.waitFor()
    assert.equal(await count(), '1 / 2')
    await page.evaluate(() => history.back())
    await box.waitFor({ state: 'detached' })

    // ✕, Escape and a tap on the backdrop close it without leaving its history entry behind
    for (const shut of [() => box.getByRole('button', { name: 'Close' }).click(), () => page.keyboard.press('Escape'), () => page.touchscreen.tap(backdrop.x, backdrop.y)]) {
      await openIt()
      assert.ok(await page.evaluate(() => history.state?.['quilcast:viewing']))
      await shut()
      await box.waitFor({ state: 'detached' })
      await page.waitForFunction(() => !history.state?.['quilcast:viewing'])
      assert.equal(await page.evaluate(() => location.href), where)
    }
    assert.equal(await pops(), 0)
    assert.deepEqual(errors, [])
    await close()
  })

  // #467: a mini app at game.test, its link metadata not looked up, opened from the Mini apps page. The page gets there
  // by itself rather than by a new load: a load sets localStorage again, and the old page, hearing another tab change the
  // accounts, would go home
  const game = async (ctx) => {
    await ctx.route('**/api/unfurl**', (r) => r.fulfill({ body: 'null', contentType: 'application/json' }))
    await ctx.route('https://game.test/**', (r) => r.fulfill({ body: '<!doctype html><title>game</title><p>a game</p>', contentType: 'text/html' }))
  }
  const toApps = async (page) => {
    await drawn(page)
    // (until the router hears it: it starts listening a moment after the page is drawn)
    await page.evaluate(() => history.pushState(null, '', '/apps'))
    await page.waitForFunction(() => document.querySelector('[aria-label="Mini app link"]') || void dispatchEvent(new Event('popstate')), null, { polling: 100, timeout: 30e3 })
  }
  const launchGame = async (page) => {
    await page.getByLabel('Mini app link').fill('https://game.test/')
    await page.getByLabel('Mini app link').press('Enter')
    await page.locator('section.mini').waitFor()
  }

  // #467: on a desktop, in either layout, a mini app's window goes full screen over the sidebar and the feed, with its
  // header and the dock still in reach; the app keeps it (minimized, and closed and opened again), and Escape leaves it
  for (const [who, quorum] of [['', false], [', in Quorum mode', true]]) test(`on a desktop, a mini app goes full screen and back${who}`, async () => {
    const { page, ctx, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ ...nodeAt, quorum }) })
    await game(ctx)
    const win = page.locator('section.mini')
    // what's on top at a point: the window, the dock or something else
    const top = (where) => page.evaluate(([x, y]) => {
      const el = document.elementFromPoint(x, y)
      return el?.closest('.dock') ? 'dock' : el?.closest('section.mini') ? 'mini' : el?.tagName
    }, where)
    const mid = async (loc) => (({ x, y, width, height }) => [x + width / 2, y + height / 2])(await loc.boundingBox())
    const { width, height } = page.viewportSize()
    const toggle = (name) => win.getByRole('button', { name, exact: true })

    await toApps(page)
    await launchGame(page)
    // Quorum mode's Expand is this toggle now
    assert.equal(await win.getByRole('button', { name: 'Expand' }).count(), 0)
    assert.ok((await win.boundingBox()).width < width / 2, 'a window to start with')
    await toggle('Full screen').click()
    await toggle('Exit full screen').waitFor()
    const r = await win.boundingBox()
    assert.deepEqual([r.x, r.y, r.width, r.height], [0, 0, width, height])
    // the sidebar is behind it, the header's buttons and the dock in front, and the app's frame clear of the dock
    assert.equal(await top([40, height / 2]), 'mini')
    for (const name of ['Minimize', 'More', 'Close', 'Exit full screen']) assert.equal(await top(await mid(win.getByRole('button', { name, exact: true }))), 'mini', name)
    const dock = page.locator('nav.dock button.open')
    assert.equal(await top(await mid(dock)), 'dock')
    const f = await win.locator('iframe').boundingBox()
    assert.ok(f.y + f.height <= (await dock.boundingBox()).y, 'the dock covers the app')
    // nothing behind it takes focus, so Tab stays with the window and the dock
    assert.equal(await page.evaluate(() => (document.querySelector('.side a').focus(), document.activeElement.closest('.side'))), null)
    // Escape for something over the window is for that, not for full screen: the More menu, and Quorum's composer
    const more = win.getByRole('button', { name: 'More' })
    await more.click()
    await page.locator('.menu').waitFor()
    await page.keyboard.press('Escape')
    await win.locator('.mini-name').click()
    await page.locator('.menu').waitFor({ state: 'detached' })
    assert.equal(await toggle('Exit full screen').count(), 1)
    if (quorum) {
      await win.getByRole('button', { name: 'Share in a cast' }).click()
      await page.locator('.modal textarea').first().focus()
      await page.keyboard.press('Escape')
      await page.locator('.modal').waitFor({ state: 'detached' })
      assert.equal(await toggle('Exit full screen').count(), 1)
    }

    // minimized and shown again from the dock, it's still full screen
    await win.getByRole('button', { name: 'Minimize' }).click()
    await win.waitFor({ state: 'hidden' })
    await dock.click()
    await toggle('Exit full screen').waitFor()
    // and it opens that way next time, until Escape takes it back to a window
    const reopen = async () => (await win.getByRole('button', { name: 'Close' }).click(), await win.waitFor({ state: 'detached' }), await launchGame(page))
    await reopen()
    await toggle('Exit full screen').waitFor()
    await page.keyboard.press('Escape')
    await toggle('Full screen').waitFor()
    assert.ok((await win.boundingBox()).width < width / 2)
    await reopen()
    await toggle('Full screen').waitFor()

    // Fill the monitor: the browser full screen too; the toggle leaves both, back to the window it was, remembering nothing
    const monitor = async () => (await more.click(), await page.getByRole('menuitem', { name: 'Fill the monitor' }).click(), await page.waitForFunction(() => document.fullscreenElement === document.documentElement))
    await monitor()
    await toggle('Exit full screen').click()
    await page.waitForFunction(() => !document.fullscreenElement)
    await toggle('Full screen').waitFor()
    assert.equal(await page.evaluate(() => localStorage.getItem('quilcast:full')), '{}')
    // a window kept full screen stays so after it, here left by minimizing the app
    await toggle('Full screen').click()
    await monitor()
    await win.getByRole('button', { name: 'Minimize' }).click()
    await page.waitForFunction(() => !document.fullscreenElement)
    await dock.click()
    await toggle('Exit full screen').waitFor()
    await close()
  })

  // #705: the server can translate, and has kept a translation of the first Spanish cast; the hashes asked for are noted
  const translator = async (ctx) => {
    const asked = []
    await ctx.route('**/api/translate', (r) => r.fulfill({ body: JSON.stringify({ on: true }), contentType: 'application/json' }))
    await ctx.route('**/api/translations', (r) => {
      const hs = JSON.parse(r.request().postData()).hashes
      asked.push(...hs)
      r.fulfill({ body: JSON.stringify(Object.fromEntries(hs.filter((h) => KEPT[h]).map((h) => [h, KEPT[h]]))), contentType: 'application/json' })
    })
    return asked
  }
  // (by its author: a translated cast's words are the translation's)
  const castOf = (page, n) => page.locator('#app article.cast', { hasText: SPANISH[n].author.username }).first()

  test('in English, Spanish casts offer a translation, or show the one kept', async () => {
    const { page, errors, ctx, close } = await open({ 'quilcast:settings': JSON.stringify({ ...nodeAt, lang: 'en' }) }, { path: '/channel/espanol' })
    await translator(ctx)
    await castOf(page, 0).locator('.tr-note', { hasText: 'Auto-translated from Spanish' }).waitFor({ timeout: 30e3 })
    assert.match(await castOf(page, 0).innerText(), /Today is a great day to build on Farcaster/)
    await castOf(page, 1).getByRole('button', { name: 'Translate from Spanish' }).waitFor()
    await castOf(page, 2).getByRole('button', { name: 'Translate from French' }).waitFor()
    assert.deepEqual(errors, [])
    await close()
  })

  test("with Spanish under Don't translate from, Spanish casts show no translation at all and none is looked up", async () => {
    const { page, errors, ctx, close } = await open({ 'quilcast:settings': JSON.stringify({ ...nodeAt, lang: 'en', noTranslate: ['es'] }) }, { path: '/channel/espanol' })
    const asked = await translator(ctx)
    // French still offers one
    await castOf(page, 2).getByRole('button', { name: 'Translate from French' }).waitFor({ timeout: 30e3 })
    for (const n of [0, 1]) {
      assert.equal(await castOf(page, n).locator('.tr-note').count(), 0, `cast ${n} shows no translation note or button`)
      assert.match(await castOf(page, n).innerText(), new RegExp(SPANISH[n].text.slice(0, 20)), 'the original words')
    }
    // (the lookups go out together, a moment after the casts draw)
    await until(() => asked.length)
    assert.deepEqual(asked, [SPANISH[2].hash], 'only the French cast is looked up')
    assert.deepEqual(errors, [])
    await close()
  })

  test("Settings: the app's language is on Don't translate from for good; the others can be picked and unpicked", async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify({ ...nodeAt, lang: 'en', noTranslate: ['es'] }) }, { path: '/settings/language' })
    const group = page.getByRole('group', { name: "Don't translate from" })
    const english = group.getByRole('button', { name: 'English', exact: true })
    await english.waitFor({ timeout: 30e3 })
    assert.equal(await english.getAttribute('aria-pressed'), 'true')
    assert.equal(await english.isDisabled(), true, "the app's language can't be taken off")
    const spanish = group.getByRole('button', { name: 'Spanish', exact: true })
    assert.equal(await spanish.getAttribute('aria-pressed'), 'true')
    await spanish.click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('quilcast:settings')).noTranslate.length === 0)
    assert.equal(await spanish.getAttribute('aria-pressed'), 'false')
    await group.getByRole('button', { name: 'Japanese', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('quilcast:settings')).noTranslate), ['ja'])
    assert.equal(await english.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(errors, [])
    await close()
  })

  // a phone's window already fills the screen: no toggle, even for an app kept full screen on a desktop
  test('on a phone, a mini app has no full screen toggle', async () => {
    const { page, ctx, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt), 'quilcast:full': JSON.stringify({ 'https://game.test': '1' }) }, { phone: true })
    await game(ctx)
    await toApps(page)
    await launchGame(page)
    const win = page.locator('section.mini')
    assert.equal(await win.locator('.mini-full').count(), 1)
    assert.equal(await win.locator('.mini-full').isVisible(), false)
    const r = await win.boundingBox()
    assert.deepEqual([r.x, r.y, r.width, r.height], [0, 0, 390, 844])
    await close()
  })

  // #721: the composer's toolbar on a phone: every control whole, inside the sheet, on the screen and not covered, with
  // what doesn't fit on a second row and + at its end; the Channel picker opens whole above the chip; a desktop keeps one row
  const toolbarFits = async (page, where) => {
    const bar = page.locator('.modal .toolbar')
    await bar.waitFor({ timeout: 30e3 })
    const { boxes, sheet, inner, scroll, client } = await bar.evaluate((el) => {
      const s = el.closest('.sheet'), cs = getComputedStyle(s), r = s.getBoundingClientRect()
      return {
        boxes: [...el.querySelectorAll(':scope > button, :scope > .wrap-menu > button, .toolbar-end > button')].map((b) => {
          const r = b.getBoundingClientRect()
          // tappable: its middle is its own
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button') === b
          return { label: b.getAttribute('aria-label') || b.textContent, hit, ...r.toJSON() }
        }),
        sheet: { left: r.left + parseFloat(cs.paddingLeft), right: r.right - parseFloat(cs.paddingRight) },
        inner: innerWidth, scroll: el.scrollWidth, client: el.clientWidth,
      }
    })
    assert.ok(scroll <= client, `${where}: the toolbar is ${scroll} px wide in ${client} px`)
    for (const b of boxes) {
      assert.ok(b.width >= 28 && b.height >= 28, `${where}: ${b.label} is ${b.width}×${b.height}`)
      assert.ok(b.left >= sheet.left - 0.5 && b.right <= sheet.right + 0.5 && b.right <= inner, `${where}: ${b.label} runs from ${b.left} to ${b.right}, outside the sheet's ${sheet.left}–${sheet.right}`)
      assert.ok(b.hit, `${where}: ${b.label} is covered`)
    }
    // + is last, at the end of its row
    assert.ok(boxes.at(-1).label === 'Add another post to the thread' && Math.abs(boxes.at(-1).right - sheet.right) < 1, `${where}: + isn't at the end`)
    return boxes
  }
  for (const [w, h, quorum] of [[390, 844, false], [360, 800, false], [360, 800, true], [430, 932, false]]) test(`on a ${w} px phone${quorum ? ' in Quorum mode' : ''}, the composer's toolbar fits the sheet, for a cast and a reply (#721)`, async () => {
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ ...nodeAt, quorum }) }, { phone: { width: w, height: h } })
    // a full list of channels (#763)
    await page.route('**/api/channels?*', (r) => r.fulfill({ json: Array.from({ length: 8 }, (_, i) => ({ id: `chan${i}`, url: `https://farcaster.xyz/~/channel/chan${i}`, name: `Chan ${i}`, followers: 442000 - i, members: 0, open: true })) }))
    await drawn(page)
    await page.locator('#app article.cast footer').first().waitFor({ timeout: 30e3 })
    await page.locator('.fab').click()
    const cast = await toolbarFits(page, 'a new cast')
    // the sheet keeps clear of the status bar and the home indicator with borders as wide as the safe area (#945);
    // they're 0 px here, so this checks no sheet's own style takes them away
    const edges = await page.locator('.modal > .sheet').evaluate((e) => [getComputedStyle(e).borderTopStyle, getComputedStyle(e).borderBottomStyle])
    assert.deepEqual(edges, ['solid', 'solid'])
    const labels = cast.map((b) => b.label)
    for (const l of ['Schedule', 'Train']) assert.ok(labels.includes(l), `${l} is in ${labels}`)
    const chip = page.locator('.modal .toolbar .chip')
    const c = await chip.boundingBox()
    await chip.click()
    const menu = page.locator('.modal .menu.picker')
    await menu.locator('button', { hasText: '/chan7' }).waitFor({ state: 'attached' })
    const m = await menu.boundingBox()
    assert.ok(m.x >= 0 && m.x + m.width <= w && m.y >= 0 && m.y + m.height <= c.y, `the Channel picker is at ${JSON.stringify(m)}`)
    // a second tap on the chip closes the picker, and a third opens it again (#764)
    await chip.tap()
    await menu.waitFor({ state: 'detached', timeout: 3e3 })
    await chip.tap()
    await menu.waitFor({ timeout: 3e3 })
    await page.locator('.modal .sheet-top').getByRole('button', { name: 'Cancel' }).click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    await page.locator('#app article.cast button.act[aria-label="Reply"]').first().click()
    const reply = await toolbarFits(page, 'a reply')
    assert.ok(!reply.some((b) => /Channel/.test(b.label)), 'a reply has no Channel chip')
    await close()
  })

  // #763: the Channel picker opened up past the window's top once its 8 channels were in, and its search box wasn't focused
  for (const height of [720, 420]) test(`on a desktop ${height} px tall, the Channel picker stays on screen with its search box focused (#763)`, async () => {
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt) })
    const list = Array.from({ length: 8 }, (_, i) => ({ id: `chan${i}`, url: `https://farcaster.xyz/~/channel/chan${i}`, name: `Chan ${i}`, followers: 442000 - i, members: 0, open: true }))
    await page.route('**/api/channels?*', (r) => r.fulfill({ json: list }))
    await drawn(page)
    await page.locator('#app .cast-btn').click()
    await page.locator('.modal .toolbar .chip').waitFor()
    await page.setViewportSize({ width: 1280, height })
    await page.locator('.modal .toolbar .chip').click()
    const menu = page.locator('.modal .menu.picker')
    await menu.locator('button', { hasText: '/chan7' }).waitFor({ state: 'attached' })
    const m = await menu.boundingBox()
    assert.ok(m.y >= 0 && m.y + m.height <= height, `the Channel picker is at ${JSON.stringify(m)} in a ${height} px window`)
    assert.ok(await menu.locator('input').evaluate((el) => document.activeElement === el), 'the search box has focus')
    // a window that shrinks under it, as an Android app's does for the keyboard
    await page.setViewportSize({ width: 1280, height: height - 150 })
    await page.waitForFunction((h) => document.querySelector('.modal .menu.picker').getBoundingClientRect().bottom <= h, height - 150, { timeout: 5e3 })
    const s = await menu.boundingBox()
    assert.ok(s.y >= 0 && s.y + s.height <= height - 150, `the Channel picker is at ${JSON.stringify(s)} in a ${height - 150} px window`)
    // a keyboard that covers the page instead, as on iOS: the visual viewport ends above the chip, and the picker
    // (search box and list) moves up into what's left of it
    const kb = await page.evaluate(() => {
      const kb = Math.round(document.querySelector('.modal .toolbar .chip').offsetParent.getBoundingClientRect().top / 2)
      Object.defineProperty(visualViewport, 'height', { get: () => kb, configurable: true })
      visualViewport.dispatchEvent(new Event('resize'))
      return kb
    })
    await page.waitForFunction((kb) => document.querySelector('.modal .menu.picker').getBoundingClientRect().bottom <= kb, kb, { timeout: 5e3 })
    const k = await menu.boundingBox()
    assert.ok(k.y >= 0 && k.y + k.height <= kb, `the Channel picker is at ${JSON.stringify(k)} above a keyboard at ${kb} px`)
    // Escape closes the picker, not the composer, from the search box and from a channel in the list; a picked channel
    // gives the focus back to the composer (Cmd+Enter sends)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'detached' })
    assert.ok(await page.locator('.modal').isVisible(), 'the composer is still open')
    await page.locator('.modal .toolbar .chip').click()
    await menu.locator('button', { hasText: '/chan7' }).waitFor({ state: 'attached' })
    await menu.locator('button', { hasText: '/chan0' }).focus()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'detached' })
    assert.ok(await page.locator('.modal').isVisible(), 'the composer is still open after Escape on a channel')
    await page.locator('.modal .toolbar .chip').click()
    await menu.locator('button', { hasText: '/chan3' }).click()
    await page.locator('.modal .toolbar .chip', { hasText: '/chan3' }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA', 'the text has the focus back')
    await close()
  })

  test('on a desktop, the composer\'s toolbar is one row (#721), and its Channel chip closes its picker (#764)', async () => {
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt) })
    await drawn(page)
    await page.locator('#app .cast-btn').click()
    const boxes = await toolbarFits(page, 'a desktop cast')
    assert.equal(new Set(boxes.map((b) => Math.round(b.top + b.height / 2))).size, 1, 'one row')
    // a second click on the Channel chip closes its picker (#764)
    const chip = page.locator('.modal .toolbar .chip'), menu = page.locator('.modal .menu.picker')
    await chip.click()
    await menu.waitFor({ timeout: 3e3 })
    await chip.click()
    await menu.waitFor({ state: 'detached', timeout: 3e3 })
    await close()
  })

  // #1303: Train adds the train embed to the first post, so it's off once that post's attachments fill it: past
  // MAX_EMBEDS the train (or an attachment after it) would be dropped while the button showed on
  test('Train is off once the first post has no room left for the train embed (#1303)', async () => {
    const { page, ctx, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt) })
    const gif = (i) => ({ url: `https://media.tenor.com/g${i}/a.gif`, cast: `https://media.tenor.com/g${i}/a.gif`, preview: `https://media.tenor.com/g${i}/p.gif`, title: `GIF ${i}` })
    await ctx.route('**/api/gifs?*', (r) => r.fulfill({ json: [0, 1, 2, 3].map(gif) }))
    await drawn(page)
    await page.locator('#app .cast-btn').click()
    const toolbar = page.locator('.modal .toolbar'), train = toolbar.getByRole('button', { name: 'Train', exact: true })
    for (let i = 0; i < 4; i++) {
      assert.ok(await train.isEnabled(), `Train with ${i} attachments`)
      await toolbar.getByRole('button', { name: 'Add a GIF' }).click()
      await page.getByRole('button', { name: `GIF ${i}`, exact: true }).click()
      await page.locator('.modal .lk-gifs').waitFor({ state: 'detached' })
    }
    assert.ok(await train.isDisabled(), 'Train with 4 attachments')
    assert.ok(await toolbar.getByRole('button', { name: 'Add a GIF' }).isDisabled())
    await close()
  })

  // #930: a cast past 1024 bytes offers to become an article, which replaces the article draft only when that's agreed to,
  // also with the article editor under the composer
  test('a cast too long to send becomes an article, asked first over an unfinished one (#930)', async () => {
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify(nodeAt), 'quilcast:article:9': JSON.stringify({ title: 'Old', body: 'old body' }) })
    await drawn(page)
    const offer = page.locator('.modal .draft-ask', { hasText: 'too long for one cast' })
    const write = async (text) => {
      await page.locator('#app .cast-btn').click()
      await page.locator('.modal textarea').fill(text)
      await offer.waitFor({ timeout: 3e3 })
    }
    // the replace question is asked in the composer itself (confirm() shows nothing in the iOS app), never as a dialog
    const dialogs = []
    page.on('dialog', (d) => (dialogs.push(d.message()), d.dismiss()))
    const ask = page.locator('.modal .draft-ask', { hasText: 'Replace your unfinished article' })
    const body = page.locator('#app .ae-body')
    // back under the limit, there's nothing to offer
    await write('z'.repeat(1100))
    await page.locator('.modal textarea').fill('short')
    await offer.waitFor({ state: 'detached', timeout: 3e3 })
    await page.locator('.modal .sheet-top').getByRole('button', { name: 'Cancel' }).click()
    await page.getByRole('button', { name: 'Discard' }).click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    const first = 'Line one\nline two ' + 'x'.repeat(1100)
    await write(first)
    // no: the composer stays, and so does the article draft
    await offer.getByRole('button', { name: 'Make it an article' }).click()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await offer.waitFor({ timeout: 3e3 })
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('quilcast:article:9'))).title, 'Old')
    // a double click on the offer opens the question and doesn't answer it (Replace is where the offer's button was)
    await offer.getByRole('button', { name: 'Make it an article' }).dblclick()
    await ask.waitFor({ timeout: 3e3 })
    await page.waitForTimeout(700)
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('quilcast:article:9'))).title, 'Old')
    assert.equal(new URL(page.url()).pathname, '/')
    await ask.getByRole('button', { name: 'Replace' }).click()
    await page.waitForURL('**/write')
    await page.locator('.modal').waitFor({ state: 'detached' })
    assert.equal(await body.inputValue(), first)
    assert.equal(await page.locator('#app .ae-title').inputValue(), '')
    await page.waitForFunction(() => document.activeElement?.classList.contains('ae-title'), null, { timeout: 3e3 })
    // again, from over the article editor: it shows the new one at once
    await write('second ' + 'y'.repeat(1100))
    await offer.getByRole('button', { name: 'Make it an article' }).click()
    await ask.getByRole('button', { name: 'Replace' }).click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    assert.equal(await body.inputValue(), 'second ' + 'y'.repeat(1100))
    assert.deepEqual(dialogs, [])
    assert.equal(new URL(page.url()).pathname, '/write')
    await close()
  })

  test('a list of ours opens at /l/<id> with its accounts\' casts, and Add to Home makes it a tab there (#1357)', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify({ node: `http://127.0.0.1:${nodePort}` }) }, { path: `/l/${LIST}` })
    await page.locator('.caster-list h2', { hasText: 'Lookers' }).waitFor({ timeout: 30e3 })
    await page.getByText('looky cast 1', { exact: true }).waitFor()
    // unsigned: no curator is named
    assert.equal(await page.locator('.caster-list .list-signed').count(), 0)
    await page.getByRole('button', { name: 'Add to Home' }).click()
    await link(page, '/')
    await page.getByRole('tab', { name: '👀 Lookers' }).click()
    await page.locator('.caster-list h2', { hasText: 'Lookers' }).waitFor()
    await page.getByText('looky cast 1', { exact: true }).waitFor()
    assert.deepEqual(errors, [])
    await close()
  })

  test('Lists in the sidebar: Explore has the lists accounts show, and On Home takes one off Home', async () => {
    const { page, errors, close } = await open({ 'quilcast:settings': JSON.stringify({ node: `http://127.0.0.1:${nodePort}` }) })
    await page.locator('nav.side').getByRole('link', { name: 'Lists' }).click()
    await page.getByRole('tab', { name: 'Explore' }).waitFor({ timeout: 30e3 })
    await page.locator('.list-row', { hasText: 'Lookers' }).click()
    await page.getByRole('button', { name: 'Add to Home' }).click()
    await link(page, '/lists')
    await page.getByRole('tab', { name: 'On Home' }).click()
    await page.getByRole('button', { name: 'Remove from Home' }).click()
    await page.getByText('Lists you add to Home show up here, each a tab there.').waitFor()
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('quilcast:lists'))), [])
    assert.deepEqual(errors, [])
    await close()
  })

  test('Lists → Yours: New list sits inside the column, not on its edge', async () => {
    const me = JSON.stringify([{ phrase: '', custody: '0x' + '0'.repeat(39) + '1', fid: 9, username: 'me', done: true }])
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ node: `http://127.0.0.1:${nodePort}` }) }, { path: '/lists' })
    const btn = page.getByRole('link', { name: 'New list' })
    await btn.waitFor({ timeout: 30e3 })
    const [b, col] = [await btn.boundingBox(), await page.locator('main.col').boundingBox()]
    assert.ok(col.x + col.width - (b.x + b.width) >= 12, JSON.stringify({ b, col }))
    await close()
  })

  test("Make it my own starts a new list with someone else's list in it", async () => {
    const me = JSON.stringify([{ phrase: '', custody: '0x' + '0'.repeat(39) + '1', fid: 9, username: 'me', done: true }])
    // (the fake node has no notifications or direct casts for the account: not this test's)
    const { page, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ node: `http://127.0.0.1:${nodePort}` }) }, { path: `/l/${LIST}` })
    await page.getByRole('link', { name: 'Make it my own' }).click()
    await until(async () => (await page.getByLabel('Name').inputValue()) === 'Lookers')
    // the name gets the row, the emoji a small box beside it (the global input rule once made the emoji's box full width)
    const [emoji, name] = [await page.getByLabel('Emoji').boundingBox(), await page.getByLabel('Name').boundingBox()]
    assert.ok(emoji.width < 80 && name.width > 300 && Math.abs(emoji.y - name.y) < 2, JSON.stringify({ emoji, name }))
    assert.equal(await page.getByRole('button', { name: 'Delete' }).count(), 0)
    assert.equal(await page.locator('.list-editor .row').count(), 1)
    await close()
  })

  // #1497: New room offers both kinds of room; a gated one is made on Vibeshift, and comes back under Your rooms
  test('New room: a Quilcast room, or a gated one made on Vibeshift that shows up under Your rooms on return', async () => {
    const me = JSON.stringify([{ phrase: '', custody: '0x' + '0'.repeat(39) + '1', fid: 51, username: 'maker', done: true }])
    const { page, ctx, close } = await open({ 'quilcast:accounts': me, 'quilcast:settings': JSON.stringify({ node: `http://127.0.0.1:${nodePort}` }) }, { path: '/rooms' })
    await page.getByRole('button', { name: 'New room' }).click({ timeout: 30e3 })
    const [quilcast, gated] = [page.getByRole('radio', { name: /^Quilcast room/ }), page.getByRole('radio', { name: /^Gated room/ })]
    assert.ok(await quilcast.isChecked())
    await page.getByLabel('Room name').waitFor()
    // a radio, not stretched by the field rules
    assert.ok((await quilcast.boundingBox()).width < 30)
    // (nothing made yet, so nothing picked up)
    assert.equal(await page.getByText('Token holders').count(), 0)
    await gated.check()
    assert.equal(await page.getByLabel('Room name').count(), 0)
    const make = page.getByRole('link', { name: 'Create on Vibeshift' })
    assert.equal(await make.getAttribute('href'), 'https://vibeshift.onchain.cooking/rooms')
    await Promise.all([ctx.waitForEvent('page'), make.click()])
    // back in this tab: the room's root cast is found and listed
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.getByText('Token holders').waitFor({ timeout: 20e3 })
    assert.equal(await page.evaluate(() => localStorage.getItem('quilcast:roomhandoff')), null)
    // (the fake node has no likes or notifications for the account: not this test's)
    await close()
  })
})
