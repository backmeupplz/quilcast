// Inline custom emojis (FIP draft "Inline Custom Emoji", farcasterorg/protocol discussion #28, url-fragment form):
// shared.ts emojiOf, emojisOf, asEmojis, emojisSent and markdown's `emojis`, fc.ts castBody.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { castBody, hex } from './fc.ts'
import { asEmojis, castText, emojiOf, emojisOf, emojisSent, emojiUrl, fnv1a, isImg, markdown, MAX_EMOJIS, sendsAs, stickerPack, taggable, unmarkdown, urlsOf } from './shared.ts'

const st = 'https://quilcast.com/st/abcd1234/0123456789abcdef01234567.webp'
const st2 = 'https://quilcast.com/st/abcd1234/89abcdef0123456789abcdef.webp'
const other = 'https://example.com/e/dirty.gif'
const e = emojiUrl

test("an emoji embed is an https .webp, .png or .gif whose fragment has sticker=v1 and one valid emoji, in any order", () => {
  assert.equal(e(st, 'check'), `${st}#sticker=v1&emoji=check`)
  for (const [u, label] of [
    [e(st, 'check'), 'check'],
    ['https://cdn.example/a.PNG?v=2#sticker=v1&pack=https%3A%2F%2Fp.example%2Fh.json&id=wave&emoji=wave', 'wave'],
    ['https://cdn.example/a.gif#emoji=_x-1&sticker=v1', '_x-1'],
    ['https://cdn.example/a.gif#sticker=v1&emoji=' + 'x'.repeat(32), 'x'.repeat(32)],
  ]) assert.equal(emojiOf(u), label, u)
  for (const u of [
    st, 'https://cdn.example/a.gif#emoji=x', 'https://cdn.example/a.gif#sticker=v2&emoji=x', 'https://cdn.example/a.gif#sticker=v1&sticker=v1&emoji=x',
    'https://cdn.example/a.gif#sticker=v1&emoji=x&emoji=y', 'https://cdn.example/a.gif#sticker=v1&emoji=Bad', 'https://cdn.example/a.gif#sticker=v1&emoji=-a',
    'https://cdn.example/a.gif#sticker=v1&emoji=' + 'x'.repeat(33), 'https://cdn.example/a.jpg#sticker=v1&emoji=x', 'https://cdn.example/abc#sticker=v1&emoji=x',
    'http://cdn.example/a.gif#sticker=v1&emoji=x', 'HTTPS://cdn.example/a.gif#sticker=v1&emoji=x', 'https://cdn.example/a.mp4#sticker=v1&emoji=x', 'https://cdn.example/a?x.png#sticker=v1&emoji=x',
    'https://cdn.example/' + 'a'.repeat(220) + '.gif#sticker=v1&emoji=x', 'https://cdn.gif#sticker=v1&emoji=x', 'https://cdn.example/a.gif#sticker=v1&emoji=%61', undefined,
  ]) assert.equal(emojiOf(u), null, u)
  // file-extension checks and our sticker check look past the fragment
  assert.ok(isImg(e(other, 'x')) && isImg(`${st}#sticker=v1`))
  assert.equal(stickerPack(e(st, 'x')), 'abcd1234')
})

test("a cast's emojis are its emoji embeds whose :label: its text has, the first one with a label winning", () => {
  const c = {
    text: 'that tackle was :dirty: and the ref saw :eyes: :dup: :Bad:',
    embeds: [{ url: e(other, 'dirty') }, { url: e(st, 'eyes') }, { url: e(st2, 'absent') }, { url: e('https://a.b/1.gif', 'dup') }, { url: e('https://a.b/2.gif', 'dup') }, { url: 'https://a.b/3.gif#sticker=v1&emoji=Bad' }, { url: 'https://a.b/p.jpg' }, { cast_id: { fid: 3, hash: '0x' + 'ab'.repeat(20) } }],
  }
  assert.deepEqual([...emojisOf(c)], [['dirty', e(other, 'dirty')], ['eyes', e(st, 'eyes')], ['dup', e('https://a.b/1.gif', 'dup')]])
  // those are drawn in the text, not again under it; any other emoji embed is an ordinary picture
  assert.deepEqual(urlsOf(c), [e(st2, 'absent'), e('https://a.b/2.gif', 'dup'), 'https://a.b/3.gif#sticker=v1&emoji=Bad', 'https://a.b/p.jpg'])
  assert.deepEqual([...emojisOf({ text: 'no shortcode', embeds: [{ url: e(other, 'dirty') }] })], [])
  assert.deepEqual([...emojisOf({ text: ':x:', embeds: [{ url: e('https://127.0.0.1/a.gif', 'x') }] })], [])
})

test('an emoji sits in the line, from our server or through the picture proxy, and nowhere a :label: means something else', () => {
  const c = { text: 'lfg :check: and `:check:` :other: @dwr', embeds: [{ url: e(other, 'check') }, { url: e(st, 'other') }] }
  const html = markdown(c.text, taggable(c.text), emojisOf(c))
  const img = (src: string, l: string) => `<img class="md-emoji" src="${src}" alt=":${l}:" title=":${l}:" height="20" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
  assert.equal(html, `lfg ${img(`/api/img?u=${encodeURIComponent(other)}`, 'check')} and <code>:check:</code> ${img('/st/abcd1234/0123456789abcdef01234567.webp', 'other')} <a href="/u/dwr">@dwr</a>`)
  // in emphasis, a list and a quote too; a :label: no embed has stays text
  assert.match(markdown('**:check:** :nope:\n\n- :check:\n\n> :check:', undefined, emojisOf(c)), /^<strong><img class="md-emoji"[^>]*><\/strong> :nope:<ul><li><img class="md-emoji"[^>]*><\/li><\/ul><blockquote><img class="md-emoji"[^>]*><\/blockquote>$/)
  // a cast without emojis comes out exactly as before, and the next one drawn doesn't get this one's
  assert.equal(markdown(c.text, undefined, new Map()), markdown(c.text))
  assert.ok(!markdown(c.text).includes('md-emoji'))
  // a :label: only in code or inside a link isn't drawn, so its picture shows under the text instead of nowhere
  for (const text of ['use `:check:`', '```\n:check:\n```', 'see https://x.y/:check:']) {
    const d = { text, embeds: [{ url: e(other, 'check') }] }
    assert.deepEqual([...emojisOf(d)], [], text)
    assert.deepEqual(urlsOf(d), [e(other, 'check')], text)
  }
  // emphasis doesn't take a label's underscores
  const u = { text: ':_x_: and :__init__:', embeds: [{ url: e(other, '_x_') }, { url: e(st, '__init__') }] }
  assert.deepEqual(urlsOf(u), [])
  assert.equal((markdown(u.text, undefined, emojisOf(u)).match(/md-emoji/g) || []).length, 2)
  assert.equal(markdown(u.text), ':<em>x</em>: and :<strong>init</strong>:')
  // places without pictures keep the :label: text, the FIP's fallback
  assert.equal(unmarkdown(castText(c)), 'lfg :check: and :check: :other: @dwr')
})

test(`at most ${MAX_EMOJIS} emojis are drawn, the first ones read, and ones in code don't count`, () => {
  const drawn = (text: string, embeds: { url: string }[]) => (markdown(text, undefined, emojisOf({ text, embeds })).match(/class="md-emoji"/g) || []).length
  const one = [{ url: e(other, 'a') }]
  assert.equal(drawn(':a:'.repeat(40), one), MAX_EMOJIS)
  // the rest stay text, also across blocks and with no space between
  const html = markdown(':a: '.repeat(31) + '\n\n- :a::a:\n\n> :a:', undefined, emojisOf({ text: ':a:', embeds: one }))
  assert.match(html, /<li><img class="md-emoji"[^>]*>:a:<\/li><\/ul><blockquote>:a:<\/blockquote>$/)
  // 40 in code, inline or fenced, don't use any up
  const code = '`' + ':a:'.repeat(40) + '`\n\n```\n' + ':a:'.repeat(40) + '\n```\n\n'
  assert.equal(drawn(code + ':a:'.repeat(32), one), MAX_EMOJIS)
  assert.equal(drawn(code + ':a:', one), 1)
  // cast Markdown has no backslash escapes, so \:a: is drawn, and counts
  assert.equal(drawn('\\:a:', one), 1)
  // a label only past the cap isn't drawn, so its picture shows under the text
  const two = [{ url: e(other, 'a') }, { url: e(st, 'b') }]
  const c = { text: ':a:'.repeat(32) + ' :b:', embeds: two }
  assert.deepEqual([...emojisOf(c).keys()], ['a'])
  assert.deepEqual(urlsOf(c), [e(st, 'b')])
  // the next cast drawn gets its own count
  assert.equal(drawn(':b:', two), 1)
})

test("a translation's emojis are the ones it draws, and the rest show under the cast as pictures", () => {
  const c = { text: 'lfg :check: :eyes:', embeds: [{ url: e(other, 'check') }, { url: e(st, 'eyes') }] }
  assert.deepEqual(urlsOf(c), [])
  // kept, translated, dropped or put in code: only a :label: the translation draws hides its picture
  const shown: [string, string[], string[]][] = [['погнали :check: :eyes:', ['check', 'eyes'], []], ['погнали :галочка: :eyes:', ['eyes'], [e(other, 'check')]], ['погнали', [], [e(other, 'check'), e(st, 'eyes')]], ['погнали `:check:` :eyes:', ['eyes'], [e(other, 'check')]]]
  for (const [text, drawn, under] of shown) {
    assert.deepEqual([...emojisOf(c, text).keys()], drawn, text)
    assert.deepEqual(urlsOf(c, text), under, text)
  }
  // a label the original doesn't use still counts once the shown text draws it, and no shown text is the cast's own
  assert.deepEqual([...emojisOf({ ...c, text: 'lfg' }, ':check:').keys()], ['check'])
  assert.deepEqual(urlsOf(c, undefined), urlsOf(c))
})

test("the composer's shortcode stickers go out as emojis in the slots left, and its mentions move with the text", () => {
  const text = `gm ![:sunrise:](${st}) é ![:sunrise:](${st}) ![:sunrise:](${st2}) ![:wave:](${st2}) ![🌅](${st}) ![:x:](${other}) ![:y:](${st2})`
  // "@a" was before the first sticker, "@b" (at its byte) after the second, as mentions() leaves them
  const at = new TextEncoder().encode(text.slice(0, text.indexOf(' ![:wave:]'))).length
  const r = asEmojis(text, [3, at], 2)
  // the same sticker twice is one emoji; another sticker with a taken label, any non-sticker and anything past the
  // room stay Markdown
  assert.equal(r.text, `gm :sunrise: é :sunrise: ![:sunrise:](${st2}) :wave: ![🌅](${st}) ![:x:](${other}) ![:y:](${st2})`)
  assert.deepEqual(r.emojis, [e(st, 'sunrise'), e(st2, 'wave')])
  assert.deepEqual(r.positions, [3, new TextEncoder().encode(r.text.slice(0, r.text.indexOf(' :wave:'))).length])
  assert.deepEqual(asEmojis(text, [], 0).text, text)
  // a sticker the cast also embeds as a picture stays Markdown: readers would hide that picture with the emoji
  assert.deepEqual(asEmojis(`a ![:wave:](${st2})`, [], 4, [st2]).emojis, [])
  // one in code stays as it was typed and takes no slot (it would only be :wave: text over a picture)
  const code = `\`![:wave:](${st2})\`\n\n\`\`\`\n![:wave:](${st2})\n\`\`\`\n\n![:wave:](${st}) ![:wave:](${st2})`
  const c = asEmojis(code, [], 4)
  assert.equal(c.text, code.replace(`![:wave:](${st}) ![:wave:](${st2})`, `:wave: ![:wave:](${st2})`))
  assert.deepEqual(c.emojis, [e(st, 'wave')])
  // one typed with a fragment of its own stays Markdown, and the probe's numbering isn't fooled by an alt text
  assert.deepEqual(asEmojis(`![:a:](${st}#x)`, [], 4).emojis, [])
  assert.deepEqual(asEmojis(`![1](${st}) \`![:a:](${st})\` ![:b:](${st2})`, [], 4).emojis, [e(st2, 'b')])
})

test(`the composer counts the emojis a post will draw, past ${MAX_EMOJIS}`, () => {
  const s = (n: number) => `![:a:](${st}) `.repeat(n)
  assert.equal(emojisSent(s(MAX_EMOJIS), 4), MAX_EMOJIS)
  assert.equal(emojisSent(s(40), 4), 40)
  // none go out as emojis without a free slot, and code doesn't count
  assert.equal(emojisSent(s(40), 0), 0)
  assert.equal(emojisSent('`' + s(40) + '` ' + s(1), 4), 1)
  assert.equal(emojisSent('gm', 4), 0)
})

test('an emoji goes out as a url embed with its fragment, never as Embed field 3', () => {
  // CastAddBody: text (4), then embed (6) { url (1) }
  const u = e(st, 'a')
  assert.equal(hex(castBody({ text: `![:a:](${st})`, embeds: [] })), '22033a613a' + '32' + (u.length + 2).toString(16) + '0a' + u.length.toString(16) + hex(new TextEncoder().encode(u)))
  assert.equal(hex(castBody({ text: 'x', embeds: ['https://x.y/a.gif'] })), '220178' + '3213' + '0a11' + hex(new TextEncoder().encode('https://x.y/a.gif')))
  // an article sends no emojis
  assert.ok(!hex(castBody({ text: `![:a:](${st})`, embeds: [], format: 1 })).includes(hex(new TextEncoder().encode('#sticker'))))
})

test('a train car keeps an emoji its fragment, so it draws it in its text too', async () => {
  const { carMedia, castEmbeds, TRAIN } = await import('./shared.ts')
  const c = { text: 'lfg :check:', embeds: [{ url: 'https://a.b/p.jpg' }, { url: e(other, 'check') }] }
  const q = { fid: 3, hash: 'ab'.repeat(20) }
  assert.deepEqual(castEmbeds(c.text, carMedia(c), q), ['https://a.b/p.jpg', e(other, 'check'), TRAIN, q])
})

// Vibeshift's emoji shortcodes (https://vibeshift.onchain.cooking/stickers/INTEGRATION.md, "Optional emoji shortcodes")
const rude = 'https://vibeshift.onchain.cooking/miniapps/vibeshift/stickers/network-code/v4/too-rude.webp'
test("Vibeshift's :pack:sticker: is drawn in the line when an embed binds it by #e=<FNV-1a key> or the older emoji=pack:sticker", () => {
  assert.equal(fnv1a('vibeshift-network-code:too-rude'), 'e1258117')
  // the draft's own example
  const c = { text: 'Too rude! :vibeshift-network-code:too-rude:', embeds: [{ url: `${rude}#e=e1258117` }] }
  assert.deepEqual([...emojisOf(c)], [['vibeshift-network-code:too-rude', `${rude}#e=e1258117`]])
  assert.deepEqual(urlsOf(c), [])
  assert.match(markdown(c.text, undefined, emojisOf(c)), /^Too rude! <img class="md-emoji" src="\/api\/img\?u=[^"]*too-rude\.webp" alt=":vibeshift-network-code:too-rude:"/)
  // whatever its case, by how the text spells it; and the older fragment, encoded as URLSearchParams writes it
  for (const [text, url] of [
    ['too :Vibeshift-Network-Code:Too-Rude: now', `${rude}#e=e1258117`],
    [':vibeshift-network-code:too-rude:', `${rude}#sticker=v1&emoji=vibeshift-network-code%3Atoo-rude`],
    [':vibeshift-network-code:too-rude:', `${rude}?v=4#sticker=v1&pack=https%3A%2F%2Fp.example%2Fp.json&id=too-rude&emoji=Vibeshift-Network-Code%3Atoo-rude`],
  ]) {
    const d = { text, embeds: [{ url }] }
    const code = text.match(/:([\w-]+:[\w-]+):/)![1]
    assert.deepEqual([...emojisOf(d)], [[code, url]], text)
    assert.ok(markdown(text, undefined, emojisOf(d)).includes(`alt=":${code}:"`), text)
  }
  // codes overlapping in :a:b:c: are each found, so the one bound is drawn; the longer code wins over a FIP :label: at
  // its start
  const o = { text: ':junk:pack:wave:', embeds: [{ url: `https://a.b/w.png#e=${fnv1a('pack:wave')}` }] }
  assert.deepEqual([...emojisOf(o).keys()], ['pack:wave'])
  assert.match(markdown(o.text, undefined, emojisOf(o)), /^:junk<img class="md-emoji"/)
  assert.equal(markdown(':pack:wave:', undefined, new Map([['pack', e(other, 'pack')], ['pack:wave', 'https://a.b/w.png#e=1']])).match(/alt=":([^"]+):"/)![1], 'pack:wave')
})

test("a Vibeshift shortcode stays text when no embed says it's its picture, two do, or its key fits two codes", () => {
  const key = `https://a.b/w.png#e=${fnv1a('pack:wave')}`
  for (const [text, embeds] of [
    // no binding: positional pairing with an unmarked picture is left out
    [':pack:wave:', ['https://a.b/w.png']],
    // two pictures claim it
    [':pack:wave:', [key, 'https://a.b/v.png#sticker=v1&emoji=pack%3Awave']],
    // escaped, or in code
    ['\\:pack:wave:', [key]], ['`:pack:wave:`', [key]],
    // a key that isn't 8 hex, a JPEG, an http picture, an address over 256 bytes, and a malformed older form
    [':pack:wave:', ['https://a.b/w.png#e=E1258117']], [':pack:wave:', [`https://a.b/w.jpg#e=${fnv1a('pack:wave')}`]], [':pack:wave:', [`http://a.b/w.png#e=${fnv1a('pack:wave')}`]],
    [':pack:wave:', [`https://a.b/${'a'.repeat(240)}.png#e=${fnv1a('pack:wave')}`]], [':pack:wave:', ['https://a.b/w.png#emoji=pack%3Awave']],
  ] as [string, string[]][]) assert.deepEqual([...emojisOf({ text, embeds: embeds.map((url) => ({ url })) })], [], `${text} ${embeds}`)
  // a key two of the text's codes share (p:s135zx and p:s1apcd both hash to ae1d7719) binds neither
  assert.equal(fnv1a('p:s135zx'), fnv1a('p:s1apcd'))
  assert.deepEqual([...emojisOf({ text: ':p:s135zx: :p:s1apcd:', embeds: [{ url: `https://a.b/w.png#e=${fnv1a('p:s135zx')}` }] })], [])
  assert.equal(emojisOf({ text: ':p:s135zx:', embeds: [{ url: `https://a.b/w.png#e=${fnv1a('p:s135zx')}` }] }).size, 1)
})

test("the composer's preview shows its stickers as the cast sends them: :label: emojis while there are slots", () => {
  const text = `gm ![:sunrise:](${st}) and ![:fire:](${st2})`
  const one = sendsAs(text, 1)
  assert.equal(one.text, `gm :sunrise: and ![:fire:](${st2})`)
  assert.deepEqual([...one.emojis!], [['sunrise', e(st, 'sunrise')]])
  assert.match(markdown(one.text, undefined, one.emojis), /^gm <img class="md-emoji"[^>]*alt=":sunrise:"[^>]*> and <img class="md-sticker"/)
  assert.equal(sendsAs(text, 0).emojis!.size, 0)
  assert.deepEqual(sendsAs('plain', 4), { text: 'plain' })
})
