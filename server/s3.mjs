// The bucket uploads are kept in (upload.mjs), when S3_BUCKET is set: any S3-compatible store (AWS S3, Cloudflare R2,
// MinIO) at S3_ENDPOINT (path-style, e.g. https://s3.eu-central-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com),
// signed with S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY for S3_REGION (R2: auto). Objects are named as the files on /m/
// are, at the top of the bucket, so it should hold nothing else. Signature V4 by hand: four calls don't need an SDK.
import { createHash, createHmac } from 'node:crypto'
import { fail } from './net.mjs'

const env = process.env
if (env.S3_BUCKET && !(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY)) throw new Error('S3_BUCKET needs S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY')
export const bucket = env.S3_BUCKET ? { endpoint: (env.S3_ENDPOINT || `https://s3.${env.S3_REGION || 'us-east-1'}.amazonaws.com`).replace(/\/+$/, ''), name: env.S3_BUCKET, region: env.S3_REGION || 'us-east-1', id: env.S3_ACCESS_KEY_ID, secret: env.S3_SECRET_ACCESS_KEY } : null

const hmac = (k, s) => createHmac('sha256', k).update(s).digest()
const sha = (s) => createHash('sha256').update(s).digest('hex')
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/** `headers` with the Authorization for `method` on `url`, signed with `b`'s key (AWS Signature Version 4). */
export function sign(method, url, headers, b, now = new Date()) {
  const u = new URL(url)
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, '')
  const h = { host: u.host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), 'x-amz-date': date }
  const names = Object.keys(h).sort()
  const query = [...u.searchParams].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&')
  const request = [method, u.pathname, query, names.map((k) => `${k}:${h[k]}\n`).join(''), names.join(';'), h['x-amz-content-sha256']].join('\n')
  const scope = `${date.slice(0, 8)}/${b.region}/s3/aws4_request`
  const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac('AWS4' + b.secret, date.slice(0, 8)), b.region))
  const signature = hmac(key, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha(request)}`).toString('hex')
  return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${b.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` }
}

/** One call to the bucket; resolves the Response whatever its status. `signal` ends it (a reader who left); otherwise it
 *  has `ms` to answer. */
export function call(method, key, { query = '', headers = {}, body, ms = 30e3, signal } = {}) {
  const url = `${bucket.endpoint}/${enc(bucket.name)}/${key}${query}`
  return fetch(url, { method, headers: sign(method, url, headers, bucket), body, signal: signal || AbortSignal.timeout(ms) })
}
// anything but the answers expected is the bucket failing (an outage, a wrong key), never a missing file
const broken = async (r, what) => {
  console.error('s3', what, r.status, (await r.text().catch(() => '')).slice(0, 300))
  return fail(502, 'Media storage is unavailable right now.')
}

/** The object's size, or null when the bucket hasn't got it. */
export async function head(name) {
  const r = await call('HEAD', name)
  if (r.status === 404) return null
  const size = Number(r.headers.get('content-length') ?? NaN)
  if (!r.ok || !(size >= 0)) throw await broken(r, `head ${name}`)
  return size
}
/** The object as a Response (200, or 206 / 416 for `range`), for passing on; null when the bucket hasn't got it. */
export async function get(name, { range, signal, method = 'GET' } = {}) {
  const r = await call(method, name, { headers: range ? { range } : {}, signal })
  if (r.status === 404) return r.body?.cancel(), null
  if (r.status !== 200 && r.status !== 206 && r.status !== 416) throw await broken(r, `get ${name}`)
  return r
}
/** The whole object, or null. */
export async function read(name) {
  const r = await get(name)
  return r && Buffer.from(await r.arrayBuffer())
}
export async function put(name, body, type) {
  const r = await call('PUT', name, { body, headers: { 'content-type': type }, ms: 300e3 })
  if (!r.ok) throw await broken(r, `put ${name}`)
  await r.body?.cancel()
}
export async function del(name) {
  const r = await call('DELETE', name)
  if (!r.ok && r.status !== 404) throw await broken(r, `delete ${name}`)
  await r.body?.cancel()
}
/** Every object in the bucket: name → size. */
export async function list() {
  const all = new Map()
  for (let token = ''; ; ) {
    const r = await call('GET', '', { query: `?list-type=2${token && `&continuation-token=${enc(token)}`}` })
    if (!r.ok) throw await broken(r, 'list')
    const xml = await r.text()
    for (const [, c] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) all.set(c.match(/<Key>([^<]*)<\/Key>/)?.[1], Number(c.match(/<Size>(\d+)<\/Size>/)?.[1]))
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) && xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)?.[1]
    if (!token) return all
  }
}
