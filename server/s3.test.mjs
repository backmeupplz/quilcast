// Uploads kept in a bucket (server/s3.mjs, #1698): the signature AWS documents, the volume's files copied into the bucket
// at start, /m/ served from it as from the volume, new uploads landing only there, and deleting an account taking a
// file from both. The real server against a fake bucket and node.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { sign } from './s3.mjs'
import { pngStub, signed, until, uploaded } from './testkit.mjs'

test('requests are signed as AWS documents it (Signature Version 4 examples)', () => {
  const key = { region: 'us-east-1', id: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
  const now = new Date('2013-05-24T00:00:00Z')
  const empty = { 'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }
  assert.match(sign('GET', 'https://examplebucket.s3.amazonaws.com/test.txt', { Range: 'bytes=0-9', ...empty }, key, now).authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/)
  assert.match(sign('GET', 'https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J', empty, key, now).authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/)
})

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))
const KEY = { region: 'auto', id: 'test-id', secret: 'test-secret' }
// the bucket: name → { body, type }; every call it got; whether it's failing (or its next listings are), and whether it
// sends whole files whatever range is asked. Three files were there before (more than a page of the listing).
const filler = (i) => [`${String(i).repeat(24)}.jpg`, { body: Buffer.alloc(100 * i, i), type: 'image/jpeg' }]
const objects = new Map([1, 2, 3].map(filler))
const calls = []
let down = false
let listFails = 1
let wholeOnly = false
const s3 = createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x')
  const parts = []
  for await (const c of q) parts.push(c)
  calls.push(`${q.method} ${u.pathname}${u.search}`)
  // signed with the key, over the headers as they were sent
  const auth = q.headers.authorization?.match(/SignedHeaders=([^,]+), Signature=(\w+)$/)
  const again = auth && sign(q.method, `http://${q.headers.host}${q.url}`, Object.fromEntries(auth[1].split(';').filter((h) => h !== 'host' && h !== 'x-amz-date').map((h) => [h, q.headers[h]])), KEY, new Date(q.headers['x-amz-date'].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')))
  if (!auth || !again.authorization.endsWith(auth[2])) return (r.statusCode = 403), r.end('<Error><Code>SignatureDoesNotMatch</Code></Error>')
  if (down) return (r.statusCode = 500), r.end('<Error><Code>InternalError</Code></Error>')
  const [, bucket, name] = u.pathname.split('/')
  if (bucket !== 'media') return (r.statusCode = 404), r.end()
  if (!name && q.method === 'GET') {
    if (listFails > 0) return listFails--, (r.statusCode = 503), r.end('<Error><Code>SlowDown</Code></Error>')
    // two a page, so the listing has to follow its continuation tokens
    const names = [...objects.keys()].sort()
    const from = Number(u.searchParams.get('continuation-token') || 0)
    const page = names.slice(from, from + 2)
    const more = from + 2 < names.length
    return r.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${page.map((n) => `<Contents><Key>${n}</Key><Size>${objects.get(n).body.length}</Size></Contents>`).join('')}${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}</ListBucketResult>`)
  }
  if (q.method === 'PUT') return objects.set(name, { body: Buffer.concat(parts), type: q.headers['content-type'] }), r.end()
  if (q.method === 'DELETE') return objects.delete(name), (r.statusCode = 204), r.end()
  const o = objects.get(name)
  if (!o) return (r.statusCode = 404), r.end()
  // as S3 reads a range: one it can't parse (or first past last) is ignored, one starting past the end is a 416
  const m = !wholeOnly && q.headers.range?.match(/^bytes=(\d*)-(\d*)$/)
  const len = o.body.length
  let span = null
  if (m && (m[1] || m[2]) && !(m[1] && m[2] && Number(m[1]) > Number(m[2]))) {
    span = m[1] ? [Number(m[1]), m[2] ? Math.min(Number(m[2]), len - 1) : len - 1] : [Math.max(0, len - Number(m[2])), len - 1]
    if (span[0] >= len) return r.writeHead(416, { 'content-range': `bytes */${len}` }).end()
  }
  const body = span ? o.body.subarray(span[0], span[1] + 1) : o.body
  r.writeHead(span ? 206 : 200, { 'content-length': body.length, ...(span && { 'content-range': `bytes ${span[0]}-${span[1]}/${len}` }) })
  r.end(q.method === 'HEAD' ? undefined : body)
})
const signer = ed25519.utils.randomSecretKey()
const node = createServer((q, r) => {
  const u = new URL(q.url, 'http://x')
  r.setHeader('content-type', 'application/json')
  if (u.pathname === '/v1/signersByFid') return r.end(JSON.stringify({ signers: u.searchParams.get('fid') === '7' ? [{ key: '0x' + Buffer.from(ed25519.getPublicKey(signer)).toString('hex'), expiresAt: 4e9 }] : [] }))
  if (u.pathname === '/v1/castsByFid' || u.pathname === '/v1/userDataByFid') return r.end('{"messages":[]}')
  r.statusCode = 404
  r.end('{}')
})
const [s3Port, nodePort] = [await listen(s3), await listen(node)]
// (in a folder of its own: uploads arrive next to it)
const media = join(await mkdtemp(join(tmpdir(), 'qc-s3-')), 'media')
// on the volume before the bucket: a picture from before uploads were recorded, one fid 7 alone uploaded, and one of our
// own files that isn't media
const nameOf = (b, ext = 'png') => `${createHash('sha256').update(b).digest('hex').slice(0, 24)}.${ext}`
const OLD = pngStub(1, 7)
const SEVENS = pngStub(1, 77)
await mkdir(join(media, 'owners'), { recursive: true })
await writeFile(join(media, nameOf(OLD)), OLD)
await writeFile(join(media, nameOf(SEVENS)), SEVENS)
await writeFile(join(media, 'owners', 'legacy'), nameOf(OLD) + '\n')
await writeFile(join(media, 'owners', '7'), nameOf(SEVENS) + '\n')
await writeFile(join(media, 'notify.json'), '{}')
const port = 40000 + Math.floor(Math.random() * 20000)
const base = `http://127.0.0.1:${port}`
let srv
before(async () => {
  srv = spawn(process.execPath, [new URL('./index.mjs', import.meta.url).pathname], { env: { ...process.env, PORT: String(port), NODE_URL: `http://127.0.0.1:${nodePort}`, SNAPCHAIN_URL: '', MEDIA_DIR: media, FREE_FLOOR: '0', MEDIA_CAP: '1000000', S3_RETRY_MS: '100', SITE_URL: 'https://quilcast.test', S3_ENDPOINT: `http://127.0.0.1:${s3Port}`, S3_BUCKET: 'media', S3_REGION: KEY.region, S3_ACCESS_KEY_ID: KEY.id, S3_SECRET_ACCESS_KEY: KEY.secret }, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  srv.stderr.setEncoding('utf8').on('data', (s) => (stderr = (stderr + s).slice(-8192)))
  await until(() => fetch(base + '/health').then((r) => r.ok, () => false)).catch(() => assert.fail(stderr))
})
after(() => (srv.kill(), s3.close(), node.close()))

test("the volume's media is copied into the bucket at start (once it can be listed, every page), and stays on the volume", async () => {
  await until(() => objects.size === 5)
  assert.equal(listFails, 0)
  // the files it had were listed, so not sent again
  assert.deepEqual(calls.filter((c) => c.startsWith('PUT')).sort(), [nameOf(OLD), nameOf(SEVENS)].map((n) => `PUT /media/${n}`).sort())
  assert.deepEqual(objects.get(nameOf(OLD)), { body: OLD, type: 'image/png' })
  assert.deepEqual(objects.get(nameOf(SEVENS)), { body: SEVENS, type: 'image/png' })
  assert.ok(existsSync(join(media, nameOf(OLD))) && existsSync(join(media, nameOf(SEVENS))))
})

test('/m/ serves from the bucket as from the volume: inert, with ranges; a file not in it yet comes from the volume', async () => {
  const f = `${base}/m/${nameOf(OLD)}`
  calls.length = 0
  const r = await fetch(f)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'image/png')
  assert.match(r.headers.get('content-security-policy'), /sandbox/)
  assert.match(r.headers.get('cache-control'), /immutable/)
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), OLD)
  assert.ok(calls.includes(`GET /media/${nameOf(OLD)}`), calls.join())
  const tail = await fetch(f, { headers: { range: 'bytes=-3' } })
  assert.equal(tail.status, 206)
  assert.equal(tail.headers.get('content-range'), `bytes ${OLD.length - 3}-${OLD.length - 1}/${OLD.length}`)
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), OLD.subarray(-3))
  assert.equal((await fetch(f, { headers: { range: 'bytes=5-2' } })).status, 416)
  const head = await fetch(f, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(OLD.length))
  // the middle of a video, as a player seeks: one call to the bucket for it
  const video = filler(3)[0]
  calls.length = 0
  const mid = await fetch(`${base}/m/${video}`, { headers: { range: 'bytes=100-149' } })
  assert.equal(mid.status, 206)
  assert.equal(mid.headers.get('content-range'), 'bytes 100-149/300')
  assert.equal(mid.headers.get('content-length'), '50')
  assert.deepEqual(Buffer.from(await mid.arrayBuffer()), Buffer.alloc(50, 3))
  assert.deepEqual(calls, [`GET /media/${video}`])
  assert.equal((await fetch(`${base}/m/${video}`, { headers: { range: 'bytes=300-' } })).status, 416)
  // a store that sends the whole file for a range gets a 502, never more bytes than the length says
  wholeOnly = true
  try {
    assert.equal((await fetch(`${base}/m/${video}`, { headers: { range: 'bytes=100-149' } })).status, 502)
    assert.equal((await fetch(`${base}/m/${video}`)).status, 200)
  } finally {
    wholeOnly = false
  }
  assert.equal((await fetch(`${base}/m/${'0'.repeat(24)}.png`)).status, 404)
  assert.equal((await fetch(f.replace('.png', '.html'))).status, 404)
  const later = pngStub(1, 8)
  await writeFile(join(media, nameOf(later)), later)
  assert.deepEqual(Buffer.from(await (await fetch(`${base}/m/${nameOf(later)}`)).arrayBuffer()), later)
})

test("a pasted Quorum skin's picture is kept in the bucket and served from it", async () => {
  const pic = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const r = await fetch(base + '/api/quorum/import', { method: 'POST', body: JSON.stringify({ schemaVersion: 1, base: 'dark', wallpaper: { source: { dataUri: 'data:image/png;base64,' + pic.toString('base64') } } }) })
  assert.equal(r.status, 200)
  const name = (await r.json()).bgImg.split('/m/')[1]
  assert.deepEqual(objects.get(name), { body: pic, type: 'image/png' })
  assert.ok(!existsSync(join(media, name)))
  assert.deepEqual(Buffer.from(await (await fetch(`${base}/m/${name}`)).arrayBuffer()), pic)
})

let mine
test('an upload lands in the bucket only, its bytes gone from the disk', async () => {
  const png = pngStub(2, 9)
  const r = await fetch(base + '/api/upload', { method: 'POST', headers: { 'content-type': 'image/png', 'x-size': String(png.length), 'x-fid': '7', ...signed(signer, 'quilcast-upload', 7) } })
  assert.equal(r.status, 200)
  const st = await uploaded(base, (await r.json()).id, png)
  assert.equal(st.state, 'ready')
  mine = st.url.split('/m/')[1]
  assert.equal(mine, nameOf(png))
  assert.deepEqual(objects.get(mine), { body: png, type: 'image/png' })
  assert.ok(!existsSync(join(media, mine)))
  assert.deepEqual(await readdir(join(media, '..', 'incoming')), [])
  assert.deepEqual(Buffer.from(await (await fetch(`${base}/m/${mine}`)).arrayBuffer()), png)
})

test("past MEDIA_CAP, counted from what the bucket holds, an upload is refused before it's sent", async () => {
  // under the 1 MB cap alone, over it with what the bucket already holds (600 bytes of filler and more)
  const r = await fetch(base + '/api/upload', { method: 'POST', headers: { 'content-type': 'image/png', 'x-size': '999500', 'x-fid': '7', ...signed(signer, 'quilcast-upload', 7, '', Date.now() + 2) } })
  assert.equal(r.status, 429)
  assert.equal((await r.json()).error, 'Upload limit reached for today.')
})

test("a MEDIA_CAP that isn't a number stops the server rather than turning the cap off", () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL('./upload.mjs', import.meta.url).href)})`], { env: { ...process.env, MEDIA_CAP: '400GB', MEDIA_DIR: media }, encoding: 'utf8', timeout: 30e3 })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /MEDIA_CAP and FREE_FLOOR are numbers of bytes/)
})

test('a bucket that fails is a 502 nobody keeps, never a missing file, and an upload fails rather than landing elsewhere', async () => {
  down = true
  try {
    const r = await fetch(`${base}/m/${nameOf(OLD)}`)
    assert.equal(r.status, 502)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const png = pngStub(3, 9)
    const up = await fetch(base + '/api/upload', { method: 'POST', headers: { 'content-type': 'image/png', 'x-size': String(png.length), 'x-fid': '7', ...signed(signer, 'quilcast-upload', 7, '', Date.now() + 1) } })
    const st = await uploaded(base, (await up.json()).id, png)
    assert.equal(st.state, 'failed')
    assert.ok(!existsSync(join(media, nameOf(png))))
  } finally {
    down = false
  }
})

test('deleting an account takes the files it alone uploaded from the bucket, and their copies on the volume', async () => {
  const r = await fetch(`${base}/api/account/7?run=one`, { method: 'DELETE', headers: signed(signer, 'quilcast-delete', 7) })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).media, 2)
  for (const n of [mine, nameOf(SEVENS)]) {
    assert.ok(!objects.has(n) && !existsSync(join(media, n)), n)
    assert.equal((await fetch(`${base}/m/${n}`)).status, 404)
  }
  // nobody's alone: it stays
  assert.ok(objects.has(nameOf(OLD)) && existsSync(join(media, nameOf(OLD))))
})
