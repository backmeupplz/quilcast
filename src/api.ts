// Hypersnap reads plus the locally stored accounts. Writes live in write.ts,
// loaded on demand so readers never download the crypto.
import { drop, dropEd, hex, keep, kv, newEd, SECRETS, secretsOf, type Secrets } from './keys.ts'
import { isLocal } from './local.ts'
import { classify, classifyPart, fromV2, loadArticle, maybeArticle, partNow, partText, type Article, type Part } from './article.ts'
import { LINK_RE, queue, safeUrl, toUrl } from './shared.ts'
import { checkSpam } from './spam.ts'

export const read = <T,>(k: string, d: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k)!) ?? d
  } catch {
    return d
  }
}
export const save = (k: string, v: unknown) => localStorage.setItem(k, JSON.stringify(v))

export const settings: { node: string; rpc: string; theme: string; looks?: boolean; lang?: string; jp?: boolean; quorum?: boolean; holidays?: boolean; syncThemes?: boolean; custodyWallet?: boolean; spam?: 'show' | 'hide'; spamAt?: number; spamAccounts?: 'show' | 'hide'; trains?: 'show' | 'hide'; noTranslate?: string[] } = { node: 'https://haatz.quilibrium.com', rpc: 'https://mainnet.optimism.io', theme: 'system', ...read('quilcast:settings', {}) }
export const saveSettings = () => save('quilcast:settings', settings)

// a phrase account is known by its custody address and keeps its recovery phrase in the vault (keys.ts); a wallet
// account has phrase '' and signs with `wallet` (its custody address). Secrets (phrase, dm, fcx, inbox) live in memory
// and the vault, never in localStorage
// `dm` is a farcaster.xyz token that opens the account's direct casts and nothing else
// `pub` is this browser's signing key and `appPub` the on-chain key mini app webhooks are signed with: their private
// halves are in the vault (`signer`/`appKey` hold them raw only where the vault couldn't take them); `inbox` is the
// secret for this browser's mini app notifications on our server, and `notify` lists the app origins that may send them;
// `appUntil` is the deadline of the KeyGateway add that puts `appPub` on chain
export type Account = { phrase: string; custody?: string; wallet?: string; fid?: number; username?: string; display?: string; pub?: string; signer?: string; nonce?: number; scopes?: number; done?: boolean; dm?: string; appPub?: string; appKey?: string; appUntil?: number; inbox?: string; notify?: string[]; fcx?: { secret: string; exp: number } }
// every account this browser holds; `account` is the selected one, keyed by its wallet or custody address
export const idOf = (a: Account) => a.wallet || a.custody || ''

// --- where accounts are kept ---
// localStorage has the list. A secret leaves it only once the vault has read it back, so a vault that fails leaves
// everything as it was. `known` is what this tab knows the vault holds.
const known = new Map<string, Secrets>()
const isSecret = (f: string) => (SECRETS as readonly string[]).includes(f)
const same = (a: unknown, b: unknown) => JSON.stringify(a || undefined) === JSON.stringify(b || undefined)
const strip = (a: Account) => Object.fromEntries(Object.entries(a).filter(([f, v]) => !isSecret(f) || !same(v, known.get(idOf(a))?.[f as keyof Secrets]))) as Account
// an account read from localStorage, with the secrets this tab holds for it
const withSecrets = (x: Account): Account => ({ ...known.get(idOf(x)), ...x, phrase: x.phrase || known.get(idOf(x))?.phrase || '' })
// one write per secret at a time, in order; a secret the account doesn't carry at all is one this tab never loaded,
// so it's left alone (clearing one means setting it to undefined)
const lines = new Map<string, Promise<unknown>>()
function sync(id: string, f: keyof Secrets, v: unknown) {
  const run = (lines.get(`${id}:${f}`) || Promise.resolve()).then(async () => {
    if (same(v, known.get(id)?.[f])) return
    await keep(id, f, v || undefined)
    known.set(id, { ...known.get(id), [f]: v || undefined })
  })
  lines.set(`${id}:${f}`, run.catch(() => {}))
  return run
}
/** An account's Vibeshift room keys and the device key they were sealed to (src/rooms.ts). */
const dropRooms = (fid: number) => [kv('readwrite', (s) => s.delete(IDBKeyRange.bound(`room:${fid}:`, `room:${fid}:\uffff`))), drop(`roomdev:${fid}`)]
/** Save the list, put its secrets in the vault, then take out of localStorage what the vault now has. `gone` are
 *  accounts removed from this browser, whose secrets and keys go too. */
function persist(gone: Account[] = []) {
  save('quilcast:accounts', accounts.map(strip))
  const writes: Promise<unknown>[] = accounts.flatMap((a) => SECRETS.filter((f) => f in a).map((f) => sync(idOf(a), f, a[f])))
  for (const a of gone) writes.push(...SECRETS.map((f) => sync(idOf(a), f, undefined)), ...[a.pub, a.appPub].flatMap((k) => (k ? [dropEd(k)] : [])), drop(`drafts:${a.fid}`), ...(a.fid && !accounts.some((b) => b.fid === a.fid) ? dropRooms(a.fid) : []))
  // another tab may have saved the list meanwhile, so this only takes secrets out of what's there now
  return Promise.all(writes).then(() => save('quilcast:accounts', read<Account[]>('quilcast:accounts', []).map(strip)), (e) => console.error('vault', e))
}

export let accounts = read<Account[]>('quilcast:accounts', [])
const legacy = read<Account | null>('quilcast:account', null)
if (legacy && !accounts.length) accounts = [{ ...legacy, phrase: legacy.phrase || '' }]

/** Startup: an account from before 0.22 gets its custody address as its id and its keys moved into the vault, then
 *  every account's secrets come out of the vault. When the vault fails, everything stays where it was. */
async function settle() {
  const old = accounts.some((a) => SECRETS.some((f) => a[f]) || a.signer || a.appKey)
  try {
    if (accounts.some((a) => a.phrase && !a.custody)) {
      const { address, custodyKey } = await import('./fc.ts')
      const current = localStorage.getItem('quilcast:current')
      for (const a of accounts) if (a.phrase && !a.custody) {
        a.custody = address(await custodyKey(a.phrase))
        if (current === a.phrase) localStorage.setItem('quilcast:current', a.custody)
      }
    }
    // a tab still on an older version can add an account twice: one copy stays, with the later copy's values
    const byId = new Map<string, Account>()
    for (const a of accounts) byId.set(idOf(a), { ...byId.get(idOf(a)), ...a })
    accounts = [...byId.values()]
    for (const a of accounts) {
      const s = await secretsOf(idOf(a))
      known.set(idOf(a), s)
      // a copy still in localStorage is newer than the vault's
      for (const f of SECRETS) a[f] ||= s[f] as any
      a.phrase ||= ''
      // newEd reads a moved key back and makes it sign before the raw one goes
      if (a.signer) await newEd(a.signer).then((k) => ((a.pub = hex(k.pub)), delete a.signer), () => {})
      if (a.appKey) await newEd(a.appKey).then((k) => ((a.appPub = hex(k.pub)), delete a.appKey), () => {})
    }
    if (old) await persist().then(() => localStorage.removeItem('quilcast:account'))
  } catch (e) {
    // the app opens whatever happens here; what couldn't move stays where it was
    console.error('vault', e)
  }
}
await settle()
// 0.19.2–0.20.3 lost accounts signed into with a phrase or wallet and marked the selected one done without an FID:
// one with no keys at all goes, one still being set up goes back to its setup
accounts = accounts.filter((a) => a.custody || a.wallet).map((a) => (a.done && !a.fid ? { ...a, done: false } : a))
/** A window a tapped push notification opened (public/sw.js) carries the account it was for as `?as-fid=`: that
 *  account, when it's signed in here, is the one the app starts as. Either way the parameter leaves the address;
 *  an FID that isn't a signed-in account here changes nothing. */
export function notifiedAs(href: string, list: Account[]): { id: string | null; path: string } | null {
  const u = new URL(href)
  const raw = u.searchParams.get('as-fid')
  if (raw === null) return null
  u.searchParams.delete('as-fid')
  const a = /^[1-9]\d{0,15}$/.test(raw) ? list.find((a) => a.done && a.fid === Number(raw)) : undefined
  return { id: a ? idOf(a) : null, path: u.pathname + u.search + u.hash }
}
if (typeof location !== 'undefined') {
  const n = notifiedAs(location.href, accounts)
  if (n) n.id && localStorage.setItem('quilcast:current', n.id), history.replaceState(history.state, '', n.path)
}
export let account: Account | null = accounts.find((a) => idOf(a) === localStorage.getItem('quilcast:current')) || accounts[0] || null

// --- push notifications for the account's activity (src/alerts.ts, server/alerts.mjs) ---
// the accounts on here, each with the push subscription it was signed up with, and the sign-outs not yet sent
export type AlertsKept = { on: Record<string, { endpoint: string; kinds: string[]; sent?: string }>; off: [number, string][] }
export const ALERTS = 'quilcast:alerts'
export const alertsKept = (): AlertsKept => {
  const k = read<Partial<AlertsKept> | null>(ALERTS, null)
  const on = k?.on && typeof k.on === 'object' ? Object.fromEntries(Object.entries(k.on).filter(([, v]) => typeof v?.endpoint === 'string')) : {}
  return { on, off: Array.isArray(k?.off) ? k.off.filter((x) => Number.isSafeInteger(x?.[0]) && typeof x?.[1] === 'string') : [] }
}
/** Sends the sign-outs still waiting (unsigned: the endpoint is this browser's secret). Each one stays on the list
 *  until the server took it, so one lost on the way (offline, the page leaving) goes again on the next start. */
export async function flushAlertsOff() {
  for (const [fid, endpoint] of alertsKept().off) {
    const done = await fetch(`/api/alerts/${fid}/off`, { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint }) }).then((r) => r.ok, () => false)
    if (done) {
      const k = alertsKept()
      save(ALERTS, { ...k, off: k.off.filter(([f, e]) => f !== fid || e !== endpoint) })
    }
  }
}
/** The account's push notifications stop reaching this browser: when it signs out here, or the subscription goes. */
export function forgetAlerts(fid?: number) {
  const k = alertsKept()
  const had = fid ? k.on[fid] : undefined
  if (!had) return Promise.resolve()
  const { [fid!]: _, ...on } = k.on
  save(ALERTS, { on, off: [...k.off.filter(([f, e]) => f !== fid || e !== had.endpoint), [fid!, had.endpoint]] })
  return flushAlertsOff()
}

/** Save `a` (added or updated, matched by idOf) and select it; `null` removes the selected account. Resolves once its
 *  secrets are in the vault (or failed to get there and stayed in localStorage). */
export const setAccount = (a: Account | null) => {
  // re-read first: another tab may have added or removed accounts since this one loaded
  const fresh = read<Account[]>('quilcast:accounts', [])
  if (fresh.length || !legacy) accounts = fresh.map(withSecrets)
  const gone = a ? [] : accounts.filter((x) => account && idOf(x) === idOf(account))
  if (a) {
    const i = accounts.findIndex((x) => idOf(x) === idOf(a))
    i < 0 ? accounts.push(a) : (accounts[i] = a)
  } else accounts = accounts.filter((x) => !account || idOf(x) !== idOf(account))
  account = a || accounts.find((x) => x.done) || accounts[0] || null
  for (const g of gone) forgetAlerts(g.fid)
  const saved = persist(gone)
  account ? localStorage.setItem('quilcast:current', idOf(account)) : localStorage.removeItem('quilcast:current')
  localStorage.removeItem('quilcast:account')
  dispatchEvent(new Event('account'))
  return saved
}
/** Remove `a` from this browser, selected or not (an account just deleted while another one got selected); the
 *  selected one goes as with setAccount(null). */
export const removeAccount = (a: Account) => {
  if (account && idOf(a) === idOf(account)) return setAccount(null)
  const fresh = read<Account[]>('quilcast:accounts', [])
  if (fresh.length || !legacy) accounts = fresh.map(withSecrets)
  const gone = accounts.filter((x) => idOf(x) === idOf(a))
  accounts = accounts.filter((x) => idOf(x) !== idOf(a))
  forgetAlerts(a.fid)
  const saved = persist(gone.length ? gone : [a])
  dispatchEvent(new Event('account'))
  return saved
}
// another tab changed the accounts: take its list, and start over if it signed this account out
addEventListener('storage', (e) => {
  if (e.key !== 'quilcast:accounts') return
  accounts = read<Account[]>('quilcast:accounts', []).map(withSecrets)
  const mine = account && accounts.find((x) => idOf(x) === idOf(account!))
  if (account && !mine) return location.assign('/')
  account = mine || null
  dispatchEvent(new Event('account'))
  // an account another tab added brings its secrets from the vault
  for (const a of accounts)
    if (!known.has(idOf(a))) secretsOf(idOf(a)).then((s) => (known.set(idOf(a), s), Object.assign(a, withSecrets(a)), dispatchEvent(new Event('account'))), () => {})
})
// a full reload is the simplest way to drop the previous account's feeds and likes
/** Save changes to an account without selecting it (posting as another account renews that account's key). */
export const updateAccount = (a: Account) => {
  const saved = read<Account[]>('quilcast:accounts', accounts)
  // the selected account, or one this browser doesn't hold yet (signing in), is saved and selected
  if ((account && idOf(a) === idOf(account)) || !saved.some((x) => idOf(x) === idOf(a))) return setAccount(a)
  accounts = saved.map((x) => (idOf(x) === idOf(a) ? a : withSecrets(x)))
  return persist()
}
/** Asks the person for an account's recovery phrase, when this browser doesn't keep it; `keep` ticks "keep it here".
 *  Resolves null if they don't give it. The app fills this in (app.tsx PhraseAsk). */
export const askUser = {
  phrase: async (_a: Account, _keep?: boolean): Promise<string | null> => null,
  /** Pairs the WalletConnect wallet that holds `address` again (app.tsx PairAsk shows the QR code); rejects when it
   *  doesn't happen. */
  pair: async (_address: string): Promise<void> => {
    throw new Error('The WalletConnect session ended. Connect your wallet again.')
  },
}

/** "Add account" while the selected account is still being set up sets that one aside: the join pages show their
 *  choices instead of resuming its setup (join.tsx) until the page reloads or the person goes back to it. It stays
 *  selected and in the account list. `null`, or an account that's done, sets nothing aside. */
export let aside: string | null = null
export const setAside = (a: Account | null) => ((aside = a && !a.done ? idOf(a) : null), dispatchEvent(new Event('account')))
/** Whether the join pages resume the selected account's setup: one that isn't done, unless it's set aside. */
export const resumesSetup = (a = account) => !!a && !a.done && idOf(a) !== aside

// a full reload drops the previous account's feeds and likes; it stays on this page (a conversation is the account's
// own, so that one goes back to the inbox)
export const switchAccount = (a: Account) => (localStorage.setItem('quilcast:current', idOf(a)), location.assign(location.pathname.startsWith('/messages/') ? '/messages' : location.pathname + location.search))

let depth = 0
/** Opens `path` in place; `replace` puts it in the place of the page on screen, so Back skips that page. */
export const go = (path: string, replace = false) => {
  if (replace) history.replaceState(null, '', path)
  else depth++, history.pushState(null, '', path)
  dispatchEvent(new Event('popstate'))
}
// leave the app only if we arrived on this page from outside it; `up` is where a page opened from outside goes back to
export const back = (up = '/') => (depth > 0 ? (depth--, history.back()) : go(up))
/** Same-origin links navigate in place instead of reloading the page: on window, and in `stop` (ui.tsx) for links
 *  whose clicks never get there. */
export function follow(e: MouseEvent) {
  const a = (e.target as Element).closest?.('a')
  if (!a || a.target || a.origin !== location.origin || e.metaKey || e.ctrlKey || e.shiftKey || e.button || e.defaultPrevented) return
  e.preventDefault()
  a.pathname + a.search !== location.pathname + location.search ? go(a.pathname + a.search + a.hash) : dispatchEvent(new Event('refresh'))
}

export { LINK_RE, safeUrl, toUrl }
/** A GET's JSON; null when it fails, answers other than 2xx or isn't JSON. */
export const getJson = (u: string) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null)

export const USER_DATA = { PFP: 1, DISPLAY: 2, BIO: 3, URL: 5, USERNAME: 6 }

// answers are kept for a few minutes, so going back or opening something prefetched (prefetch() in app.tsx) needs no
// round trip; a write or reloading a list forgets them all, and `fresh` (polls, notifications) skips them
const memo = new Map<string, { at: number; p: Promise<any> }>()
const TTL = 300e3
export const forget = (key?: string) => (key ? memo.delete(key) : memo.clear())
export function once<T>(key: string, f: () => Promise<T>, fresh = false): Promise<T> {
  const now = Date.now()
  const hit = memo.get(key)
  if (hit && !fresh && now - hit.at < TTL) return hit.p
  const p = f()
  if (fresh) return p
  // oldest first, so expired entries sit at the front
  for (const [k, v] of memo) if (now - v.at >= TTL) memo.delete(k); else break
  memo.delete(key)
  memo.set(key, { at: now, p })
  p.catch(() => memo.get(key)?.p === p && memo.delete(key))
  return p
}

/** The address get() asks, which is also its key in the memo (forget(urlOf(…)) drops one answer). */
export function urlOf(path: string, q: Record<string, string | number | undefined> = {}) {
  // nodes with Hypersnap PR #43 then say whether the viewer liked/recast each cast and follows each author
  if (account?.fid && path.startsWith('/v2/farcaster/')) q = { viewer_fid: account.fid, ...q }
  const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined) as [string, string][])
  return `${settings.node}${path}?${qs}`
}
export function get<T = any>(path: string, q: Record<string, string | number | undefined> = {}, fresh = false): Promise<T> {
  const url = urlOf(path, q)
  return once(url, async () => {
    const r = await fetch(url)
    // the status rides along, so a caller can tell "not there" (404) from "the node is down" (5xx)
    if (!r.ok) throw Object.assign(new Error((await r.text().catch(() => '')) || `HTTP ${r.status}`), { status: r.status })
    return JSON.parse(await r.text(), fids)
  }, fresh)
}
// Hypersnap writes native FIDs (2^32 and up) as strings so they survive JSON; they're exact as numbers far past that
const fid = (v: unknown) => (typeof v === 'string' && /^\d{10,15}$/.test(v) ? Number(v) : v)
export const fids = (k: string, v: unknown) => (/fid$/i.test(k) ? fid(v) : /(fids|mentions)$/i.test(k) && Array.isArray(v) ? v.map(fid) : v)

// what the signed-in user recently liked/recast, so buttons render filled; `mineVersion` bumps when it loads
export const mine = { likes: new Set<string>(), recasts: new Set<string>() }
export let mineVersion = 0
export async function loadMine() {
  const fid = account?.fid
  if (!fid) return
  await Promise.all(
    ([['Like', mine.likes], ['Recast', mine.recasts]] as const).map(async ([type, set]) => {
      const r = await get('/v1/reactionsByFid', { fid, reaction_type: type, pageSize: 200, reverse: 'true' }).catch(() => ({ messages: [] }))
      for (const m of r.messages) m.data?.reactionBody?.targetCastId && set.add(m.data.reactionBody.targetCastId.hash.replace(/^0x/, '').toLowerCase())
    }),
  )
  mineVersion++
}

// likes and recasts tapped this visit, by type + hash, with the count the cast showed then. Every card of the cast reads
// them, so one opened again (from the 5-minute cache, its count from before the tap) still shows the tap.
export const taps = new Map<string, { on: boolean; count: number }>()
/** Whether it's on and the count to show: a count that moved since the tap was fetched after it, so it has the tap in it. */
export function tapped(type: 1 | 2, hash: string, was: boolean, count: number): [boolean, number] {
  const tap = taps.get(type + hash)
  if (!tap) return [was, count]
  return [tap.on, Math.max(+tap.on, tap.count === count ? count + +tap.on - +was : count)]
}

/** Whether `fid` follows `target`. Unsaid, it's the viewer: the signed-in user, or without a finished account,
 *  whether `target` is in this device's list (local.ts). */
export const isFollowing = async (target: number, fid?: number) => {
  if (fid === undefined && !account?.done) return isLocal(target)
  const f = fid ?? account?.fid
  return !!f && (await get('/v1/linkById', { fid: f, target_fid: target, link_type: 'follow' }).then(() => true, () => false))
}
/** Whether `u` follows the signed-in user ("Follows you"): the node's viewer_context when it says, else the follow link. */
export const followsMe = async (u: User) => {
  const me = account?.fid
  if (!me || me === u.fid) return false
  return u.viewer_context?.followed_by ?? (await get('/v1/linkById', { fid: u.fid, target_fid: me, link_type: 'follow' }).then(() => true, () => false))
}
// asked once per pair per visit (Home asks about the author of every reply's parent); `viewer` is someone else's FID
// while browsing as them (browse.ts)
const follows = new Map<string, Promise<boolean>>()
/** Forget those answers (the account just followed people). */
export const forgetFollows = () => follows.clear()
export const amFollowing = (fid: number, viewer?: number) => {
  // without a finished account, the device's list, read fresh: it changes with every Follow tap
  if (viewer === undefined && !account?.done) return Promise.resolve(isLocal(fid))
  const k = `${viewer ?? account?.fid}:${fid}`
  return follows.get(k) || (follows.set(k, isFollowing(fid, viewer ?? account?.fid)), follows.get(k)!)
}

/** People matching `q`, best first: that exact handle, then handles starting with it, then the most followed. */
export async function findUsers(q: string) {
  q = q.replace(/^@/, '').toLowerCase()
  const r = await get('/v2/farcaster/user/search', { q, limit: 50 })
  const rank = (u: User) => (u.username === q || u.username === q + '.eth' ? 1e12 : u.username?.startsWith(q) ? 1e10 : 0) + (u.follower_count || 0)
  return ((r.users || r.result?.users || []) as User[]).sort((a, b) => rank(b) - rank(a))
}

// viewer_context comes from nodes with Hypersnap PR #43 when asked with viewer_fid
export type User = { fid: number; viewer_context?: { following?: boolean; followed_by?: boolean }; username?: string; display_name?: string; pfp_url?: string; profile?: { bio?: { text?: string } }; follower_count?: number; following_count?: number; custody_address?: string; verified_addresses?: { primary?: { eth_address?: string }; eth_addresses?: string[] } }
export type Cast = {
  hash: string; text: string; timestamp: string; author: User; parent_hash?: string | null; parent_url?: string | null; parent_author?: { fid: number | null }
  embeds: { url?: string; cast_id?: { fid: number; hash: string } }[]
  reactions: { likes_count: number; recasts_count: number }; replies: { count: number }; direct_replies?: Cast[]
  mentioned_profiles?: User[]; mentioned_profiles_ranges?: { start: number; end: number }[]
  // a reply in Home carries the casts shown above it (root first), and `gap` when some were skipped
  up?: Cast[]; gap?: boolean
  thread_hash?: string | null
  // from nodes with Hypersnap PR #43 (asked with viewer_fid), and #40 on a following feed asked with_recasts
  viewer_context?: { liked?: boolean; recasted?: boolean }
  recaster?: User
  // the signed-out home page's casts say which are articles (server/home.mjs), as articleOf would
  article?: Part | null
}

/** What arrived already: link previews (`u:` and the link) and casts (`c:` and the bare hash, null when the node has
 *  none). A card drawn after warm() starts from them, and muted words look at the quoted casts in it. */
export const got = new Map<string, unknown>()

// authors we've seen, so replies can say who they reply to
export const users = new Map<number, User>()
/** Look up the users we haven't seen yet. */
export async function loadUsers(fids: (number | null | undefined)[]) {
  const missing = [...new Set(fids.filter((f): f is number => !!f && !users.has(f)))]
  if (missing.length) for (const u of (await get('/v2/farcaster/user/bulk', { fids: missing.slice(0, 100).join(',') }).catch(() => ({ users: [] }))).users) users.set(u.fid, u)
}
export async function hydrateParents(casts: Cast[]) {
  for (const c of casts) users.set(c.author.fid, c.author)
  await Promise.all([loadUsers(casts.map((c) => c.parent_author?.fid)), checkSpam(casts)])
  return casts
}
/** By username. The node's by-username only knows fnames, so ENS names like "shoni.eth" come from search (exact match only). */
export async function byName(name: string): Promise<User> {
  name = name.toLowerCase()
  const r = await get('/v2/farcaster/user/by-username', { username: name }).catch((e) => {
    if (e.status !== 404) throw e
  })
  if (r?.user) return r.user
  const u = (await findUsers(name)).find((x) => x.username?.toLowerCase() === name)
  if (!u) throw Object.assign(new Error('User not found'), { status: 404 })
  return u
}
/** A user fresh from the node (by FID, or by username for anything else); also remembered in `users`. */
export async function getUser(id: number | string) {
  const u: User = /^\d+$/.test(String(id)) ? (await get('/v2/farcaster/user', { fid: id })).user : await byName(String(id))
  users.set(u.fid, u)
  return u
}
/** The signed-in user as far as we know them. */
export const myUser = (): User | null => (account?.fid ? users.get(account.fid) || { fid: account.fid, username: account.username, display_name: account.display } : null)
/** Whether a profile link (a FID or a username) is the signed-in user. */
export const isMe = (id: string) => !!account?.fid && (id === String(account.fid) || id.toLowerCase() === account.username?.toLowerCase())
/** Casts this tab just sent, shown as "Posting…" until the node has indexed them. */
export const posting = new Map<string, Cast>()

// --- Farcaster Articles (article.ts) ---
// A node with farcasterorg/hypersnap#69 says in each /v2 cast whether it's part of an article (fromV2), so only a later
// part not in article Markdown needs its first cast asked about. On an older node a cast that could be one
// (maybeArticle) is looked up once in the node's /v1 API, four at a time. `parts` has the answers: the cast as an
// article's first or later part, or null. A failed lookup isn't kept.
const parts = new Map<string, Part | null>()
const asked = new Map<string, Promise<Part | null>>()
const lookups = queue(4)
const v1 = (path: string) =>
  fetch(settings.node + path).then(async (r) => {
    // the node answers a cast it doesn't have (or not by that FID) with 400 or 404
    if (r.status === 400 || r.status === 404) return null
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status })
    return JSON.parse(await r.text(), fids)
  })
const keepKnown = (hash: string, p: Part | null) => {
  if (parts.size >= 5000) parts.delete(parts.keys().next().value!)
  parts.set(hash, p)
}
/** What's known so far about `c` being part of an article: the Part, null when it isn't, undefined when not asked. */
export function articleNow(c: Cast): Part | null | undefined {
  if (parts.has(c.hash)) return parts.get(c.hash)
  if (c.article !== undefined) return c.article
  const x = fromV2(c)
  return x ? partNow(x) : maybeArticle(c) ? undefined : null
}
/** `c` as an article's first cast or a later part, or null. */
export function articleOf(c: Cast): Promise<Part | null> {
  const now = articleNow(c)
  if (now !== undefined) return Promise.resolve(now)
  let p = asked.get(c.hash)
  if (!p) {
    const x = fromV2(c)
    p = lookups(async () => (x ? classifyPart(v1, x, true) : classify(v1, await v1(`/v1/castById?fid=${c.author.fid}&hash=0x${c.hash}`)))).then((part) => {
      keepKnown(c.hash, part)
      return part
    }, () => null).finally(() => asked.delete(c.hash))
    asked.set(c.hash, p)
  }
  return p
}
export type ArticleRead = Article & { texts: (string | undefined)[] }
const articles = new Map<string, Promise<ArticleRead>>()
/** The whole article from its first cast, with each part's text as it reads (mentions put back). A complete one is
 *  kept for the page's life; one with parts missing (not all indexed yet, or still growing) a minute; a failure not. */
export function readArticle(root: Part): Promise<ArticleRead> {
  let p = articles.get(root.hash)
  if (!p) {
    p = loadArticle(v1, root as Part & { chain: NonNullable<Part['chain']> }).then(async (a) => {
      await loadUsers(a.parts.flatMap((x) => x?.mentions || []))
      return { ...a, texts: a.parts.map((x) => x && partText(x, (fid) => users.get(fid)?.username)) }
    })
    articles.set(root.hash, p)
    const drop = () => articles.get(root.hash) === p && articles.delete(root.hash)
    p.then((a) => (!a.complete || !root.chain?.count) && setTimeout(drop, 60e3), drop)
  }
  return p
}
/** An article this tab just published, known before the node has it. */
export function publishedArticle(parts: Part[]) {
  for (const x of parts) keepKnown(x.hash, x)
  articles.set(parts[0].hash, Promise.resolve({ parts, complete: true, texts: parts.map((x) => x.text) }))
}
