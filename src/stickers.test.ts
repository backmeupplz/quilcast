// Stickers as other clients mark them (Vibeshift's sticker draft 0.2, as Terminus reads it): shared.ts markedSticker,
// markedOther and isStickerUrl.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EMBED_BYTES, isImg, isStickerUrl, markedOther, markedSticker, stickerPack, urlsOf } from './shared.ts'

const h = '0123456789abcdef01234567'

test("an attached sticker carries the marker, naming its pack's manifest part and its id, in the draft's order", () => {
  const u = markedSticker('Ab_-0123', h)
  assert.equal(u, `https://quilcast.com/st/Ab_-0123/${h}.webp#sticker=v1&pack=https%3A%2F%2Fquilcast.com%2Fstickers%2FAb_-0123%2Fpack.json&id=${h}`)
  assert.ok(new TextEncoder().encode(u).length <= EMBED_BYTES)
  assert.match(markedSticker('Ab_-0123', h, 99), /%2Fpack\.json&/)
  assert.match(markedSticker('Ab_-0123', h, 100), /%2Fpack-2\.json&/)
  // still our sticker, and still a picture to clients that know nothing of markers
  assert.equal(stickerPack(u), 'Ab_-0123')
  assert.ok(isImg(u) && isStickerUrl(u))
  assert.deepEqual(urlsOf({ embeds: [{ url: u }] }), [u])
})

test("another client's sticker is an https .webp, .png or .gif marked sticker=v1, with pack and id together or neither", () => {
  for (const u of [
    'https://cdn.example/wave.webp#sticker=v1',
    'https://cdn.example/wave.PNG?v=3#sticker=v1&pack=https%3A%2F%2Fpacks.example%2Fhello.json&id=wave',
    'https://cdn.example/wave.gif#sticker=v1&later=1',
  ]) assert.ok(markedOther(u) && isStickerUrl(u), u)
  for (const u of [
    'https://cdn.example/wave.webp', 'https://cdn.example/wave.webp#sticker=v2', 'https://cdn.example/wave.jpg#sticker=v1',
    'http://cdn.example/wave.webp#sticker=v1', 'https://cdn.example/wave.webp#sticker=v1&sticker=v1', 'https://cdn.example/wave.webp#sticker=v1&pack=x',
    'https://cdn.example/wave.webp#sticker=v1&id=a&id=b&pack=x', 'https://cdn.example/wave.webp#e=e1258117',
    // an inline custom emoji's embed is that, not a sticker under the text
    'https://cdn.example/wave.webp#sticker=v1&emoji=wave',
    'https://cdn.example/' + 'a'.repeat(240) + '.webp#sticker=v1',
  ]) assert.ok(!isStickerUrl(u), u)
})
