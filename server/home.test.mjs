// The server-drawn home page lays out a cast's embeds as the app does (src/ui.tsx Embeds, src/shared.ts embedLayout),
// so the app's first frame is the same page (#257: a link card and a tweet, stacked instead of in a strip).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { body, ledBody } from './home.mjs'
import removed from '../src/removed.json' with { type: 'json' }

const author = { fid: 3, username: 'ada', display_name: 'Ada', pfp_url: '' }
const cast = (hash, urls) => ({ hash, author, text: 'look', timestamp: '2026-10-28T10:00:00Z', embeds: urls.map((url) => ({ url })), reactions: {}, replies: {} })
const link = 'https://quilcast.com/'
const tweet = 'https://x.com/cass_on_mars/status/1'
const plain = 'https://example.com/post'
const bare = 'https://example.com/bare'
const got = {
  [`u:${bare}`]: { url: bare, title: 'No picture' },
  [`u:${link}`]: { url: link, title: 'Quilcast', description: 'A Farcaster client', image: 'https://quilcast.com/og.png', button: 'Open in Quilcast' },
  [`u:${plain}`]: { url: plain, title: 'A post', image: 'https://example.com/og.png' },
  [`u:${tweet}`]: { url: tweet, tweet: { text: '(see screenshot)', author: { name: 'Cass', handle: 'cass_on_mars' }, at: 1761645600, photos: ['https://pbs.twimg.com/media/a.jpg'], quote: { name: 'Arf', handle: 'arfonzo', text: 'hi' } } },
}
const page = (urls) => body({ casts: [cast('a'.repeat(40), urls)], got, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html

test('a link card and a tweet stack as compact cards, with the tweet photo in its own grid', () => {
  const html = page([link, tweet])
  assert.ok(!html.includes('class="strip"'))
  const cards = html.slice(html.indexOf('<div class="cards">'))
  assert.ok(html.includes('<div class="cards"><a class="linkcard big lc-app"'), 'the link card opens the stack')
  assert.match(cards, /<div class="tweet"[^]*<div class="imgs n1">/, "the tweet's photo")
  // the X logo by the name, the time unshrinkable
  assert.match(cards, /<b>Cass<\/b><svg class="tw-x"[^>]*>[^]*?<\/svg><span class="handle">@cass_on_mars<\/span><span class="handle tw-at">/)
})

test('pictures and videos share the strip; cards stay out of it', () => {
  const html = page(['https://imagedelivery.net/a/b/original', 'https://stream.farcaster.xyz/v/manifest.m3u8', link])
  const strip = html.slice(html.indexOf('<div class="strip">'), html.indexOf('<div class="cards">'))
  assert.match(strip, /^<div class="strip"><div class="imgs n1">[^]*<div class="vid">/)
  assert.ok(!strip.includes('linkcard'))
})

test('a lone card is drawn as before', () => {
  const html = page([link])
  assert.ok(!html.includes('class="cards"') && !html.includes('class="strip"') && html.includes('<a class="linkcard big lc-app"'))
})

// a mini app's embed image is 3:2 (it has a button), so its card gets the 3:2 box; plain Open Graph cards keep theirs
test("a mini app card's picture is 3:2, a plain link's isn't", () => {
  assert.ok(page([link]).includes('<a class="linkcard big lc-app"'))
  assert.ok(page([plain]).includes('<a class="linkcard big"'))
})

test('the first picture comes through quilcast.com at its final size; a link preview\'s pictures come last', () => {
  const pic = 'https://imagedelivery.net/a/b/original'
  const d = { casts: [cast('a'.repeat(40), [pic]), cast('b'.repeat(40), [pic.replace('/b/', '/c/'), link])], got, shapes: { 'https://imagedelivery.net/a/b/w=1200': [1200, 800] } }
  const { html, css, lead } = body(d, '0.0.0')
  assert.equal(lead, 'https://imagedelivery.net/a/b/w=1200')
  assert.match(html, /<img class="s\d+" alt="" loading="lazy" fetchpriority="high" referrerpolicy="no-referrer" src="\/i\/a\/b\/w=1200\.webp" srcset="\/i\/a\/b\/w=600\.webp 600w, \/i\/a\/b\/w=1200\.webp 1200w"/)
  // the next one is the CDN's, waits for the first (index.html), and without a known size takes the picture's own
  // (so no srcset, which would change it)
  assert.match(html, /<img alt="" loading="lazy" referrerpolicy="no-referrer" data-src="https:\/\/imagedelivery\.net\/a\/c\/w=1200">/)
  // a known size holds the box before the picture arrives (without it `.imgs` fit to an empty picture: 120 px wide)
  assert.match(css, /aspect-ratio:1200\/800;contain:size;contain-intrinsic-size:1200px 800px/)
  assert.match(html, /<img class="lc-img" alt="" loading="lazy" fetchpriority="low"/)
})

test('without a first picture nothing waits for one', () => {
  const d = { casts: [cast('a'.repeat(40), [bare]), cast('b'.repeat(40), []), cast('c'.repeat(40), [link])], got, shapes: {} }
  const { html, lead, meta } = body(d, '0.0.0')
  // the third cast's picture is past a phone's first screen
  assert.ok(!lead && !meta && !html.includes('data-src') && html.includes('<img class="lc-img" alt="" loading="lazy" fetchpriority="low" referrerpolicy="no-referrer" src="https://quilcast.com/og.png">'))
})

test("a link preview's picture can be the first picture, made a phone's size through quilcast.com", () => {
  const { html, lead, meta } = body({ casts: [cast('a'.repeat(40), [plain])], got, shapes: {} }, '0.0.0')
  assert.equal(lead, '/api/img?u=https%3A%2F%2Fexample.com%2Fog.png')
  assert.ok(html.includes('<img class="lc-img" alt="" loading="lazy" fetchpriority="high" referrerpolicy="no-referrer" src="/i/l.webp?u=https%3A%2F%2Fexample.com%2Fog.png">'))
  assert.ok(meta.includes('content="/i/l.webp?u=https%3A%2F%2Fexample.com%2Fog.png"'))
})

// #1663: the first cast's picture was a 13 MB animated GIF, which /i/l.webp can't make small (server/index.mjs smallImg
// gives null), so it came whole as a phone's largest paint and PageSpeed fell from 100 to 57
test("a picture quilcast.com can't make a phone's size never leads, nor loads before the app", async () => {
  const gif = 'https://i.postimg.cc/X74jzrch/birthday-candles.gif'
  const big = `/api/img?u=${encodeURIComponent(gif)}`
  const d = { casts: [cast('a'.repeat(40), [gif]), cast('b'.repeat(40), [plain])], got, shapes: {} }
  const asked = []
  const small = (lead) => (asked.push(lead), Promise.resolve(lead.includes('postimg') ? null : Buffer.from('webp')))
  const { html, lead, meta } = await ledBody(d, '0.0.0', small, 1000)
  assert.deepEqual(asked, [big, '/api/img?u=https%3A%2F%2Fexample.com%2Fog.png'])
  assert.equal(lead, '/api/img?u=https%3A%2F%2Fexample.com%2Fog.png')
  assert.ok(meta.includes('content="/i/l.webp?u=https%3A%2F%2Fexample.com%2Fog.png"'))
  assert.ok(html.includes('fetchpriority="high" referrerpolicy="no-referrer" src="/i/l.webp?u=https%3A%2F%2Fexample.com%2Fog.png">'))
  // nor with the rest once the first is on screen (index.html's head script loads data-src): the app draws it
  assert.ok(html.includes(`<img alt="" loading="lazy" referrerpolicy="no-referrer" data-app-src="${big}">`))
  assert.ok(!html.includes(` data-src="${big}"`) && !html.includes(` src="${big}"`))
  assert.deepEqual(d.slow, [big])

  // with no other picture there's no first one, and it still waits for the app
  const alone = await ledBody({ casts: [cast('c'.repeat(40), [gif])], got, shapes: {} }, '0.0.0', small, 1000)
  assert.ok(!alone.lead && !alone.meta && alone.html.includes(`data-app-src="${big}"`))

  // one not back in time (a cold start) leads as it is, as before: only one known to come whole steps aside
  const cold = { casts: [cast('d'.repeat(40), [plain]), cast('g'.repeat(40), [gif])], got, shapes: {} }
  const late = await ledBody(cold, '0.0.0', () => new Promise(() => {}), 20)
  assert.equal(late.lead, '/api/img?u=https%3A%2F%2Fexample.com%2Fog.png')
  assert.ok(!late.html.includes('data-app-src') && !cold.slow)

  // nor does a Tenor or imgur GIF, which loads from its site as it is, nor one uploaded here
  for (const u of ['https://i.imgur.com/abc.gif', 'https://media.tenor.com/x/a.gif', 'https://quilcast.com/m/abc.gif']) {
    const direct = await ledBody({ casts: [cast('e'.repeat(40), [u, plain])], got, shapes: {} }, '0.0.0', small, 1000)
    assert.equal(direct.lead, '/api/img?u=https%3A%2F%2Fexample.com%2Fog.png', u)
    assert.ok(direct.html.includes(`data-app-src="${u}"`), u)
  }
  // their still pictures lead as before
  const still = await ledBody({ casts: [cast('f'.repeat(40), ['https://i.imgur.com/abc.jpg', plain])], got, shapes: {} }, '0.0.0', small, 1000)
  assert.equal(still.lead, 'https://i.imgur.com/abc.jpg')
})

// #1679: a picture uploaded here led as it came, a 578 KB JPEG, and a phone's largest paint took 3.8 s
test("a picture uploaded here leads made a phone's size through /i/m/, and one it can't make small steps aside", async () => {
  const up = 'https://quilcast.com/m/b3c689b5f369360aadcbc770.jpg'
  const small = (lead) => Promise.resolve(lead === up ? Buffer.from('webp') : null)
  const { html, lead, meta } = await ledBody({ casts: [cast('a'.repeat(40), [up]), cast('b'.repeat(40), [plain])], got, shapes: {} }, '0.0.0', small, 1000)
  assert.equal(lead, up)
  assert.ok(meta.includes('content="/i/m/b3c689b5f369360aadcbc770.jpg.webp"'))
  assert.ok(html.includes('fetchpriority="high" referrerpolicy="no-referrer" src="/i/m/b3c689b5f369360aadcbc770.jpg.webp">'))

  const d = { casts: [cast('c'.repeat(40), [up]), cast('d'.repeat(40), [plain])], got, shapes: {} }
  const next = await ledBody(d, '0.0.0', (l) => Promise.resolve(l === up ? null : Buffer.from('webp')), 1000)
  assert.equal(next.lead, '/api/img?u=https%3A%2F%2Fexample.com%2Fog.png')
  assert.deepEqual(d.slow, [up])
  assert.ok(next.html.includes(`data-app-src="${up}"`))
})

// #1679: the first of a 2-picture grid led while the next cast's article cover, the larger paint on a phone, waited
// behind data-src (PageSpeed mobile 99, LCP 2 s)
test("a short cast's picture grid holds its lead for the next cast's article cover; otherwise the top-most picture leads", () => {
  const pic = (x) => `https://imagedelivery.net/a/${x}/original`
  const c = { ...cast('d7'.repeat(20), [pic('cover')]), text: 'Title\n\nopening' }
  const article = { ...c, article: { fid: 3, hash: c.hash, at: 1, text: c.text, mentions: [], positions: [], embeds: c.embeds, format: 1, chain: { index: 0, count: 1 } } }
  const grid = cast('a'.repeat(40), [pic('p'), pic('q')])
  const draw = (casts) => body({ casts, got, shapes: {} }, '0.0.0')
  const { html, lead, meta } = draw([grid, article])
  assert.equal(lead, 'https://imagedelivery.net/a/cover/w=1200')
  assert.ok(meta.includes('content="/i/a/cover/w=600.webp 600w, /i/a/cover/w=1200.webp 1200w"'))
  assert.match(html, /<img class="fa-cover" alt="" loading="lazy" fetchpriority="high" referrerpolicy="no-referrer" src="\/i\/a\/cover\/w=1200\.webp"/)
  assert.ok(html.includes('data-src="https://imagedelivery.net/a/p/w=1200"') && !html.includes('src="/i/a/p/'))
  // up to 7 lines of text (home.mjs NEAR_LINES)
  assert.equal(draw([{ ...grid, text: Array(7).fill('line').join('\n') }, article]).lead, 'https://imagedelivery.net/a/cover/w=1200')
  // the grid's first leads, as before: alone, before a lone picture or a card's in the next cast (below its text, maybe
  // off the first screen), and before a cover pushed down by a long first cast, a card (a tweet's, with its own photos),
  // a stack of cards or a quote
  const tile = 'https://imagedelivery.net/a/p/w=1200'
  const tweeted = 'https://x.com/cass_on_mars/status/2'
  got[`u:${tweeted}`] = { url: tweeted, tweet: { text: 'two photos', author: { name: 'Cass', handle: 'cass_on_mars' }, photos: [pic('p'), pic('q')] } }
  assert.equal(draw([grid]).lead, tile)
  assert.equal(draw([grid, cast('c'.repeat(40), [pic('r')])]).lead, tile)
  assert.equal(draw([grid, cast('e'.repeat(40), [plain])]).lead, tile)
  for (const first of [{ ...grid, text: 'many words '.repeat(30) }, { ...grid, text: '漢字'.repeat(80) }, { ...grid, embeds: [...grid.embeds, { url: 'https://stream.farcaster.xyz/v1/video/01a18616-1a75-a56e-1a34-d5e740f5898c.m3u8' }] }, { ...grid, text: Array(8).fill('line').join('\n') }, { ...grid, embeds: [{ url: tweeted }] }, { ...grid, embeds: [...grid.embeds, { url: plain }] }, { ...grid, embeds: [...grid.embeds, { cast_id: { fid: 3, hash: '0x' + 'e'.repeat(40) } }] }]) {
    const out = draw([first, article])
    assert.equal(out.lead, tile)
    assert.ok(out.html.includes('src="/i/a/p/w=1200.webp"') && out.html.includes('data-src="https://imagedelivery.net/a/cover/w=1200"'))
  }
})

test("a cast's own video comes ahead of its link card: its poster is the first picture, from quilcast.com", () => {
  const v = 'https://stream.farcaster.xyz/v1/video/01a18616-1a75-a56e-1a34-d5e740f5898c.m3u8'
  const { html, lead, meta } = body({ casts: [cast('a'.repeat(40), [plain, v])], got, shapes: {} }, '0.0.0')
  assert.equal(lead, `/api/poster?url=${encodeURIComponent(v)}`)
  assert.ok(html.includes(`<video src="${v}" poster="/i/v/01a18616-1a75-a56e-1a34-d5e740f5898c.jpg" controls`))
  assert.ok(meta.includes('content="/i/v/01a18616-1a75-a56e-1a34-d5e740f5898c.jpg"'))
  // the card's picture waits for it
  assert.match(html, /<img class="lc-img" alt="" loading="lazy" fetchpriority="low" referrerpolicy="no-referrer" data-src="\/api\/img\?u=https%3A%2F%2Fexample\.com%2Fog\.png">/)
})

// #275: a video's box takes the shape the server read from its poster, before anything loads
test("a video is drawn in its poster's shape, and 16:9 when that's unknown", () => {
  const v = 'https://stream.farcaster.xyz/v1/video/01a18616-1a75-a56e-1a34-d5e740f5898c.m3u8'
  const drawn = (shapes) => body({ casts: [cast('b'.repeat(40), [v])], got, shapes }, '0.0.0', Date.parse('2026-10-28T12:00:00Z'))
  const tall = drawn({ [v]: [404, 720] })
  const k = tall.html.match(/<div class="vid shaped (s\d+)"><video /)?.[1]
  assert.ok(k, 'the shaped box')
  assert.ok(tall.css.includes(`#app .${k}{--ar:404/720;--alone:286px;--tile:168px}`))
  const plain = drawn({ [v]: null })
  assert.ok(plain.html.includes('<div class="vid"><video '))
})

test('an X article shows its cover, title and opening instead of its bare link', () => {
  const article = 'https://x.com/cass_on_mars/status/2'
  got[`u:${article}`] = { url: article, tweet: { text: '', author: { name: 'Cass', handle: 'cass_on_mars' }, photos: [], article: { title: 'Hot wallets', text: 'what a week', cover: 'https://pbs.twimg.com/media/c.jpg' } } }
  const html = page([article])
  assert.match(html, /<div class="tw-article"><img[^>]*class="lc-img"[^>]*><div class="lc-text"><span class="lc-title">Hot wallets<\/span><span class="lc-desc">what a week<\/span>/)
})

// #572: another site's picture (an avatar, a link preview's image, a tweet's photo) comes through /api/img, so its
// host never sees who is reading; ours and Farcaster's image CDN load as they are
test("other sites' pictures load through /api/img", () => {
  const html = body({ casts: [{ ...cast('b'.repeat(40), [plain, tweet, 'https://imagedelivery.net/a/b/original']), author: { ...author, pfp_url: 'https://img.example.net/me.png' } }], got, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html
  const srcs = [...html.matchAll(/<img[^>]* (?:data-)?src="([^"]*)"/g)].map((m) => m[1].replaceAll('&amp;', '&'))
  for (const u of ['https://img.example.net/me.png', 'https://example.com/og.png', 'https://pbs.twimg.com/media/a.jpg']) assert.ok(srcs.includes(`/api/img?u=${encodeURIComponent(u)}`), u)
  assert.ok(srcs.some((s) => s.startsWith('https://imagedelivery.net/') || s.startsWith('/i/')), 'the CDN picture loads as it is')
  assert.ok(!srcs.some((s) => /^https?:\/\/(?!imagedelivery\.net\/)/.test(s)), srcs.join(' '))
})

// #1192: a picture /api/img has none for would log a 404 (Lighthouse's errors-in-console): the page lists what it asks
// /api/img for, and drawn again with the dead ones, an avatar is its letter and a link card goes without its picture
test('a dead avatar or link preview picture is never asked for', () => {
  const d = { casts: [{ ...cast('b'.repeat(40), [plain]), author: { ...author, pfp_url: 'https://img.example.net/gone.gif' } }], got, shapes: {} }
  const first = body(d, '0.0.0')
  assert.deepEqual(first.pics.sort(), ['https://example.com/og.png', 'https://img.example.net/gone.gif'])
  const { html } = body({ ...d, dead: first.pics }, '0.0.0')
  assert.ok(!html.includes('/api/img'), html)
  assert.match(html, /<a class="avatar s\d+" href="\/u\/ada" aria-label="Ada"><span>A<\/span><\/a>/)
  assert.ok(html.includes('<a class="linkcard" href="https://example.com/post"'))
})

// a cast's own picture that's dead is a link to it, as the app's Media does after its onError (ui.tsx ImgLink)
test("a dead picture in a cast is a link to it", () => {
  const live = 'https://imagedelivery.net/a/b/original'
  const lost = 'https://img.example.net/gone.png'
  const html = body({ casts: [cast('c'.repeat(40), [live, lost])], got, shapes: {}, dead: [lost] }, '0.0.0').html
  assert.ok(!html.includes('/api/img'), html)
  assert.match(html, /<div class="imgs n1"><button class="img" aria-label="Open image 1 of 2">/)
  assert.match(html, /<\/div><a class="linkcard img-link" href="https:\/\/img\.example\.net\/gone\.png" target="_blank" rel="noopener noreferrer nofollow"><span class="lc-text"><span class="lc-site"><svg[^]*?<\/svg>img\.example\.net<\/span><span class="lc-desc">gone\.png<\/span><\/span><\/a>/)
})

// #1194: a picture in a cast's text (a custom emoji, a Markdown picture) is listed too, and a dead one is its alt text
test('a dead custom emoji or Markdown picture in the text is never asked for', () => {
  const emoji = 'https://img.example.net/check.png'
  const c = { ...cast('d'.repeat(40), [`${emoji}#sticker=v1&emoji=check`]), text: "lfg :check: ![a chart](https://img.example.net/it's.png)" }
  const d = { casts: [c], got, shapes: {} }
  const first = body(d, '0.0.0')
  const asked = [...first.html.matchAll(/\/api\/img\?u=([^"]+)/g)].map((m) => decodeURIComponent(m[1].replaceAll('&#39;', "'")))
  assert.deepEqual(asked.sort(), [emoji, "https://img.example.net/it's.png"])
  assert.deepEqual(first.pics.sort(), asked)
  const { html } = body({ ...d, dead: first.pics }, '0.0.0')
  assert.ok(!html.includes('/api/img'), html)
  assert.ok(html.includes('lfg :check: a chart'), html)
  // an Article's opening too
  const text = 'Title\n\nsee ![a map](https://img.example.net/map.png)'
  const a = { ...cast('d6'.repeat(20), []), text }
  const art = { ...d, casts: [{ ...a, article: { fid: 3, hash: a.hash, at: 1, text, mentions: [], positions: [], embeds: [], format: 1, chain: { index: 0, count: 2 } } }] }
  assert.deepEqual(body(art, '0.0.0').pics, ['https://img.example.net/map.png'])
  assert.match(body({ ...art, dead: ['https://img.example.net/map.png'] }, '0.0.0').html, /fa-open" dir="auto"><p>see a map<\/p>/)
})

// #643: a Farcaster Article (src/article.ts, marked by server/index.mjs) is its cover, title and opening, as the app's
// ArticleCard draws it, instead of its first cast's raw text
test('a Farcaster Article shows its cover, title and opening', () => {
  const c = { ...cast('d5'.repeat(20), ['https://imagedelivery.net/x/cover/original']), text: 'Introducing <Articles>\n\n## The Basics\n- **Title** and _cover_', replies: { count: 1 } }
  const article = { fid: 3, hash: c.hash, at: 1, text: c.text, mentions: [], positions: [], embeds: c.embeds, format: 1, chain: { index: 0, count: 2 } }
  const html = body({ casts: [{ ...c, article }], got, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html
  assert.match(html, /<div class="fc-article"><img class="fa-cover"[^>]*src="[^"]*cover\/w=1200[^"]*"[^>]*><div class="fa-text"><b class="fa-title" dir="auto">Introducing &#60;Articles&#62;<\/b><div class="text article-text fa-open" dir="auto"><p class="md-head md-h3">The Basics<\/p><ul><li><strong>Title<\/strong> and <em>cover<\/em><\/li><\/ul><\/div><span class="fa-more">Read article<\/span><\/div><\/div>/)
  assert.ok(!html.includes('## The Basics'))
  // a cast that isn't one (or not known yet) is drawn as a cast
  const plain = body({ casts: [{ ...c, article: null }], got, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html
  assert.ok(!plain.includes('fc-article') && plain.includes('class="text fold"'))
})

// #663: a quoted cast with no words and a video from outside Farcaster drew as an empty card (only its author line)
test('a quoted cast with no words shows its video or its link, never an empty card', () => {
  const quoted = (hash, url) => ({ hash, author, text: '', timestamp: '2026-10-28T10:00:00Z', embeds: [{ url }], reactions: {}, replies: {} })
  const drawn = (q) => {
    const c = { ...cast('c'.repeat(40), []), embeds: [{ cast_id: { fid: 3, hash: `0x${q.hash}` } }] }
    const html = body({ casts: [c], got: { ...got, [`c:${q.hash}`]: q }, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html
    return html.slice(html.indexOf('<a class="quote"'))
  }
  const vid = drawn(quoted('d'.repeat(40), 'https://media.firefly.land/post_m3u8/abc/def.m3u8'))
  assert.match(vid, /^<a class="quote" href="\/c\/d{40}">[^]*<div class="qbody bare"><span class="qvid" role="img" aria-label="Play video"><svg [^]*<\/svg><\/span><\/div><\/a>/)
  const lnk = drawn(quoted('e'.repeat(40), 'https://example.com/post'))
  assert.match(lnk, /<div class="qbody bare"><span class="qlink"><svg [^]*<\/svg><span>example\.com\/post<\/span><\/span><\/div><\/a>/)
})

// #664: a quoted cast with no words whose only embed is another cast (a quote of a quote) drew as an empty card
test('a quoted cast that only quotes another cast says so, and by whom when that cast is known', () => {
  const inner = '1'.repeat(40)
  const quoted = (hash, embeds) => ({ hash, author, text: '', timestamp: '2026-10-28T10:00:00Z', embeds, reactions: {}, replies: {} })
  const drawn = (q, more = {}) => {
    const c = { ...cast('c'.repeat(40), []), embeds: [{ cast_id: { fid: 3, hash: `0x${q.hash}` } }] }
    const html = body({ casts: [c], got: { ...got, [`c:${q.hash}`]: q, ...more }, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html
    return html.slice(html.indexOf('<a class="quote"'))
  }
  const q = quoted('d'.repeat(40), [{ cast_id: { fid: 77, hash: `0x${inner.toUpperCase()}` } }])
  // nothing known of fid 77: a plain line, and the card still opens the quoted cast
  assert.match(drawn(q), /^<a class="quote" href="\/c\/d{40}">[^]*<div class="qbody bare"><span class="qlink"><svg [^]*<\/svg><span>Quoted a cast<\/span><\/span><\/div><\/a>/)
  // the inner cast is loaded: its author's handle
  const bob = { fid: 77, username: 'bob<', display_name: 'Bob', pfp_url: '' }
  assert.match(drawn(q, { [`c:${inner}`]: { ...quoted(inner, []), author: bob, text: 'hi' } }), /<span>Quoted a cast by @bob&#60;<\/span><\/span><\/div><\/a>/)
  // a cast on the page by that author tells who it is too
  const page2 = body({ casts: [{ ...cast('c'.repeat(40), []), embeds: [{ cast_id: { fid: 3, hash: q.hash } }] }, { ...cast('f'.repeat(40), []), author: { ...bob, username: 'bob' } }], got: { ...got, [`c:${q.hash}`]: q }, shapes: {} }, '0.0.0', Date.parse('2026-10-28T12:00:00Z')).html
  assert.ok(page2.includes('<span>Quoted a cast by @bob</span>'))
  // an account or a cast taken down for everyone is never named (the list home.mjs reads, filled for this check)
  const gone = '2'.repeat(40)
  removed.fids.push(66), removed.casts.push(gone)
  try {
    assert.match(drawn(q, { [`c:${inner}`]: { ...quoted(inner, []), author: { ...bob, fid: 66 } } }), /<span>Quoted a cast<\/span>/)
    const q2 = quoted('d'.repeat(40), [{ cast_id: { fid: 77, hash: gone } }])
    assert.match(drawn(q2, { [`c:${gone}`]: { ...quoted(gone, []), author: bob } }), /<span>Quoted a cast<\/span>/)
  } finally {
    removed.fids.pop(), removed.casts.pop()
  }
  // words or a link still win over the line
  assert.ok(!drawn({ ...q, text: 'words' }).includes('Quoted a cast'))
  assert.ok(!drawn({ ...q, embeds: [...q.embeds, { url: 'https://example.com/post' }] }).includes('Quoted a cast'))
})

// a link can't sit inside a link in HTML: the parser would end the quote card's at it and leave an empty link behind
test("a quoted cast's links, mentions and tags are plain text inside its card, itself a link", () => {
  const q = 'b'.repeat(40)
  const d = { casts: [{ ...cast('a'.repeat(40), []), embeds: [{ cast_id: { hash: `0x${q}` } }] }], got: { [`c:${q}`]: { ...cast(q, []), text: 'see https://example.com/x and @dwr in /base' } }, shapes: {} }
  const card = body(d, '0.0.0').html.match(/<a class="quote"[^]*?<\/a>(?=<footer>)/)?.[0]
  assert.ok(card, 'the quote card')
  assert.equal(card.match(/<a\b/g).length, 1, card)
  assert.match(card, /see <span>example\.com\/x<\/span> and <span>@dwr<\/span>/)
})

test("a cast whose text is only links gets the app's spaced-out lines, one with words doesn't (#1228)", () => {
  const text = (t) => body({ casts: [{ ...cast('a'.repeat(40), []), text: t }], got, shapes: {} }, '0.0.0').html.match(/<div class="(text[^"]*)"/)[1]
  assert.equal(text('@mizu'), 'text fold links')
  assert.equal(text('gm @mizu'), 'text fold')
  // an article's opening too, as the app's ArticleCard (RichText) draws it
  const c = { ...cast('d5'.repeat(20), []), text: 'Title\n\n@mizu' }
  const article = { fid: 3, hash: c.hash, at: 1, text: c.text, mentions: [], positions: [], embeds: [], format: 1, chain: { index: 0, count: 1 } }
  assert.match(body({ casts: [{ ...c, article }], got, shapes: {} }, '0.0.0').html, /<div class="text article-text fa-open links" dir="auto">/)
})
