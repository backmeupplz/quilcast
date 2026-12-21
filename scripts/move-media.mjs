#!/usr/bin/env node
// Moves Quilcast's media bucket to another S3-compatible store (#1781: Cloudflare R2 → Quilibrium QStorage), and checks
// the store first with the very calls server/s3.mjs makes. Buckets come from the server's env names: S3_BUCKET,
// S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY is the bucket checked or copied to; the same names
// with FROM_ in front (FROM_S3_BUCKET...) the one copied from.
//
//   node scripts/move-media.mjs probe              put, head, ranged gets (206, 416), a missing file, a listing two to
//                                                  a page and delete, on three probe-* objects it removes again
//   node scripts/move-media.mjs probe --read-only  the same without writing: on the bucket's first object
//   node scripts/move-media.mjs copy [--save FILE] [--gone FILE]
//       copies each object the destination lacks (or has at another size), then checks every name and size. --save
//       writes, after a pass with nothing failed or missing, the names now in both to FILE; --gone FILE then deletes
//       from the destination what FILE lists but the source no longer has (taken by account deletion while the move
//       ran), and copies only what FILE doesn't list, so a file deleted after the switch isn't brought back.
//
// Cutover: copy --save first.json until it passes; flip quilcast.quilcast's S3_* to the new bucket and redeploy; as soon
// as that's live, copy --gone first.json --save second.json (the uploads that reached the old bucket meanwhile: until
// then they're a 404, and one whose account is deleted before it's copied comes back unowned); again only with --gone
// second.json. The old bucket is only read, never written.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const [cmd, ...args] = process.argv.slice(2)
function flag(f) {
  if (!args.includes(f)) return undefined
  const v = args[args.indexOf(f) + 1]
  if (!v || v.startsWith('--')) throw new Error(`${f} needs a file`)
  return v
}
const env = { ...process.env }
// server/s3.mjs reads its bucket from the env when loaded, so each bucket is a copy of the module loaded under its own env
async function store(prefix, tag) {
  for (const k of ['BUCKET', 'ENDPOINT', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) process.env[`S3_${k}`] = env[`${prefix}S3_${k}`] ?? ''
  const s3 = await import(`../server/s3.mjs?${tag}`)
  if (!s3.bucket) throw new Error(`${prefix}S3_BUCKET is not set`)
  return s3
}
const gb = (n) => (n / 1e9).toFixed(2) + ' GB'

if (cmd === 'probe') {
  const s3 = await store('', 'probe')
  const ro = args.includes('--read-only')
  const step = async (what, f) => {
    try {
      console.log('ok  ', what, (await f()) ?? '')
    } catch (e) {
      process.exitCode = 1
      console.log('FAIL', what, e.message)
    }
  }
  const all = await s3.list()
  const sizes = [...all.values()]
  console.log(`bucket ${s3.bucket.name} at ${s3.bucket.endpoint} (${s3.bucket.region}): ${all.size} objects, ${gb(sizes.reduce((a, b) => a + b, 0))}, largest ${gb(Math.max(0, ...sizes))}`)
  const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251))
  const probes = ro ? [] : [1, 2, 3].map((i) => `probe-${Date.now()}-${i}.bin`)
  let name = probes[0] ?? [...all.keys()][0]
  let size = probes.length ? body.length : all.get(name)
  if (!name) throw new Error('--read-only needs an object in the bucket')
  if (!ro) await step('put', async () => void (await Promise.all(probes.map((p) => s3.put(p, body, 'application/octet-stream')))))
  await step('head is the size', async () => assert.equal(await s3.head(name), size))
  await step('a range is a 206 of it', async () => {
    const r = await s3.get(name, { range: 'bytes=1-2' })
    assert.equal(r.status, 206)
    assert.equal(r.headers.get('content-range'), `bytes 1-2/${size}`)
    const got = Buffer.from(await r.arrayBuffer())
    assert.equal(got.length, 2)
    if (!ro) assert.deepEqual(got, body.subarray(1, 3))
  })
  await step('bytes=0- is all of it (the server asks so for a whole file)', async () => {
    const r = await s3.get(name, { range: 'bytes=0-' })
    assert.ok(r.status === 206 || r.status === 200, `status ${r.status}`)
    assert.equal((await r.arrayBuffer()).byteLength, size)
    return r.status
  })
  await step('a range past the end is a 416', async () => {
    const r = await s3.get(name, { range: `bytes=${size + 10}-` })
    await r.body?.cancel()
    assert.equal(r.status, 416)
    return r.headers.get('content-range')
  })
  await step('a missing file is a 404 (head and get)', async () => {
    assert.equal(await s3.head('000000000000000000000000.none'), null)
    assert.equal(await s3.get('000000000000000000000000.none'), null)
  })
  await step('a listing two to a page follows its continuation tokens', async () => {
    let n = 0
    let pages = 0
    for (let token = ''; ; pages++) {
      const r = await s3.call('GET', '', { query: `?list-type=2&max-keys=2${token && `&continuation-token=${encodeURIComponent(token)}`}` })
      const xml = await r.text()
      assert.ok(r.ok, `${r.status} ${xml.slice(0, 200)}`)
      n += xml.match(/<Contents>/g)?.length ?? 0
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) && xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)?.[1]
      if (!token) break
    }
    assert.ok(pages > 0 || n < 3, 'never truncated')
    assert.equal(n, (await s3.list()).size)
    return `${n} in ${pages + 1} pages`
  })
  if (!ro) {
    await step('delete', async () => {
      for (const p of probes) await s3.del(p)
      assert.equal(await s3.head(name), null)
      await s3.del(name) // again: a missing file deletes fine
    })
  }
} else if (cmd === 'copy') {
  const from = await store('FROM_', 'from')
  const to = await store('', 'to')
  if (flag('--save') && resolve(flag('--save')) === resolve(flag('--gone') ?? '')) throw new Error('--save and --gone need two files')
  const src = await from.list()
  let dst = await to.list()
  let copied = 0
  let failed = 0
  let deleted = 0
  // after the switch, account deletion only takes files from the destination: what the first listing had was copied
  // then, so only what's new since is copied again, and what's gone from the source since is deleted
  const first = flag('--gone') && new Map(JSON.parse(readFileSync(flag('--gone'), 'utf8')))
  // account deletion takes a few files at a time: a source this much smaller is the wrong bucket, or an emptied one
  if (first && src.size < first.size * 0.95) throw new Error(`the source lists ${src.size} objects, ${first.size} before: not deleting anything`)
  if (first)
    for (const name of first.keys())
      if (!src.has(name) && dst.has(name)) await to.del(name), deleted++
  for (const [name, size] of src) {
    if (dst.get(name) === size || first?.has(name)) continue
    try {
      // ponytail: whole files in memory (uploads are at most 2 GB); stream them if that ever runs out
      const r = await from.get(name, { signal: AbortSignal.timeout(1800e3) })
      if (!r) continue // deleted since the listing
      const body = Buffer.from(await r.arrayBuffer())
      if (body.length !== size) throw new Error(`read ${body.length} bytes of ${size}`)
      await to.put(name, body, r.headers.get('content-type') || 'application/octet-stream')
      copied++
    } catch (e) {
      failed++
      console.error('copying', name, e.message)
    }
  }
  dst = await to.list()
  const missing = [...src].filter(([n, s]) => dst.get(n) !== s && !first?.has(n))
  const extra = [...dst.keys()].filter((n) => !src.has(n))
  console.log(`${copied} copied, ${failed} failed, ${deleted} deleted; source ${src.size} objects (${gb([...src.values()].reduce((a, b) => a + b, 0))}), destination ${dst.size}`)
  for (const [n, s] of missing) console.log('MISMATCH', n, s, dst.get(n) ?? 'missing')
  if (extra.length) console.log(`${extra.length} only in the destination (uploads since the switch, or not media):`, extra.slice(0, 20).join(' '))
  if (missing.length || failed) process.exitCode = 1
  // only after a clean pass, and only what's in the destination now: a later --gone skips these names
  else if (flag('--save')) writeFileSync(flag('--save'), JSON.stringify([...src].filter(([n, s]) => first?.has(n) || dst.get(n) === s)))
} else {
  console.error('usage: node scripts/move-media.mjs probe [--read-only] | copy [--save FILE] [--gone FILE]')
  process.exitCode = 2
}
