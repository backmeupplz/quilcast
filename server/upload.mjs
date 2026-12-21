// Uploads, in small steps so no request outlives the proxy's 60 s limit:
//   POST /api/upload            start: checks who's uploading, returns { id }
//   PUT  /api/upload/<id>?offset=n   append one chunk (≤ 8 MB)
//   POST /api/upload/<id>/done  hand the file to Farcaster's CDN (or our volume) in the background
//   GET  /api/upload/<id>       { state: 'receiving' | 'processing' | 'ready' | 'failed', url?, error? }
//   DELETE /api/upload/<id>     the browser gave up: the upload stops holding one of its account's places
// Who's uploading is proven by one of the account's Farcaster keys (the browser's signer, as the node lists it). Farcaster's
// CDN takes uploads the way Quorum does it, with a farcaster.xyz token from a login the custody signs; a browser that holds
// the recovery phrase sends one along. The CDN only serves accounts that have a Warpcast signer, so other files (and every
// upload without a login) are kept in our bucket (s3.mjs; on the volume without one) and served from /m/<name>.
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, statfs, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { keySigned } from './looks.mjs'
import { fail, fetchJson, gate, imageInfo, readJson, writeAtomic } from './net.mjs'
import * as s3 from './s3.mjs'

export const FC = process.env.FC_URL || 'https://client.farcaster.xyz'
// farcaster.xyz's API answers its own site only
export const FC_HEADERS = { origin: 'https://farcaster.xyz', referer: 'https://farcaster.xyz/', accept: 'application/json' }
/** One call to farcaster.xyz's API, `token` its Authorization; resolves { status, body } with its own answer. */
export async function fcCall(method, path, token, body, ms = 15000) {
  const headers = { ...FC_HEADERS, ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json', 'idempotency-key': randomUUID() }) }
  const r = await fetch(FC + path, { method, headers, body, signal: AbortSignal.timeout(ms) })
  return { status: r.status, body: await r.json().catch(() => ({})) }
}
/** The browser's call `op` (a key of `ops`: [method, path, query params it may pass]) relayed to farcaster.xyz with its
 *  token (dm.mjs, spaces.mjs); each param is cut to `cap`, and `missing()` is thrown when there's no token. */
export async function relay(ops, req, op, url, { cap, missing }) {
  if (!Object.hasOwn(ops, op)) throw fail(404, 'not found')
  const [method, path, params = []] = ops[op]
  if (req.method !== method) throw fail(405, `${method} only`)
  const qs = new URLSearchParams(params.flatMap((k) => (url.searchParams.has(k) ? [[k, url.searchParams.get(k).slice(0, cap)]] : [])))
  const token = String(req.headers.authorization || '').match(/^Bearer (\S{10,500})$/)?.[1]
  if (!token && missing) throw missing()
  return fcCall(method, path + (qs.size ? `?${qs}` : ''), token, method === 'GET' ? undefined : JSON.stringify(await readJson(req)))
}
export const MEDIA = process.env.MEDIA_DIR || '/data/media'
const TMP = join(MEDIA, '..', 'incoming')
export const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }
const LIMIT = { image: 10e6, video: 100e6 }
const CHUNK = 8 * 1024 * 1024
// the volume shares the host disk with every other service, so what's on it is capped hard: uploads while they arrive
// (MAX_INCOMING), and without a bucket every file. FREE_FLOOR is the host disk's free space no upload may take: with a
// bucket the disk only holds uploads on their way, so far less. Tests (server.test.mjs) set 0 so they don't depend on
// the runner's free disk. The bucket costs money, so what we keep counts against a daily allowance and a total cap too
// (MEDIA_CAP, in bytes): 400 GB keeps Cloudflare R2's storage under about $7 a month, 20 GB on the shared disk. A cost
// guard that a typo turned off (NaN) would let anything in, so the server won't start with one.
const MAX_ACTIVE = 40, MAX_ACTIVE_PER_FID = 3, MAX_INCOMING = 2e9
const DAILY_LOCAL_PER_FID = 300e6, MEDIA_CAP = Number(process.env.MEDIA_CAP || (s3.bucket ? 400e9 : 20e9)), FREE_FLOOR = Number(process.env.FREE_FLOOR || (s3.bucket ? 5e9 : 40e9))
if (!(MEDIA_CAP >= 0 && FREE_FLOOR >= 0)) throw new Error('MEDIA_CAP and FREE_FLOOR are numbers of bytes')
const known = (type) => typeof type === 'string' && Object.hasOwn(EXT, type)
/** The type a media name is served as (fonts get here only from Quorum themes, themes.mjs), or undefined. */
export const typeOf = (name) => {
  const ext = name.split('.').pop()
  return Object.keys(EXT).find((t) => EXT[t] === ext) || { ttf: 'font/ttf', otf: 'font/otf' }[ext]
}
/** Refuses `size` more bytes on the host disk when they'd leave less than FREE_FLOOR free. */
const diskRoom = async (size) => {
  const disk = await statfs(join(MEDIA, '..')).catch(() => null)
  if (!disk || disk.bavail * disk.bsize - size < FREE_FLOOR) throw fail(507, 'Upload storage is full right now.')
}
/** A media file's size: from the bucket, or the volume (every file without a bucket; one not copied into it yet);
 *  null when it's in neither. A bucket that fails throws, so an outage never looks like a missing file. */
export async function mediaSize(name) {
  return (s3.bucket && (await s3.head(name))) || (await stat(join(MEDIA, name)).catch(() => null))?.size || null
}
/** A media file's bytes, from wherever mediaSize finds it, or null. */
export async function mediaBody(name) {
  return (s3.bucket && (await s3.read(name))) || readFile(join(MEDIA, name)).catch(() => null)
}

// the first bytes must match the declared type, so nothing else can be stored under a media name (an image's are
// imageInfo's, read from its header)
const MAGIC = {
  'video/mp4': (b) => b.toString('latin1', 4, 8) === 'ftyp',
  'video/quicktime': (b) => ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(b.toString('latin1', 4, 8)),
  'video/webm': (b) => b.length > 4 && b.readUInt32BE(0) === 0x1a45dfa3,
}
export function looksLike(type, b) {
  if (!known(type)) return false
  if (!type.startsWith('image/')) return MAGIC[type](b)
  // images also get a pixel budget, so nobody can host a decompression bomb for viewers' browsers
  const info = imageInfo(b)
  return !!info && info.type === type && info.w > 0 && info.h > 0 && info.w * info.h <= 100e6
}

const canon = (o) => (o === null || typeof o !== 'object' ? JSON.stringify(o) : Array.isArray(o) ? `[${o.map(canon).join(',')}]` : `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`)

/** Address that signed `msg` with EIP-191 (personal_sign), lowercase; throws on a malformed signature. */
export function personalSigner(msg, sig) {
  const digest = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`), msg]))
  const pub = secp256k1.Signature.fromBytes(sig.subarray(0, 64), 'compact').addRecoveryBit(sig[64] < 27 ? sig[64] : sig[64] - 27).recoverPublicKey(digest).toBytes(false)
  return '0x' + Buffer.from(keccak_256(pub.subarray(1)).subarray(12)).toString('hex')
}
/** Address that signed the farcaster.xyz bearer (EIP-191 over the canonical auth request). */
const signerOf = (authRequest, bearer) => personalSigner(Buffer.from(canon(authRequest)), Buffer.from(bearer.replace(/^eip191:/, ''), 'base64'))

async function fcJson(path, token, init = {}) {
  const r = await fetch(FC + path, { ...init, headers: { ...FC_HEADERS, 'content-type': 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw fail(r.status, j.errors?.[0]?.reason || j.errors?.[0]?.message || `farcaster.xyz ${r.status}`)
  return j.result
}

async function toCdn(job, body, token) {
  const { kind, type } = job
  if (kind === 'image') {
    const { url } = await fcJson('/v1/generate-image-upload-url', token, { method: 'POST', body: '{}' })
    const form = new FormData()
    form.append('file', new Blob([body], { type }), `image.${EXT[type]}`)
    const r = await (await fetch(url, { method: 'POST', body: form })).json()
    const original = r.result?.variants?.find((v) => v.endsWith('/original'))
    if (!original) throw fail(502, 'image upload failed')
    return original
  }
  const prep = await fcJson('/v1/prepare-video-upload', token, { method: 'POST', body: JSON.stringify({ videoSizeBytes: body.length, supportsDynamicUpload: true }) })
  // tus: create the upload, then send the bytes in one PATCH
  const meta = Object.entries({ filetype: type, name: 'cast-video', ...prep.metadata }).map(([k, v]) => `${k} ${Buffer.from(String(v)).toString('base64')}`).join(',')
  const created = await fetch(prep.uploadUrl, { method: 'POST', headers: { ...prep.headers, 'Tus-Resumable': '1.0.0', 'Upload-Length': String(body.length), 'Upload-Metadata': meta } })
  const location = created.headers.get('location')
  if (!location) throw fail(502, `video upload failed (${created.status} ${(await created.text().catch(() => '')).slice(0, 120)})`)
  const patched = await fetch(new URL(location, prep.uploadUrl), { method: 'PATCH', headers: { ...prep.headers, 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' }, body })
  if (!patched.ok) throw fail(502, `video upload failed (${patched.status} ${(await patched.text().catch(() => '')).slice(0, 120)})`)
  job.state = 'processing'
  for (let i = 0; i < 150; i++) {
    const { video } = await fcJson(`/v1/uploaded-video?videoId=${encodeURIComponent(prep.videoId)}`, token)
    if (video.state === 'ready' && video.embed?.sourceUrl) return video.embed.sourceUrl
    if (video.state === 'failed') throw fail(502, 'video processing failed')
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw fail(504, 'video processing timed out')
}

// ponytail: jobs live in memory, so a deploy mid-upload loses them; the browser just shows the error
const jobs = new Map()
const quota = new Map() // fid -> { day, bytes } stored on our volume today
const spent = new Map() // login requests already used, so a captured one can't be replayed
// with a bucket, nothing is kept until it has been listed: until then what it holds is unknown, so over any cap
let mediaBytes = s3.bucket ? Infinity : 0
/** Whether keeping `size` more bytes would pass MEDIA_CAP; while the bucket is still being listed, try again soon. */
const overCap = (size) => {
  if (mediaBytes === Infinity) throw fail(503, 'Uploads are busy right now, try again in a minute.')
  return mediaBytes + size > MEDIA_CAP
}
/** Keeps `body` as `name` outside an upload (Quorum skins' files, themes.mjs), under the same total cap (and without a
 *  bucket, the free-disk floor); `room(size)` may refuse (or count) a new file first. One already kept costs nothing. */
export async function keepMedia(name, body, room = () => {}) {
  if ((await mediaSize(name)) !== null) return
  if (!s3.bucket) await diskRoom(body.length)
  if (overCap(body.length)) throw fail(429, 'Upload limit reached for today.')
  room(body.length)
  if (s3.bucket) await s3.put(name, body, typeOf(name)), (mediaBytes += body.length)
  else if (await mkdir(MEDIA, { recursive: true }).then(() => writeFile(join(MEDIA, name), body, { flag: 'wx' })).then(() => true, (e) => (e.code === 'EEXIST' ? false : Promise.reject(e)))) mediaBytes += body.length
}
// who put each file on the volume: <media>/owners/<fid> lists an account's uploads, one name a line (since 0.36.0), so
// deleting an account (account.mjs) takes the files only it put here. owners/themes holds Quorum skins' pictures, and
// owners/legacy every file that was here before 0.40.0, written once at start: nobody can tell whose those are, so they
// always stay (deleting an account says so). The same file uploaded again just gets another owner.
const owners = join(MEDIA, 'owners')
// owner lists change one at a time, the first change after the legacy list is written
let queue = Promise.resolve()
const inTurn = (f) => (queue = queue.then(f, f))
const NAME = /^[0-9a-f]{24}\.[a-z0-9]{3,4}$/
const legacyFile = join(owners, 'legacy')
let legacyOk = false
/** The legacy list, written once (in turn). Until it has been, no file may be taken as anyone's alone: a 0.36–0.39
 *  record can name the last uploader of someone else's file. A failure is logged and tried again by the next owner
 *  change; whether it's there now is the answer. */
async function legacyReady() {
  if (legacyOk) return true
  try {
    await mkdir(owners, { recursive: true })
    if (!(await stat(legacyFile).catch(() => null))) {
      // every file, recorded or not: before 0.40.0 an upload replaced a file that was already here and became its only
      // owner, so a record from then says nothing for sure. A volume that can't be listed is an error, not "empty";
      // one that isn't there yet has no files.
      const names = (await readdir(MEDIA).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)))).filter((n) => NAME.test(n))
      await writeAtomic(legacyFile, names.map((n) => n + '\n').join(''))
    }
    return (legacyOk = true)
  } catch (e) {
    console.error('owners: legacy list', e)
    return false
  }
}
export const loadOwners = () => inTurn(legacyReady)
// with a bucket, the files still only on the volume (all of them, the first time) are copied into it at start, each in
// turn with uploads and account deletions, so one a deletion just took isn't brought back. The volume's copies stay
// (reads try the bucket first) until they're removed by hand. A bucket that can't be listed is asked again, less and
// less often (what it holds is also what the total cap counts); a file that can't be copied is tried at the next start.
if (s3.bucket)
  (async () => {
    let there
    for (let wait = Number(process.env.S3_RETRY_MS || 5e3); !there; wait = Math.min(wait * 2, 600e3))
      there = await s3.list().catch(async (e) => (console.error('media: listing the bucket', e.message), await new Promise((ok) => setTimeout(ok, wait)), null))
    mediaBytes = [...there.values()].reduce((a, n) => a + n, 0)
    let copied = 0
    let failed = 0
    for (const name of await readdir(MEDIA).catch(() => [])) {
      if (!NAME.test(name) || there.has(name)) continue
      await inTurn(async () => {
        const body = await readFile(join(MEDIA, name)).catch(() => null)
        if (!body) return
        await s3.put(name, body, typeOf(name) || 'application/octet-stream')
        mediaBytes += body.length
        copied++
      }).catch((e) => (failed++, console.error('media: copying', name, e.message)))
    }
    console.log(`media: ${copied} files copied from the volume to the bucket${failed ? `, ${failed} failed (tried again at the next start)` : ''}`)
  })()
else
  readdir(MEDIA).then(async (names) => {
    for (const n of names) mediaBytes += (await stat(join(MEDIA, n)).catch(() => ({ size: 0 }))).size
  }, () => {})
export const own = (who, name) => inTurn(async () => (await legacyReady(), appendFile(join(owners, String(who)), name + '\n')))
// files already recorded as the themes' this run
const themed = new Set()
/** A shared theme or design (or a Quorum skin's picture) links these files: they belong to the themes too, so deleting
 *  the account that uploaded one doesn't break it for everyone who wears it. Only files we keep count. */
export async function ownThemes(text) {
  for (const [, name] of String(text).matchAll(/\/m\/([0-9a-f]{24}\.[a-z0-9]{3,4})(?![\w.])/g))
    if (!themed.has(name) && (await mediaSize(name)) !== null) themed.add(name), await own('themes', name)
}
/** Every recorded file and who put it here: name → Set of FIDs (or 'themes', 'legacy'). */
export async function ownerMap() {
  // a write that failed (a full disk) doesn't hold up the rest
  await queue.catch(() => {})
  return readOwners()
}
async function readOwners() {
  const map = new Map()
  for (const f of await readdir(owners).catch(() => [])) {
    const m = f.match(/^([1-9]\d*|themes|legacy)$/)
    if (!m) continue
    const who = /^\d/.test(m[1]) ? Number(m[1]) : m[1]
    // a list removed since readdir (its account just deleted) holds nothing
    const text = await readFile(join(owners, f), 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)))
    for (const name of text.split('\n')) name && (map.get(name) || map.set(name, new Set()).get(name)).add(who)
  }
  return map
}
/** An account being deleted: `gone` (files only it put here) leave the volume, unless someone uploaded one meanwhile
 *  (`skipped`), and `seen` (all ownerMap listed for it) leave its list; an upload of its own that finished meanwhile
 *  stays on it. Without the legacy list nothing goes: every one of `gone` is `skipped`, its list stays for a later
 *  try, and `unready` says so. */
export function dropMedia(fid, gone, seen) {
  return inTurn(async () => {
    if (!(await legacyReady())) return { media: 0, skipped: gone.length, unready: true }
    const now = await readOwners()
    let n = 0
    let skipped = 0
    for (const name of gone) {
      const who = now.get(name)
      if (!NAME.test(name) || who?.size !== 1 || !who.has(fid)) {
        skipped++
        continue
      }
      // from both: a copy left on the volume would still be served
      const size = await mediaSize(name)
      if (size === null) continue
      if (s3.bucket) await s3.del(name)
      await rm(join(MEDIA, name), { force: true })
      mediaBytes = Math.max(0, mediaBytes - size)
      n++
    }
    const file = join(owners, String(fid))
    const rest = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter((l) => l && !seen.has(l))
    rest.length ? await writeFile(file, rest.map((l) => l + '\n').join('')) : await rm(file, { force: true })
    return { media: n, skipped }
  })
}

const today = () => Math.floor(Date.now() / 86400e3)
const used = (fid) => (quota.get(fid)?.day === today() ? quota.get(fid).bytes : 0)
const active = (j) => j.state === 'receiving' || j.state === 'sending' || j.state === 'processing'
// an upload no chunk has reached for this long may have been given up (the browser retries a failed chunk within a minute
// or so), so it gives up its place when a new upload needs it. Only then: a phone that put the tab in the background, or a
// laptop that slept, picks its upload up where it stopped as long as nothing else wanted the place.
const IDLE = Number(process.env.UPLOAD_IDLE_MS || 120e3)
/** Give up on a receiving upload: its bytes go and it no longer counts as active. It stays listed, failed, like finished
 *  ones; the sweep removes the file again then, in case a chunk still being written put some back. */
const drop = (j, error) => {
  j.state = 'failed'
  j.error = error
  j.endedAt = Date.now()
  rm(j.file, { force: true }).catch(() => {})
}
const idle = (j, now) => j.state === 'receiving' && !j.busy && now - j.at > IDLE
setInterval(() => {
  const now = Date.now()
  // finished jobs go after 10 minutes, abandoned ones after an hour
  for (const [id, j] of jobs) if ((!active(j) && now - j.endedAt > 600e3) || now - j.at > 3600e3) jobs.delete(id), rm(j.file, { force: true }).catch(() => {})
  for (const [fid, q] of quota) q.day !== today() && quota.delete(fid)
  // a timestamp is accepted for 10 minutes either side of now, so a used one is remembered for longer than those 20
  for (const [once, at] of spent) now - at > 1800e3 && spent.delete(once)
}, 60e3).unref()

// at most two files are read into memory and sent on at a time (the rest wait their turn)
const sends = gate(2, MAX_ACTIVE)

/** Who signed the farcaster.xyz login request on `req` (it must be `fid`'s custody address). Each signature works once. */
async function signedBy(req, fid, node) {
  let authRequest
  try {
    authRequest = JSON.parse(req.headers['x-auth-request'])
  } catch {
    throw fail(400, 'missing auth')
  }
  const bearer = (req.headers.authorization || '').replace(/^Bearer /, '')
  const { timestamp, expiresAt } = authRequest?.params || {}
  if (authRequest?.method !== 'generateToken' || Math.abs(Date.now() - timestamp) > 600e3 || expiresAt - timestamp > 3600e3) throw fail(401, 'stale auth')
  let signer
  try {
    signer = signerOf(authRequest, bearer)
  } catch {
    throw fail(401, 'bad signature')
  }
  const user = await fetchJson(`${node}/v2/farcaster/user?fid=${fid}`, 8000)
  if (!user?.user?.custody_address || user.user.custody_address.toLowerCase() !== signer) throw fail(401, 'signature does not match this account')
  // keyed on what was signed, not the signature bytes, which can be re-encoded (high s) into a new valid one
  const once = `${signer}:${timestamp}`
  if (spent.has(once)) throw fail(401, 'this signature was already used')
  spent.set(once, Date.now())
  return { signer, bearer, authRequest }
}

/** farcaster.xyz session token for a signed login request, or undefined. */
async function fcToken({ bearer, authRequest }) {
  try {
    return (await fcCall('PUT', '/v2/onboarding-state', bearer, JSON.stringify({ authRequest }), 20000)).body.result?.token?.secret
  } catch {}
}

/** POST /api/upload: verify who is uploading and decide where the file will go. */
export async function start(req, { node }) {
  const type = req.headers['content-type']
  if (!known(type)) throw fail(415, 'Use a JPEG, PNG, GIF, WebP, MP4, WebM or MOV file.')
  const kind = type.startsWith('image/') ? 'image' : 'video'
  const size = Number(req.headers['x-size'])
  if (!Number.isSafeInteger(size) || size <= 0) throw fail(400, 'missing size')
  if (size > LIMIT[kind]) throw fail(413, `Files are limited to ${LIMIT[kind] / 1e6} MB.`)
  const fid = Number(req.headers['x-fid'])
  if (!Number.isSafeInteger(fid) || fid <= 0) throw fail(400, 'missing fid')
  // a custody login says who it is and opens the CDN; without one, a signature from the account's key, once
  const auth = req.headers['x-auth-request'] ? await signedBy(req, fid, node) : null
  if (!auth) {
    const { key, ts } = await keySigned(req, 'quilcast-upload', fid, '', node)
    if (spent.has(`${key}:${ts}`)) throw fail(401, 'this signature was already used')
    spent.set(`${key}:${ts}`, Date.now())
  }
  const full = () => {
    const all = [...jobs.values()].filter(active)
    return {
      mine: all.filter((j) => j.fid === fid).length >= MAX_ACTIVE_PER_FID,
      all: all.length >= MAX_ACTIVE || all.reduce((n, j) => n + (j.state === 'receiving' ? j.size : 0), 0) + size > MAX_INCOMING,
    }
  }
  // idle uploads make way, longest idle first and only as many as it takes: the account's own while it's at its limit,
  // then anyone's while the server is (never others' for a start that's refused anyway)
  const now = Date.now()
  const idled = [...jobs.values()].filter((j) => idle(j, now)).sort((a, b) => a.at - b.at)
  let over = full()
  for (const j of idled) if (over.mine && j.fid === fid) drop(j, 'Upload timed out'), (over = full())
  if (over.mine) throw fail(429, 'Finish your other uploads first.')
  for (const j of idled) if (over.all && j.state === 'receiving') drop(j, 'Upload timed out'), (over = full())
  if (over.all) throw fail(503, 'Uploads are busy right now, try again in a minute.')
  // every upload waits on the disk until it's all here (its name is its whole content's hash; the CDN takes it in one go)
  await diskRoom(size)
  // a farcaster.xyz token means the CDN will take it; no token (no Warpcast signer) means our volume.
  // The token is only a probe: the upload itself uses a fresh one from /done, so none is held while bytes arrive.
  let cdn = false
  const token = auth && (await fcToken(auth))
  if (token) cdn = await fcJson('/v1/generate-image-upload-url', token, { method: 'POST', body: '{}' }).then(() => true, (e) => e.message !== 'missing_warpcast_signer')
  // files we keep ourselves count against a daily allowance and a total cap
  if (!cdn && (used(fid) + size > DAILY_LOCAL_PER_FID || overCap(size))) throw fail(429, 'Upload limit reached for today.')
  const id = randomUUID()
  await mkdir(TMP, { recursive: true })
  jobs.set(id, { id, fid, signer: auth?.signer, kind, type, size, cdn, file: join(TMP, id), received: 0, state: 'receiving', at: Date.now() })
  return { id, chunk: CHUNK }
}

/** PUT /api/upload/<id>?offset=n: append one chunk; offsets must line up so retries are safe. */
export async function chunk(req, id, offset) {
  const job = jobs.get(id)
  if (!job || job.state !== 'receiving') throw fail(404, 'unknown upload')
  job.at = Date.now()
  if (offset !== job.received) return { received: job.received }
  // one chunk at a time per upload: two writers appending at once would interleave bytes
  if (job.busy) throw fail(409, 'chunk already in progress')
  job.busy = true
  try {
    return await append(req, job)
  } finally {
    job.busy = false
    job.at = Date.now() // slow uploads stay alive while chunks keep arriving
  }
}

async function append(req, job) {
  const out = createWriteStream(job.file, { flags: 'a' })
  let n = 0
  try {
    for await (const c of req) {
      if ((n += c.length) > CHUNK || job.received + n > job.size) throw fail(413, 'chunk too large')
      if (!out.write(c)) await new Promise((r) => out.once('drain', r))
    }
    await new Promise((r, e) => out.end((err) => (err ? e(err) : r())))
  } catch (e) {
    // a chunk cut off halfway must not leave its bytes behind, or the retry would land after them
    await new Promise((r) => out.destroy() && out.once('close', r))
    await truncate(job.file, job.received).catch(() => {})
    throw e
  }
  job.received = (await stat(job.file)).size
  return { received: job.received }
}

/** POST /api/upload/<id>/done: process in the background; poll with GET. CDN uploads sign in again here,
 *  so the farcaster.xyz token only lives for the minutes the upload needs. */
export async function done(req, id, { site, node }) {
  const job = jobs.get(id)
  if (!job || job.state !== 'receiving') throw fail(404, 'unknown upload')
  if (job.received !== job.size) throw fail(400, 'upload incomplete')
  // signing in below takes a while; it mustn't look idle meanwhile
  job.at = Date.now()
  // ponytail: tabs loaded before 0.5.0 don't sign /done, so their files stay on our volume; drop this after a while
  if (job.cdn && !req.headers['x-auth-request']) job.cdn = false
  let token
  if (job.cdn) {
    const auth = await signedBy(req, job.fid, node)
    if (auth.signer !== job.signer) throw fail(401, 'signature does not match this upload')
    token = await fcToken(auth)
    if (!token) throw fail(502, "farcaster.xyz didn't accept the upload, try again")
  }
  // a second /done may have started while we were signing in
  if (jobs.get(id) !== job || job.state !== 'receiving') throw fail(409, 'upload already finishing')
  job.state = 'sending'
  sends(async () => {
    const body = await readFile(job.file)
    if (!looksLike(job.type, body)) throw fail(415, "That file doesn't look like the image or video it claims to be.")
    if (job.cdn) job.url = await toCdn(job, body, token)
    else {
      if (used(job.fid) + body.length > DAILY_LOCAL_PER_FID || overCap(body.length)) throw fail(429, 'Upload limit reached for today.')
      const name = `${createHash('sha256').update(body).digest('hex').slice(0, 24)}.${EXT[job.type]}`
      if (!s3.bucket) await mkdir(MEDIA, { recursive: true })
      // the same file is already here (someone posted it before): it isn't replaced, only gets one more owner; in turn
      // with deleting accounts, so one can't take it between the two
      const had = await inTurn(async () => {
        // the legacy list is taken before this file lands, or it would count as one from before 0.40.0 (or as someone's alone)
        // ponytail: the bucket's put happens in this turn too, so a big video holds up others' owner changes for the
        // seconds it takes; put before the turn (and again in it if a deletion took it meanwhile) if that ever shows
        await legacyReady()
        const had = (await mediaSize(name)) !== null
        if (!had) await (s3.bucket ? s3.put(name, body, job.type) : rename(job.file, join(MEDIA, name)))
        await appendFile(join(owners, String(job.fid)), name + '\n')
        return had
      })
      quota.set(job.fid, { day: today(), bytes: used(job.fid) + body.length })
      if (!had) mediaBytes += body.length
      job.url = `${site}/m/${name}`
    }
    job.state = 'ready'
  })
    .catch((e) => {
      if (!e.status) console.error('upload', id, e)
      job.state = 'failed'
      job.error = e.status ? e.message : 'Upload failed'
    })
    .finally(() => {
      token = undefined
      job.endedAt = Date.now()
      return rm(job.file, { force: true }).catch(() => {})
    })
  return status(id)
}

/** DELETE /api/upload/<id>: the browser gave up on it, so its place frees at once. Like the chunks, the id is the key.
 *  An upload already finishing goes on. */
export function cancel(id) {
  const j = jobs.get(id)
  if (!j) throw fail(404, 'unknown upload')
  if (j.state === 'receiving') drop(j, 'Upload cancelled')
  return status(id)
}

export function status(id) {
  const j = jobs.get(id)
  if (!j) throw fail(404, 'unknown upload')
  return { state: j.state, received: j.received, size: j.size, url: j.url, error: j.error }
}
