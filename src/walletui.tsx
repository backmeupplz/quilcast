// The Quilcast wallet's pages: /wallet (address, balances and NFTs of the wallet picked in its switcher) and the
// Wallets section of Settings (create, import, rename, back up, remove). Keys live in src/vault.ts; mini apps sign
// with them through src/miniapp.tsx. Balances and NFTs come from Blockscout's public explorers, read in the browser.
import { useEffect, useRef, useState } from 'preact/hooks'
import { formatUnits } from 'viem'
import { account, getUser, go, read, save, safeUrl, settings, type Account } from './api.ts'
import { matches, newest, toActivity, type Activity } from './activity.ts'
import { t } from './i18n.ts'
import { proxied, rpc } from './shared.ts'
import { ago, askKeys, Header, Icon, Menu, P, Seg, shell, shortAddr as short, Tabs, toast, useOn, useRerenderOn } from './ui.tsx'
import { balanceOf, erc20Meta, logoOf, parseToken, pastedToken, tipAddress, tokensOn, type Rpc, type TokenId } from './tokens.ts'
import { explorer, pending, SendSheet, SwapSheet } from './walletmove.tsx'
import { activeWallet, addWallet, custodyAccounts, newPhrase, parseSecret, removeWallet, renameWallet, revealWallet, setActive, setCustodyWallet, signerOf, walletList, type WalletEntry } from './vault.ts'


/** Re-render when wallets are added, removed, renamed or switched. */
function useWallets() {
  useRerenderOn('wallets')
  return walletList()
}

/** Picking a wallet here also makes it the one mini apps offer first. */
const pick = (w: WalletEntry) => (setActive(w.id), save('quilcast:wallet', `quilcast:${w.id}`))
const copyAddr = (a: string) => navigator.clipboard.writeText(a).then(() => toast('Address copied'))

// --- balances and NFTs ---

// each chain's coin balance comes from its public RPC; tokens and NFTs from its Blockscout explorer
// (logos are LI.FI's)
const LOGO = 'https://raw.githubusercontent.com/lifinance/types/main/src/assets/icons/chains/'
export const CHAINS = [
  { id: 8453, name: 'Base', host: 'base.blockscout.com', symbol: 'ETH', rpc: 'https://mainnet.base.org', logo: proxied(LOGO + 'base.svg') },
  { id: 1, name: 'Ethereum', host: 'eth.blockscout.com', symbol: 'ETH', rpc: 'https://ethereum-rpc.publicnode.com', logo: proxied(LOGO + 'ethereum.svg') },
  { id: 10, name: 'Optimism', host: 'explorer.optimism.io', symbol: 'ETH', rpc: 'https://mainnet.optimism.io', logo: proxied(LOGO + 'optimism.svg') },
  { id: 42161, name: 'Arbitrum', host: 'arbitrum.blockscout.com', symbol: 'ETH', rpc: 'https://arb1.arbitrum.io/rpc', logo: proxied(LOGO + 'arbitrum.svg') },
  { id: 137, name: 'Polygon', host: 'polygon.blockscout.com', symbol: 'POL', rpc: 'https://polygon-bor-rpc.publicnode.com', logo: proxied(LOGO + 'polygon.svg') },
]

/** A token's logo with its chain's in the corner. A token the explorer has no picture for (or a broken one), and
 *  each chain's coin, gets LI.FI's; the first letter stands in until then. */
export function Coin({ chain, address, symbol, src }: { chain: number; address?: string; symbol: string; src?: string }) {
  const [url, setUrl] = useState(src)
  const lifi = () => logoOf(chain, address).then((u) => setUrl(u && u !== src ? u : undefined))
  useEffect(() => void (setUrl(src), src || lifi()), [chain, address, src])
  const c = CHAINS.find((c) => c.id === chain)
  return (
    <span class="coin">
      {url ? <img class="token-icon" src={proxied(url)} alt="" loading="lazy" referrerpolicy="no-referrer" onError={() => (url === src ? lifi() : setUrl(undefined))} /> : <span class="token-icon">{symbol[0]}</span>}
      {c && <img class="coin-chain" src={c.logo} alt="" title={c.name} referrerpolicy="no-referrer" />}
    </span>
  )
}
// `raw` is the exact balance in base units, for sending all of it
// `custom`: a token the reader added by hand (Add a token), listed whatever its price or balance
export type Holding = { chain: string; chainId: number; address?: `0x${string}`; decimals: number; raw: bigint; symbol: string; name: string; icon?: string; amount: number; usd: number; custom?: boolean }
type Nft = { chain: string; name: string; image?: string; big?: string; collection: string }

// tokens added by hand, for every wallet in this browser; their balances come from each chain's RPC, not the explorer
type CustomToken = { chain: number; address: `0x${string}`; symbol: string; name: string; decimals: number }
const CUSTOM = 'quilcast:customTokens'
const customTokens = (): CustomToken[] => {
  const l = read<unknown>(CUSTOM, [])
  return Array.isArray(l) ? l.filter((x) => /^0x[0-9a-f]{40}$/.test(x?.address) && CHAINS.some((c) => c.id === x.chain) && Number.isInteger(x.decimals) && typeof x.symbol === 'string' && typeof x.name === 'string') : []
}
const saveCustom = (l: CustomToken[]) => (save(CUSTOM, l), cache.clear())
// an explorer that hangs is skipped after a while, so one slow chain can't hold up the rest
const getJson = (u: string) => fetch(u, { signal: AbortSignal.timeout(25e3) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
const units = (v: string, d: number) => Number(BigInt(v || '0')) / 10 ** d

const call = (url: string): Rpc => (method, params) => rpc(url, method, params, AbortSignal.timeout(15e3))
const coinBalance = (url: string, address: string) => call(url)('eth_getBalance', [address, 'latest']).then(BigInt)
// the coin's price when the explorer can't be reached
const coinPrice = (chain: number) => tokensOn(chain).then((l) => l.find((x) => !x.address)?.usd || 0, () => 0)

/** Explorers that couldn't be reached on the last load, per address, so the page can say what may be missing. */
export const unreachable = new Map<string, string[]>()

async function holdings(address: string): Promise<Holding[]> {
  const missed: string[] = []
  const per = await Promise.all(CHAINS.map(async (c) => {
    const api = `https://${c.host}/api/v2/addresses/${address}`
    const mine = customTokens().filter((x) => x.chain === c.id)
    const [raw, me, tokens, balances] = await Promise.all([
      coinBalance(c.rpc, address).catch(() => null), getJson(api).catch(() => null), getJson(`${api}/tokens?type=ERC-20`).catch(() => null),
      Promise.all(mine.map((x) => balanceOf(call(c.rpc), x.address, address).catch(() => null))),
    ])
    if (!tokens) missed.push(c.name)
    const out: Holding[] = []
    const wei = raw ?? (me ? BigInt(me.coin_balance || 0) : 0n)
    const eth = Number(wei) / 1e18
    if (eth > 0) out.push({ chain: c.name, chainId: c.id, decimals: 18, raw: wei, symbol: c.symbol, name: c.symbol, amount: eth, usd: eth * (Number(me?.exchange_rate) || (await coinPrice(c.id))) })
    // tokens nobody prices or the explorer flags are almost always airdropped spam
    for (const i of tokens?.items || []) {
      const tk = i.token || {}
      if (mine.some((x) => x.address === String(tk.address_hash).toLowerCase())) continue
      if (!tk.exchange_rate || (tk.reputation && tk.reputation !== 'ok')) continue
      const amount = units(i.value, Number(tk.decimals || 18))
      // and dust worth less than a cent is just noise
      if (amount * Number(tk.exchange_rate) >= 0.01) out.push({ chain: c.name, chainId: c.id, address: String(tk.address_hash).toLowerCase() as `0x${string}`, decimals: Number(tk.decimals || 18), raw: BigInt(i.value), symbol: String(tk.symbol || '?').slice(0, 12), name: String(tk.name || ''), icon: safeUrl(tk.icon_url), amount, usd: amount * Number(tk.exchange_rate) })
    }
    // tokens added by hand show whatever they're worth; when the RPC fails the explorer's balance stands in, and one the
    // explorer's whole list goes without is held at 0 (otherwise it's left out and the chain named as unreachable)
    mine.forEach((x, n) => {
      const i = (tokens?.items || []).find((i: any) => String(i.token?.address_hash).toLowerCase() === x.address)
      const wei = balances[n] ?? (i ? BigInt(i.value) : tokens && !tokens.next_page_params ? 0n : null)
      if (wei === null) return void (missed.includes(c.name) || missed.push(c.name))
      const amount = units(String(wei), x.decimals)
      out.push({ chain: c.name, chainId: c.id, address: x.address, decimals: x.decimals, raw: wei, symbol: x.symbol, name: x.name, icon: safeUrl(i?.token?.icon_url), amount, usd: amount * (Number(i?.token?.exchange_rate) || 0), custom: true })
    })
    return out
  }))
  unreachable.set(address, missed)
  return per.flat().sort((a, b) => b.usd - a.usd)
}

async function nfts(address: string): Promise<Nft[]> {
  const per = await Promise.all(CHAINS.map(async (c) => {
    const j = await getJson(`https://${c.host}/api/v2/addresses/${address}/nft?type=ERC-721,ERC-1155`).catch(() => null)
    return (j?.items || []).flatMap((i: any): Nft[] => {
      if (i.token?.reputation && i.token.reputation !== 'ok') return []
      const raw = String(i.image_url || i.metadata?.image || '')
      const path = ipfsPath(raw)
      const big = path ? GATEWAYS[0] + path : safeUrl(raw)
      return [{ chain: c.name, name: String(i.metadata?.name || `#${String(i.id).slice(0, 12)}`), collection: String(i.token?.name || ''), big, image: safeUrl(i.thumbnails?.['250x250']) || (path ? raw : big) }]
    })
  }))
  return per.flat()
}

// public IPFS gateways rate-limit hard, so an image that fails on one is tried on the next
const GATEWAYS = ['https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/', 'https://gateway.pinata.cloud/ipfs/', 'https://w3s.link/ipfs/']
const ipfsPath = (u: string) => {
  const m = u.match(/^ipfs:\/\/(?:ipfs\/)?(.+)$/) || u.match(/^https:\/\/[^/]+\/ipfs\/(.+)$/) || u.match(/^https:\/\/(\w{46,})\.ipfs\.[^/]+(\/.*)?$/)
  return m && (m[2] !== undefined ? m[1] + (m[2] || '') : m[1])
}
function NftImage({ src }: { src: string }) {
  const path = ipfsPath(src)
  const [i, setI] = useState(0)
  const url = path ? GATEWAYS[i] && GATEWAYS[i] + path : i === 0 ? src : undefined
  return url ? <img src={proxied(url)} alt="" loading="lazy" referrerpolicy="no-referrer" onError={() => setI(i + 1)} /> : <span class="nft-blank" />
}

const fmt = (n: number, max = 4) => n.toLocaleString(undefined, { maximumFractionDigits: n >= 1 ? Math.min(max, 2) : max })
const usd = (n: number) => n.toLocaleString(undefined, { style: 'currency', currency: 'USD' })

// --- /wallet ---

/** A token's page on an explorer (a snap's view_token, src/snap.tsx): `token` is CAIP-19, on a chain the wallet knows. */
export function tokenPage(token?: string) {
  const id = parseToken(token)
  const c = CHAINS.find((x) => x.id === id.chain)
  if (!c) throw new Error('Quilcast has no explorer for that chain.')
  return `https://${c.host}/${id.address ? `token/${id.address}` : ''}`
}

/** What a snap asked to send or swap, filled into the wallet's sheet: nothing goes out until the person reviews it.
 *  `amount` is in the token's own units by then (the snap gives base units, as mini apps' sendToken does). */
export type Preset = { token?: TokenId; to?: string; amount?: string; buy?: TokenId }
let asked: (Preset & { kind: 'send' | 'swap' }) | null = null
/** Opens the wallet on a send or swap a snap asked for (src/snap.tsx): CAIP-19 tokens, a recipient by address or FID. */
export async function askMove(a: { kind: 'send' | 'swap'; token?: string; amount?: string; to?: string; fid?: number; buy?: string }) {
  let to = a.to && /^0x[0-9a-f]{40}$/i.test(a.to) ? a.to : undefined
  // someone by FID goes in as @name, so the review shows who it is
  if (!to && a.fid && Number.isSafeInteger(a.fid) && a.fid > 0) {
    const u = (await getUser(a.fid)) as Parameters<typeof tipAddress>[0] & { username?: string }
    to = u.username && !u.username.startsWith('fid:') ? `@${u.username}` : tipAddress(u)
  }
  // no wallet: its page offers to make one, and the request isn't kept to come up later out of the blue
  asked = activeWallet() ? { kind: a.kind, token: a.token ? parseToken(a.token) : undefined, buy: a.buy ? parseToken(a.buy) : undefined, to, amount: /^\d{1,78}$/.test(a.amount || '') ? a.amount : undefined } : null
  go('/wallet')
  dispatchEvent(new Event('wallet-ask'))
}
/** Which of `holdings` is `token` (-1 for none). */
export const holdingOf = (holdings: Holding[], token?: TokenId) => (token ? holdings.findIndex((h) => h.chainId === token.chain && (h.address?.toLowerCase() || undefined) === token.address) : -1)

/** Send and swap sheets over the wallet, and the reload of its balances after one. */
function useMoves(w?: WalletEntry) {
  const [move, setMove] = useState<{ kind: 'send' | 'swap'; holdings: Holding[]; preset?: Preset } | null>(null)
  // after a send or swap the balances are read again
  const [round, setRound] = useState(0)
  const [opening, setOpening] = useState('')
  const open = (kind: 'send' | 'swap', preset?: Preset) => (setOpening(kind), load(w!.address).then((h) => {
    const holdings = h.filter((x) => x.raw > 0n)
    // a snap's token this wallet doesn't hold: no sheet on some other token with its amount filled in
    const i = holdingOf(holdings, preset?.token)
    if (preset?.token && i < 0) return toast("This wallet doesn't hold that token.")
    // the snap's amount is in base units, the sheet's in the token's own
    setMove({ kind, holdings, preset: preset && { ...preset, amount: preset.amount && i >= 0 ? formatUnits(BigInt(preset.amount), holdings[i].decimals) : undefined } })
  }, () => toast("Balances couldn't be loaded. Try again in a bit.")).finally(() => setOpening('')))
  // a snap's send or swap opens here as soon as there's a wallet for it
  useEffect(() => {
    const take = () => void (asked && w && (open(asked.kind, asked), (asked = null)))
    take()
    addEventListener('wallet-ask', take)
    return () => removeEventListener('wallet-ask', take)
  }, [w?.address])
  const refresh = () => (cache.delete(w!.address), setRound((r) => r + 1))
  const sent = () => setTimeout(refresh, 4000)
  const sheets = w && (
    <>
      {move?.kind === 'send' && <SendSheet w={w} holdings={move.holdings} close={() => setMove(null)} sent={sent} preset={move.preset} />}
      {move?.kind === 'swap' && <SwapSheet w={w} holdings={move.holdings} close={() => setMove(null)} sent={sent} preset={move.preset} />}
    </>
  )
  return { open, opening, refresh, round, sheets }
}

const NoWallet = ({ add }: { add: () => void }) => (
  <div class="wallet-empty">
    <Icon d={P.wallet} size={40} />
    <h2>{t('Your Quilcast wallet')}</h2>
    <p>{t('Create a wallet or bring one in with its recovery phrase or private key. Mini apps can then use it alongside any wallet extension you have.')}</p>
    <button class="btn" onClick={add}>{t('Add a wallet')}</button>
  </div>
)

export function WalletPage() {
  const list = useWallets()
  const w = activeWallet()
  const [adding, setAdding] = useState(false)
  const [tab, setTab] = useState<'tokens' | 'nfts'>(() => read('quilcast:walletTab', 'tokens'))
  const { open, opening, refresh, round, sheets } = useMoves(w)
  return (
    <>
      <Header title={t('Wallet')} action={list.length > 0 && <Switcher list={list} w={w!} add={() => setAdding(true)} />} />
      {!w ? (
        <NoWallet add={() => setAdding(true)} />
      ) : (
        <>
          <Summary key={w.address + round} w={w} />
          <div class="wallet-actions">
            <button class="btn" onClick={() => open('send')} disabled={!!opening}><Icon d="M12 19V5M5 12l7-7 7 7" size={16} />{opening === 'send' ? t('Loading…') : t('Send')}</button>
            <button class="btn" onClick={() => open('swap')} disabled={!!opening}><Icon d="M7 4v13M3 13l4 4 4-4M17 20V7M21 11l-4-4-4 4" size={16} />{opening === 'swap' ? t('Loading…') : t('Swap')}</button>
            <button class="btn ghost" onClick={() => copyAddr(w.address)}><Icon d="M12 5v14M5 12l7 7 7-7" size={16} />{t('Receive')}</button>
          </div>
          <div class="wallet-tabs">
            <Tabs tabs={[['tokens', t('Tokens')], ['nfts', t('NFTs')]]} value={tab} set={(x) => (setTab(x), save('quilcast:walletTab', x))} />
            <button class="icon-btn" aria-label={t('Refresh')} title={t('Refresh')} onClick={refresh}><Icon d="M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5" /></button>
          </div>
          {tab === 'tokens' ? <Tokens key={w.address + round} address={w.address} refresh={refresh} /> : <Nfts key={w.address + round} address={w.address} />}
          {sheets}
        </>
      )}
      {adding && <AddWallet close={() => setAdding(false)} />}
    </>
  )
}

function Switcher({ list, w, add }: { list: WalletEntry[]; w: WalletEntry; add: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <span class="wrap-menu">
      <button class="wallet-switch" aria-haspopup="menu" onClick={() => setOpen(!open)}><span>{w.name}</span><Icon d="M6 9l6 6 6-6" size={16} /></button>
      {open && (
        <Menu class="right wallet-menu" close={() => setOpen(false)}>
          {list.map((x) => <button role="menuitemradio" aria-checked={x.id === w.id} onClick={() => (setOpen(false), pick(x))}><span class="wname">{x.name}</span><small>{short(x.address)}</small>{x.id === w.id && <Icon d={P.check} />}</button>)}
          <button role="menuitem" onClick={() => (setOpen(false), add())}><Icon d={P.plus} />{t('Add a wallet')}</button>
        </Menu>
      )}
    </span>
  )
}

function Summary({ w }: { w: WalletEntry }) {
  return (
    <div class="wallet-top">
      <button class="wallet-addr" onClick={() => copyAddr(w.address)} title={t('Copy address')}><code>{short(w.address)}</code><Icon d="M8 8h12v12H8zM4 16V4h12" size={15} /></button>
      <Total key={w.address} address={w.address} />
    </div>
  )
}

// one load per address per visit, shared by the total and the list
const cache = new Map<string, Promise<Holding[]>>()
export const load = (a: string) => cache.get(a) || (cache.set(a, holdings(a).catch((e) => (cache.delete(a), Promise.reject(e)))), cache.get(a)!)

function Total({ address }: { address: string }) {
  const [sum, setSum] = useState<number | null>(null)
  useEffect(() => void load(address).then((h) => setSum(h.reduce((n, x) => n + x.usd, 0)), () => {}), [address])
  return <b class="wallet-total">{sum === null ? '…' : usd(sum)}</b>
}

function Tokens({ address, refresh }: { address: string; refresh: () => void }) {
  const [h, setH] = useState<Holding[] | null>(null)
  const [err, setErr] = useState(false)
  const [adding, setAdding] = useState(false)
  useEffect(() => void load(address).then(setH, () => setErr(true)), [address])
  if (err) return <div class="note">{t("Balances couldn't be loaded. Try again in a bit.")}</div>
  if (!h) return <div class="spinner" />
  const missed = unreachable.get(address) || []
  const warn = missed.length > 0 && <p class="hint warn pad">{t("Couldn't reach the explorer for {chains}, so tokens there may be missing. Refresh to try again.", { chains: missed.join(', ') })}</p>
  const remove = (x: Holding) => (saveCustom(customTokens().filter((y) => !(y.chain === x.chainId && y.address === x.address))), refresh())
  const add = (
    <>
      <div class="token-add"><button class="btn ghost small" onClick={() => setAdding(true)}><Icon d={P.plus} />{t('Add a token')}</button></div>
      {adding && <AddToken close={() => setAdding(false)} added={refresh} />}
    </>
  )
  if (!h.length) return <>{warn}<div class="note">{t('Nothing here yet. Copy the address above to receive tokens on Base, Ethereum, Optimism, Arbitrum or Polygon.')}</div>{add}</>
  return (
    <>
      {warn}
      {h.map((x) => (
        <div class="row token-row">
          <Coin chain={x.chainId} address={x.address} symbol={x.symbol} src={x.icon} />
          <span class="row-main"><b>{x.symbol}</b><span class="row-sub">{x.chain}</span></span>
          <span class="row-meta">{usd(x.usd)}<small>{fmt(x.amount)} {x.symbol}</small></span>
          {x.custom && <button class="icon-btn" aria-label={t('Remove')} title={t('Remove')} onClick={() => remove(x)}><Icon d={P.x} size={16} /></button>}
        </div>
      ))}
      {add}
    </>
  )
}

/** Add a token the list leaves out (unpriced, flagged or dust): its contract on a chain, checked on-chain first. */
function AddToken({ close, added }: { close: () => void; added: () => void }) {
  const [chain, setChain] = useState(CHAINS[0].id)
  const [input, setInput] = useState('')
  const [found, setFound] = useState<CustomToken | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: Event) => {
    e.preventDefault()
    if (found) {
      const rest = customTokens().filter((x) => !(x.chain === found.chain && x.address === found.address))
      saveCustom([...rest, found])
      close()
      return added()
    }
    setBusy(true)
    setErr('')
    try {
      const tk = pastedToken(input, chain)
      const c = CHAINS.find((c) => c.id === tk.chain)
      if (!c) throw new Error('Quilcast lists tokens on Base, Ethereum, Optimism, Arbitrum and Polygon only.')
      setChain(c.id)
      setFound({ ...tk, ...(await erc20Meta(call(c.rpc), tk.address)) })
    } catch (e: any) {
      setErr(e.message)
    }
    setBusy(false)
  }
  const edit = (f: () => void) => (f(), setFound(null), setErr(''))
  return (
    <div class="modal" onClick={(e) => e.target === e.currentTarget && close()}>
      <form class="sheet wallet-form" onSubmit={submit} autocomplete="off">
        <h2>{t('Add a token')}</h2>
        <div class="mv-chains">
          {CHAINS.map((c) => <button type="button" class={`chip${chain === c.id ? ' on' : ''}`} disabled={busy} onClick={() => edit(() => setChain(c.id))}><img src={c.logo} alt="" referrerpolicy="no-referrer" />{c.name}</button>)}
        </div>
        <input value={input} onInput={(e) => edit(() => setInput(e.currentTarget.value))} readOnly={busy} placeholder={t('Token contract address')} aria-label={t('Token contract address')} spellcheck={false} autocapitalize="off" autocorrect="off" />
        {err && <p class="hint warn">{t(err)}</p>}
        {found && (
          <div class="row token-row">
            <Coin chain={found.chain} address={found.address} symbol={found.symbol} />
            <span class="row-main"><b>{found.symbol}</b><span class="row-sub">{found.name}</span></span>
            <span class="row-meta"><small>{short(found.address)}</small></span>
          </div>
        )}
        <p class="hint warn">{t('Anyone can create a token with any name and symbol, including copies of real ones. Only add a contract address you got from a source you trust.')}</p>
        <div class="sheet-btns">
          <button type="button" class="btn ghost" onClick={close}>{t('Cancel')}</button>
          <button class="btn" disabled={busy || !input.trim()}>{busy ? t('Checking…') : found ? t('Add a token') : t('Look up')}</button>
        </div>
      </form>
    </div>
  )
}

function Nfts({ address }: { address: string }) {
  const [list, setList] = useState<Nft[] | null>(null)
  useEffect(() => void nfts(address).then(setList, () => setList([])), [address])
  if (!list) return <div class="spinner" />
  if (!list.length) return <div class="note">{t('No NFTs yet.')}</div>
  const big = list.filter((n) => n.big).map((n) => n.big!)
  return (
    <div class="nft-grid">
      {list.map((n) => (
        <button class="nft" onClick={() => n.big && shell.view(big, big.indexOf(n.big))} title={`${n.name} · ${n.collection}`}>
          {n.image ? <NftImage src={n.image} /> : <span class="nft-blank" />}
          <b>{n.name}</b>
          <small>{n.collection} · {n.chain}</small>
        </button>
      ))}
    </div>
  )
}

// --- Quorum mode's wallet panel ---
// The wallet as Quorum lays it out, docked beside the page (app.tsx): the primary wallet's total and address, sends and
// swaps still on their way, the actions, the networks, and tokens, collectibles and recent activity.

const PANEL_TAB = 'quilcast:walletPanelTab'
// what activity.ts calls transactions the explorer couldn't name
// (a Map: the explorer's decoded method names are anyone's, "__proto__" and "toString" too)
const METHOD = new Map([['Deploy', () => t('Deploy')], ['Contract call', () => t('Contract call')], ['Transfer', () => t('Transfer')]])
const methodOf = (a: Activity) => METHOD.get(a.method)?.() || a.method
const STATUS = { ok: () => t('Confirmed'), failed: () => t('Failed'), pending: () => t('Pending') }

export function WalletPanel({ close }: { close: () => void }) {
  const list = useWallets()
  const w = activeWallet()
  const [adding, setAdding] = useState(false)
  const [tab, setTab] = useState<'tokens' | 'nfts' | 'activity'>(() => read(PANEL_TAB, 'tokens'))
  const [explorers, setExplorers] = useState(false)
  const [nets, setNets] = useState(false)
  const { open, opening, refresh, round, sheets } = useMoves(w)
  const copy = () => copyAddr(w!.address)
  return (
    <aside class="q-wallet" aria-label={t('Wallet')}>
      <div class="q-wallet-h">
        <h2>{t('Wallet')}</h2>
        <a class="icon-btn" href="/settings/wallets" aria-label={t('Wallet settings')} title={t('Wallet settings')} onClick={() => (matchMedia('(max-width: 1099px)').matches && close(), setTimeout(() => document.getElementById('wallets')?.scrollIntoView(), 100))}><Icon d={P.gear} /></a>
        <button class="icon-btn" aria-label={t('Minimize')} title={t('Minimize')} onClick={close}><Icon d={P.min} /></button>
      </div>
      {!w ? (
        <NoWallet add={() => setAdding(true)} />
      ) : (
        <div class="q-wallet-body">
          <section class="q-primary">
            <div class="q-primary-top">
              <span><small>{t('Primary Wallet')}</small><Switcher list={list} w={w} add={() => setAdding(true)} /></span>
              <Total key={w.address + round} address={w.address} />
            </div>
            {/* one address for every chain the wallet covers */}
            <div class="q-addr">
              <span class="q-chains">{CHAINS.map((c) => <img src={c.logo} alt="" title={c.name} referrerpolicy="no-referrer" />)}</span>
              <span class="q-addr-name">EVM</span>
              <code>{short(w.address)}</code>
              <button class="icon-btn" aria-label={t('Copy address')} title={t('Copy address')} onClick={copy}><Icon d={P.copy} size={15} /></button>
            </div>
          </section>
          <PendingBanner address={w.address} />
          <div class="q-tiles">
            <button onClick={() => open('swap')} disabled={!!opening}><span><Icon d={P.swap} /></span><b>{opening === 'swap' ? t('Loading…') : t('Swap')}</b></button>
            <button onClick={() => open('send')} disabled={!!opening}><span><Icon d={P.up} /></span><b>{opening === 'send' ? t('Loading…') : t('Send')}</b></button>
            <button onClick={copy}><span><Icon d={P.down} /></span><b>{t('Receive')}</b></button>
            <span class="wrap-menu">
              <button aria-haspopup="menu" aria-expanded={explorers} title={t('Explorers')} onClick={() => setExplorers(!explorers)}><span><Icon d={P.globe} /></span><b>{t('Explorers')}</b></button>
              {explorers && (
                <Menu class="right" close={() => setExplorers(false)}>
                  {CHAINS.map((c) => <a role="menuitem" href={`https://${c.host}/address/${w.address}`} target="_blank" rel="noopener noreferrer" onClick={() => setExplorers(false)}><img class="wallet-icon" src={c.logo} alt="" referrerpolicy="no-referrer" />{c.name}</a>)}
                </Menu>
              )}
            </span>
            {/* the token approvals this address gave, on every chain */}
            <a href={`https://revoke.cash/address/${w.address}`} title={t('Permissions')} target="_blank" rel="noopener noreferrer"><span><Icon d={P.shield} /></span><b>{t('Permissions')}</b></a>
          </div>
          <div class="q-networks">
            <button class="q-nets" aria-expanded={nets} onClick={() => setNets(!nets)}>
              <span class="q-chains">{CHAINS.map((c) => <img src={c.logo} alt="" referrerpolicy="no-referrer" />)}</span>
              {t('Networks')}<Icon d={P.chev} size={14} />
            </button>
            <button class="icon-btn" aria-label={t('Refresh')} title={t('Refresh')} onClick={() => (recent.delete(w.address), refresh())}><Icon d={P.refresh} /></button>
          </div>
          {nets && <p class="hint pad">{CHAINS.map((c) => c.name).join(' · ')}</p>}
          <Tabs tabs={[['tokens', t('Tokens')], ['nfts', t('Collectibles')], ['activity', t('Activity')]]} value={tab} set={(x) => (setTab(x), save(PANEL_TAB, x))} />
          {tab === 'tokens' ? <Tokens key={w.address + round} address={w.address} refresh={refresh} /> : tab === 'nfts' ? <Nfts key={w.address + round} address={w.address} /> : <ActivityList key={w.address + round} address={w.address} />}
          {sheets}
        </div>
      )}
      {adding && <AddWallet close={() => setAdding(false)} />}
    </aside>
  )
}

/** Re-render when a send or swap moves on (walletmove.tsx). */
function usePending() {
  useRerenderOn('pending')
  return pending
}

/** This wallet's sends and swaps still on their way, each linking to its transaction. */
function PendingBanner({ address }: { address: string }) {
  const list = usePending().filter((p) => !p.over && p.from === address)
  return (
    <>
      {list.map((p) => (
        <a class="q-pending" href={explorer(p.chain, p.hash)} target="_blank" rel="noopener noreferrer">
          <span class="spinner small" />
          <span class="q-pending-main"><b>{p.label}</b><small>{CHAINS.find((c) => c.id === p.chain)?.name} · {p.state}</small></span>
          <Icon d={P.chev} size={16} />
        </a>
      ))}
    </>
  )
}

// one page of recent transactions per chain, from its explorer, once per visit; when no explorer answered it fails
// (and is asked again next time) rather than reading as an empty history
const recent = new Map<string, Promise<Activity[]>>()
const activityOf = (address: string) => {
  if (!recent.has(address)) {
    const per = CHAINS.map((c) => getJson(`https://${c.host}/api/v2/addresses/${address}/transactions`).then((j) => toActivity(c.id, address, j), () => null))
    const all = Promise.all(per).then((l) => {
      if (l.every((x) => x === null)) throw new Error()
      return newest(l.flatMap((x) => x || [])).slice(0, 50)
    })
    all.catch(() => recent.delete(address))
    recent.set(address, all)
  }
  return recent.get(address)!
}

function ActivityList({ address }: { address: string }) {
  const [list, setList] = useState<Activity[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [tries, setTries] = useState(0)
  const [q, setQ] = useState<string | null>(null)
  usePending()
  useEffect(() => {
    setList(null)
    setFailed(false)
    let live = true
    activityOf(address).then((l) => live && setList(l), () => live && (setFailed(true), setList([])))
    return () => void (live = false)
  }, [address, tries])
  if (!list) return <div class="spinner" />
  // sends and swaps from this page show before the explorer has them
  const mine = pending.filter((p) => p.from === address && !list.some((a) => a.hash === p.hash.toLowerCase()))
  const shown = list.filter((a) => matches(a, q || '', methodOf(a)))
  return (
    <div class="q-activity">
      <div class="q-activity-h">
        {q === null ? <span class="muted">{t('Recent transactions')}</span> : <input value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder={t('Search activity')} aria-label={t('Search activity')} autoFocus />}
        <button class="icon-btn" aria-label={t('Search activity')} aria-pressed={q !== null} onClick={() => setQ(q === null ? '' : null)}><Icon d={q === null ? P.search : P.x} size={16} /></button>
      </div>
      {!q && mine.map((p) => (
        <a class="q-act" href={explorer(p.chain, p.hash)} target="_blank" rel="noopener noreferrer">
          <span class={`q-act-st ${!p.over ? 'pending' : p.failed ? 'failed' : 'ok'}`}>{!p.over ? <span class="spinner small" /> : <Icon d={p.failed ? P.x : P.up} size={16} />}</span>
          <span class="q-act-main"><b>{p.label}</b><small>{CHAINS.find((c) => c.id === p.chain)?.name} · {p.state}</small><code>{short(p.hash)}</code></span>
        </a>
      ))}
      {shown.map((a) => {
        const c = CHAINS.find((x) => x.id === a.chain)!
        return (
          <a class="q-act" href={explorer(a.chain, a.hash)} target="_blank" rel="noopener noreferrer">
            <span class={`q-act-st ${a.status}`}>{a.status === 'pending' ? <span class="spinner small" /> : <Icon d={a.status === 'ok' ? (a.out ? P.up : P.down) : P.x} size={16} />}</span>
            <span class="q-act-main">
              <b>{methodOf(a)}{a.amount > 0 && <> · {a.out ? '−' : '+'}{fmt(a.amount, 6)} {c.symbol}</>}</b>
              <small>{STATUS[a.status]()} · {c.name} · {short(a.from)} → {a.to ? short(a.to) : '—'}</small>
              <span class="q-act-foot"><code>{short(a.hash)}</code>{a.at > 0 && <time>{ago(a.at)}</time>}</span>
            </span>
          </a>
        )
      })}
      {failed && !q ? (
        <div class="note">{t('Couldn\'t load: {error}', { error: t('Network error') })} <button class="link-btn" onClick={() => setTries((n) => n + 1)}>{t('Retry')}</button></div>
      ) : !shown.length && (q || !mine.length) && <div class="note">{q ? t('Nothing matches.') : t('No transactions yet.')}</div>}
    </div>
  )
}

// --- Settings → Wallets ---

export function WalletSettings() {
  const list = useWallets()
  const [adding, setAdding] = useState(false)
  // the addresses verified on the signed-in account: null while loading, undefined when the node didn't say
  const [verified, setVerified] = useState<string[] | null | undefined>(null)
  const load = () => writes().then((m) => m.verifiedAddresses()).then(setVerified, () => setVerified(undefined))
  const signedIn = !!account?.done
  useEffect(() => void (signedIn && load()), [])
  // a change started before this page was left and opened again ends with this event
  useRerenderOn('verifying')
  useOn('verifying', () => void (signedIn && !changing && load()))
  const row = (address: string, w?: WalletEntry) => signedIn && verified && <Verification key={address} address={address} w={w} verified={verified} load={load} />
  const own = list.filter((w) => !w.custody)
  return (
    <div class="wallet-list">
      {own.map((w) => <WalletRow key={w.id} w={w} receives={signedIn && verified?.[0] === w.address.toLowerCase()}>{row(w.address, w)}</WalletRow>)}
      {/* verified in another app, or its wallet was removed from here: the link can still be taken off */}
      {verified?.filter((a) => !own.some((w) => w.address.toLowerCase() === a)).map((a) => (
        <div class="wallet-row" key={a}>
          <span class="wallet-name"><b>{t('Another wallet')}</b><code class="muted">{short(a)}</code></span>
          {row(a)}
        </div>
      ))}
      {signedIn && verified === undefined && <p class="hint">{t("Couldn't check which addresses are verified.")} <button class="link-btn" onClick={load}>{t('Retry')}</button></p>}
      <button class="btn ghost small" onClick={() => setAdding(true)}><Icon d={P.plus} />{t('Add a wallet')}</button>
      <p class="hint">{t('Mini apps can use these alongside any wallet extension; Quilcast asks you before each signature or transaction.')}</p>
      {custodyAccounts().length > 0 && (
        <>
          <div class="setting">
            <h2>{t('Custody wallet')}</h2>
            <Seg opts={[[true, t('On')], [false, t('Off')]]} on={!!settings.custodyWallet} set={setCustodyWallet} />
          </div>
          <p class="hint warn">{t("Lists your account's custody wallet on the Wallet tab and in mini apps. It's off by default because that wallet owns your Farcaster account: one malicious request a mini app asks you to sign can take the account or what it holds. Quilcast asks before every signature, but turn this on at your own risk.")}</p>
        </>
      )}
      {adding && <AddWallet close={() => setAdding(false)} />}
    </div>
  )
}

// kept apart from the call on it: a failing call inside import().then() would look like a failed chunk and reload the page
const writes = () => import('./write.ts')

/** Asks before something that matters, in the page itself: confirm() shows nothing in the iOS app. */
function Ask({ title, yes, danger, ok, close, children }: { title: string; yes: string; danger?: boolean; ok: () => void; close: () => void; children: any }) {
  const button = useRef<HTMLButtonElement>(null)
  // it takes the focus, so Escape and Tab reach it, and gives it back
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null
    button.current?.focus()
    return () => from?.focus?.()
  }, [])
  return (
    <div class="modal" onClick={(e) => e.target === e.currentTarget && close()} onKeyDown={askKeys(close)}>
      <div class="sheet wallet-form" role="alertdialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
        <div class="sheet-btns">
          <button type="button" class="btn ghost" ref={button} onClick={close}>{t('Cancel')}</button>
          <button type="button" class={danger ? 'btn danger' : 'btn'} onClick={() => (close(), ok())}>{yes}</button>
        </div>
      </div>
    </div>
  )
}

// the address whose verification is being changed: one at a time, as each may need the key's permission first, and kept
// while the page is left
let changing = ''
const setChanging = (a: string) => ((changing = a), dispatchEvent(new Event('verifying')))

/** Whether `address` is verified on the signed-in account, which is public, and the button to verify it or take that
 *  back. Only ever done from here: adding a wallet publishes nothing. `verified`: all its verified addresses, the oldest
 *  first. */
function Verification({ address, w, verified, load }: { address: string; w?: WalletEntry; verified: string[]; load: () => Promise<void> }) {
  // the account the question names, whichever gets selected before it's answered or done
  const [asking, setAsking] = useState<Account | null>(null)
  const on = verified.includes(address.toLowerCase())
  const name = nameOf(asking || account!)
  const change = async (a: Account) => {
    if (changing) return
    setChanging(address)
    try {
      const m = await writes()
      if (on) await m.unverifyAddress(address, a)
      else {
        const block = await rpc(CHAINS.find((c) => c.id === 1)!.rpc, 'eth_getBlockByNumber', ['latest', false])
        const signer = await signerOf(w!.id)
        await m.verifyAddress(address, block.hash, (claim) => signer.signTypedData(claim as Parameters<typeof signer.signTypedData>[0]), a)
      }
      toast(on ? t('Verification removed') : t('Address verified'))
    } catch (e: any) {
      toast(e.message)
    }
    await load()
    setChanging('')
  }
  return (
    <div class="setting">
      <span class="hint">{on ? t('Verified: publicly linked to @{name}', { name }) : t('Not verified')}{verified[0] === address.toLowerCase() && <><br />{t('Receives tokens sent to @{name}', { name })}</>}</span>
      <button class="btn ghost small" disabled={!!changing} onClick={() => setAsking(account)}>{changing === address ? t('Working…') : on ? t('Remove verification') : t('Verify this address')}</button>
      {asking && (
        <Ask title={on ? t('Remove verification') : t('Verify this address')} yes={on ? t('Remove') : t('Verify and link publicly')} danger={on} ok={() => change(asking)} close={() => setAsking(null)}>
          {on ? (
            <>
              <p>{t('Remove the verification of {address}? The network stops linking it to @{name}, but others may have kept a copy of the link.', { address: short(address), name })}</p>
              {verified[0] === address.toLowerCase() && verified[1] && <p>{t('Tokens sent to @{name} will then go to {address}, the next address verified.', { address: short(verified[1]), name })}</p>}
            </>
          ) : (
            <>
              <p>{t('Verify {address} for @{name}? This publicly links the wallet to your Farcaster account: anyone can see that it is yours, what it holds and everything it does. You can remove the verification later, but others may keep a copy of the link.', { address: short(address), name })}</p>
              <p>{verified[0] ? t('Tokens sent to @{name} go to the address verified first, now {address}. They come here only once every address verified before this one is removed.', { address: short(verified[0]), name }) : t('Tokens sent to @{name} will go to this address.', { name })}</p>
            </>
          )}
          <p class="hint">{t("The first time, your account also has to approve that this browser's key may add and remove verified addresses.")}</p>
        </Ask>
      )}
    </div>
  )
}
const nameOf = (a: Account) => a.username || String(a.fid)

/** `receives`: tokens sent to the signed-in account's @username go to this wallet. */
function WalletRow({ w, receives, children }: { w: WalletEntry; receives?: boolean; children?: any }) {
  const [secret, setSecret] = useState('')
  const [open, setOpen] = useState(false)
  const rename = () => {
    const name = prompt(t('Wallet name'), w.name)
    name && renameWallet(w.id, name)
  }
  const reveal = async () => (secret ? setSecret('') : setSecret(await revealWallet(w.id).catch((e) => (toast(e.message), ''))))
  const [removing, setRemoving] = useState(false)
  return (
    <div class="wallet-row">
      <div class="setting">
        <span class="wallet-name"><b>{w.name}</b><code class="muted">{short(w.address)}</code></span>
        <span class="wrap-menu">
          <button class="icon-btn" aria-label={t('More')} aria-haspopup="menu" onClick={() => setOpen(!open)}><Icon d={P.more} /></button>
          {open && (
            <Menu class="right" close={() => setOpen(false)}>
              <button role="menuitem" onClick={() => (setOpen(false), rename())}>{t('Rename')}</button>
              <button role="menuitem" onClick={() => (setOpen(false), reveal())}>{secret ? t('Hide the backup') : w.kind === 'phrase' ? t('Show recovery phrase') : t('Show private key')}</button>
              <button role="menuitem" class="danger" onClick={(e) => (e.currentTarget.closest('.wrap-menu')!.querySelector('button')!.focus(), setOpen(false), setRemoving(true))}>{t('Remove')}</button>
            </Menu>
          )}
        </span>
      </div>
      {children}
      {removing && (
        <Ask title={t('Remove')} yes={t('Remove')} danger ok={() => removeWallet(w.id)} close={() => setRemoving(false)}>
          <p>{t('Remove {name} from this browser? Without its recovery phrase or key you lose access to what it holds.', { name: w.name })}</p>
          {receives && <p>{t('Tokens sent to @{name} will still go to this wallet. To stop that, remove its verification first.', { name: nameOf(account!) })}</p>}
        </Ask>
      )}
      {secret && <><p class="hint warn">{t('Anyone who sees this can take everything in the wallet.')}</p><code class="phrase">{secret}</code></>}
    </div>
  )
}

/** The warning shown wherever a phrase or key goes in. */
const Disclaimer = () => (
  <div class="wallet-warning">
    <b>{t('Be careful with keys')}</b>
    <p>{t('Quilcast is a third-party Farcaster client (yes, the one with Ogre mode and Japanese web mode), not an official Farcaster app. Anyone with a recovery phrase or private key can take everything in its wallet, so only add one you are willing to use here.')}</p>
    <p>{t('Quilcast encrypts it with a key your browser keeps sealed, which no one can copy out of this browser. It never leaves this device: it is not sent to our server or anyone else.')}</p>
  </div>
)

function AddWallet({ close }: { close: () => void }) {
  const [mode, setMode] = useState<'import' | 'create'>('import')
  const [secret, setSecret] = useState('')
  const [made] = useState(newPhrase)
  const [name, setName] = useState('')
  const [index, setIndex] = useState(1)
  const [ok, setOk] = useState(false)
  const [busy, setBusy] = useState(false)
  const parsed = mode === 'create' ? { kind: 'phrase' as const, secret: made } : parseSecret(secret)
  const submit = async (e: Event) => {
    e.preventDefault()
    // only the Add button, with the risk ticked (a stray submit must never add a wallet unseen)
    if (!parsed || !ok) return
    setBusy(true)
    try {
      const w = await addWallet(name, parsed.kind, parsed.secret, parsed.kind === 'phrase' ? Math.max(0, index - 1) : 0)
      pick(w)
      toast('Wallet added')
      close()
    } catch (e: any) {
      toast(e.message)
      setBusy(false)
    }
  }
  return (
    <div class="modal" onClick={(e) => e.target === e.currentTarget && close()}>
      <form class="sheet wallet-form" onSubmit={submit} autocomplete="off">
        <h2>{t('Add a wallet')}</h2>
        <Tabs tabs={[['import', t('Import')], ['create', t('Create new')]]} value={mode} set={(m) => (setMode(m), setOk(false))} />
        <input value={name} onInput={(e) => setName(e.currentTarget.value)} placeholder={t('Name (optional)')} aria-label={t('Wallet name')} maxLength={40} />
        {mode === 'import' ? (
          <>
            <textarea value={secret} onInput={(e) => setSecret(e.currentTarget.value)} placeholder={t('Recovery phrase or private key')} aria-label={t('Recovery phrase or private key')} rows={3} spellcheck={false} autocapitalize="off" autocorrect="off" autocomplete="off" data-gramm="false" data-lt-active="false" />
            {secret.trim() && !parsed && <p class="hint warn">{t("That isn't a valid recovery phrase or private key.")}</p>}
            {parsed?.kind === 'phrase' && <label class="wallet-index">{t('Account number')}<input type="number" min={1} max={100} value={index} onInput={(e) => setIndex(Math.max(1, Number(e.currentTarget.value) || 1))} /></label>}
          </>
        ) : (
          <>
            <p class="hint">{t('Write these 12 words down and keep them somewhere safe. They are the only way back into this wallet if this browser loses it.')}</p>
            <code class="phrase">{made}</code>
          </>
        )}
        <Disclaimer />
        <label class="check"><input type="checkbox" checked={ok} onChange={(e) => setOk(e.currentTarget.checked)} />{mode === 'create' ? t('I wrote the words down and understand the risk') : t('I understand the risk')}</label>
        <div class="sheet-btns">
          <button type="button" class="btn ghost" onClick={close}>{t('Cancel')}</button>
          <button class="btn" disabled={busy || !ok || !parsed}>{busy ? t('Working…') : t('Add wallet')}</button>
        </div>
      </form>
    </div>
  )
}
