// Portable lists ("caster-list" v1, TabbyCats' spec: github.com/justinquidli/tabbycats/blob/main/docs/caster-list.md):
// a list of accounts (or words) any Farcaster app can read, optionally signed by its curator's posting key. Quilcast
// reads them (src/app.tsx ListView, Home's list tabs) and hosts its accounts' own, each signed in the browser.
//   GET  /api/list?url=<link>      the list behind a link (its JSON, or a page whose <link rel="alternate"
//                                  type="application/caster-list+json"> names it), cleaned, with `verified` worked out
//                                  here: what the list says about itself (its own `verified`, `proof.message`) isn't believed
//   GET  /l/<id>.json              one of ours, as published, for any site; /l/<id> is its page, with that tag
//   GET  /api/lists?curator=<fid>  the account's lists it chose to show on its profile, as the spec has it, for any site
//   GET  /api/lists/explore        the lists accounts show on their profiles, the latest saved first (Lists → Explore)
//   GET  /api/lists/<fid>          the account's lists for the app: ours it shows, and TabbyCats' it proved are its own
//                                  (signed by the account, x-key/x-ts/x-sig over "quilcast-lists:<fid>:<ts>:", ours it
//                                  doesn't show too)
//   POST /api/lists/<fid>          { list, listed } saves one of ours, { drop: id } deletes it, signed ("quilcast-list")
//   <data>/lists/<id>.json         { list (as published, its proof included), listed }
import { createHash } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ed25519 } from '@noble/curves/ed25519.js'
import { fail, fetchJson, fresh, gate, parseJson, readJsonFile, safeGet, writeAtomic } from './net.mjs'
import { keptList, listAccounts, listContent, listText as text, listWords as words } from '../src/shared.ts'
import { keysOf } from './looks.mjs'
import { scan } from './unfurl.mjs'

const TYPE = 'application/caster-list+json'

/** The spec's content hash (step 1 of its checks), over the values as published: cleaning them first would break it. */
export const contentHash = (d) => createHash('sha256').update(listContent(d)).digest('hex')

/** The key that signed the list's current contents for its curator (steps 1 and 2), or null. Step 3, whether that key
 *  is the curator's, is keyActive's. */
export function signedBy(d) {
  const p = d?.proof
  const fid = Number(d?.curator?.fid)
  if (!p || (p.alg ?? 'ed25519') !== 'ed25519' || Number(p.fid) !== fid || !Number.isSafeInteger(fid) || fid <= 0) return null
  const key = String(p.signer || '').toLowerCase()
  const sig = String(p.signature || '').toLowerCase()
  if (!/^0x[0-9a-f]{64}$/.test(key) || !/^0x[0-9a-f]{128}$/.test(sig) || typeof p.signedAt !== 'string') return null
  const hash = contentHash(d)
  if (p.contentHash !== `sha256:${hash}`) return null
  const message = `caster-list v1\ncurator fid: ${fid}\ncontent: sha256:${hash}\nsigned at: ${p.signedAt}`
  try {
    // strict (zip215 off): no small-order keys, as the spec asks
    return ed25519.verify(Buffer.from(sig.slice(2), 'hex'), Buffer.from(message), Buffer.from(key.slice(2), 'hex'), { zip215: false }) ? { fid, key } : null
  } catch {
    return null
  }
}

/** Whether `key` is an active key of `fid`: the node's list (as for Quilcast's own signed saves), else Farcaster's
 *  onchain registry, whose latest event for the key is an add (Hypersnap stopped indexing new registry adds). A node
 *  that doesn't answer counts as no. */
export async function keyActive(node, fid, key) {
  if ((await keysOf(node, fid).catch(() => [])).includes(key)) return true
  let state = null
  let token = ''
  // ponytail: 5 pages of key events at most; an account that connected hundreds of apps may read as unverified
  for (let i = 0; i < 5; i++) {
    const r = await fetchJson(`https://snap.farcaster.xyz:3381/v1/onChainSignersByFid?fid=${fid}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, 6000).catch(() => null)
    // a page missing could hold the key's removal
    if (!r) return false
    for (const e of r.events || []) if (String(e?.signerEventBody?.key || '').toLowerCase() === key) state = e.signerEventBody.eventType
    if (!(token = r.nextPageToken)) return state === 'SIGNER_EVENT_TYPE_ADD'
  }
  return false
}

/** Only what a list needs, at the spec's sizes. */
export function clean(d) {
  if (d?.format !== 'caster-list' || d?.version !== 1) throw fail(400, "That link isn't a list.")
  const accounts = listAccounts(d.accounts)
  const c = d.curator
  const fid = Number(c?.fid)
  return {
    ...(typeof d.id === 'string' && /^[\w-]{1,64}$/.test(d.id) && { id: d.id, revision: Number.isSafeInteger(d.revision) && d.revision > 0 ? d.revision : 1 }),
    name: text(d.name, 60) || 'List',
    description: text(d.description, 200),
    emoji: text(d.emoji, 8),
    accounts,
    words: words(d.words),
    only: words(d.only),
    // only the fid: it's what the proof covers, and the app names it from the node
    curator: Number.isSafeInteger(fid) && fid > 0 ? { fid } : null,
  }
}

/** The list's JSON address in a page: its <link rel="alternate" type="application/caster-list+json" href>. */
export const alternate = (html) => scan(html).list || undefined

const get = (url) => safeGet(url, { max: 256e3, timeout: 8000, headers: { accept: `${TYPE}, application/json, text/html;q=0.9` } })
async function read(link, node, host) {
  const own = ownId(link, host)
  if (own) {
    const rec = mine.get(own)
    if (!rec) throw fail(404, "That link isn't a list.")
    return { ...(await checked(rec.list, `${SITE}/l/${own}.json`, node)), own: true, listed: rec.listed }
  }
  let r = await get(link).catch(() => null)
  // a page cut short still has its head, where the tag is
  let body = r?.status === 200 && (!r.truncated || !/json/i.test(r.type)) ? r.body.toString('utf8') : null
  // a page, unless it's JSON served as text (a raw GitHub mirror)
  if (body !== null && !/json/i.test(r.type) && !/^\s*\{/.test(body)) {
    const href = alternate(body)
    if (!href) throw fail(400, "That link isn't a list.")
    let next
    try {
      next = new URL(href, r.url).href
    } catch {}
    r = /^https:\/\//.test(next || '') ? await get(next).catch(() => null) : null
    body = r?.status === 200 && !r.truncated ? r.body.toString('utf8') : null
  }
  if (body === null) throw fail(502, "Couldn't read that list. Try again.")
  let d
  try {
    d = JSON.parse(body)
  } catch {
    throw fail(400, "That link isn't a list.")
  }
  return checked(d, r.url, node)
}
async function checked(d, url, node) {
  const list = clean(d)
  const by = list.curator && signedBy(d)
  return { url, ...list, verified: !!by && (await keyActive(node, by.fid, by.key)) }
}

const lists = new Map()
// a read holds its slot a while (two fetches and the key registry), so lists wait apart from link previews; one kept
// doesn't wait at all
const reads = gate(4)
/** The list behind `link`, kept five minutes (a curator's edit shows up by then); ours as they are now. */
export const readList = (link, node, host) => (ownId(link, host) ? read(link, node, host) : fresh(lists, 500, 300e3, link, () => reads(() => read(link, node))))

// --- ours ---

let SITE = 'https://quilcast.com'
let dir = ''
const mine = new Map()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_LISTS = 100
/** One of ours: its id when `link` is its page or JSON here (at SITE, or the host the app was opened at). */
export const ownId = (link, host) => {
  try {
    const u = new URL(link)
    // by host name: a port in front (a proxy, a dev server) can differ
    return u.origin === SITE || (host && u.hostname === String(host).replace(/:\d+$/, '')) ? u.pathname.match(/^\/l\/([0-9a-f-]{36})(?:\.json)?\/?$/)?.[1] : undefined
  } catch {}
}
// ponytail: every list is held in memory (a few KB each, MAX_LISTS an account); a store that can page when there are
// many thousands
export async function loadLists(dataDir, site) {
  SITE = site
  await mkdir((dir = join(dataDir, 'lists')), { recursive: true })
  for (const f of await readdir(dir)) {
    const rec = f.endsWith('.json') && (await readJsonFile(join(dir, f)))
    if (rec?.list?.id) mine.set(rec.list.id, rec)
  }
}
/** One of ours as other apps read it: as published, with where it lives. */
export const served = (rec) => ({ ...rec.list, url: `${SITE}/l/${rec.list.id}`, synced: true, verified: !!signedBy(rec.list) })
export const ownList = (id) => mine.get(id)
const ofFid = (fid) => [...mine.values()].filter((r) => r.list.curator.fid === fid).sort((a, b) => b.at - a.at)
/** The account's lists it shows on its profile, as the spec's GET /api/lists?curator= answers. */
export const shownBy = (fid) => ({ curator: fid, lists: ofFid(fid).filter((r) => r.listed).map(served) })

/** Saves a list `fid` signed in the browser (`body`: { list, listed }), or deletes one ({ drop: id }). The proof has to
 *  check out for exactly what's kept, with a key of `fid`'s, and a newer revision than the one kept: an old signed copy
 *  sent again can't roll a list back. */
export async function saveList(fid, body, node) {
  const b = parseJson(body)
  if (typeof b?.drop === 'string') {
    if (mine.get(b.drop)?.list.curator.fid !== fid) throw fail(404, 'no such list')
    await rm(join(dir, `${b.drop}.json`), { force: true })
    mine.delete(b.drop)
    return { dropped: b.drop }
  }
  const d = b?.list
  if (!UUID.test(d?.id || '') || !Number.isSafeInteger(d.revision) || d.revision < 1) throw fail(400, 'bad list')
  const was = mine.get(d.id)
  if (was && was.list.curator.fid !== fid) throw fail(403, 'not your list')
  if (was && d.revision <= was.list.revision) throw fail(409, 'This list was changed somewhere else. Open it again to edit it.')
  if (!was && ofFid(fid).length >= MAX_LISTS) throw fail(400, 'You have as many lists as an account can keep. Delete one to make another.')
  // kept as cleaned: a list sent otherwise hashes otherwise, and its proof fails
  const list = { ...keptList(d, fid), proof: d.proof }
  if (!list.name || (!list.accounts.length && !list.words)) throw fail(400, 'empty list')
  const by = signedBy(list)
  if (!by || by.fid !== fid || !(await keyActive(node, fid, by.key))) throw fail(400, "Couldn't save the list. Try again.")
  const rec = { list, listed: b.listed === true, at: Date.now() }
  await writeAtomic(join(dir, `${d.id}.json`), JSON.stringify(rec))
  mine.set(d.id, rec)
  return served(rec)
}
/** The account's lists go (Settings → Delete account); how many. */
export async function dropLists(fid) {
  const own = ofFid(fid)
  for (const r of own) await rm(join(dir, `${r.list.id}.json`), { force: true }), mine.delete(r.list.id)
  return own.length
}

// TabbyCats' lists by an account, each checked here like any list (its directory says they're verified; that isn't
// taken on its word), kept five minutes
const theirs = new Map()
const tabbyBy = (fid, node) => fresh(theirs, 2000, 300e3, fid, async () => {
  const r = await fetchJson(`https://tabbycats.party/api/lists?curator=${fid}`, 6000).catch(() => null)
  const rows = await Promise.all((Array.isArray(r?.lists) ? r.lists.slice(0, 50) : []).map(async (d) => {
    const by = d?.format === 'caster-list' && signedBy(d)
    if (!by || by.fid !== fid || typeof d.url !== 'string' || !/^https:\/\//.test(d.url) || !(await keyActive(node, fid, by.key))) return null
    const c = clean(d)
    return { link: d.url, name: c.name, emoji: c.emoji, count: c.accounts.length, words: c.words.length > 0, by: 'TabbyCats' }
  }))
  return rows.filter(Boolean)
})
const row = (r) => ({ link: `${SITE}/l/${r.list.id}`, id: r.list.id, name: r.list.name, emoji: r.list.emoji || '', count: r.list.accounts.length, words: !!r.list.words, listed: r.listed })
/** The account's lists for its profile and the Lists page: ours (`all`: those it doesn't show too), then TabbyCats',
 *  each saying where it's from. */
export async function listsOf(fid, all, node) {
  return [...ofFid(fid).filter((r) => all || r.listed).map((r) => ({ ...row(r), by: 'Quilcast' })), ...(await tabbyBy(fid, node).catch(() => []))]
}
/** Lists → Explore: the lists accounts show on their profiles, the latest saved first, with who made each; `each` at
 *  most from one account, so no one account fills it. */
// ponytail: newest first is the only order; one by how many follow a list needs adds counted
export function exploreLists(n = 100, each = 3) {
  const per = new Map()
  return [...mine.values()].filter((r) => r.listed).sort((a, b) => b.at - a.at)
    .filter((r) => per.set(r.list.curator.fid, (per.get(r.list.curator.fid) || 0) + 1).get(r.list.curator.fid) <= each)
    .slice(0, n).map((r) => ({ ...row(r), curator: r.list.curator.fid }))
}
