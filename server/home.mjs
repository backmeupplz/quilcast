// The home page as a signed-out visitor first sees it: the app's shell around the trending feed, as plain HTML inside
// #app, in the app's own markup (src/app.tsx Home, src/ui.tsx CastCard), so it paints before the script loads and
// search engines read it. The app starts from the same casts and link previews (the JSON next to it, ui.tsx seed),
// clears #app and draws the same page in the same frame. Keep this in step with those components.
import { cardOpening, coverOf, headOf, isArticle } from '../src/article.ts'
import { articleHtml, boxOf, emojisOf, castOf, pathOf, castText, taggable, designId, embedLayout, isImg, isVid, linkify, linksOnly, LOGO, markdown, n, P, sparing, peekOf, poster, quotedOf, proxied, safeUrl, sized, IMG_SIZES, spaceOf, srcsetOf, themeId, UPLOAD, urlsOf, viaUs, vidBoxOf, X_LOGO } from '../src/shared.ts'
import removed from '../src/removed.json' with { type: 'json' }
import { channelOf } from './channels.mjs'

// the most lines of text a first cast with a picture grid can have for the second cast's article cover to lead (body
// `near`). Measured at PageSpeed's phone size (412×823) on 2026-12-20: with 3 lines the cover's top is at 584 px, and each
// line is 21 px, so at 7 the cover still shows 155 of its 163 px, more than a grid tile's 163×205
const NEAR_LINES = 7
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const ownHosts = ['quilcast.com']
const isSpace = (c) => (c.embeds || []).some((e) => /^https:\/\/(farcaster\.xyz|warpcast\.com)\/~\/spaces\//.test(e?.url || ''))
const gone = (c) => removed.fids.includes(c.author?.fid) || removed.casts.includes(c.hash)
/** Trending as the app keeps it (app.tsx trendy, minus casts taken down for everyone). */
// the app's "Show more" goes under text its 10-line fold cuts (ui.tsx Folded); this runs right after each cast's text
// is parsed, before it can paint. Its hash is in the CSP (server/index.mjs).
export const FOLD = `(function(s){var p=s.previousElementSibling;p.scrollHeight>p.clientHeight+1&&s.insertAdjacentHTML('beforebegin','<button class="show-more">Show more</button>')})(document.currentScript)`
export const trending = (casts) => casts.filter((c) => c?.author && /^[0-9a-fx]+$/i.test(c.hash || '') && !c.parent_hash && !isSpace(c) && !gone(c))

// what the page carries for the app leaves out the accounts' addresses, which no card shows (the feed's own load
// brings the full casts a moment later)
const OUT = ['verified_addresses', 'verifications', 'custody_address', 'auth_addresses']
const leanUser = (u) => u && Object.fromEntries(Object.entries(u).filter(([k]) => !OUT.includes(k)))
export const lean = (c) => ({ ...c, author: leanUser(c.author), mentioned_profiles: c.mentioned_profiles?.map(leanUser) })

const ownPath = (u) => {
  const x = u && new URL(u)
  return x && ownHosts.includes(x.host) ? x.pathname : ''
}
const linked = (u) => castOf(ownPath(safeUrl(u)))
const quotesOf = (c) => [...new Set([...(c.embeds || []).flatMap((e) => (/^(0x)?[0-9a-f]{40}$/i.test(e?.cast_id?.hash || '') ? [e.cast_id.hash.replace(/^0x/, '').toLowerCase()] : [])), ...urlsOf(c).flatMap((u) => linked(u) || [])])]
const linksOf = (c) => urlsOf(c).filter((u) => !isImg(u) && !isVid(u) && !linked(u) && !spaceOf(u))

/** What the cards need beforehand (ui.tsx warm): link previews, quoted casts and lone images' sizes. */
export function wants(casts) {
  const links = new Set(), quotes = new Set(), lone = new Set()
  for (const c of casts) {
    const imgs = urlsOf(c).filter(isImg)
    if (imgs.length === 1) lone.add(sized(imgs[0], 'w=1200'))
    // a video's shape is its poster's (ui.tsx warm)
    for (const u of urlsOf(c)) if (isVid(u) && poster(u)) lone.add(u)
    for (const u of linksOf(c)) {
      const path = ownPath(u)
      if (!/^\/(design|theme)\//.test(path)) links.add(u)
    }
    for (const h of quotesOf(c)) quotes.add(h)
  }
  return { links: [...links], quotes: [...quotes], lone: [...lone] }
}

const uname = (u) => (u.username && !u.username.startsWith('fid:') ? u.username : undefined)
const handle = (u) => uname(u) || `!${u.fid}`
const nameOf = (u) => u.display_name || handle(u)
const userPath = (u) => `/u/${uname(u) || u.fid}`
const plural = (x, one, many) => `${n(x)} ${x === 1 ? one : many}`

/** The page's #app contents and the stylesheet for its sizes (the CSP allows no style attributes), from `d`:
 *  { casts, got: { 'u:<url>': preview, 'c:<hash>': cast }, shapes: { <url>: [w, h] }, dead?: [<url>] }, and `pics`, the
 *  pictures it loads through /api/img. One in `dead` (/api/img has none for it, #1192) is drawn as the app draws it
 *  after its onError, and the app is told to do the same (ui.tsx seed), so neither asks for it and logs a 404. */
export function body(d, version, now = Date.now(), tiles = false) {
  const rules = new Map()
  // the app sets these sizes as style attributes; here they are classes in a <style> the page's CSP lets in by hash
  const cls = (decl) => rules.get(decl) || (rules.set(decl, `s${rules.size}`), rules.get(decl))
  const ago = (t) => {
    const s = (now - new Date(t).getTime()) / 1000
    if (s < 60) return 'now'
    if (s < 3600) return `${Math.floor(s / 60)}m`
    if (s < 86400) return `${Math.floor(s / 3600)}h`
    if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`
    return new Date(t).toLocaleDateString('en', { month: 'short', day: 'numeric', year: s > 300 * 86400 ? 'numeric' : undefined, timeZone: 'UTC' })
  }
  const icon = (d, size = 18, fill = false) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"></path></svg>`
  const logo = (size) => `<svg viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true"><rect width="32" height="32" rx="9" fill="var(--accent)"></rect><path d="${LOGO}" fill="#fff"></path></svg>`
  // `set`: the picture's srcset (ui.tsx Media). The page's first picture (a cast's, a link preview's, an article's cover,
  // a video's poster), the largest thing on a phone's first screen (when it's in the first two casts, else it's further
  // down), comes ahead of the rest and through quilcast.com (shared.ts viaUs), over the page's own connection, and
  // another site's or one uploaded here at a phone's size; `lead` tells the app to ask for it the same way, `meta` the
  // head's script to ask for it first (index.html). Still lazy: a browser with its own account never shows this page. `low`: a link preview's
  // pictures (other sites', often huge for their box) come after the casts' own (ui.tsx Img). `tiny`: an avatar or icon,
  // never the first picture. `kind` 'tile': one of a grid's pictures (.imgs.n2 and up), only part of its row. It is held
  // back for the second cast's article cover when the first cast is short enough to leave the cover's top on a phone's
  // first screen (`near`: a few lines, no cards or quotes), as the larger paint there (#1679: a 2-picture grid's first led while the article cover under
  // it loaded last, LCP 2 s). Otherwise the page is drawn again with `tiles` and the tile leads as the top-most picture,
  // as before
  let first = true
  let cur = -1
  let held = false
  let near = false
  let lead = null
  let meta = ''
  const dead = new Set(d.dead)
  // `slow`: another site's pictures quilcast.com can't make a phone's size (ledBody), and GIFs from Tenor and imgur, which
  // load from their sites as they are (shared.ts proxied), or uploaded here (up to 10 MB, server/upload.mjs): never the
  // first, and where the first would be they don't load with the rest either, as a whole animated GIF of megabytes would
  // still be the largest paint: the app draws them. Their still pictures lead as before
  const slow = new Set(d.slow)
  const unsized = (u) => slow.has(u) || /^https:\/\/(media1?\.tenor\.com|i\.imgur\.com|quilcast\.com\/m)\/[^?#]*\.gif(?:[?#]|$)/i.test(u)
  const pics = new Set()
  // another site's picture comes through /api/img, so it never sees who is reading (shared.ts proxied)
  // whether the picture at hand waits for a lead further on (a tile), or for the tile held back (anything but that cover)
  const yields = (kind) => !tiles && (kind === 'tile' ? (held = true) : held && !(kind === 'cover' && near))
  const img = (src, k = '', set, low, tiny, kind) => {
    if (dead.has(src)) return ''
    if (proxied(src) !== src) pics.add(src)
    src = proxied(src)
    const later = !tiny && first && unsized(src)
    const top = !tiny && first && !later && !yields(kind) && (first = false, true)
    if (top) (lead = src), (src = viaUs(src)), (set = set && viaUs(set)), (meta = `<meta name="quilcast:lead" content="${esc(set || src)}" data-sizes="${IMG_SIZES}">`)
    // the others wait (data-src) until the first one is on screen: index.html's head script lets them load then
    const at = top ? '' : later ? 'data-app-' : 'data-'
    return `<img${k ? ` class="${k}"` : ''} alt="" loading="lazy"${top ? ' fetchpriority="high"' : low ? ' fetchpriority="low"' : ''} referrerpolicy="no-referrer" ${at}src="${esc(src.replace(/^http:\/\//i, 'https://'))}"` +
      `${set ? ` ${at}srcset="${esc(set)}" sizes="${IMG_SIZES}"` : ''}>`
  }
  // a cast's text passes the tags Hypersnap indexed from it (ui.tsx RichText)
  // a picture in the text (a Markdown one, a custom emoji) is in `pics` too, and one in `dead` is its alt text (#1194)
  const textPic = (u) => dead.has(u) || (proxied(u) !== u && pics.add(u), false)
  const rich = (text, k = 'text', plain, tags, emojis) => {
    const html = plain ? linkify(text, tags) : sparing(textPic, () => markdown(text, tags, emojis))
    return `<div class="${k}${linksOnly(html) ? ' links' : ''}" dir="auto">${html}</div>`
  }
  const avatar = (u, size = 40, link = true) => {
    const pfp = safeUrl(u.pfp_url) && sized(safeUrl(u.pfp_url), 'anim=false,w=144')
    // `low`: after the casts' pictures (avatars come from the CDN's own connection, and are the smallest thing here)
    const inner = pfp && !dead.has(pfp) ? img(pfp, '', '', true, true) : `<span>${esc([...(u.display_name || u.username || '?')][0])}</span>`
    const k = cls(`width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`)
    return link ? `<a class="avatar ${k}" href="${esc(userPath(u))}" aria-label="${esc(nameOf(u))}">${inner}</a>` : `<span class="avatar ${k}">${inner}</span>`
  }
  const media = (given, images) => {
    const urls = given.flatMap((u) => safeUrl(u) ?? [])
    const imgs = images ? urls : urls.filter(isImg)
    // a dead one is a link to it instead, as the app's Media does after its onError (ui.tsx ImgLink)
    const lost = (u) => dead.has(sized(u, 'w=1200'))
    const four = imgs.slice(0, 4)
    const shown = four.filter((u) => !lost(u))
    const last = four.length - 1 - [...four].reverse().findIndex((u) => !lost(u))
    const shape = boxOf(shown.length === 1 ? d.shapes[sized(shown[0], 'w=1200')] : null)
    const box = shape ? cls(shape) : ''
    return (shown.length ? `<div class="imgs n${shown.length}">${four.map((u, i) => lost(u) ? '' : `<button class="img" aria-label="Open image ${i + 1} of ${imgs.length}">${img(sized(u, 'w=1200'), box, (shape || shown.length > 1) && srcsetOf(u), false, false, shown.length > 1 && 'tile')}${i === last && imgs.length > 4 ? `<span class="more-imgs">+${imgs.length - 4}</span>` : ''}</button>`).join('')}</div>` : '') +
      four.filter(lost).map((u) => `<a class="linkcard img-link" href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow"><span class="lc-text"><span class="lc-site">${icon(P.image, 14)}${esc(new URL(u).hostname.replace(/^www\./, ''))}</span>` +
        `${pathOf(u) ? `<span class="lc-desc">${esc(pathOf(u))}</span>` : ''}</span></a>`).join('') +
      // as Chrome and Safari draw it (they play HLS themselves); Firefox's app swaps in its play button. A video ahead of
      // any picture is the page's first picture by its poster, as big on a phone's screen as a picture would be
      urls.filter(isVid).map((u) => {
        let p = poster(u)
        const top = p && first && !yields() && (first = false, true)
        if (top) (lead = p), (p = viaUs(p)), (meta = `<meta name="quilcast:lead" content="${esc(p)}" data-sizes="${IMG_SIZES}">`)
        return `<div class="vid${vidBoxOf(d.shapes[u]) ? ` shaped ${cls(vidBoxOf(d.shapes[u]))}` : ''}"><video src="${esc(u)}"${p ? ` ${top ? '' : 'data-'}poster="${esc(p)}"` : ''} controls="" preload="none" playsinline=""></video></div>`
      }).join('')
  }
  const quote = (hash) => {
    const c = d.got[`c:${hash}`]
    if (!c) return '<div class="quote skeleton"></div>'
    if (gone(c)) return '<div class="quote muted">Hidden by your mutes.</div>'
    const { img: thumb, video, link, quote } = peekOf(urlsOf(c), quotedOf(c))
    // a quote of a quote with no words (#664): who it quotes when we have that cast, or a cast on the page by them, unless
    // that cast or account was taken down (ui.tsx quotedLine)
    const by0 = quote && (d.got[`c:${quote.hash}`]?.author || (quote.fid && d.casts.find((x) => x.author?.fid === quote.fid)?.author))
    const by = by0 && !gone({ hash: quote.hash, author: by0 }) && by0
    const text = castText(c, true).trim()
    // its words' links, mentions and tags as plain text: HTML can't hold a link inside a link, so the parser would end
    // the card's at the first one and leave an empty link behind (nothing for a screen reader to read). The app builds
    // the same card in the DOM, which can
    const words = text && rich(text, 'text clamp', false, taggable(c.text || ''), emojisOf(c)).replace(/<a\b[^>]*>/g, '<span>').replace(/<\/a>/g, '</span>')
    return `<a class="quote" href="/c/${esc(c.hash)}"><div class="meta">${avatar(c.author, 18, false)}<b>${esc(nameOf(c.author))}</b><span>@${esc(handle(c.author))} · ${ago(c.timestamp)}</span></div>` +
      `<div class="qbody${text ? '' : ' bare'}">${words || ''}${thumb ? img(sized(thumb, 'w=1200'), 'qimg') : ''}` +
      `${video ? `<span class="qvid" role="img" aria-label="Play video">${icon(P.play, 28, true)}</span>` : ''}` +
      `${!text && link ? `<span class="qlink">${icon(P.link, 14)}<span>${esc(link)}</span></span>` : ''}` +
      `${!text && quote ? `<span class="qlink">${icon(P.quote, 14)}<span>${by ? `Quoted a cast by @${esc(handle(by))}` : 'Quoted a cast'}</span></span>` : ''}</div></a>`
  }
  const tweet = (t) => {
    const video = safeUrl(t.video)
    const av = safeUrl(t.author?.avatar)
    return `<div class="tweet" role="link" tabindex="0"><div class="tw-head">${av ? img(av, 'tw-av', '', true, true) : ''}<b>${esc(t.author?.name)}</b>` +
      `<svg class="tw-x" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="${X_LOGO}" fill="currentColor"></path></svg><span class="handle">@${esc(t.author?.handle)}</span>` +
      `${t.at ? `<span class="handle tw-at">· ${ago(t.at * 1000)}</span>` : ''}</div>` +
      (t.text ? rich(t.text.replace(/\s*https:\/\/t\.co\/\S+$/, ''), 'text tw-text', true) : '') + (t.photos?.length ? media(t.photos) : '') +
      (!t.photos?.length && video ? `<div class="tw-video">${img(video, '', '', true)}<span class="play">${icon(P.play, 24, true)}</span></div>` : '') +
      (t.article ? `<div class="tw-article">${safeUrl(t.article.cover) ? img(safeUrl(t.article.cover), 'lc-img') : ''}<div class="lc-text"><span class="lc-title">${esc(t.article.title)}</span>` +
        `${t.article.text ? `<span class="lc-desc">${esc(t.article.text)}</span>` : ''}</div></div>` : '') +
      (t.quote ? `<div class="tw-quote"><b>${esc(t.quote.name)}</b> <span class="handle">@${esc(t.quote.handle)}</span><p>${esc(t.quote.text)}</p></div>` : '') +
      `<div class="tw-stats"><span>${plural(t.replies || 0, 'reply', 'replies')}</span><span>${plural(t.reposts || 0, 'repost', 'reposts')}</span><span>${plural(t.likes || 0, 'like', 'likes')}</span></div></div>`
  }
  const link = (u) => {
    const path = ownPath(u)
    if ((/^\/design\//.test(path) && designId(path)) || (/^\/theme\//.test(path) && themeId(path))) return '<div class="quote skeleton"></div>'
    if (castOf(path)) return quote(castOf(path))
    const p = d.got[`u:${u}`]
    if (p?.tweet) return tweet(p.tweet)
    const image = [safeUrl(p?.image)].find((x) => x && !dead.has(sized(x, 'w=1200')))
    if (image && p.image === p.url) return media([image], true)
    const ico = safeUrl(p?.icon)
    return `<a class="linkcard${image ? ' big' : ''}${image && p?.button ? ' lc-app' : ''}" href="${esc(u)}" target="_blank" rel="noopener noreferrer nofollow">${image ? img(sized(image, 'w=1200'), 'lc-img', '', true) : ''}` +
      `<span class="lc-text"><span class="lc-site">${ico ? img(ico, '', '', true, true) : ''}${esc(new URL(u).hostname.replace(/^www\./, ''))}</span>` +
      `${p?.title ? `<b class="lc-title">${esc(p.title)}</b>` : !p?.description && pathOf(u) ? `<span class="lc-desc">${esc(pathOf(u))}</span>` : ''}${p?.description ? `<span class="lc-desc">${esc(p.description)}</span>` : ''}</span>${p?.button ? `<span class="lc-btn">${esc(p.button)}</span>` : ''}</a>`
  }
  const space = (id) => `<a class="space-card" href="/spaces/${esc(id)}"><span class="space-card-top">${icon(P.mic)}<small>Space</small></span><b>Live audio Space</b><small>Listen on Quilcast</small></a>`
  const embeds = (c) => {
    const urls = urlsOf(c)
    const spaces = [...new Set(urls.flatMap((u) => spaceOf(u) || []))]
    const links = linksOf(c)
    // the cast's own pictures and videos are drawn first, as they come first on the page: one of them, not a card's
    // picture, is the page's first (img's `first`)
    const pics = media(urls)
    const cards = spaces.map(space).join('') + links.map(link).join('')
    const { strip, compact } = embedLayout(urls, spaces.length + links.length)
    // ponytail: lines guessed from characters (about 40 to a phone's line, a CJK or emoji one counts 2); measure the page
    // if covers start to miss. A video makes the grid a strip, up to 300 px tall, so the cover is pushed off the screen
    if (cur === 0) near = !spaces.length && !links.length && !quotesOf(c).length && !urls.some(isVid) && castText(c, true).split('\n').reduce((s, l) => s + Math.ceil(([...l].reduce((w, ch) => w + (ch.codePointAt(0) >= 0x2e80 ? 2 : 1), 0) || 1) / 40), 0) <= NEAR_LINES
    return (strip ? `<div class="strip">${pics}</div>` : pics) + (compact ? `<div class="cards">${cards}</div>` : cards) + quotesOf(c).map(quote).join('')
  }
  // an article: its cover, title and opening (ui.tsx ArticleCard)
  const article = (c) => {
    const { title, opening: all } = headOf(castText(c, true))
    const cover = coverOf(c.embeds)
    const opening = cardOpening(all, c.embeds)
    const words = opening && sparing(textPic, () => articleHtml(opening, taggable(c.text || ''), true))
    return `<div class="fc-article">${cover ? img(sized(cover, 'w=1200'), 'fa-cover', srcsetOf(cover), false, false, 'cover') : ''}<div class="fa-text"><b class="fa-title" dir="auto">${esc(title)}</b>` +
      `${opening ? `<div class="text article-text fa-open${linksOnly(words) ? ' links' : ''}" dir="auto">${words}</div>` : ''}<span class="fa-more">Read article</span></div></div>`
  }
  const count = (x) => `<span>${x ? n(x) : ''}</span>`
  const cast = (c) => {
    const ch = channelOf(c.parent_url)
    return `<article class="cast" data-href="/c/${esc(c.hash)}"><div class="rail">${avatar(c.author)}</div><div class="body"><header>` +
      `<a class="name" href="${esc(userPath(c.author))}">${esc(nameOf(c.author))}</a><span class="handle">@${esc(handle(c.author))}</span><span class="dot">·</span>` +
      `<time datetime="${esc(c.timestamp)}">${ago(c.timestamp)}</time>${ch ? `<span class="chan">/${esc(ch)}</span>` : ''}</header>` +
      (isArticle(c.article) ? article(c) : `<div>${rich(castText(c, true), 'text fold', false, taggable(c.text || ''), emojisOf(c))}<script>${FOLD}</script></div>${embeds(c)}`) +
      `<footer><button class="act" aria-label="Reply">${icon(P.reply)}${count(c.replies?.count)}</button>` +
      `<span class="wrap-menu"><button class="act rc" aria-label="Recast or quote" aria-haspopup="menu">${icon(P.recast)}${count(c.reactions?.recasts_count)}</button></span>` +
      `<button class="act lk" aria-label="Like">${icon(P.like)}${count(c.reactions?.likes_count)}</button><button class="act" aria-label="Share">${icon(P.share)}</button>` +
      `<span class="wrap-menu"><button class="act" aria-label="More" aria-haspopup="menu">${icon(P.more)}</button></span></footer></div></article>`
  }
  const cards = d.casts.map((c, i) => ((first &&= i < 2), (cur = i), cast(c))).join('')
  const nav = [['/', 'Home', P.home], ['/search', 'Search', P.search], ['/join', 'Join', P.user], ['/settings', 'Settings', P.gear]]
  const ico = (p) => `<span class="ico">${icon(p, 22)}</span>`
  // the page can paint before it has all arrived, so whatever sits beside or over the column comes before it, and the
  // column (the casts) last, growing downwards; .ssr-home .extra's order puts the aside back on the right
  const html = `<div class="app ssr-home"><nav class="side" aria-label="Main"><a class="brand" href="/">${logo(30)}<span>Quilcast</span></a>` +
    nav.filter(([h]) => h !== '/join').map(([h, label, p]) => `<a class="navlink${h === '/' ? ' on' : ''}" href="${h}">${ico(p)}<span>${label}</span></a>`).join('') +
    `<a class="btn cast-btn" href="/join" aria-label="Join">${icon(P.user)}<span>Join</span></a></nav>` +
    `<aside class="extra"><a class="searchbox" href="/search">${icon(P.search, 16)}<span>Search people and casts</span></a><div class="about"><b>About Quilcast</b>` +
    `<p>A small, open Farcaster client that reads from and posts to Quilibrium's Hypersnap network, with your keys kept in your browser.</p>` +
    `<p class="foot">v${esc(version)} · <a href="https://github.com/backmeupplz/quilcast" target="_blank" rel="noopener">Source</a> · <a href="https://apps.apple.com/app/id6827321089" target="_blank" rel="noopener">iPhone app</a> · <a href="https://play.google.com/store/apps/details?id=com.borodutch.quilcast" target="_blank" rel="noopener">Android app</a></p><p class="foot ogre-only"><a href="/shrek/credits.html" target="_blank">Shrek credits</a></p></div></aside>` +
    `<nav class="tabbar" aria-label="Main">${nav.map(([h, label, p]) => `<a class="${h === '/' ? 'on' : ''}" href="${h}" aria-label="${label}">${ico(p)}</a>`).join('')}</nav>` +
    `<main class="col"><div class="phead"><div class="phead-row"><a class="brand only-mobile" href="/" aria-label="Quilcast home">${logo(26)}</a><h1>Home</h1></div></div>` +
    `<div class="banner"><div><b>Farcaster without the middlemen</b><p>Quilcast talks straight to the Hypersnap network, and your keys never leave this browser.</p></div><a class="btn small" href="/join">Join</a></div>` +
    `${cards}<div></div></main></div>`
  if (!lead && held) return body(d, version, now, true)
  // with no first picture to wait for, nothing waits
  return { pics: [...pics], html: lead ? html : html.replace(/ data-(src|srcset|poster)=/g, ' $1='), css: [...rules].map(([decl, k]) => `#app .${k}{${decl}}`).join(''), lead, meta }
}

/** `body`, led by a picture quilcast.com has ready, waiting up to `ms` for `warm` to ready it. Another site's (/api/img)
 *  or one uploaded here (/m/) that `warm` gives back as nothing (an animated GIF, one over 8 MB, a failing site:
 *  server/index.mjs smallImg) would come whole, megabytes as a phone's largest paint, so it goes in `d.slow` and the next picture leads. One not back in
 *  time leads as it is, as before: on a cold start every picture is, and the next draw knows (smallImg keeps it). */
export async function ledBody(d, version, warm, ms) {
  const until = Date.now() + ms
  const late = Symbol()
  for (;;) {
    const out = body(d, version)
    if (!out.lead) return out
    const ready = await Promise.race([warm(out.lead), new Promise((ok) => setTimeout(ok, Math.max(0, until - Date.now()), late).unref())])
    if (ready || ready === late || !(out.lead.startsWith('/api/img?') || UPLOAD.test(out.lead))) return out
    ;(d.slow ||= []).push(out.lead)
  }
}
