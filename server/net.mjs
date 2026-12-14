// Outbound HTTP for URLs that come from users (link previews, card images, avatars): public
// hosts on ports 80/443 only. The address check runs inside the socket's DNS lookup, so the IP
// that gets checked is the IP we connect to (no DNS-rebinding window), and every redirect hop
// goes through the same path. Bodies are capped and the whole fetch has a deadline.
import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { pipeline } from 'node:stream'

// Cloudflare proxies quilcast.com: https://www.cloudflare.com/ips-v4 and ips-v6 (they change rarely)
const CLOUDFLARE = new BlockList()
for (const net of ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'])
  CLOUDFLARE.addSubnet(net.split('/')[0], +net.split('/')[1], 'ipv4')
for (const net of ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'])
  CLOUDFLARE.addSubnet(net.split('/')[0], +net.split('/')[1], 'ipv6')

/** The visitor's address. The proxy in front of us (Tugport) puts the address it saw last in X-Forwarded-For; when
 *  that's Cloudflare, Cloudflare's CF-Connecting-IP names the visitor, and only Cloudflare can send it from there. */
export function clientIp(req) {
  const hop = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket?.remoteAddress || ''
  const v = isIP(hop)
  const cf = v && CLOUDFLARE.check(hop, v === 4 ? 'ipv4' : 'ipv6') && String(req.headers['cf-connecting-ip'] || '').trim()
  return cf && isIP(cf) ? cf : hop
}

/** Who an address counts as for rate limits: an IPv4 address itself, an IPv6 one by its /64 (one connection's worth). */
export function ipGroup(ip) {
  if (isIP(ip) !== 6) return ip
  const v = ip.toLowerCase().replace(/%.*$/, '')
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return mapped[1]
  const [head, tail = ''] = v.split('::')
  const a = head ? head.split(':') : []
  const b = v.includes('::') ? (tail ? tail.split(':') : []) : []
  const full = v.includes('::') ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/64'
}

const BOT = 'Mozilla/5.0 (compatible; QuilcastBot/1.0; +https://quilcast.com)'
// link previews: sites give facebookexternalhit their Open Graph tags. Pictures go as BOT, since imgur answers
// facebookexternalhit with a redirect to an HTML page for some GIFs (#1193).
export const UA = `${BOT} facebookexternalhit/1.1`
export const PIC_HEADERS = { 'user-agent': BOT }

/** True for loopback, private, link-local, CGNAT/Tailscale, multicast, reserved and the IPv6 forms of them. */
export function blocked(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19))
  }
  const v = ip.toLowerCase()
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return blocked(mapped[1])
  // ::/96 compat and ::ffff: mapped (hex form), NAT64, 6to4, Teredo, ULA, link-local, multicast, docs, discard
  return v.startsWith('::') || v.startsWith('64:ff9b:') || v.startsWith('2002:') || v.startsWith('2001:0:') || v.startsWith('2001::') ||
    /^f[cd]/.test(v) || /^fe[89a-f]/.test(v) || v.startsWith('ff') || v.startsWith('2001:db8') || v.startsWith('100:')
}

function safeLookup(host, opts, cb) {
  lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err)
    if (!addrs.length || addrs.some((a) => blocked(a.address))) return cb(Object.assign(new Error(`${host} resolves to a non-public address`), { code: 'EBLOCKED' }))
    opts?.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family)
  })
}

/** GET (or, with `method` and `body`, send to) a public URL. Resolves { status, type, body, url, truncated, link };
 *  rejects on anything not allowed. Only GETs follow redirects. With `keep`, a body over `max` comes back as readBody
 *  leaves it (`rest`, paused, the caller's to pipe on or destroy) along with its declared `size`, if any. */
export function safeGet(url, { max = 2e6, timeout = 6000, headers = {}, hops = 4, deadline = Date.now() + timeout, method = 'GET', body, keep = false } = {}) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch {
      return reject(new Error('bad url'))
    }
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || (u.port && u.port !== '80' && u.port !== '443') || (isIP(host) && blocked(host)))
      return reject(new Error('url not allowed'))
    const left = deadline - Date.now()
    if (left <= 0) return reject(new Error('timeout'))
    const req = (u.protocol === 'https:' ? https : http).request(u, { method, headers: { 'user-agent': UA, 'accept-encoding': 'identity', ...headers }, lookup: safeLookup, agent: false }, (res) => {
      const loc = res.headers.location
      if (method === 'GET' && res.statusCode >= 300 && res.statusCode < 400 && loc) {
        res.resume()
        clearTimeout(timer)
        if (!hops) return reject(new Error('too many redirects'))
        let next
        try {
          next = new URL(loc, u).href
        } catch {
          return reject(new Error('bad redirect'))
        }
        return safeGet(next, { max, headers, hops: hops - 1, deadline, keep }).then(resolve, reject)
      }
      // a kept one's deadline is readBody's once it has started: it stops there and hands on what came (#677)
      if (keep) clearTimeout(timer)
      readBody(res, max, keep, keep ? deadline : 0).then(
        (b) => (clearTimeout(timer), resolve({ status: res.statusCode, type: String(res.headers['content-type'] || ''), url: u.href, size: Number(res.headers['content-length']) || 0, link: String(res.headers.link || ''), ...b })),
        (e) => (clearTimeout(timer), reject(e)),
      )
    })
    const timer = setTimeout(() => req.destroy(new Error('timeout')), left)
    req.on('error', (e) => (clearTimeout(timer), reject(e)))
    req.end(body)
  })
}

/** A response's body, at most `max` bytes: { body, truncated }. With `keep`, one that runs past `max` isn't cut off: it
 *  stops there, paused, with what came so far in `body` (a little over `max`) and the response itself as `rest`; so does
 *  one still coming at `until` (a slow upstream, #677), however little of it came, marked `late`. */
export function readBody(res, max, keep = false, until = 0) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let n = 0
    const done = (truncated, rest, late) => (clearTimeout(timer), res.off('data', data), res.off('end', end), resolve({ body: Buffer.concat(chunks), truncated, ...(rest && { rest }), ...(late && { late }) }))
    const timer = keep && until ? setTimeout(() => (res.pause(), done(true, res, true)), Math.max(0, until - Date.now())) : undefined
    const data = (c) => {
      if (n + c.length <= max) return (n += c.length), chunks.push(c)
      if (keep) return res.pause(), chunks.push(c), done(true, res)
      chunks.push(c.subarray(0, max - n))
      res.destroy()
      done(true)
    }
    const end = () => done(false)
    res.on('data', data)
    res.on('end', end)
    // stays on: an error once `rest` is handed on mustn't go unheard (and so crash the server)
    res.on('error', (e) => (clearTimeout(timer), reject(e)))
  })
}

/** `head`, then the rest of a response readBody kept, into `out` as it comes: at most `max` bytes in all, within `ms`.
 *  Past either, both are cut off (the reader gets a broken picture, not a hung one). */
export function sendOn(out, head, rest, { max, ms }) {
  // a reader who left while the head loaded (pipeline throws on a closed `out`)
  if (out.destroyed || out.closed) return rest.destroy()
  let n = head.length
  // (paused first, so counting doesn't set it flowing before it's piped)
  rest.pause()
  const cut = () => (rest.destroy(), out.destroy())
  const timer = setTimeout(cut, ms)
  rest.on('data', (c) => (n += c.length) > max && cut())
  out.write(head)
  pipeline(rest, out, () => clearTimeout(timer))
}

/** /api/img's fetch (server/index.mjs fetchPic): kept, 8 MB and 8 s at most, as a picture fetch. */
export const picGet = (u) => safeGet(u, { max: 8e6, timeout: 8000, keep: true, headers: PIC_HEADERS })

/** /api/img's picture (server/index.mjs fetchPic) from a kept safeGet: { type, body, rest, size } when it's a 200 and
 *  picInfo's, at most `pixels` and not declared over `big`; null when it isn't. One cut short by its deadline before its
 *  header could be read (what came may be any of them, or not) throws instead, so it isn't kept as a miss: a cold
 *  upstream is likely quicker on a retry. */
export function proxiedPic(r, { big, pixels }) {
  const info = r.status === 200 && !(r.size > big) && picInfo(r.body)
  if (info && info.w * info.h <= pixels) return { type: info.type, body: r.body, rest: r.rest, size: r.size }
  r.rest?.destroy()
  if (!info && r.late && r.status === 200 && !(r.size > big)) throw new Error('timeout')
  return null
}

/** Type and pixel size of a PNG, GIF, WebP or JPEG from its header, or null when it's none of those. */
export function imageInfo(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return { type: 'image/png', w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
  if (b.length > 10 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return { type: 'image/gif', w: b.readUInt16LE(6), h: b.readUInt16LE(8) }
  if (b.length > 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const kind = b.toString('latin1', 12, 16)
    if (kind === 'VP8X') return { type: 'image/webp', w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) }
    if (kind === 'VP8L') return { type: 'image/webp', w: 1 + (b.readUInt32LE(21) & 0x3fff), h: 1 + ((b.readUInt32LE(21) >>> 14) & 0x3fff) }
    if (kind === 'VP8 ') return { type: 'image/webp', w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff }
    return null
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null
      const m = b[i + 1]
      if (m === 0xff) i++
      else if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) i += 2
      else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: 'image/jpeg', h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) }
      else i += 2 + b.readUInt16BE(i + 2)
    }
  }
  return null
}

/** What /api/img serves (server/index.mjs): imageInfo's formats, AVIF, ICO, or SVG (no size read: an <img> draws an SVG
 *  without its scripts or anything it links to, and /api/img sandboxes it should it be opened as a page). */
export function picInfo(b) {
  const info = imageInfo(b)
  if (info) return info
  const brands = b.length > 32 && b.toString('latin1', 4, 8) === 'ftyp' && b.toString('latin1', 8, Math.min(b.readUInt32BE(0), 64))
  if (brands && /avi[fs]/.test(brands)) {
    const i = b.indexOf('ispe')
    return i > 0 && i + 16 <= b.length ? { type: 'image/avif', w: b.readUInt32BE(i + 8), h: b.readUInt32BE(i + 12) } : null
  }
  // an XML declaration, comments and a doctype without an internal subset (no entities) may come first
  // (one group whose comments can't run past their own -->, so it takes linear time on any run of them)
  if (/^﻿?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--(?:(?!-->)[\s\S])*-->\s*|<!DOCTYPE svg[^>[]*>\s*)*<svg[\s>]/i.test(b.toString('utf8', 0, 4096))) return { type: 'image/svg+xml', w: 0, h: 0 }
  // a site's favicon.ico (unfurl.mjs): a 0 is 256 px
  if (b.length > 22 && b.readUInt32BE(0) === 0x00000100 && b.readUInt16LE(4) > 0) return { type: 'image/x-icon', w: b[6] || 256, h: b[7] || 256 }
  return null
}

/** JSON from a URL we trust (the node), or null on a non-2xx; gives up after `ms`. */
export const fetchJson = (url, ms = 5000) => fetch(url, { signal: AbortSignal.timeout(ms) }).then((r) => (r.ok ? r.json() : null))

/** Run at most `n` of these at once; callers past a queue of `wait` get a 503. */
export function gate(n, wait = 30) {
  let busy = 0
  const queue = []
  return async (fn) => {
    if (busy >= n) {
      if (queue.length >= wait) throw Object.assign(new Error('busy'), { status: 503 })
      await new Promise((r) => queue.push(r))
    }
    busy++
    try {
      return await fn()
    } finally {
      busy--
      queue.shift()?.()
    }
  }
}

/** Put `v` (a value or a promise) in a cache of at most `max` entries, oldest out first; a rejected promise drops out, so it's retried. */
export const keep = (map, max, k, v) => (map.size >= max && map.delete(map.keys().next().value), map.set(k, v), Promise.resolve(v).catch(() => map.delete(k)), v)

/** `load()`'s promise for `k`, kept `ttl` ms (at most `max` keys); a rejection drops out at once, so it's retried. */
export function fresh(map, max, ttl, k, load) {
  const hit = map.get(k)
  if (hit && hit.at > Date.now() - ttl) return hit.p
  const p = load()
  keep(map, max, k, { at: Date.now(), p })
  p.catch(() => map.get(k)?.p === p && map.delete(k))
  return p
}

/** A cache of loads by key, least recently used out first once its values' `body`s pass `bytes` or it holds `count`:
 *  a value is kept `ttl` ms, a null (nothing there) `miss` ms, and one with a body over `big` or a `rest` still to
 *  come (a stream only one reader can have) not at all. A load that
 *  throws (a timeout, a full gate) isn't kept, and a key has one load at a time. */
export function lru({ bytes, count, big, ttl, miss }) {
  const kept = new Map()
  const loading = new Map()
  let total = 0
  const drop = (k) => {
    const e = kept.get(k)
    if (e) (total -= e.size), kept.delete(k)
  }
  const fresh = (k) => {
    const e = kept.get(k)
    return e && e.until > Date.now() ? e : null
  }
  const get = (k, load) => {
    const e = fresh(k)
    if (e) return kept.delete(k), kept.set(k, e), Promise.resolve(e.v)
    if (loading.has(k)) return loading.get(k)
    const p = load().then((v) => {
      drop(k)
      const size = v?.body?.length || 0
      if (size <= big && !v?.rest) kept.set(k, { v, size, until: Date.now() + (v ? ttl : miss) }), (total += size)
      for (const old of kept.keys()) {
        if (total <= bytes && kept.size <= count) break
        drop(old)
      }
      return v
    }, () => null).finally(() => loading.delete(k))
    loading.set(k, p)
    return p
  }
  return { get, has: (k) => !!fresh(k) || loading.has(k), get size() { return kept.size }, get bytes() { return total } }
}

/** An error that carries the HTTP status to answer with. */
export const fail = (status, message) => Object.assign(new Error(message), { status })

/** A kept JSON file, or `empty` when it isn't there (one that won't parse still throws). */
export const readJsonFile = (f, empty = null) => readFile(f, 'utf8').then(JSON.parse, () => empty)

/** Writes `f` whole or not at all, through a temporary file of its own, so two writes at once can't trip over each other. */
export async function writeAtomic(f, data, opts) {
  const tmp = `${f}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, data, opts)
    await rename(tmp, f)
  } catch (e) {
    await rm(tmp, { force: true })
    throw e
  }
}

/** `u` when it's an https URL of a sane length. */
export const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\//.test(u) && u.length < 1024 ? u : undefined)

/** A request's body as text, up to `max` characters. */
export async function readText(req, max = 16e3) {
  let s = ''
  for await (const c of req) if ((s += c).length > max) throw fail(413, 'too long')
  return s
}

/** A request's JSON body, up to `max` characters. */
export async function readJson(req, max = 16e3) {
  return parseJson(await readText(req, max))
}
export function parseJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    throw fail(400, 'bad json')
  }
}
