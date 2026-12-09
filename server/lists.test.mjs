import assert from 'node:assert/strict'
import test from 'node:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { keptList, listMatch, listWords } from '../src/shared.ts'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alternate, clean, contentHash, exploreLists, keyActive, listsOf, loadLists, ownId, readList, saveList, shownBy, signedBy } from './lists.mjs'

test("caster-list: the spec's test vector hashes as it says", () => {
  const d = { id: '3f1c2a4e-8b7d-4c1a-9e2f-6d5b4a3c2b1a', revision: 4, name: 'Builders', description: 'People shipping on Farcaster & Hypersnap 🛠️', emoji: '🛠️', network: 'combined', accounts: [8004, 4167, 3356316], only: ['base', '"quotes"'] }
  assert.equal(contentHash(d), 'dda02d92493ae7e8f955b3c7d2deacf6488ab3ea827a54ce4ed90d63ae7b2025')
  // view settings: signed when there are any, and a list without them hashes as before
  const view = { ...d, revision: 5, hideReplies: true, hideApps: [{ fid: 9152, name: 'Some app' }], languages: ['en', 'ja'] }
  assert.equal(contentHash(view), 'c3f70cc1dfa9aa401281093f51ceadfa9f280574e29bb4ead7e0f21bf53c4976')
  assert.equal(contentHash({ ...d, hideReplies: false, hideApps: [], languages: [] }), contentHash(d))
  // a malformed hideApps hashes (and so fails its proof) instead of throwing, which would take out a curator's whole listing
  assert.doesNotThrow(() => contentHash({ ...d, hideReplies: true, hideApps: 'x' }))
})

test("caster-list: a curator's proof checks out until anything signed changes, and its own claims don't count", () => {
  const priv = ed25519.utils.randomSecretKey()
  const key = '0x' + Buffer.from(ed25519.getPublicKey(priv)).toString('hex')
  const list = { format: 'caster-list', version: 1, id: 'abc', revision: 2, name: 'Cats', network: 'combined', accounts: [3, 2, 3], curator: { network: 'farcaster', fid: 8004, username: 'ahn.eth' } }
  const sign = (d, fid = 8004) => {
    const hash = contentHash(d)
    const message = `caster-list v1\ncurator fid: ${fid}\ncontent: sha256:${hash}\nsigned at: 2026-12-03T15:00:00Z`
    return { ...d, proof: { alg: 'ed25519', fid, signer: key, signedAt: '2026-12-03T15:00:00Z', contentHash: `sha256:${hash}`, message, signature: '0x' + Buffer.from(ed25519.sign(Buffer.from(message), priv)).toString('hex') } }
  }
  const ok = sign(list)
  assert.deepEqual(signedBy(ok), { fid: 8004, key })
  assert.equal(signedBy({ ...ok, accounts: [3, 2, 4] }), null)
  assert.equal(signedBy({ ...ok, revision: 1 }), null)
  // someone else's signature, or a proof for another fid than the curator's
  assert.equal(signedBy({ ...ok, curator: { fid: 1 } }), null)
  assert.equal(signedBy(sign(list, 1)), null)
  assert.equal(signedBy({ ...ok, proof: { ...ok.proof, signature: '0x' + '00'.repeat(64) } }), null)
  // cleaned for showing only after the hash: the duplicate stays in what's hashed
  assert.deepEqual(clean(ok).accounts, [3, 2])
  assert.throws(() => clean({ format: 'caster-list', version: 2, name: 'x', accounts: [1] }))
  // the username isn't signed, so a list can't name its curator (the app looks the fid up)
  assert.deepEqual(clean({ ...ok, curator: { fid: 8004, username: 'dwr' } }).curator, { fid: 8004 })
  assert.deepEqual(clean({ ...ok, curator: { fid: 8004, username: 42 } }).curator, { fid: 8004 })
})

test('caster-list: minus words hide casts, and a list of only minus words shows every other cast', () => {
  const some = listMatch(['gm', '-airdrop'])
  assert.ok(some('GM frens'))
  assert.ok(some('#gm!'))
  assert.ok(!some('gmx is live'))
  assert.ok(!some('gm, free airdrop'))
  assert.ok(!some('gm #Airdrop'))
  const except = listMatch(['-airdrop', '-'])
  assert.ok(except('hello'))
  assert.ok(except('airdrops are over'))
  assert.ok(!except('claim your airdrop'))
  assert.ok(listMatch([])('anything'))
  // 10 plain words and 10 minus words, kept in order
  const ws = [...Array(12)].flatMap((_, i) => [`w${i}`, `-m${i}`])
  assert.deepEqual(listWords(ws), ws.filter((w) => +w.replace(/\D/g, '') < 10))
  assert.deepEqual(listWords(listWords(ws)), listWords(ws))
})

test("caster-list: a page names its list's JSON with an alternate link", () => {
  assert.equal(alternate('<html><head><link rel="icon" href="/x"><link rel="alternate" type="application/caster-list+json" href="https://a.b/f/1.json?x=1&amp;y=2"></head>'), 'https://a.b/f/1.json?x=1&y=2')
  assert.equal(alternate('<link rel="alternate" type="application/rss+xml" href="/rss">'), undefined)
  // tags that never close are read in one pass, not one regex retry per tag
  const t = Date.now()
  assert.equal(alternate('<link '.repeat(33000)), undefined)
  assert.ok(Date.now() - t < 1000)
})

test("caster-list: a signer counts while the node lists it, or while the registry's latest event for it is an add", async (t) => {
  const key = '0x' + 'ab'.repeat(32)
  let events = []
  t.mock.method(globalThis, 'fetch', async (u) => new Response(JSON.stringify(String(u).includes('signersByFid?fid=1') ? { signers: [{ key }] } : String(u).includes('signersByFid') ? { signers: [] } : { events })))
  const add = { signerEventBody: { key, eventType: 'SIGNER_EVENT_TYPE_ADD' } }
  const remove = { signerEventBody: { key, eventType: 'SIGNER_EVENT_TYPE_REMOVE' } }
  // each case a fid of its own: the node's answer is kept a minute per fid
  assert.equal(await keyActive('https://node', 1, key), true)
  assert.equal(await keyActive('https://node', 2, key), false)
  events = [add]
  assert.equal(await keyActive('https://node', 3, key), true)
  events = [add, remove]
  assert.equal(await keyActive('https://node', 4, key), false)
})

test("caster-list: a registry page that didn't load could hold the key's removal, so the key doesn't count", async (t) => {
  const key = '0x' + 'cd'.repeat(32)
  t.mock.method(globalThis, 'fetch', async (u) => {
    if (String(u).includes('pageToken')) throw new Error('down')
    return new Response(JSON.stringify(String(u).includes('onChainSigners') ? { events: [{ signerEventBody: { key, eventType: 'SIGNER_EVENT_TYPE_ADD' } }], nextPageToken: 'p2' } : { signers: [] }))
  })
  assert.equal(await keyActive('https://node', 9, key), false)
})

test("caster-list: our own lists are saved only as signed, never rolled back, and served so that they verify", async (t) => {
  await loadLists(await mkdtemp(join(tmpdir(), 'qc-lists-')), 'https://quilcast.test')
  const priv = ed25519.utils.randomSecretKey()
  const key = '0x' + Buffer.from(ed25519.getPublicKey(priv)).toString('hex')
  t.mock.method(globalThis, 'fetch', async (u) => new Response(JSON.stringify(String(u).includes('signersByFid?fid=77') ? { signers: [{ key }] } : String(u).includes('signersByFid') ? { signers: [] } : { events: [] })))
  const id = '3f1c2a4e-8b7d-4c1a-9e2f-6d5b4a3c2b1a'
  // as the app signs it (src/write.ts saveCasterList)
  const signed = (l, fid = 77) => {
    const hash = contentHash(l)
    const signedAt = new Date().toISOString()
    const message = `caster-list v1\ncurator fid: ${fid}\ncontent: sha256:${hash}\nsigned at: ${signedAt}`
    return { ...l, proof: { alg: 'ed25519', fid, signer: key, signedAt, contentHash: `sha256:${hash}`, message, signature: '0x' + Buffer.from(ed25519.sign(Buffer.from(message), priv)).toString('hex') } }
  }
  // as the editor hands it over, cleaned as the app cleans it before signing
  const draft = (revision, more = {}, fid = 77) => keptList({ id, revision, name: 'Cats', emoji: '🐈', accounts: [3, 2], ...more }, fid)
  const save = (list, listed = true, fid = 77) => saveList(fid, JSON.stringify({ list, listed }), 'https://node')
  const out = await save(signed(draft(1)))
  assert.equal(out.url, `https://quilcast.test/l/${id}`)
  assert.ok(signedBy(out))
  assert.deepEqual(shownBy(77).lists.map((l) => l.id), [id])
  // Lists → Explore has it, with who made it, and a few at most from one account
  assert.deepEqual(exploreLists().map((l) => [l.id, l.curator]), [[id, 77]])
  assert.equal(exploreLists(100, 0).length, 0)
  // tampered after signing, the same revision again, a list sent otherwise than it's kept, someone else's id
  await assert.rejects(save({ ...signed(draft(2)), accounts: [3, 2, 1] }), /Couldn't save/)
  await assert.rejects(save(signed(draft(1))), /changed somewhere else/)
  await assert.rejects(save(signed({ ...draft(2), name: ' Cats ' })), /Couldn't save/)
  await assert.rejects(save(signed(draft(2, {}, 78), 78), true, 78), /not your list/)
  // what a person types: a line break, a full-length name ending in a space, words in mixed case twice over
  const typed = draft(2, { name: 'n'.repeat(59) + ' x', description: 'two\nlines', words: ['Meow', 'meow ', ' MEOW', 'purr'] })
  const kept = await save(signed(typed))
  assert.equal(kept.description, 'two lines')
  assert.deepEqual(kept.words, ['meow', 'purr'])
  assert.ok(signedBy(kept))
  assert.deepEqual(keptList(kept, 77), keptList(typed, 77))
  // a newer one replaces it, hidden from the profile but still the owner's
  await save(signed(draft(3, { words: ['meow'] })), false)
  assert.deepEqual(shownBy(77).lists, [])
  assert.deepEqual(exploreLists(), [])
  assert.equal((await listsOf(77, true, 'https://node'))[0].listed, false)
  assert.equal((await listsOf(77, true, 'https://node'))[0].by, 'Quilcast')
  assert.equal(ownId(`https://quilcast.test/l/${id}.json`), id)
  assert.equal(ownId(`http://127.0.0.1:9/l/${id}`, '127.0.0.1:9'), id)
  const read = await readList(`http://127.0.0.1:9/l/${id}`, 'https://node', '127.0.0.1:9')
  assert.equal(read.verified, true)
  assert.deepEqual(read.words, ['meow'])
  await saveList(77, JSON.stringify({ drop: id }), 'https://node')
  assert.equal((await listsOf(77, true, 'https://node')).length, 0)
})
