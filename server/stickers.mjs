// Sticker packs, Telegram style (src/stickers.tsx): anyone makes packs, shares their link, and adds others' packs to
// the picker. A sticker is an animated or still WebP at /st/<pack>/<hash>.webp, so in a cast it's an ordinary picture
// embed that every Farcaster client shows; Quilcast draws it as a sticker.
//   <data>/stickers/packs/<id>.json    { id, fid (the owner), title, stickers: [{ h, e }] } (h = file hash, e = emoji)
//   <data>/stickers/files/<h>.webp     each sticker once; kept after a pack drops it, since casts still show it
//   <data>/stickers/files/<h>.json     its { sha256, width, height }, for manifests (made with it, or backfilled at load)
//   <data>/stickers/saved/<fid>.json   the account's packs (the picker's tabs), newest first, its own included
//   GET  /st/<pack>/<h>.webp           a sticker
//   GET  /api/stickers/<fid>           the account's packs
//   GET  /api/stickers/pack/<id>       one pack
//   GET  /stickers/<id>/pack.json      the pack for other clients (manifest): Vibeshift's farcaster-sticker-pack v1,
//                                      as Terminus reads it; past 100 stickers, pack-2.json and so on
//   POST /api/stickers/<fid>           a change, signed by the account's Farcaster key ("quilcast-stickers"): { op, … }
//   GET  /api/stickers/job/<id>        how a Telegram import is going
// Telegram packs come through the Bot API (TELEGRAM_BOT_TOKEN, the one reports use): still stickers are kept as they
// are, video ones (VP9 WebM with alpha) go through ffmpeg and animated ones (.tgs Lottie) through server/tgs.mjs,
// both into img2webp.
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fail, gate, imageInfo, keep, parseJson, readJsonFile, readText, writeAtomic } from './net.mjs'
import { keySigned } from './looks.mjs'
import { stickerUrl } from '../src/shared.ts'
import { renderAsync } from '@resvg/resvg-js'

const run = promisify(execFile)
const TELEGRAM = process.env.TELEGRAM_API || 'https://api.telegram.org'
const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const IMG2WEBP = process.env.IMG2WEBP || 'img2webp'
const WEBPMUX = process.env.WEBPMUX || 'webpmux'
const DWEBP = process.env.DWEBP || 'dwebp'
export const MAX_STICKERS = 120
const MAX_PACKS = 100
const SIDE = 320
const ID = /^[\w-]{8}$/
const HASH = /^[0-9a-f]{24}$/

let dir = ''
export async function loadStickers(dataDir) {
  dir = join(dataDir, 'stickers')
  await Promise.all(['packs', 'files', 'saved'].map((d) => mkdir(join(dir, d), { recursive: true })))
  pruning = pruneCroppedStills()
  backfill = backfillFacts()
}
export let pruning = Promise.resolve(0)
export let backfill = Promise.resolve(0)
const packFile = (id) => join(dir, 'packs', `${id}.json`)
const savedFile = (fid) => join(dir, 'saved', `${fid}.json`)
export const stickerFile = (h) => join(dir, 'files', `${h}.webp`)
export const isSticker = (pack, h) => ID.test(pack) && HASH.test(h)

const packs = new Map()
export const getPack = (id) => (!ID.test(id) ? Promise.resolve(null) : packs.get(id) || keep(packs, 5000, id, readJsonFile(packFile(id))))
const savedOf = (fid) => readJsonFile(savedFile(fid), []).then((l) => (Array.isArray(l) ? l.filter((x) => ID.test(x)) : []))
const putPack = (p) => (packs.set(p.id, Promise.resolve(p)), writeAtomic(packFile(p.id), JSON.stringify(p)))

/** The account's packs in its order; packs deleted since quietly drop out. */
export const listPacks = async (fid) => (await Promise.all((await savedOf(fid)).map(getPack))).filter(Boolean)

const title = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 64)

// one sticker at a time across the server: ffmpeg and img2webp take a CPU each while they run
const convert = gate(1, 1000)

/** A sticker's bytes as the WebP we serve, and its first frame as a PNG for share cards (resvg draws no WebP), or
 *  null for an animated WebP kept as it is: `kind` is 'tgs' or 'webm' for Telegram's animated and video stickers,
 *  anything else is sniffed (a WebP that's already small enough is kept as it is). */
export const toWebp = (buf, kind) =>
  convert(async () => {
    const info = imageInfo(buf)
    // an animated WebP (VP8X's animation flag) can't be read by ffmpeg, so one is kept as it is or not at all
    const animated = info?.type === 'image/webp' && buf.toString('latin1', 12, 16) === 'VP8X' && (buf[20] & 2) > 0
    const keep = !kind && info?.type === 'image/webp' && ((info.w <= 512 && info.h <= 512 && buf.length <= 512e3) || animated)
    if (keep && animated) {
      if (info.w > 512 || info.h > 512 || buf.length > 1e6) throw fail(400, 'An animated WebP sticker can be 512 pixels and 1 MB at most.')
      return { webp: buf, still: null }
    }
    if (!kind && !info && buf.readUInt32BE(0) === 0x1a45dfa3) kind = 'webm'
    if (!kind && !info) throw fail(400, "That file isn't a picture Quilcast can make a sticker from.")
    if (info && info.w * info.h > 25e6) throw fail(400, 'That picture is too big.')
    const tmp = await mkdtemp(join(tmpdir(), 'sticker-'))
    try {
      const input = join(tmp, 'in')
      const frames = join(tmp, 'f')
      await mkdir(frames)
      await writeFile(input, buf)
      const png = (from) => run(FFMPEG, ['-v', 'error', '-i', from, '-frames:v', '1', join(tmp, 'still.png')], { timeout: 30e3 }).then(() => readFile(join(tmp, 'still.png')))
      if (keep) return { webp: buf, still: await png(input) }
      let ms = 33
      if (kind === 'tgs') ms = Number((await run(process.execPath, [new URL('./tgs.mjs', import.meta.url).pathname, input, frames, String(SIDE)], { timeout: 60e3 })).stdout) || 33
      // a WebM's alpha only comes through libvpx's decoder, not ffmpeg's own
      else await run(FFMPEG, ['-v', 'error', ...(kind === 'webm' ? ['-c:v', 'libvpx-vp9'] : []), '-i', input, '-t', '10', '-vf', `fps=30,scale=${SIDE}:${SIDE}:force_original_aspect_ratio=decrease`, '-pix_fmt', 'rgba', join(frames, '%04d.pam')], { timeout: 60e3 })
      const list = (await readdir(frames)).sort().slice(0, 300)
      if (!list.length) throw fail(400, "That file isn't a picture Quilcast can make a sticker from.")
      const webp = (args, out) => run(IMG2WEBP, ['-lossy', '-q', '75', '-m', '4', ...args, '-o', join(tmp, out)], { timeout: 120e3 }).then(() => readFile(join(tmp, out)))
      const still = await png(join(frames, list[0]))
      if (list.length === 1) return { webp: await webp([join(frames, list[0])], 'out.webp'), still }
      return { webp: await webp(['-loop', '0', '-d', String(ms), ...list.map((f) => join(frames, f))], 'out.webp'), still }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

/** Keep a sticker's WebP (and its still, and its facts); its name is its hash. */
async function keepFile({ webp, still }) {
  const f = factsOf(webp)
  const h = f.sha256.slice(0, 24)
  if (still) await writeAtomic(stillFile(h), still)
  if (!(await stat(stickerFile(h)).catch(() => null))) await writeAtomic(stickerFile(h), webp)
  await writeAtomic(factsFile(h), JSON.stringify(f))
  return h
}

// what a manifest says of a sticker's file: its whole SHA-256 (its name is the start of it) and its size
const factsFile = (h) => join(dir, 'files', `${h}.json`)
const factsOf = (webp) => {
  const i = imageInfo(webp)
  return { sha256: createHash('sha256').update(webp).digest('hex'), width: i?.w || 0, height: i?.h || 0 }
}
/** A sticker file's facts, made from it the first time they're asked for; null when there's no such file. */
async function facts(h) {
  const kept = await readJsonFile(factsFile(h), null)
  if (kept?.sha256) return kept
  const webp = await readFile(stickerFile(h)).catch(() => null)
  if (!webp) return null
  const f = factsOf(webp)
  await writeAtomic(factsFile(h), JSON.stringify(f))
  return f
}
/** Stickers made before manifests get their facts once, when the stickers load. */
async function backfillFacts() {
  let n = 0
  try {
    const names = new Set(await readdir(join(dir, 'files')))
    for (const f of names) {
      const h = f.slice(0, -5)
      if (!f.endsWith('.webp') || !HASH.test(h) || names.has(`${h}.json`)) continue
      if (await facts(h)) n++
    }
  } catch (e) {
    console.error('sticker facts', e.message)
  }
  if (n) console.log(`sticker facts: ${n} stickers backfilled for manifests`)
  return n
}

/** A manifest holds 100 stickers at most (Terminus refuses more), so a bigger pack is several, 100 to each `part`. */
export const PART = 100
/** One part of a pack as Vibeshift's portable farcaster-sticker-pack v1 manifest (public/developers/stickers.html),
 *  or null when it has no stickers. Its stickers keep their addresses (casts embed them) and their hash as their id.
 *  The id has to be lowercase, so it's the pack's id as hex; nothing the pack doesn't say is made up. */
export async function manifest(p, part = 1, owner = null) {
  const list = p.stickers.slice((part - 1) * PART, part * PART)
  if (!list.length) return null
  const stickers = await Promise.all(list.map(async (s) => {
    const f = await facts(s.h)
    return f && { id: s.h, name: s.e || 'Sticker', alt: s.e || 'Sticker', url: stickerUrl(p.id, s.h), mimeType: 'image/webp', ...f, tags: s.e ? [s.e] : [], ...(s.e && { emojis: [s.e] }) }
  }))
  // an account Hypersnap made has no username, only "fid:<n>" (src/ui.tsx uname); its profile is at /u/<fid>
  const who = owner?.username?.startsWith('fid:') ? null : owner?.username
  const out = stickers.filter(Boolean)
  if (!out.length) return null
  return {
    format: 'farcaster-sticker-pack',
    version: 1,
    id: `quilcast-${Buffer.from(p.id, 'base64url').toString('hex')}${part > 1 ? `-${part}` : ''}`,
    name: part > 1 ? `${p.title} (${part})` : p.title,
    description: `${out.length === 1 ? '1 sticker' : `${out.length} stickers`}, made on Quilcast: https://stickers.quilcast.com/${p.id}`,
    author: { name: owner?.display_name || who || `fid:${p.fid}`, url: `https://quilcast.com/u/${who || p.fid}` },
    stickers: out,
  }
}
const stillFile = (h) => join(dir, 'files', `${h}.png`)
/** A sticker's first frame as a PNG data URI for a share card or NFT (resvg draws no WebP), or null. */
export async function stickerStill(h) {
  if (!HASH.test(h)) return null
  const png = await readFile(stillFile(h)).catch(() => stills.get(h) || keep(stills, 100, h, firstFrame(h).catch(() => null).finally(() => stills.delete(h))))
  return png && `data:image/png;base64,${png.toString('base64')}`
}
// a still being made, by hash, so two asks at once make it once
const stills = new Map()
// two at a time across the server, out of the way of conversions (convert); each is a frame of 512 px at most
const stillGate = gate(2, 200)
/** An animated WebP's canvas size and its first frame's place on it (VP8X and the first ANMF chunk), or null. */
export function firstFrameBox(webp) {
  if (webp.length < 30) return null
  const u24 = (o) => webp.readUIntLE(o, 3)
  const box = { cw: u24(24) + 1, ch: u24(27) + 1 }
  for (let o = 12; o + 8 <= webp.length; o += 8 + webp.readUInt32LE(o + 4) + (webp.readUInt32LE(o + 4) & 1)) {
    if (webp.toString('latin1', o, o + 4) !== 'ANMF') continue
    if (o + 20 > webp.length) return null
    return { ...box, x: u24(o + 8) * 2, y: u24(o + 11) * 2, w: u24(o + 14) + 1, h: u24(o + 17) + 1 }
  }
  return null
}
const head = (f, n) => open(f).then((fd) => fd.read(Buffer.alloc(n), 0, n, 0).then(({ buffer, bytesRead }) => buffer.subarray(0, bytesRead)).finally(() => fd.close()))
/** Stills made of an animated sticker's cropped first frame alone (before they went back on the whole canvas) are
 *  smaller than their WebP's canvas: they go, and are made again the next time they're asked for. */
async function pruneCroppedStills() {
  let n = 0
  const files = join(dir, 'files')
  try {
    for (const f of await readdir(files)) {
      const h = f.slice(0, -4)
      if (!f.endsWith('.png') || !HASH.test(h)) continue
      // a PNG's width and height are at 16 and 20 (IHDR); one that isn't really a PNG goes too, and is made again
      const [png, webp] = await Promise.all([head(join(files, f), 24), head(join(files, `${h}.webp`), 30)]).catch(() => [])
      if (png?.length !== 24 || webp?.length !== 30 || webp.toString('latin1', 12, 16) !== 'VP8X' || !(webp[20] & 2)) continue
      if (png.readUInt32BE(16) === webp.readUIntLE(24, 3) + 1 && png.readUInt32BE(20) === webp.readUIntLE(27, 3) + 1) continue
      await rm(join(files, f), { force: true })
      n++
    }
  } catch (e) {
    console.error('sticker stills', e.message)
  }
  if (n) console.log(`sticker stills: ${n} cropped ones go, to be made again`)
  return n
}
/** A sticker without a still (an animated WebP that came in as it is) gets one when it's first asked for: its first
 *  frame on the whole canvas, kept from then on. */
async function firstFrame(h) {
  const tmp = await mkdtemp(join(tmpdir(), 'still-'))
  try {
    return await stillGate(async () => {
      // read once it's this one's turn, so a full queue holds no WebPs
      const webp = await readFile(stickerFile(h)).catch(() => null)
      if (!webp) return null
      const animated = webp.toString('latin1', 12, 16) === 'VP8X' && (webp[20] & 2) > 0
      const box = animated && firstFrameBox(webp)
      if (animated && !box) throw new Error('no first frame')
      let from = stickerFile(h)
      if (animated) await run(WEBPMUX, ['-get', 'frame', '1', from, '-o', (from = join(tmp, 'frame.webp'))], { timeout: 10e3 })
      await run(DWEBP, ['-quiet', from, '-o', join(tmp, 'still.png')], { timeout: 10e3 })
      let png = await readFile(join(tmp, 'still.png'))
      // the encoder crops a frame to what changed (webpmux hands back just that), so it's put back in its place on
      // the whole canvas
      if (box && (box.x || box.y || box.w !== box.cw || box.h !== box.ch))
        png = (await renderAsync(`<svg xmlns="http://www.w3.org/2000/svg" width="${box.cw}" height="${box.ch}"><image href="data:image/png;base64,${png.toString('base64')}" x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}"/></svg>`)).asPng()
      await writeAtomic(stillFile(h), png)
      return png
    })
  } catch (e) {
    console.error('sticker still', h, e.message)
    return null
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

/** The pack name in a Telegram link: t.me/addstickers/<name>, t.me/addemoji/<name>, tg://addstickers?set=<name>, or the bare name. */
export function tgName(url) {
  const s = String(url || '').trim()
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/add(?:stickers|emoji)\/([A-Za-z0-9_]+)\/?$/i) || s.match(/^tg:\/\/add(?:stickers|emoji)\?set=([A-Za-z0-9_]+)$/i) || s.match(/^([A-Za-z][A-Za-z0-9_]{0,63})$/)
  return m?.[1] || null
}

const tg = async (method, params) => {
  const token = process.env.TELEGRAM_BOT_TOKEN
  if (!token) throw fail(503, "Telegram import isn't set up on this server yet.")
  const r = await fetch(`${TELEGRAM}/bot${token}/${method}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(15e3) }).catch(() => null)
  const j = await r?.json().catch(() => null)
  if (!j?.ok && r && r.status < 500 && j) throw fail(404, "Telegram doesn't have a sticker pack by that name.")
  if (!j?.ok) throw fail(502, "Couldn't reach Telegram. Try again.")
  return j.result
}
async function tgFile(fileId) {
  const { file_path: path } = await tg('getFile', { file_id: fileId })
  const r = await fetch(`${TELEGRAM}/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${path}`, { signal: AbortSignal.timeout(30e3) })
  if (!r.ok || Number(r.headers.get('content-length')) > 2e6) throw new Error(`telegram file ${r.status}`)
  const b = Buffer.from(await r.arrayBuffer())
  if (b.length > 2e6) throw new Error('telegram file too big')
  return b
}

// imports in progress, by id; they're in memory, so a deploy mid-import stops it (what came in so far stays)
// ponytail: one process holds the jobs; a second server instance would need them on disk
const jobs = new Map()
const running = new Map()
export const getJob = (id) => jobs.get(id) || null

function startImport(fid, pack, set) {
  if (running.has(fid)) throw fail(429, 'One Telegram import at a time. Wait for this one to finish.')
  const id = randomBytes(8).toString('hex')
  const job = { id, pack: pack.id, total: Math.min(set.stickers.length, MAX_STICKERS - pack.stickers.length), done: 0, failed: 0, finished: false }
  keep(jobs, 500, id, job)
  running.set(fid, id)
  ;(async () => {
    for (const s of set.stickers.slice(0, job.total)) {
      try {
        const webp = await toWebp(await tgFile(s.file_id), s.is_animated ? 'tgs' : s.is_video ? 'webm' : undefined)
        const h = await keepFile(webp)
        // the pack as it is now, since its owner may change it while the import runs
        const now = await getPack(pack.id)
        if (!now) break
        if (now.stickers.length < MAX_STICKERS && !now.stickers.some((x) => x.h === h)) await putPack({ ...now, stickers: [...now.stickers, { h, e: String(s.emoji || '').slice(0, 16) }] })
        job.done++
      } catch (e) {
        console.error('sticker import', set.name, e?.message)
        job.failed++
      }
    }
  })().finally(() => ((job.finished = true), running.delete(fid)))
  return job
}

async function own(fid, id) {
  const p = await getPack(id)
  if (!p) throw fail(404, "That sticker pack doesn't exist anymore.")
  // not a 403, which the app takes for a key the node doesn't list (and replaces it)
  if (p.fid !== fid) throw fail(400, "Only the pack's creator can change it.")
  return p
}
const setSaved = (fid, list) => writeAtomic(savedFile(fid), JSON.stringify(list.slice(0, MAX_PACKS)))

/** A deleted account's packs and list go (server/account.mjs). Their sticker files stay, as casts still show them. */
export async function dropStickers(fid) {
  for (const id of await savedOf(fid)) if ((await getPack(id))?.fid === fid) await rm(packFile(id), { force: true }), packs.set(id, Promise.resolve(null))
  await rm(savedFile(fid), { force: true })
}

// `busy()`: the account's own limit, counted only once the request is signed for it
export async function postStickers(req, fid, node, busy = () => false) {
  const body = await readText(req, 3e6)
  await keySigned(req, 'quilcast-stickers', fid, body, node, () => fail(401, 'Sign in again to change your stickers.'))
  if (busy()) throw fail(429, 'Too many changes, try again in a few minutes.')
  const b = parseJson(body) || {}
  const saved = await savedOf(fid)
  const room = () => {
    if (saved.length >= MAX_PACKS) throw fail(400, 'You can keep 100 sticker packs at most. Remove one first.')
  }
  const create = async (name) => {
    room()
    const p = { id: randomBytes(6).toString('base64url'), fid, title: title(name) || 'Stickers', stickers: [] }
    await putPack(p)
    await setSaved(fid, [p.id, ...saved])
    return p
  }
  switch (b.op) {
    case 'create':
      return { pack: await create(b.title) }
    case 'edit': {
      // a rename, or a new order of the stickers it has (one left out is removed)
      const p = await own(fid, b.pack)
      const have = new Map(p.stickers.map((s) => [s.h, s]))
      const stickers = Array.isArray(b.stickers) ? [...new Set(b.stickers)].map((h) => have.get(h)).filter(Boolean) : p.stickers
      const next = { ...p, title: b.title === undefined ? p.title : title(b.title) || p.title, stickers }
      await putPack(next)
      return { pack: next }
    }
    case 'delete': {
      await own(fid, b.pack)
      await rm(packFile(b.pack), { force: true })
      packs.set(b.pack, Promise.resolve(null))
      await setSaved(fid, saved.filter((x) => x !== b.pack))
      return { ok: true }
    }
    case 'add': {
      const p = await own(fid, b.pack)
      if (p.stickers.length >= MAX_STICKERS) throw fail(400, 'A pack holds 120 stickers at most.')
      const buf = Buffer.from(String(b.image || ''), 'base64')
      if (!buf.length || buf.length > 2e6) throw fail(400, 'A sticker can be 2 MB at most.')
      const h = await keepFile(await toWebp(buf))
      const now = await getPack(p.id)
      const next = now.stickers.some((s) => s.h === h) ? now : { ...now, stickers: [...now.stickers, { h, e: String(b.emoji || '').slice(0, 16) }] }
      await putPack(next)
      return { pack: next }
    }
    case 'import': {
      const name = tgName(b.url)
      if (!name) throw fail(400, 'Paste a Telegram sticker pack link, like t.me/addstickers/name.')
      const set = await tg('getStickerSet', { name })
      const p = b.pack ? await own(fid, b.pack) : await create(set.title || name)
      if (p.stickers.length >= MAX_STICKERS) throw fail(400, 'A pack holds 120 stickers at most.')
      return { pack: p, job: startImport(fid, p, set) }
    }
    case 'save': {
      if (!(await getPack(b.pack))) throw fail(404, "That sticker pack doesn't exist anymore.")
      if (!saved.includes(b.pack)) room(), await setSaved(fid, [b.pack, ...saved])
      return { ok: true }
    }
    case 'unsave':
      await setSaved(fid, saved.filter((x) => x !== b.pack))
      return { ok: true }
    default:
      throw fail(400, 'bad op')
  }
}
