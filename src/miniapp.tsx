// Farcaster and Base mini apps. Each runs in a sandboxed iframe on its own origin and talks to us with
// postMessage, in the Comlink shape the official SDK (@farcaster/miniapp-sdk) speaks. Only the calls in
// `calls` are answered, with checked arguments; anything else is refused. Wallet requests go to the
// person's browser wallets (EIP-6963 for Ethereum, Wallet Standard for Solana), after the checks in
// guard.ts. Several apps can be open at once: one shows, the rest wait in the dock, and the ones left there a while
// go to sleep (sleep.ts): their frame is unloaded until they're opened again.
import { render, type ComponentChildren } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { formatUnits, parseUnits } from 'viem'
import { arbitrum, base, baseSepolia, celo, degen, mainnet, monad, optimism, polygon, unichain, zora } from 'viem/chains'
import { lang, t, tn } from './i18n.ts'
import { account, accounts as signedIn, alertsKept, getUser, go, myUser, read, safeUrl, save, setAccount, settings, updateAccount, type Cast, type User } from './api.ts'
import { base58, hex, SCOPES } from './fc.ts'
import { choices, pair, qr, WC, wcChoice, wcLive } from './wallet.ts'
import { checkWallet, READS, type KeyRequest, rpcError, SIGNS, signInCheck, siwf, tokenCall, typedRisk, UNLIMITED, WALLET_READS } from './guard.ts'
import { composeLink, givenEmbed, LOGO, nativeFid, proxied, queue, rpc } from './shared.ts'
import { allowance, approveTx, parseToken, quote, tokenInfo, transferTx, USDC, type Token, type TokenId } from './tokens.ts'
import { addAppAction, APP_PUSH, askPush, castActions, Choose, pushSubscription, fetchCast, handle, Icon, Img, isPinned, Menu, P, saveActions, shell, shortAddr as short, toast, togglePin, unfurl, useOn, WalletIcon, type CastAction, type Drafting } from './ui.tsx'
import { b64, custodyOf, signEvent } from './write.ts'
import { signSiwf } from './signin.ts'
import { awake, displaced, sleepers } from './sleep.ts'
import { answer, castCtx, fidArg, hashArg, inApp, linkArg, narrow, parseCall, QUILCAST_FID, userCtx } from './inline.ts'
import { isSaved, oneClick, oneClickPayload, shareHome } from './appsaved.ts'

// viem's default Polygon RPC now wants a key, so Polygon reads and sends go through publicnode
const POLYGON = { ...polygon, rpcUrls: { default: { http: ['https://polygon-bor-rpc.publicnode.com'] } } }
const CHAINS = Object.fromEntries([base, optimism, mainnet, arbitrum, POLYGON, celo, zora, unichain, monad, degen, baseSepolia].map((c) => [c.id, c]))

// --- Ethereum wallets ---

type Provider = { request: (a: { method: string; params?: unknown }) => Promise<any>; on?: (e: string, f: (x: any) => void) => void }
type Wallet = { name: string; icon: string; key: string; provider: Provider; address?: string; local?: string }
// declared before the wallet listeners below: extensions announce synchronously, while this module still loads
let update = () => {}
const wallets: Wallet[] = []
const add = (name: string, icon: string, key: string, provider: Provider) => {
  if (wallets.some((w) => w.provider === provider)) return
  const w: Wallet = { name: name.slice(0, 40) || 'Wallet', icon: /^data:image\//.test(icon) ? icon : '', key, provider }
  // WalletConnect stays last
  const wc = wallets.findIndex((x) => x.key === WC)
  wc < 0 ? wallets.push(w) : wallets.splice(wc, 0, w)
  // the person switched accounts in the wallet: apps using it follow
  provider.on?.('accountsChanged', (list: string[]) => {
    w.address = typeof list?.[0] === 'string' ? list[0].toLowerCase() : undefined
    for (const app of apps) if (app.wallet === w && app.connected) w.address ? emitEth(app, 'accountsChanged', [[w.address]]) : disconnect(app, false)
    update()
  })
  update()
}
addEventListener('eip6963:announceProvider', (e) => {
  const { info, provider } = (e as CustomEvent).detail || {}
  if (typeof provider?.request === 'function' && info) add(String(info.name || ''), String(info.icon || ''), String(info.rdns || info.name || ''), provider)
})
dispatchEvent(new Event('eip6963:requestProvider'))
// a wallet on another device, after the browser's own (wallet.ts hides it when Quilcast has no WalletConnect project)
if (choices().some((c) => c === wcChoice)) wallets.push({ name: wcChoice.name, icon: '', key: WC, provider: wcChoice.provider as Provider })
// wallets older than EIP-6963 only set window.ethereum
const anyWallet = () => {
  const p = (window as any).ethereum
  if (wallets.every((w) => w.key === WC) && typeof p?.request === 'function') add(p.isRabby ? 'Rabby' : p.isMetaMask ? 'MetaMask' : t('Browser wallet'), '', 'injected', p)
  return wallets.length > 0
}

// --- Solana wallets (Wallet Standard: Phantom, Solflare, Backpack, MetaMask…) ---

type SolWallet = { name: string; icon: string; chains: string[]; accounts: { address: string }[]; features: Record<string, any> }
const solWallets: SolWallet[] = []
const registerSol = (...ws: SolWallet[]) => {
  for (const w of ws) if (w?.features?.['standard:connect'] && Array.isArray(w.chains) && w.chains.some((c) => String(c).startsWith('solana:')) && !solWallets.includes(w)) solWallets.push(w)
  update()
  return () => {}
}
addEventListener('wallet-standard:register-wallet', (e) => {
  try {
    ;(e as CustomEvent).detail?.({ register: registerSol })
  } catch {}
})
dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register: registerSol } }))

// one wallet request at a time, so a chain switch and the request after it can't interleave with another app's
const serial = queue(1)

// what each app origin was allowed: its Ethereum wallet, its Solana wallet, the camera and microphone (and whether
// the person keeps it full screen)
type Kept = 'connected' | 'solana' | 'media' | 'full'
const allowed = (k: Kept) => read<Record<string, string>>(`quilcast:${k}`, {})
const allow = (k: Kept, origin: string, v: string | null) => {
  const all = allowed(k)
  v === null ? delete all[origin] : (all[origin] = v)
  save(`quilcast:${k}`, all)
}
const remembered = (app: App) => {
  const k = allowed('connected')
  return Object.hasOwn(k, app.origin) ? wallets.find((w) => w.key === k[app.origin]) : undefined
}

// --- open apps ---

export type AppMeta = { url: string; name?: string; icon?: string; splash?: string; bg?: string }
type Notice = { notificationId: string; title: string; body: string }
type Ask = { title: string; body: string; yes: string; extra?: () => ComponentChildren; at: number; done: (ok: boolean) => void }
type App = {
  id: number; url: string; origin: string; host: string; name: string; icon?: string; bg?: string
  // share: opened as a cast action (castShareUrl) on `cast`, rather than from its embed; draft: opened as a composer
  // action (composerActionUrl), from the post it fills in
  cast?: Cast; embed?: string; share?: boolean; draft?: Drafting; from?: string; notification?: Notice; frame?: HTMLIFrameElement; ready: boolean
  wallet?: Wallet; connected: boolean; chain: number; sol?: { wallet: SolWallet; account: { address: string } }; media: boolean
  button?: { text: string; loading: boolean; disabled: boolean; hidden: boolean }; back: boolean
  ask?: Ask; waiting?: string; stop?: () => void; uuid: string; pair?: { uri: string; img: string; cancel: () => void }
  // full: the window covers the page; monitor: set while the browser itself is full screen for it ("Fill the monitor"),
  // to whether it was full before
  full: boolean; monitor?: boolean
  // stuck: its frame hasn't loaded in STUCK (watch); tries: how many new frames Try again put in (retry);
  // loaded: the frame that fired load, so a slow one that never calls ready() isn't called stuck; watching: watch's timer
  stuck?: boolean; tries?: number; loaded?: HTMLIFrameElement; watching?: ReturnType<typeof setTimeout>
  // asleep: its frame is unloaded (sleep.ts); hidAt: when it last went into the dock
  asleep?: boolean; hidAt?: number; calls: number
  // before: the app on screen when this composer action opened, shown again when it closes
  before?: number
}
const apps: App[] = []
let shown: number | null = null
let ids = 0
let root: HTMLElement | undefined

// --- full screen ---
// Full screen is the window over the whole page, kept per app (wide screens; on a phone every window already is).
// "Fill the monitor" also makes the browser full screen, the page and not the app's frame, so the header and the dock
// stay; leaving it (Esc, the toggle, or showing another app) puts the window back as it was (fullscreenchange below).
const setFull = (app: App, on: boolean) => {
  if (!on && app.monitor !== undefined) return void document.exitFullscreen?.().catch(() => {})
  app.full = on
  allow('full', app.origin, on ? '1' : null)
  update()
}
const fillMonitor = (app: App) => {
  app.monitor = app.full
  app.full = true
  update()
  document.documentElement.requestFullscreen().catch(() => ((app.full = app.monitor!), (app.monitor = undefined), update()))
}
// showing another app, or none, takes the browser out of full screen
const leaveMonitor = (next: App | null) => {
  const app = apps.find((a) => a.id === shown)
  if (app && app !== next && app.monitor !== undefined && document.fullscreenElement) void document.exitFullscreen().catch(() => {})
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) return
  for (const app of apps) if (app.monitor !== undefined) ((app.full &&= app.monitor), (app.monitor = undefined))
  update()
})

/** An app in the middle of something (a call to us still running, a prompt, a wallet request, a pairing) or that may
 *  be using the camera and microphone never sleeps. */
const busy = (app: App) => !!(app.calls || app.ask || app.pair || app.waiting || app.media)
/** Unload the frames of the apps that waited in the dock too long (all of them when `all`); their dock icons stay. */
function nap(all = false) {
  const tired = sleepers(apps, shown, Date.now(), awake(narrow() || inApp), busy, all)
  // a sleeping app's page is gone: messages from its old frame are ignored, and it shows its splash when it wakes
  for (const app of tired) (app.asleep = true), (app.frame = undefined), (app.ready = false), (app.stuck = false), (app.loaded = undefined), (app.button = undefined), (app.back = false)
  tired.length && update()
}
// a phone may kill a page in the background that holds too much, so everything waiting in the dock sleeps first
addEventListener('visibilitychange', () => document.hidden && (narrow() || inApp) && nap(true))

const show = (app: App | null) => {
  // whatever takes the screen from a composer action (another app's viewProfile, a notification's app) closes it, so
  // its composer unlocks and keeps its draft (sleep.ts displaced); `app` takes the screen, not the action's `before`
  const action = displaced(apps, shown, app)
  if (action) (action.before = undefined), close(action)
  leaveMonitor(app)
  const was = apps.find((a) => a.id === shown)
  if (was && was !== app) was.hidAt = Date.now()
  // a sleeping app loads again, from its splash
  if (app) app.asleep = false
  shown = app?.id ?? null
  nap()
  update()
}

/** Open a mini app, or bring it forward if it's already open. */
export function launch(m: AppMeta, ctx: { cast?: Cast; embed?: string; share?: boolean; draft?: Drafting; from?: string; notification?: Notice } = {}) {
  const url = safeUrl(m.url)
  if (!url?.startsWith('https://')) return toast("That mini app isn't on a secure (https) address.")
  const { origin, host } = new URL(url)
  const open = apps.find((a) => a.url === url && !a.draft)
  // a composer action's address is the same from every post, so one already open starts over with this one; and one
  // composer action at a time, since another stays hidden under the composer
  if (ctx.draft) apps.filter((a) => a.draft).forEach(close)
  else if (open && !open.draft) return show(open)
  if (!root) render(<Host />, (root = document.body.appendChild(document.createElement('div')))), setInterval(nap, 30_000)
  const bg = /^#[0-9a-f]{3,8}$/i.test(m.bg || '') ? m.bg : undefined
  const app: App = {
    id: ++ids, url, origin, host, name: (m.name || host).slice(0, 60), icon: safeUrl(m.splash) || safeUrl(m.icon), bg, ...ctx,
    ready: false, connected: false, chain: base.id, media: Object.hasOwn(allowed('media'), origin), back: false, uuid: crypto.randomUUID(), calls: 0,
    full: Object.hasOwn(allowed('full'), origin), before: ctx.draft ? shown ?? undefined : undefined,
  }
  app.wallet = remembered(app) || wallets.find((w) => w.key === read('quilcast:wallet', '')) || wallets[0]
  apps.push(app)
  app.draft?.open(true)
  show(app)
}

/** Open a link as a mini app, using its embed metadata (name, icon, splash) when it has some. */
export async function launchUrl(url: string, from?: string, notification?: Notice) {
  const d = await unfurl(url)
  launch(d?.app ? { ...d.app, icon: d.icon, url: notification ? url : d.app.url } : { url: d?.url || url, name: d?.title, icon: d?.icon }, { from, notification })
}

/** The composer a composer action was opened from is gone (the cast went out, or it was closed), and so is the action. */
export const dropDraft = (d: Drafting) => apps.filter((a) => a.draft === d).forEach(close)

function close(app: App) {
  if (!apps.includes(app)) return
  app.ask?.done(false)
  if (shown === app.id) leaveMonitor(null)
  apps.splice(apps.indexOf(app), 1)
  app.draft?.open(false)
  // a composer action gives the screen back to the app that was on it (one whose composeCast opened the composer)
  const back = shown === app.id && apps.find((a) => a.id === app.before)
  if (shown === app.id) shown = null
  back ? show(back) : update()
}
// Chrome won't load a frame at the same address as its ancestors, so each Quilcast in Quilcast gets its own
const src = (app: App) => {
  if (app.origin !== location.origin) return app.url
  const u = new URL(app.url)
  u.searchParams.set('in', app.uuid.slice(0, 8))
  return u.href
}
const reload = (app: App) => app.frame && ((app.ready = false), (app.loaded = undefined), (app.frame.src = src(app)), watch(app, app.frame), update())
// a frame that never loads (its address doesn't resolve, the browser blocks it, the request hangs) fires no load event,
// so the splash would stay forever: past STUCK from the frame's start, the splash says so and offers to try again
const STUCK = 15_000
// (one timer per app: a new frame or a reload starts it over)
const watch = (app: App, f: HTMLIFrameElement) => {
  clearTimeout(app.watching)
  app.stuck = false
  app.watching = setTimeout(() => void (app.frame === f && !app.ready && app.loaded !== f && ((app.stuck = true), update())), STUCK)
}
// Try again puts in a new frame: Firefox leaves one whose load failed blank, and setting the same src doesn't reload it
const retry = (app: App) => ((app.tries = (app.tries || 0) + 1), (app.ready = false), (app.stuck = false), update())

const post = (app: App, m: unknown) => {
  try {
    app.frame?.contentWindow?.postMessage(m, app.origin)
  } catch {}
}
const emit = (app: App, event: Record<string, unknown>) => post(app, { type: 'frameEvent', event })
const emitEth = (app: App, event: string, params: unknown[]) => post(app, { type: 'frameEthProviderEvent', event, params })

/** Prompts (wallet or ours) only for the app on screen, so one in the background can't pose as the one you're using. */
const foreground = (app: App) => {
  if (shown !== app.id || document.hidden) throw rpcError(4100, `Open ${app.name} to continue.`)
}
/** Ask the person something on top of the app; resolves true for the yes button. */
const ask = (app: App, a: Omit<Ask, 'done' | 'at'>) =>
  new Promise<boolean>((resolve) => {
    if (app.ask) return resolve(false)
    app.ask = { ...a, at: Date.now(), done: (ok) => ((app.ask = undefined), update(), resolve(ok)) }
    update()
  })
async function waitFor<T>(app: App, label: string, f: () => Promise<T>) {
  app.waiting = label
  update()
  try {
    return await f()
  } finally {
    app.waiting = undefined
    update()
  }
}
const declined = () => rpcError(4001, 'You declined.')

// --- the Ethereum wallet the app sees ---

/** Show a WalletConnect QR code over the app until the wallet pairs, or the person cancels. */
async function scan(app: App) {
  foreground(app)
  let cancel = () => {}
  const stop = new Promise<never>((_, no) => (cancel = () => no(declined())))
  // a cancelled pairing carries on unseen until it expires, so its failure is caught here
  const paired = pair(async (uri) => ((app.pair = uri ? { uri, img: await qr(uri), cancel } : undefined), update()))
  paired.catch(() => {})
  try {
    await Promise.race([paired, stop])
  } finally {
    app.pair = undefined
    update()
  }
}

async function useWallet(app: App, w: Wallet) {
  // ponytail: a new pairing replaces the old session, so a WalletConnect sign-in on another address loses its wallet
  if (w.key === WC && !(await wcLive(app.chain))) await scan(app)
  const [a] = await waitFor(app, t('Check {wallet}', { wallet: w.name }), () => serial(() => w.provider.request({ method: 'eth_requestAccounts' })))
  if (typeof a !== 'string') throw rpcError(4001, 'The wallet shared no address.')
  w.address = a.toLowerCase()
  app.wallet = w
  app.connected = true
  save('quilcast:wallet', w.key)
  allow('connected', app.origin, w.key)
  emitEth(app, 'accountsChanged', [[w.address]])
  update()
  return [w.address]
}

/** `forget` drops the app's permission too; a wallet that just locked keeps it. */
function disconnect(app: App, forget = true) {
  forget && allow('connected', app.origin, null)
  app.connected = false
  emitEth(app, 'accountsChanged', [[]])
  update()
}

/** The person picked another wallet for this app. */
const pick = (app: App, w: Wallet) => (app.connected ? useWallet(app, w).catch((e) => toast(e.message)) : ((app.wallet = w), update()))

async function accounts(app: App) {
  // an app allowed before gets the address back without a prompt, if the wallet still shares it with us
  const w = !app.connected && remembered(app)
  // a WalletConnect session that can't reach the app's chain waits for the connect, which pairs a new one
  if (w && (w.key !== WC || (await wcLive(app.chain)))) {
    const [a] = await serial(() => w.provider.request({ method: 'eth_accounts' })).catch(() => [])
    if (typeof a === 'string') (w.address = a.toLowerCase()), (app.wallet = w), (app.connected = true), update()
  }
  return app.connected && app.wallet?.address ? [app.wallet.address] : []
}

async function connect(app: App) {
  if (app.connected && app.wallet?.address) return [app.wallet.address]
  foreground(app)
  if (!anyWallet()) throw rpcError(4100, 'No wallet found in this browser. Install one like MetaMask or Rabby.')
  const known = remembered(app)
  if (known) return useWallet(app, known)
  app.wallet ||= wallets[0]
  const ok = await ask(app, {
    title: t('Connect a wallet to {name}?', { name: app.name }), yes: t('Connect'),
    body: t('{host} will see your wallet address and can ask your wallet to sign or send. Your wallet asks you each time.', { host: app.host }),
    extra: () => <Choose list={wallets} value={app.wallet} set={(w) => (app.wallet = w)} />,
  })
  if (!ok || !app.wallet) throw declined()
  return useWallet(app, app.wallet)
}

const toHex = (n: number) => '0x' + n.toString(16)
const chainOf = (v: unknown) => {
  if (typeof v !== 'string' || !/^0x[0-9a-f]{1,12}$/i.test(v)) throw rpcError(-32602, 'Invalid chain id.')
  return parseInt(v, 16)
}
const live = (app: App) => {
  const w = app.connected ? app.wallet : undefined
  if (!w?.address) throw rpcError(4100, 'Connect a wallet first.')
  return w
}

/** Put the wallet on `chain` before it signs or sends; each app keeps its own chain. */
async function align(w: Wallet, chain: number) {
  if (Number(await w.provider.request({ method: 'eth_chainId' })) === chain) return
  try {
    await w.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chain) }] })
  } catch (e: any) {
    const c = CHAINS[chain]
    if (!c || (e?.code !== 4902 && !/unrecognized|unknown chain|not been added/i.test(e?.message))) throw e
    await w.provider.request({ method: 'wallet_addEthereumChain', params: [{ chainId: toHex(c.id), chainName: c.name, nativeCurrency: c.nativeCurrency, rpcUrls: c.rpcUrls.default.http, blockExplorerUrls: c.blockExplorers && [c.blockExplorers.default.url] }] })
  }
}

async function publicRpc(chain: number, method: string, params: unknown[]) {
  const c = CHAINS[chain]
  if (!c) throw rpcError(4901, 'Quilcast has no RPC for that chain.')
  // a node's error answer carries a code; a network failure goes on as it is
  return rpc(c.rpcUrls.default.http[0], method, params).catch((e) => {
    throw 'code' in e ? rpcError(typeof e.code === 'number' ? e.code : -32603, String(e.message || 'RPC error')) : e
  })
}

async function setChain(app: App, id: number, method: string, params: unknown[]) {
  // chains we know switch on our side; others exist only in the wallet, so it has to agree
  if (!CHAINS[id]) {
    foreground(app)
    const w = live(app)
    await waitFor(app, t('Check {wallet}', { wallet: w.name }), () => serial(() => w.provider.request({ method, params })))
  }
  if (app.chain !== id) (app.chain = id), emitEth(app, 'chainChanged', [toHex(id)])
  return null
}

/** A Sign-In message for another site than the app's own: the person decides. */
const confirmSite = (app: App, site: string) =>
  ask(app, { title: t('Sign in to {site}?', { site }), yes: t('Continue'), body: t('{host} wants your wallet to sign you in to {site}, which is a different site. Continue only if you trust {name} with your account there.', { host: app.host, site, name: app.name }) })

/** The signed-in account a key add is for: only its custody may sign one (guard.ts checkWallet). */
const custodian = () => ({ fid: account?.fid, custody: account?.wallet || account?.custody })
/** checkWallet for a signature `app` asks of `address`. A key add from a wallet that isn't the custody is refused
 *  with only a no for the app, so the person hears here how they could approve it. */
function check(app: App, address: string, method: string, params: any[]) {
  try {
    return SIGNS.has(method) ? checkWallet(app.host, address, method, params, custodian()) : undefined
  } catch (e: any) {
    if (e?.custody) {
      const user = handle(myUser()!)
      toast(account?.custody && !account.wallet && !settings.custodyWallet
        ? t('{name} asked to add a key to @{user}, which only your custody wallet can approve. To use it in mini apps, turn on Custody wallet in Settings → Wallets.', { name: app.name, user })
        : t('{name} asked to add a key to @{user}, which only your custody wallet ({wallet}) can approve. Connect that wallet to {name} to go on.', { name: app.name, user, wallet: short(custodian().custody!) }))
    }
    throw e
  }
}
/** A Hypersnap key add (guard.ts keyRequest): whoever holds the key acts as the account, so this is the loudest prompt. */
async function confirmKey(app: App, k: KeyRequest) {
  // what the key may sign, in words (fc.ts MT, guard.ts KEY_SCOPES)
  const casts = t('post and delete casts'), likes = t('like and recast'), follows = t('follow and unfollow'), verified = t('add and remove verified wallets')
  const words: Record<number, string> = { 1: casts, 2: casts, 3: likes, 4: likes, 5: follows, 6: follows, 14: t('replace your whole follow list'), 7: verified, 8: verified, 11: t('edit your profile'), 12: t('add username proofs'), 13: t('act in frames'), 15: t('lend your storage') }
  const rows: [string, string][] = [[t('Key'), k.key], [t('Permissions'), [...new Set(k.scopes.map((s) => words[s]))].join(', ')], [t('Expires'), tn(Math.ceil(k.ttl / 86400), 'After {n} day unused', 'After {n} days unused')]]
  const more = k.scopes.some((s) => !SCOPES.includes(s))
  const body = t("{host} asks your custody wallet to add a key to @{user}. Whoever holds that key can do what's listed here as you, anywhere, until it's removed, and Quilcast can't remove it for you. Only approve this for an app you trust.", { host: app.host, user: handle(myUser()!) })
  const ok = await ask(app, {
    title: t('Let {name} act as your account?', { name: app.name }), yes: t('Add key'), body,
    extra: () => <Preview rows={rows} warn={more ? t('This key can sign more than Quilcast lets its own keys sign.') : undefined} />,
  })
  // Hypersnap takes key nonces only rising, so Quilcast's own next key add goes above this one (write.ts). Kept on
  // yes rather than once signed: a wallet can still sign after Quilcast stopped waiting, and a higher nonce costs nothing
  const a = ok && signedIn.find((x) => x.fid === k.fid)
  if (a && k.nonce > (a.nonce || 0)) updateAccount({ ...a, nonce: k.nonce })
  return ok
}

async function eth(app: App, r: any): Promise<unknown> {
  const method = r?.method
  const params = Array.isArray(r?.params) ? r.params : []
  if (typeof method !== 'string') throw rpcError(-32600, 'Invalid request.')
  if (method === 'eth_chainId') return toHex(app.chain)
  if (method === 'net_version') return String(app.chain)
  if (method === 'eth_accounts') return accounts(app)
  if (method === 'eth_requestAccounts') return connect(app)
  if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return setChain(app, chainOf(params[0]?.chainId), method, [params[0]])
  if (READS.has(method) && CHAINS[app.chain]) return publicRpc(app.chain, method, params)
  if (!READS.has(method) && !SIGNS.has(method) && !WALLET_READS.has(method)) throw rpcError(4200, `Quilcast doesn't let mini apps use ${method}.`)
  const w = live(app)
  if (w.local) return local(app, w, method, params)
  if (WALLET_READS.has(method)) return serial(() => w.provider.request({ method, params }))
  // signing, sending, and reads on a chain only the wallet knows
  foreground(app)
  const site = check(app, w.address!, method, params)
  if (site && !(await (typeof site === 'string' ? confirmSite(app, site) : confirmKey(app, site)))) throw declined()
  // a key add is signed as rebuilt (what the prompt showed), on its own chain like Quilcast's own (wallet.ts)
  const [chain, sent] = typeof site === 'object' ? [site.typed.domain.chainId, [params[0], JSON.stringify(site.typed)]] : [app.chain, params]
  return waitFor(app, t('Check {wallet}: {host} asked for this', { wallet: w.name, host: app.host }), () => serial(async () => (await align(w, chain), w.provider.request({ method, params: sent }))))
}

// --- the Quilcast wallet (src/vault.ts): keys kept in this browser, so Quilcast asks before each signature ---

const vault = () => import('./vault.ts')
/** The wallets from Settings, listed first (so a new app offers them first), each with a provider that only answers
 *  who it is; signing goes through local() with the app in hand, to ask on top of it. */
async function syncLocal() {
  const list = (await vault()).walletList()
  for (const w of wallets.filter((x) => x.local && !list.some((e) => e.id === x.local))) {
    wallets.splice(wallets.indexOf(w), 1)
    for (const app of apps) if (app.wallet === w) app.connected ? disconnect(app, true) : (app.wallet = undefined)
  }
  list.forEach((e, i) => {
    const had = wallets.find((x) => x.local === e.id)
    if (had) return void (had.name = e.name)
    const address = e.address.toLowerCase()
    const provider: Provider = {
      request: async ({ method }) => {
        if (method === 'eth_accounts' || method === 'eth_requestAccounts') return [address]
        throw rpcError(4200, "The Quilcast wallet can't do that here.")
      },
    }
    wallets.splice(i, 0, { name: e.name, icon: LOGO_ICON, key: `quilcast:${e.id}`, provider, address, local: e.id })
  })
  update()
}
addEventListener('wallets', () => void syncLocal())

const batches = new Map<string, { chain: number; hashes: `0x${string}`[] }>()
const textOf = (m: string) => {
  if (!/^0x([0-9a-f]{2})*$/i.test(m)) return m
  const s = new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(m.slice(2).match(/../g) || [], (h) => parseInt(h, 16)))
  // bytes that aren't text (control characters, or not UTF-8 at all) stay hex
  return /[\u0000-\u0008\u000e-\u001f\ufffd]/.test(s) ? m : s
}
const Preview = ({ rows, text, warn }: { rows: [string, string][]; text?: string; warn?: string }) => (
  <div class="sign-preview">
    {warn && <p class="warn">{warn}</p>}
    {rows.map(([k, v]) => <div class="sign-row"><span>{k}</span><b>{v}</b></div>)}
    {text && <pre>{text.length > 4000 ? text.slice(0, 4000) + '…' : text}</pre>}
  </div>
)

async function local(app: App, w: Wallet, method: string, params: any[]): Promise<unknown> {
  const chain = CHAINS[app.chain]
  if (method === 'wallet_getCapabilities') return {}
  if (method === 'wallet_getCallsStatus') {
    const c = batches.get(String(params[0]))
    if (!c) throw rpcError(5730, 'Unknown call batch.')
    const receipts = await Promise.all(c.hashes.map((h) => publicRpc(c.chain, 'eth_getTransactionReceipt', [h])))
    const done = receipts.every(Boolean)
    return { version: '2.0.0', id: params[0], chainId: toHex(c.chain), atomic: false, status: done ? (receipts.every((r: any) => r.status === '0x1') ? 200 : 500) : 100, receipts: done ? receipts : [] }
  }
  if (method === 'wallet_watchAsset') return true
  foreground(app)
  const site = check(app, w.address!, method, params)
  const m = await vault()
  if (typeof site === 'object') {
    if (!(await confirmKey(app, site))) throw declined()
    const { EIP712Domain: _, ...types } = site.typed.types
    return (await m.signerOf(w.local!)).signTypedData({ ...site.typed, types } as any)
  }
  if (!chain) throw rpcError(4901, "The Quilcast wallet doesn't work on that chain.")
  if (site && !(await confirmSite(app, site))) throw declined()
  const wallet: [string, string] = [t('Wallet'), `${w.name} · ${short(w.address!)}`]
  const money = (v: unknown) => `${formatUnits(BigInt((v as string) || 0), chain.nativeCurrency.decimals)} ${chain.nativeCurrency.symbol}`
  const ok = (title: string, rows: [string, string][], o: { text?: string; warn?: string; yes?: string } = {}) =>
    ask(app, { title, body: t('{host} asks the Quilcast wallet for this. Only approve what you expect.', { host: app.host }), yes: o.yes || t('Sign'), extra: () => <Preview rows={[wallet, ...rows]} text={o.text} warn={o.warn} /> })
  const take = t('This lets someone else take your tokens without asking again.')
  if (method === 'personal_sign') {
    const msg = String(params[0] ?? '')
    const text = textOf(msg)
    // bytes that aren't text (a hash, say) can be a signature for anything
    const blind = text === msg && /^0x./i.test(msg)
    if (!(await ok(t('Sign a message?'), [], { text, warn: blind ? t("This message can't be read. Only sign it if you know exactly what it is.") : undefined }))) throw declined()
    return (await m.signerOf(w.local!)).signMessage({ message: /^0x([0-9a-f]{2})*$/i.test(msg) ? { raw: msg as `0x${string}` } : msg })
  }
  if (method === 'eth_signTypedData_v4') {
    const data = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1]
    const { EIP712Domain: _, ...types } = data?.types || {}
    // the domain's name is whatever the app wrote, so it's shown as the contract's name next to its address, not as a site
    const d = data?.domain || {}
    const risk = typedRisk(data)
    const rows: [string, string][] = [
      [t('Contract'), [d.name, d.verifyingContract && short(String(d.verifyingContract))].filter(Boolean).join(' · ') || '?'],
      ...(d.chainId !== undefined ? [[t('Network'), CHAINS[Number(d.chainId)]?.name || String(d.chainId)] as [string, string]] : []),
      [t('Type'), String(data?.primaryType)],
      ...(risk?.spender ? [[t('Approves'), short(risk.spender)] as [string, string]] : []),
    ]
    const warn = risk?.kind === 'permit' ? take : risk?.kind === 'listing' ? t('This puts your NFTs up for sale. Check the price before you sign.') : undefined
    if (!(await ok(t('Sign this data?'), rows, { text: JSON.stringify(data?.message, null, 2), warn }))) throw declined()
    return (await m.signerOf(w.local!)).signTypedData({ domain: data.domain, types, primaryType: data.primaryType, message: data.message })
  }
  const send = async (txs: { to?: string; data?: string; value?: string; gas?: string }[]) => {
    const { createWalletClient, http } = await import('viem')
    const client = createWalletClient({ account: await m.signerOf(w.local!), chain, transport: http(chain.rpcUrls.default.http[0]) })
    const hashes: `0x${string}`[] = []
    for (const tx of txs) hashes.push(await client.sendTransaction({ chain, to: tx.to as `0x${string}`, data: tx.data as `0x${string}` | undefined, value: BigInt(tx.value || 0), ...(tx.gas && { gas: BigInt(tx.gas) }) }))
    return hashes
  }
  // a token call is spelled out (who gets what, who may take what), since "68 bytes" hides an unlimited approval
  const describe = async (tx: { to?: string; data?: string; value?: string }): Promise<{ rows: [string, string][]; warn?: string }> => {
    const c = tokenCall(tx.data)
    const value: [string, string][] = c && !BigInt(tx.value || 0) ? [] : [[t('Amount'), money(tx.value)]]
    if (!c || (c.kind === 'approveAll' && !c.args[1]))
      return { rows: [[t('To'), tx.to ? short(tx.to) : t('New contract')], ...value, ...(tx.data && tx.data !== '0x' ? [[t('Data'), t('{n} bytes', { n: (tx.data.length - 2) / 2 })] as [string, string]] : [])] }
    const at = String(c.kind === 'approve2' ? c.args[0] : tx.to)
    const tk = await info({ chain: app.chain, address: at as `0x${string}` }).catch(() => null)
    // an approval this big is for everything you'll ever hold; a transfer's number is what moves (an NFT's id, say)
    const amount = (n: unknown, cap = false) => (cap && (n as bigint) >= UNLIMITED ? t('Unlimited') : tk ? fmt(n as bigint, tk) : String(n))
    const token: [string, string] = [t('Token'), tk ? `${tk.symbol} · ${short(at)}` : short(at)]
    const [a, b, n] = c.kind === 'approve2' ? c.args.slice(1) : c.args
    if (c.kind === 'transfer') return { rows: [token, [t('Sends'), amount(b)], [t('To'), short(String(a))], ...value] }
    if (c.kind === 'move') return { rows: [token, [t('Sends'), amount(n)], [t('From'), short(String(a))], [t('To'), short(String(b))], ...value] }
    // an approval of 0 takes one back
    return { rows: [token, [t('Approves'), short(String(a))], [t('Up to'), c.kind === 'approveAll' ? t('Unlimited') : amount(b, true)], ...value], warn: c.kind === 'approveAll' || (b as bigint) > 0n ? take : undefined }
  }
  if (method === 'eth_sendTransaction') {
    const tx = params[0] || {}
    const { rows, warn } = await describe(tx)
    if (!(await ok(t('Send this transaction?'), [[t('Network'), chain.name], ...rows], { warn, yes: t('Send') }))) throw declined()
    return (await waitFor(app, t('Sending…'), () => send([tx])))[0]
  }
  if (method === 'wallet_sendCalls') {
    const list: any[] = Array.isArray(params[0]?.calls) ? params[0].calls : []
    if (!list.length) throw rpcError(-32602, 'No calls.')
    if (params[0]?.chainId && Number(params[0].chainId) !== app.chain) throw rpcError(4901, 'Switch to that chain first.')
    const each = await Promise.all(list.map(describe))
    const rows = each.flatMap((d, i) => d.rows.map(([k, v]) => [`${i + 1}. ${k}`, v] as [string, string]))
    if (!(await ok(list.length > 1 ? t('Send {n} transactions?', { n: list.length }) : t('Send this transaction?'), [[t('Network'), chain.name], ...rows], { warn: each.find((d) => d.warn)?.warn, yes: t('Send') }))) throw declined()
    const hashes = await waitFor(app, t('Sending…'), () => send(list))
    const id = crypto.randomUUID()
    batches.set(id, { chain: app.chain, hashes })
    return { id }
  }
  throw rpcError(4200, "The Quilcast wallet can't do that here.")
}

// --- Solana ---

const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

async function useSol(app: App, w: SolWallet) {
  const r: any = await waitFor(app, t('Check {wallet}', { wallet: w.name }), () => w.features['standard:connect'].connect())
  const acct = r?.accounts?.[0] || w.accounts?.[0]
  if (typeof acct?.address !== 'string') throw rpcError(4001, 'The wallet shared no address.')
  app.sol = { wallet: w, account: acct }
  allow('solana', app.origin, w.name)
  update()
  return { publicKey: acct.address }
}

async function sol(app: App, r: any) {
  const method = r?.method
  if (method === 'connect') {
    if (app.sol) return { publicKey: app.sol.account.address }
    foreground(app)
    if (!solWallets.length) throw new Error('No Solana wallet found in this browser. Install one like Phantom.')
    const k = allowed('solana')
    const known = Object.hasOwn(k, app.origin) && solWallets.find((w) => w.name === k[app.origin])
    if (known) return useSol(app, known)
    let w = solWallets[0]
    const ok = await ask(app, { title: t('Connect a Solana wallet to {name}?', { name: app.name }), yes: t('Connect'), body: t('{host} will see your Solana address and can ask your wallet to sign. Your wallet asks you each time.', { host: app.host }), extra: () => <Choose list={solWallets} value={w} set={(x) => (w = x)} /> })
    if (!ok) throw declined()
    return useSol(app, w)
  }
  foreground(app)
  const s = app.sol
  if (!s) throw rpcError(4100, 'Connect a Solana wallet first.')
  const feature = (name: string) => s.wallet.features[name] || Promise.reject(rpcError(4200, `${s.wallet.name} can't do that.`))
  const label = t('Check {wallet}: {host} asked for this', { wallet: s.wallet.name, host: app.host })
  if (method === 'signMessage') {
    const text = String(r.params?.message ?? '').slice(0, 10000)
    const site = signInCheck(app.host, text)
    if (site && !(await confirmSite(app, site))) throw declined()
    const [out] = await waitFor(app, label, async () => (await feature('solana:signMessage')).signMessage({ account: s.account, message: new TextEncoder().encode(text) }))
    return { signature: base58(out.signature) }
  }
  const tx = r.params?.transaction
  if (typeof tx !== 'string' || tx.length > 20000) throw new Error('Invalid transaction.')
  const transaction = unb64(tx)
  if (method === 'signTransaction') {
    const [out] = await waitFor(app, label, async () => (await feature('solana:signTransaction')).signTransaction({ account: s.account, transaction, chain: 'solana:mainnet' }))
    return { signedTransaction: b64(out.signedTransaction) }
  }
  if (method === 'signAndSendTransaction') {
    const [out] = await waitFor(app, label, async () => (await feature('solana:signAndSendTransaction')).signAndSendTransaction({ account: s.account, transaction, chain: 'solana:mainnet' }))
    return { signature: base58(out.signature) }
  }
  throw rpcError(4200, `Quilcast doesn't support ${method}.`)
}

// --- tokens ---

const amountOk = (v: unknown) => typeof v === 'string' && /^\d{1,78}$/.test(v) && BigInt(v) > 0n
const info = (t: TokenId) => {
  const c = CHAINS[t.chain]
  if (!c) throw new Error('Quilcast has no RPC for that chain.')
  return tokenInfo((m, p) => publicRpc(t.chain, m, p), t, c.nativeCurrency)
}
const fmt = (n: bigint, t: Token) => `${Number(formatUnits(n, t.decimals)).toLocaleString(lang, { maximumFractionDigits: 6 })} ${t.symbol}`
const Field = ({ label, value, set, ph }: { label: string; value: string; set: (v: string) => void; ph?: string }) => (
  <label class="field"><span>{label}</span><input value={value} placeholder={ph} onInput={(e) => set(e.currentTarget.value.trim())} /></label>
)

/** Wait until a transaction is mined, so the next one (a swap after its approval) sees it. */
async function mined(chain: number, hash: string) {
  for (let i = 0; i < 60; i++) {
    const r = await publicRpc(chain, 'eth_getTransactionReceipt', [hash]).catch(() => null)
    if (r) return r.status === '0x1' ? r : Promise.reject(new Error('The approval failed on chain.'))
    await new Promise((x) => setTimeout(x, 2000))
  }
  throw new Error('The approval is taking too long.')
}

const sendOn = (app: App, w: Wallet, chain: number, tx: { to: string; data: string; value: string; gas?: string }) => {
  // the same rules as any request from the app (no Farcaster contracts)
  checkWallet(app.host, w.address!, 'eth_sendTransaction', [{ from: w.address, ...tx }])
  return waitFor(app, t('Check {wallet}', { wallet: w.name }), () => serial(async () => (await align(w, chain), w.provider.request({ method: 'eth_sendTransaction', params: [{ from: w.address, ...tx }] })))) as Promise<string>
}
const failed = (e: any, kind: 'send_failed' | 'swap_failed') =>
  e?.code === 4001 ? { success: false, reason: 'rejected_by_user' } : { success: false, reason: kind, error: { error: kind, message: String(e?.message || e).slice(0, 300) } }

async function sendToken(app: App, o: any = {}) {
  foreground(app)
  try {
    const tk = await info(parseToken(o.token ?? 'eip155:8453/slip44:60'))
    let to = typeof o.recipientAddress === 'string' && /^0x[0-9a-f]{40}$/i.test(o.recipientAddress) ? o.recipientAddress.toLowerCase() : ''
    let who = to
    if (!to && Number.isSafeInteger(o.recipientFid) && o.recipientFid > 0) {
      const u = (await getUser(o.recipientFid)) as User & { verified_addresses?: { primary?: { eth_address?: string }; eth_addresses?: string[] } }
      to = u.verified_addresses?.primary?.eth_address || u.verified_addresses?.eth_addresses?.[0] || ''
      if (!to) throw new Error(t('@{name} has no verified Ethereum address.', { name: handle(u) }))
      who = `@${handle(u)} (${short(to)})`
    }
    const form = { amount: amountOk(o.amount) ? formatUnits(BigInt(o.amount), tk.decimals) : '', to }
    const ok = await ask(app, {
      title: t('Send {symbol}?', { symbol: tk.symbol }), yes: t('Send'),
      body: who
        ? t('{host} asked to send {symbol} on {chain} to {who}. Your wallet asks you to confirm.', { host: app.host, symbol: tk.symbol, chain: CHAINS[tk.chain].name, who })
        : t('{host} asked to send {symbol} on {chain}. Your wallet asks you to confirm.', { host: app.host, symbol: tk.symbol, chain: CHAINS[tk.chain].name }),
      extra: () => <>{!who && <Field label={t('To (address)')} value={form.to} set={(v) => (form.to = v)} ph="0x…" />}<Field label={t('Amount ({symbol})', { symbol: tk.symbol })} value={form.amount} set={(v) => (form.amount = v)} ph="0.0" /></>,
    })
    if (!ok) return { success: false, reason: 'rejected_by_user' }
    if (!/^0x[0-9a-f]{40}$/i.test(form.to)) throw new Error('That address is not valid.')
    const amount = parseUnits(form.amount || '0', tk.decimals)
    if (amount <= 0n) throw new Error('Enter an amount.')
    await connect(app)
    return { success: true, send: { transaction: await sendOn(app, live(app), tk.chain, transferTx(tk, form.to, amount)) } }
  } catch (e: any) {
    e?.code !== 4001 && toast(e.message)
    return failed(e, 'send_failed')
  }
}

async function swapToken(app: App, o: any = {}) {
  foreground(app)
  try {
    const buyId = o.buyToken ? parseToken(o.buyToken) : undefined
    const sellId = o.sellToken ? parseToken(o.sellToken) : { chain: buyId?.chain ?? base.id }
    const buyAt = buyId || (USDC[sellId.chain] ? { chain: sellId.chain, address: USDC[sellId.chain] } : null)
    if (!buyAt) throw new Error('Pick a token to buy.')
    const [sell, buy] = await Promise.all([info(sellId), info(buyAt)])
    const [from] = await connect(app)
    let amount = amountOk(o.sellAmount) ? BigInt(o.sellAmount) : 0n
    if (!amount) {
      const form = { amount: '' }
      if (!(await ask(app, { title: t('Swap {sell} for {buy}', { sell: sell.symbol, buy: buy.symbol }), yes: t('Get a quote'), body: t('How much {symbol} do you want to sell?', { symbol: sell.symbol }), extra: () => <Field label={t('Amount ({symbol})', { symbol: sell.symbol })} value={form.amount} set={(v) => (form.amount = v)} ph="0.0" /> })))
        return { success: false, reason: 'rejected_by_user' }
      amount = parseUnits(form.amount || '0', sell.decimals)
      if (amount <= 0n) throw new Error('Enter an amount.')
    }
    const q = await waitFor(app, t('Finding a swap route…'), () => quote(sell, buy, amount, from))
    const ok = await ask(app, {
      title: t('Swap {sell} for {buy}?', { sell: sell.symbol, buy: buy.symbol }), yes: t('Swap'),
      body: t('Sell {sell} and get about {buy} (at least {min}), routed by LI.FI. {host} asked for this swap; your wallet asks you to confirm.', { sell: fmt(amount, sell), buy: fmt(q.toAmount, buy), min: fmt(q.toAmountMin, buy), host: app.host }),
    })
    if (!ok) return { success: false, reason: 'rejected_by_user' }
    const w = live(app)
    const transactions: string[] = []
    // a token needs an approval for exactly this amount first, to LI.FI's contract only
    if (sell.address && (await allowance((m, p) => publicRpc(sell.chain, m, p), sell, from)) < amount) {
      transactions.push(await sendOn(app, w, sell.chain, approveTx(sell, amount)))
      await waitFor(app, t('Waiting for the approval…'), () => mined(sell.chain, transactions[0]))
    }
    transactions.push(await sendOn(app, w, sell.chain, q.tx))
    return { success: true, swap: { transactions } }
  } catch (e: any) {
    e?.code !== 4001 && toast(e.message)
    return failed(e, 'swap_failed')
  }
}

function viewToken(app: App, o: any = {}) {
  foreground(app)
  const t = parseToken(o.token)
  const c = CHAINS[t.chain]
  const site = c?.blockExplorers?.default.url
  if (!site) throw new Error('Quilcast has no explorer for that chain.')
  open(t.address ? `${site}/token/${t.address}` : site, '_blank', 'noopener,noreferrer')
}

// --- notifications ---

const api = async (path: string, body: object) => {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
  return j
}
const inboxSecret = () => {
  let a = account!
  if (!a.inbox) setAccount((a = { ...a, inbox: hex(crypto.getRandomValues(new Uint8Array(32))) }))
  return a.inbox!
}
const notifying = (origin: string) => !!account?.notify?.includes(origin)
const savedApps = () => read<AppMeta[]>('quilcast:apps', [])
export const manifestOf = (origin: string): Promise<{ name?: string; iconUrl?: string; homeUrl?: string; castShareUrl?: string; composerActionUrl?: string; description?: string; webhook?: boolean } | null> =>
  fetch(`/api/manifest?origin=${encodeURIComponent(origin)}`).then((r) => r.json(), () => null)
const details = (m: AppMeta) => api('/api/notify/token', { inbox: inboxSecret(), origin: new URL(m.url).origin, name: m.name, icon: m.icon }) as Promise<{ token: string; url: string }>

/** Pushes to this browser for every app with notifications on (permission asked first, see askPush). */
export async function enablePush() {
  const sub = await pushSubscription()
  await api('/api/notify/push', { inbox: inboxSecret(), subscription: sub.toJSON() })
  save(APP_PUSH, true)
}
export async function disablePush() {
  save(APP_PUSH, false)
  // the browser's subscription stays while an account's own notifications (src/alerts.ts) use it
  if (!Object.keys(alertsKept().on).length) await (await (await navigator.serviceWorker?.getRegistration('/sw.js'))?.pushManager.getSubscription())?.unsubscribe()
  // every signed-in account's mini app pushes stop, not just this one's: the subscription may live on for account alerts
  await Promise.all(signedIn.filter((a) => a.inbox).map((a) => api('/api/notify/push', { inbox: a.inbox, subscription: null }).catch(() => {})))
}

/** Turn an app's notifications on or off: a token from our server, handed to the app in a signed webhook event
 *  that our server delivers to the webhook in its manifest. The first time, this adds the on-chain app key. */
// what a webhook answers when it doesn't accept the key an event was signed with
const refused = (status: number) => status === 400 || status === 401 || status === 403
// native Hypersnap FIDs (2^32 and up) were never registered on Optimism, so they can't have an on-chain app key
const onOptimism = (fid?: number) => !!fid && !nativeFid(fid)
export async function setNotify(m: AppMeta, on: boolean, event?: 'miniapp_added' | 'miniapp_removed', wait?: (s: string) => void) {
  const origin = new URL(m.url).origin
  const d = on ? await details(m) : undefined
  const payload = on ? { event: event || 'notifications_enabled', notificationDetails: d } : { event: event || 'notifications_disabled' }
  const relay = async (appKey: boolean) => api('/api/notify/event', { origin, event: await signEvent(payload, appKey, wait) })
  // signed with the account's signer first; a webhook that only accepts on-chain app keys refuses it, and then an
  // Optimism account sends it again with one (added the first time, which costs gas). Native Hypersnap accounts
  // aren't on Optimism, so for them that app has to check keys on Hypersnap (public/developers/mini-apps.html).
  let r = await relay(false)
  if (refused(r.status) && onOptimism(account!.fid)) r = await relay(true)
  if (!on) await api('/api/notify/forget', { inbox: inboxSecret(), origin })
  setAccount({ ...account!, notify: on ? [...new Set([...(account!.notify || []), origin])] : (account!.notify || []).filter((o) => o !== origin) })
  if (on && r.status && (r.status < 200 || r.status >= 300)) toast(t('{name} answered {status} when turning notifications on.', { name: m.name || origin, status: r.status }))
  return d
}

// --- Farcaster actions ---

const haptics = 'vibrate' in navigator

// on a phone the window covers the whole screen, so the app gets the screen's insets that its frame reaches into (the
// header already clears the top one, style.css .mini)
function insets() {
  if (!narrow()) return { top: 0, bottom: 0, left: 0, right: 0 }
  const d = document.body.appendChild(document.createElement('div'))
  d.style.cssText = 'position:fixed;visibility:hidden;padding:0 env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
  const c = getComputedStyle(d), px = (v: string) => Math.round(parseFloat(v)) || 0
  const r = { top: 0, bottom: px(c.paddingBottom), left: px(c.paddingLeft), right: px(c.paddingRight) }
  return d.remove(), r
}

const context = async (app: App) => ({
  client: {
    platformType: narrow() || inApp ? 'mobile' : 'web', clientFid: QUILCAST_FID, added: isSaved(savedApps(), app),
    notificationDetails: notifying(app.origin) ? await details(app).catch(() => undefined) : undefined, safeAreaInsets: insets(),
  },
  user: userCtx(myUser()!),
  location: app.notification ? { type: 'notification', notification: app.notification }
    : app.draft ? { type: 'composer', draft: app.draft.draft() }
    : app.cast ? (app.share ? { type: 'cast_share', cast: castCtx(app.cast) } : { type: 'cast_embed', embed: app.embed, cast: castCtx(app.cast) })
      : app.from ? { type: 'open_miniapp', referrerDomain: app.from } : { type: 'launcher' },
  features: { haptics, cameraAndMicrophoneAccess: true },
})

// on a phone, or full screen, the app covers the page, so it steps aside for the cast or profile it opened; a composer
// action can't (the composer is over the page, and the action over the composer), so it ignores these
const leave = (app: App, path: string) => !app.draft && ((narrow() || app.full) && shown === app.id && show(null), go(path))

async function compose(app: App, o: any = {}) {
  foreground(app)
  // a composer action's cast goes into the post it was opened from, and the app is done
  // (the composer closes the app when it goes, so there's always one to fill)
  if (app.draft) return app.draft.fill(o ?? {}), close(app), { cast: null }
  const embeds = (Array.isArray(o.embeds) ? o.embeds : []).slice(0, 2).flatMap((u: unknown) => givenEmbed(u) ?? [])
  const parent = typeof o.parent?.hash === 'string' ? await fetchCast(o.parent.hash) : undefined
  if (parent === null) throw new Error('That cast is unavailable.')
  const channel = typeof o.channelKey === 'string' && /^[a-z0-9-]{1,64}$/.test(o.channelKey) ? o.channelKey : undefined
  const text = typeof o.text === 'string' ? o.text.slice(0, 1024) : ''
  const hash = await new Promise<string | null>((onDone) => shell.compose({ text, embeds, parent, channel, onDone }))
  if (o.close) return close(app)
  return { cast: hash && { hash: '0x' + hash, text, embeds, parent: parent && { type: 'cast', hash: '0x' + parent.hash }, channelKey: channel } }
}

async function signIn(app: App, o: any = {}) {
  foreground(app)
  const a = account!
  const custody = await custodyOf(a)
  const me = myUser()!
  // checked before asking, so a bad request never shows a prompt
  const draft = () => siwf({ origin: app.origin, address: custody.address, fid: a.fid!, nonce: o.nonce, notBefore: o.notBefore, expirationTime: o.expirationTime })
  draft()
  if (!(await ask(app, { title: t('Sign in to {site}?', { site: app.name }), yes: t('Sign in'), body: t('{host} will know you as @{name} (fid {fid}). This signs a sign-in message with your account.', { host: app.host, name: handle(me), fid: me.fid }) })))
    return { error: { type: 'rejected_by_user' } }
  return signSiwf(app, custody, draft(), { wait: (f) => waitFor(app, a.wallet ? t('Check your wallet') : t('Signing…'), f), toast, update })
}

async function addApp(app: App) {
  foreground(app)
  // the spec has hosts check the domain's manifest before adding
  const m = await manifestOf(app.origin)
  if (!m) return { error: { type: 'invalid_domain_manifest' } }
  // a cast or composer action is saved once, at its home rather than at this cast or post (appsaved.ts)
  const meta = { url: app.share || app.draft ? shareHome(app.url, m.homeUrl) : app.url, name: app.name, icon: app.icon }
  const saved = isSaved(savedApps(), app)
  let d: { url: string; token: string } | undefined
  if (saved && (notifying(app.origin) || !m.webhook)) d = notifying(app.origin) ? await details(meta).catch(() => undefined) : undefined
  else {
    const form = { notify: !!m.webhook }
    const ok = await ask(app, {
      title: t('Add {name} to your apps?', { name: app.name }), yes: t('Add'), body: t('It shows up under Mini apps, so you can open it again from there.'),
      extra: m.webhook ? () => <label class="check"><input type="checkbox" checked={form.notify} onChange={(e) => (form.notify = e.currentTarget.checked)} />{t('Notifications from {name}', { name: app.name })}</label> : undefined,
    })
    if (!ok) return emit(app, { event: 'miniapp_add_rejected', reason: 'rejected_by_user' }), { error: { type: 'rejected_by_user' } }
    // still inside the click, so the browser lets us ask
    const permission = form.notify ? askPush() : null
    saved || save('quilcast:apps', [meta, ...savedApps()])
    // its cast action, if it has one, goes in every cast's ⋯ menu (ui.tsx addAppAction)
    saved || addAppAction(app.origin, m, meta)
    if (form.notify) {
      try {
        d = await waitFor(app, t('Turning on notifications…'), () => setNotify(meta, true, 'miniapp_added', (s) => ((app.waiting = s), update())))
        if ((await permission) === 'granted') enablePush().catch(() => {})
      } catch (e: any) {
        toast(e.message)
      }
    }
  }
  emit(app, { event: 'miniapp_added', notificationDetails: d })
  return { result: d ? { notificationDetails: d } : {} }
}

/** addCastAction({ name, url, placeholder }): the app on screen asks to put a one-click action in every cast's ⋯ menu.
 *  Only a URL on its own origin, only once the person says yes, and at most 10 per app. */
async function addCastAction(app: App, o: any = {}) {
  foreground(app)
  const a = oneClick(o, app.origin)
  if (!a) return { added: false, reason: 'invalid' }
  const same = (x: CastAction) => !!x.post && x.url === a.url
  if (castActions().some((x) => same(x) && x.name === a.name && x.placeholder === a.placeholder)) return { added: true }
  // the list keeps 30 (ui.tsx saveActions): past that a new one would be dropped; the entry it replaces doesn't count
  const rest = castActions().filter((x) => !same(x))
  if (rest.filter((x) => x.post && new URL(x.url).origin === app.origin).length >= 10 || rest.length >= 30) return { added: false, reason: 'limit' }
  const ok = await ask(app, {
    title: t('Add “{name}” to the ⋯ menu?', { name: a.name }), yes: t('Add'),
    body: t('Under every cast, tapping it sends {host} which cast it was and your FID, and shows what {host} answers. You can remove it at Cast actions.', { host: app.host }),
  })
  if (!ok) return { added: false, reason: 'rejected_by_user' }
  saveActions([...castActions().filter((x) => !(x.post && x.url === a.url)), { ...a, icon: app.icon, post: true }])
  toast(t('Added {name} to the ⋯ menu', { name: a.name }))
  return { added: true }
}

/** A one-click action on cast `c`: a JSON Farcaster Signature of the tap (appsaved.ts oneClickPayload), signed with the
 *  account's signer, POSTed straight to the action's URL; its answer's `message` is the toast. */
export async function runOneClick(a: CastAction, c: Cast, input?: string) {
  const name = a.name || new URL(a.url).host
  try {
    const origin = new URL(a.url).origin
    const notify = notifying(origin) ? await details({ url: a.url, name: a.name, icon: a.icon }).catch(() => undefined) : undefined
    const body = await signEvent(oneClickPayload(a.url, { hash: c.hash, fid: c.author.fid }, input, notify))
    const r = await fetch(a.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10e3) })
    const j = await r.json().catch(() => null)
    const said = typeof j?.message === 'string' ? j.message.replace(/\s+/g, ' ').trim() : ''
    const msg = [...said].length > 80 ? [...said].slice(0, 79).join('') + '…' : said
    // an answer that's one of ours (Remind me's) is shown in the person's language; anyone else's as it came
    toast(msg ? `${name}: ${t(msg)}` : r.ok ? t('{name}: done', { name }) : t("{name} didn't work.", { name }))
  } catch {
    toast(t("{name} didn't work.", { name }))
  }
}

async function media(app: App) {
  foreground(app)
  if (app.media) return
  const ok = await ask(app, { title: t('Let {name} use your camera and microphone?', { name: app.name }), yes: t('Allow'), body: t("{host} reloads once to get access, and your browser asks you too. You can take it back from the app's menu.", { host: app.host }) })
  if (!ok) throw new Error('Camera and microphone access was declined.')
  allow('media', app.origin, '1')
  app.media = true
  // the frame's allow attribute only applies to its next page load
  update()
  reload(app)
}

function openUrl(app: App, raw: unknown) {
  foreground(app)
  const u = linkArg(typeof raw === 'string' ? raw.trim() : (raw as any)?.url)
  const x = new URL(u)
  // farcaster.xyz's compose links, and ours, open our composer
  if ((x.origin === location.origin || /^(www\.)?(warpcast\.com|farcaster\.xyz)$/.test(x.hostname)) && x.pathname === '/~/compose') {
    const d = composeLink(x.searchParams)
    // no text in the link keeps a composer action's post text (fillPost replaces it with any string)
    return compose(app, { text: x.searchParams.has('text') ? d.text : undefined, embeds: d.embeds, channelKey: d.channel, parent: d.parent && { hash: d.parent } })
  }
  open(u, '_blank', 'noopener,noreferrer')
}

const capabilities = () => [
  'wallet.getEthereumProvider', 'actions.ready', 'actions.openUrl', 'actions.close', 'actions.setPrimaryButton', 'actions.addMiniApp', 'actions.addCastAction', 'actions.signIn', 'actions.viewCast',
  'actions.viewProfile', 'actions.composeCast', 'actions.openMiniApp', 'actions.viewToken', 'actions.sendToken', 'actions.swapToken', 'actions.requestCameraAndMicrophoneAccess', 'back',
  ...(solWallets.length ? ['wallet.getSolanaProvider'] : []), ...(haptics ? ['haptics.impactOccurred', 'haptics.notificationOccurred', 'haptics.selectionChanged'] : []),
]
const LOGO_ICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="#6447f5"/><path d="${LOGO}" fill="#fff"/></svg>`)}`
// only the app on screen can buzz the phone
const buzz = (app: App, pattern: number | number[]) => void (shown === app.id && navigator.vibrate?.(pattern))
const IMPACT: Record<string, number> = { light: 10, soft: 10, medium: 20, rigid: 25, heavy: 35 }

const calls: Record<string, (app: App, ...a: any[]) => unknown> = {
  ready: (app) => void ((app.ready = true), (app.stuck = false), update()),
  close: (app) => close(app),
  openUrl,
  openMiniApp: async (app, o) => {
    foreground(app)
    // it would open under the composer a composer action fills in
    if (app.draft) return
    await launchUrl(linkArg(o?.url), app.host)
  },
  viewCast: (app, o) => {
    foreground(app)
    leave(app, `/c/${hashArg(o)}`)
  },
  viewProfile: (app, o) => {
    foreground(app)
    leave(app, `/u/${fidArg(o)}`)
  },
  composeCast: compose,
  signIn,
  addMiniApp: addApp,
  addFrame: addApp,
  addCastAction,
  setPrimaryButton: (app, o) => {
    app.button = typeof o?.text === 'string' ? { text: o.text.slice(0, 40), loading: !!o.loading, disabled: !!o.disabled, hidden: !!o.hidden } : undefined
    update()
  },
  updateBackState: (app, o) => void ((app.back = !!o?.visible), update()),
  ethProviderRequestV2: (app, r) =>
    eth(app, r).then(
      (result) => ({ jsonrpc: '2.0', id: r?.id, result }),
      (e) => ({ jsonrpc: '2.0', id: r?.id, error: { code: typeof e?.code === 'number' ? e.code : -32603, message: String(e?.shortMessage || e?.message || 'Wallet error').slice(0, 500) } }),
    ),
  ethProviderRequest: eth,
  eip6963RequestProvider: (app) => emit(app, { event: 'eip6963:announceProvider', info: { uuid: app.uuid, name: 'Quilcast', icon: LOGO_ICON, rdns: 'com.quilcast' } }),
  solanaProviderRequest: sol,
  getCapabilities: capabilities,
  getChains: () => [...Object.keys(CHAINS).map((id) => `eip155:${id}`), ...(solWallets.length ? ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'] : [])],
  impactOccurred: (app, t) => buzz(app, Object.hasOwn(IMPACT, t) ? IMPACT[t] : 15),
  notificationOccurred: (app, t) => buzz(app, t === 'success' ? [15, 60, 15] : t === 'warning' ? [30, 60, 30] : [50, 60, 50, 60, 50]),
  selectionChanged: (app) => buzz(app, 5),
  requestCameraAndMicrophoneAccess: media,
  viewToken,
  sendToken,
  swapToken,
  signManifest: () => ({ error: { type: 'rejected_by_user' } }),
}

addEventListener('message', (e) => {
  // only the app's own frame, still on the origin it was opened at
  const app = apps.find((a) => a.frame?.contentWindow && a.frame.contentWindow === e.source)
  const c = app && e.origin === app.origin && parseCall(e.data)
  if (!app || !c) return
  const { name } = c
  const p = answer(c.id, () =>
    c.type === 'GET' && name === 'context' ? context(app)
      : c.type === 'APPLY' && Object.hasOwn(calls, name) ? calls[name](app, ...c.args)
        : Promise.reject(new Error(`Quilcast doesn't support ${name}.`)),
  (m) => app.frame?.contentWindow?.postMessage(m, app.origin))
  // the app stays awake until its call is answered (sleep.ts)
  app.calls++
  p.finally(() => app.calls--).catch(() => {})
})

// --- UI ---

// an icon that fails to load falls back to the name's first letter
const AppIcon = ({ app }: { app: App }) =>
  app.icon ? <img class="app-icon" alt="" referrerpolicy="no-referrer" src={proxied(app.icon)} onError={() => ((app.icon = undefined), update())} /> : <span class="app-icon">{[...app.name][0]}</span>

async function pickSol(app: App, w: SolWallet) {
  try {
    await useSol(app, w)
  } catch (e: any) {
    toast(e.message)
  }
}

function WalletMenu({ app }: { app: App }) {
  const [open, setOpen] = useState(false)
  if (!wallets.length && !solWallets.length) return null
  const on = app.connected && app.wallet?.address
  return (
    <span class="wrap-menu">
      <button class="wallet-btn" aria-haspopup="menu" aria-label={on ? t('Wallet {name}, {address}', { name: app.wallet!.name, address: on }) : t('Wallet')} onClick={() => setOpen(!open)}>
        <WalletIcon w={app.wallet} />{on && <span>{short(on)}</span>}
      </button>
      {open && (
        <Menu class="right" close={() => setOpen(false)}>
          {wallets.length > 0 && <div class="menu-label muted">{on ? t('{host} sees this wallet', { host: app.host }) : t('Wallet for this app')}</div>}
          {wallets.map((w) => <button role="menuitemradio" aria-checked={w === app.wallet} onClick={() => (setOpen(false), pick(app, w))}><WalletIcon w={w} /><span class="wname">{w.name}</span>{w === app.wallet && <Icon d={P.check} />}</button>)}
          {app.connected && <button role="menuitem" onClick={() => (setOpen(false), disconnect(app))}><Icon d={P.x} />{t('Disconnect')}</button>}
          {app.sol && solWallets.length > 0 && <div class="menu-label muted">Solana</div>}
          {app.sol && solWallets.map((w) => <button role="menuitemradio" aria-checked={w === app.sol?.wallet} onClick={() => (setOpen(false), pickSol(app, w))}><WalletIcon w={w} /><span class="wname">{w.name}</span>{w === app.sol?.wallet && <Icon d={P.check} />}</button>)}
        </Menu>
      )}
    </span>
  )
}

function AppMenu({ app }: { app: App }) {
  const [open, setOpen] = useState(false)
  const item = (label: string, f: () => void) => <button role="menuitem" onClick={() => (setOpen(false), f())}>{label}</button>
  return (
    <span class="wrap-menu">
      <button class="icon-btn" aria-label={t('More')} aria-haspopup="menu" onClick={() => setOpen(!open)}><Icon d={P.more} /></button>
      {open && (
        <Menu class="right" close={() => setOpen(false)}>
          {item(isPinned(app.url) ? t('Unpin from the dock') : t('Pin to the dock'), () => togglePin(app))}
          {item(t('Reload'), () => reload(app))}
          {document.fullscreenEnabled && !document.fullscreenElement && !narrow() && item(t('Fill the monitor'), () => fillMonitor(app))}
          {item(t('Copy link'), () => navigator.clipboard.writeText(app.url).then(() => toast('Link copied')))}
          {app.media && item(t('Take back camera and mic'), () => (allow('media', app.origin, null), (app.media = false), update(), reload(app)))}
          {app.sol && item(t('Disconnect Solana wallet'), () => (allow('solana', app.origin, null), (app.sol = undefined), update()))}
        </Menu>
      )}
    </span>
  )
}

function AskCard({ app }: { app: App }) {
  const a = app.ask!
  return (
    <div class="mini-ask" role="dialog" aria-label={a.title}>
      <div class="ask-card">
        <AppIcon app={app} />
        <b>{a.title}</b>
        <p>{a.body}</p>
        {a.extra?.()}
        <div class="btns">
          <button class="btn ghost small" onClick={() => a.done(false)}>{t('Cancel')}</button>
          {/* the yes button ignores clicks for its first second, so an app can't time a click (or the second half of a
              double-click it asked for) onto it */}
          <button class="btn small arm" onClick={() => Date.now() - a.at > 1000 && a.done(true)}>{a.yes}</button>
        </div>
      </div>
    </div>
  )
}

function Window({ app }: { app: App }) {
  const on = shown === app.id
  const b = app.button
  return (
    <section class={`mini${on ? '' : ' away'}${app.full ? ' full' : ''}${app.draft ? ' over' : ''}`} aria-label={app.name} aria-hidden={!on}>
      <header class="mini-top">
        {app.back ? <button class="icon-btn" aria-label={t('Back')} onClick={() => emit(app, { event: 'back_navigation_triggered' })}><Icon d={P.back} /></button> : <AppIcon app={app} />}
        <span class="mini-name"><b>{app.name}</b><small>{app.host}</small></span>
        <WalletMenu app={app} />
        <AppMenu app={app} />
        {/* a composer action stays over its composer until it's closed: minimized, it would sit in the dock under it */}
        {!app.draft && <button class="icon-btn" aria-label={t('Minimize')} onClick={() => show(null)}><Icon d={P.min} /></button>}
        {/* (a phone's window is always the whole screen) */}
        <button class="icon-btn mini-full" aria-label={app.full ? t('Exit full screen') : t('Full screen')} title={app.full ? t('Exit full screen') : t('Full screen')} onClick={() => setFull(app, !app.full)}><Icon d={app.full ? P.shrink : P.expand} /></button>
        {/* Quorum mode has Quorum's share button */}
        {settings.quorum && !app.draft && (
          <>
            <button class="icon-btn" aria-label={t('Share in a cast')} onClick={() => shell.compose({ embeds: [app.url] })}><Icon d={P.share} /></button>
            {/* Quorum's search: tucks this app into the dock and looks through the directory for another */}
            <button class="icon-btn" aria-label={t('Search mini apps')} onClick={() => ((shell.findApp = true), show(null), location.pathname === '/apps' ? dispatchEvent(new Event('findapp')) : go('/apps'))}><Icon d={P.search} /></button>
          </>
        )}
        <button class="icon-btn" aria-label={t('Close')} onClick={() => close(app)}><Icon d={P.x} /></button>
      </header>
      <div class="mini-body">
        {/* its own origin (never ours, see launch), no top navigation or location; camera and mic only once allowed */}
        {!app.asleep && <iframe key={app.tries || 0} ref={(el) => void (el && app.frame !== el && ((app.frame = el), watch(app, el)))} src={src(app)} title={app.name} allow={`clipboard-write; web-share${app.media ? '; camera; microphone' : ''}`}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
          // apps that never call ready() still show up after a while
          // (only while that frame is still the app's and loaded: one put to sleep meanwhile shows its splash again when it
          // wakes, and a Reload still loading keeps its splash)
          onLoad={(e) => {
            const f = (app.loaded = e.currentTarget)
            if (app.frame === f && app.stuck) (app.stuck = false), update()
            setTimeout(() => void (app.frame === f && app.loaded === f && !app.ready && ((app.ready = true), update())), 5000)
          }} />}
        {!app.ready && (
          <div class="splash" style={{ background: app.bg }}>
            {app.icon ? <Img src={app.icon} /> : <span class="spinner" />}
            {app.stuck && <div class="stuck" role="status"><p>{t("{name} isn't loading. Its site may be down or blocked on this network.", { name: app.name })}</p><button class="btn small" onClick={() => retry(app)}>{t('Try again')}</button></div>}
          </div>
        )}
        {app.waiting && <div class="mini-wait" role="status"><span class="spinner small" /><span class="grow">{app.waiting}</span>{app.stop && <button class="btn ghost small" onClick={app.stop}>{t('Cancel')}</button>}</div>}
        {app.ask && <AskCard app={app} />}
        {app.pair && (
          <div class="mini-ask" role="dialog" aria-label={t('WalletConnect QR code')}>
            <div class="ask-card pair">
              <img src={app.pair.img} alt={t('WalletConnect QR code')} />
              <p>{t('Scan this with the wallet on your phone, or open it in a wallet app on this device.')}</p>
              <div class="btns">
                <button class="btn ghost small" onClick={app.pair.cancel}>{t('Cancel')}</button>
                <a class="btn small" href={app.pair.uri}>{t('Open in a wallet app')}</a>
              </div>
            </div>
          </div>
        )}
      </div>
      {b && !b.hidden && <button class="btn mini-primary" disabled={b.disabled || b.loading} onClick={() => emit(app, { event: 'primary_button_clicked' })}>{b.loading ? <span class="spinner small" /> : b.text}</button>}
    </section>
  )
}

function Host() {
  const [, force] = useState(0)
  update = () => force((x) => x + 1)
  // the dock lives in the app shell (it also shows pinned apps before any is open); tell it what's open
  shell.dock = { apps: apps.map(({ id, url, name, icon, asleep }) => ({ id, url, name, icon, asleep })), shown, show: (id) => show(shown === id ? null : apps.find((a) => a.id === id) || null) }
  useEffect(() => void dispatchEvent(new Event('dock')))
  // Quorum mode's title bar buttons come and go with the setting
  useOn('quorum', () => update())
  // Escape (outside the app's frame, which keeps its own keys) leaves full screen, unless it's for something over the
  // window: capturing, so that's still there to see before its own Escape closes it
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const app = apps.find((a) => a.id === shown)
      if (e.key === 'Escape' && app?.full && !app.ask && !app.pair && !document.fullscreenElement && !document.querySelector('.menu, .wa-menu, .modal, .lightbox')) setFull(app, false)
    }
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [])
  // the windows keep their order, so iframes never move in the DOM (moving one reloads it); a sleeping one has none
  return <>{apps.map((app) => <Window key={app.id} app={app} />)}</>
}

void syncLocal()
