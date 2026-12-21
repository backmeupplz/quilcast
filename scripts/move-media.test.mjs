// scripts/move-media.mjs against two fake buckets on one fake store: the probe passes, the first copy brings everything
// and the pass after the switch brings only what's new, drops what the source lost and revives nothing deleted since.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { promisify } from 'node:util'

const buckets = { old: new Map(), new: new Map() } // name → Buffer
for (let i = 1; i <= 5; i++) buckets.old.set(`${String(i).repeat(24)}.jpg`, Buffer.alloc(10 * i, i))
const srv = createServer(async (q, r) => {
  const parts = []
  for await (const c of q) parts.push(c)
  const u = new URL(q.url, 'http://x')
  const [, b, name] = u.pathname.split('/')
  const objects = buckets[b]
  if (!objects || !q.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) return (r.statusCode = 403), r.end()
  if (!name) {
    const names = [...objects.keys()].sort()
    const from = Number(u.searchParams.get('continuation-token') || 0)
    const n = Number(u.searchParams.get('max-keys') || 3)
    const more = from + n < names.length
    return r.end(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${names.slice(from, from + n).map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k).length}</Size></Contents>`).join('')}${more ? `<NextContinuationToken>${from + n}</NextContinuationToken>` : ''}</ListBucketResult>`)
  }
  if (q.method === 'PUT') return objects.set(name, Buffer.concat(parts)), r.end()
  if (q.method === 'DELETE') return objects.delete(name), (r.statusCode = 204), r.end()
  const o = objects.get(name)
  if (!o) return (r.statusCode = 404), r.end()
  const m = q.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
  if (m && Number(m[1]) >= o.length) return r.writeHead(416, { 'content-range': `bytes */${o.length}` }).end()
  const [from, to] = m ? [Number(m[1]), Math.min(o.length - 1, m[2] ? Number(m[2]) : o.length - 1)] : [0, o.length - 1]
  r.writeHead(m ? 206 : 200, { 'content-length': to - from + 1, ...(m && { 'content-range': `bytes ${from}-${to}/${o.length}` }) })
  r.end(q.method === 'HEAD' ? undefined : o.subarray(from, to + 1))
})
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok))
const dir = await mkdtemp(join(tmpdir(), 'qc-move-'))
after(() => (srv.close(), rm(dir, { recursive: true })))
const keys = (p, bucket) => ({ [`${p}S3_ENDPOINT`]: `http://127.0.0.1:${srv.address().port}`, [`${p}S3_BUCKET`]: bucket, [`${p}S3_REGION`]: 'q-world-1', [`${p}S3_ACCESS_KEY_ID`]: 'id', [`${p}S3_SECRET_ACCESS_KEY`]: 'secret' })
const run = (...args) => promisify(execFile)(process.execPath, [new URL('./move-media.mjs', import.meta.url).pathname, ...args], { env: { ...process.env, ...keys('FROM_', 'old'), ...keys('', 'new') } })

test('the probe passes on a store that answers as S3 does, and leaves nothing behind', async () => {
  const { stdout } = await run('probe')
  assert.doesNotMatch(stdout, /FAIL/)
  assert.match(stdout, /ok +a listing two to a page follows its continuation tokens 3 in 2 pages/)
  assert.equal(buckets.new.size, 0)
})

test('the move: everything first, then only what changed, nothing deleted since revived', async () => {
  const first = join(dir, 'first.json')
  assert.match((await run('copy', '--save', first)).stdout, /^5 copied, 0 failed, 0 deleted; source 5 objects/)
  assert.deepEqual([...buckets.new].sort(), [...buckets.old].sort())
  const ro = (await run('probe', '--read-only')).stdout
  assert.match(ro, /ok +a range past the end is a 416/)
  assert.doesNotMatch(ro, /FAIL/)
  // before the switch: one more upload, one account deletion (old bucket); after it: a deletion in the new one
  const [a, b, c] = buckets.old.keys()
  buckets.old.set('666666666666666666666666.png', Buffer.from('new'))
  buckets.old.delete(a)
  buckets.new.delete(b)
  const { stdout } = await run('copy', '--gone', first)
  assert.match(stdout, /^1 copied, 0 failed, 1 deleted/)
  assert.ok(!buckets.new.has(a) && !buckets.new.has(b) && buckets.new.has(c))
  assert.equal(String(buckets.new.get('666666666666666666666666.png')), 'new')
})
