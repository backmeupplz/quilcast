// What a mini app may ask of the person's wallet and Farcaster account. The wallet sees every request as
// coming from quilcast.com, so the checks a wallet would make per site (whose sign-in is this?) happen here,
// and nothing from a mini app may touch the Farcaster account itself (custody, keys, fname, logins), except that an
// app may ask, behind Quilcast's own prompt, for the custody's signature on a Hypersnap key add (keyRequest): that's
// how other clients write.
import { keccak_256 } from '@noble/hashes/sha3.js'
import { hex, KEY_ADD_DOMAIN, KEY_ADD_TYPES, unhex, type Typed } from './fc.ts'

const utf8 = (s: string) => new TextEncoder().encode(s)
export const rpcError = (code: number, message: string) => Object.assign(new Error(message), { code })

/** Answered from a public RPC for the app's chain: no wallet, no prompt. */
export const READS = new Set(['eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice', 'eth_getBalance', 'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getLogs', 'eth_getProof', 'eth_getStorageAt', 'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas'])
/** Go to the wallet, which asks the person. eth_sign (blind hashes), eth_signTransaction, older typed data
 *  and permission changes are left out on purpose. */
export const SIGNS = new Set(['personal_sign', 'eth_signTypedData_v4', 'eth_sendTransaction', 'wallet_sendCalls', 'wallet_watchAsset'])
/** Go to the wallet, which answers without asking. */
export const WALLET_READS = new Set(['wallet_getCallsStatus', 'wallet_getCapabilities'])

// Farcaster's contracts on Optimism: transfers, recovery changes, key adds and registrations
const FARCASTER = new Set([
  '0x00000000fc6c5f01fc30151999387bb99a9f489b', // IdRegistry
  '0x00000000fc25870c6ed6b6c7e41fb078b7656f69', // IdGateway
  '0x00000000fc1237824fb747abde0ff18990e59b7e', // KeyRegistry
  '0x00000000fc56947c7e7183f8ca4b62398caadf0b', // KeyGateway
  '0x00000000fcce7f938e7ae6d3c335bd6a1a7c593d', // StorageRegistry
  '0x00000000fc04c910a0b5fea33b03e0447ad0b0aa', // Bundler
  '0x00000000fc700472606ed4fa22623acf62c60553', // SignedKeyRequestValidator
  '0x00000000fcb080a4d6c39a9354da9eb9bc104cd7', // RecoveryProxy
])

const text = (m: unknown) => {
  const s = String(m ?? '')
  return /^0x([0-9a-f]{2})*$/i.test(s) ? new TextDecoder().decode(unhex(s)) : s
}

// signing in to these with the person's wallet could hand over their Farcaster account
const FARCASTER_SITES = /(^|\.)(farcaster\.xyz|warpcast\.com|quilcast\.com)$/i

/** For a message about to be signed (Ethereum or Solana). Throws for Farcaster logins and Quilcast's own custody
 *  messages (write.ts; the drafts key's signature is that key's secret), which only Quilcast's own prompts may sign.
 *  Returns the site a Sign-In message is for when that isn't the app's own host, so the person can be asked: one app
 *  could otherwise sign you in somewhere else as you. */
export function signInCheck(host: string, m: string): string | undefined {
  if (/farcaster:\/\/fid\/|Direct cast authorization|"method"\s*:\s*"generateToken"|Quilcast drafts key for FID/i.test(m)) throw rpcError(4100, "Mini apps can't ask for Farcaster account signatures.")
  const site = m.match(/^(?:https?:\/\/)?(\S+) wants you to sign in with your (?:Ethereum|Solana) account:/)?.[1]
  if (!site || site === host) return
  if (FARCASTER_SITES.test(site.replace(/:\d+$/, ''))) throw rpcError(4100, `Mini apps can't sign you in to ${site}.`)
  return site
}

const uint = (v: unknown, max = Number.MAX_SAFE_INTEGER) => {
  const x = typeof v === 'number' ? v : typeof v === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(v) ? Number(v) : NaN
  return Number.isSafeInteger(x) && x >= 0 && x <= max ? x : undefined
}
const U32 = 2 ** 32 - 1
// what Hypersnap takes in a key add (validations/key.rs): these message types, 1 to 16 of them, for up to 90 days unused
export const KEY_SCOPES = [1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14, 15]
const KEY_TTL = 90 * 86400
const n = (name: string, type: string) => ({ name, type })
export type KeyRequest = { typed: Typed; fid: number; key: string; scopes: number[]; ttl: number; nonce: number }
/** The custody's signature on Hypersnap's gasless key add (fc.ts keyAddAuth), as an app sent it, or undefined when
 *  it's anything else. What gets signed is rebuilt from the checked fields, so it's exactly what the prompt shows.
 *  The key request that goes with it (SignedKeyRequest) is the app's to sign with its own account: one for the
 *  person's fid would let the app max out the self-revoke counter Quilcast's sign-out uses, so it stays refused. */
export function keyRequest(t: any): KeyRequest | undefined {
  const d = t?.domain
  if (t?.primaryType !== 'KeyAdd' || !d || typeof d !== 'object' || Object.keys(d).sort().join() !== 'chainId,name,version') return
  if (d.name !== KEY_ADD_DOMAIN.name || String(d.version) !== KEY_ADD_DOMAIN.version || uint(d.chainId) !== KEY_ADD_DOMAIN.chainId) return
  // a types object shared with the key request may carry its struct too; it's not signed, as this is rebuilt
  const { EIP712Domain: _, SignedKeyRequest: __, ...types } = t.types || {}
  const fields = (f: unknown) => (Array.isArray(f) ? JSON.stringify(f.map((x) => [x?.name, x?.type])) : '')
  if (Object.keys(types).join() !== 'KeyAdd' || fields(types.KeyAdd) !== fields(KEY_ADD_TYPES.KeyAdd)) return
  const m = t.message || {}
  const key = typeof m.key === 'string' && /^0x[0-9a-f]{64}$/i.test(m.key) ? m.key.toLowerCase() : undefined
  const scopes = Array.isArray(m.scopes) ? m.scopes.map((x: unknown) => uint(x, U32)) : []
  // Hypersnap takes an account's key nonces only rising, so one far ahead would lock out every later key add and
  // custody key removal; Quilcast's own are unix seconds (write.ts), and an app's may run at most minutes ahead (and
  // above 0, which Hypersnap never takes)
  const [fid, ttl, nonce] = [uint(m.fid), uint(m.ttl, KEY_TTL), uint(m.nonce, Math.floor(Date.now() / 1000) + 600)]
  // Hypersnap only needs the deadline to be a non-zero u32 and never holds the key add to it, so it isn't shown
  const deadline = uint(m.deadline, U32)
  // keyType 1 is ed25519, the only kind there is; a key add the network would refuse isn't asked about
  if (!key || !fid || !deadline || uint(m.keyType) !== 1 || !Array.isArray(m.scopes) || !scopes.length || scopes.length > 16 || scopes.some((x: any) => !KEY_SCOPES.includes(x)) || !ttl || !nonce) return
  const typed: Typed = { domain: { ...KEY_ADD_DOMAIN }, types: { EIP712Domain: [n('name', 'string'), n('version', 'string'), n('chainId', 'uint256')], KeyAdd: KEY_ADD_TYPES.KeyAdd }, primaryType: 'KeyAdd', message: { fid, key, keyType: 1, scopes, ttl, nonce, deadline } }
  return { typed, fid, key, scopes, ttl, nonce }
}
/** Whether JSON text names a key twice in one object, or has a __proto__ key: parsers differ on which copy they keep
 *  (or whether __proto__ is a prototype), so a wallet could read another request than the guard did. */
export function twoFaced(json: string) {
  const keys: (Set<string> | undefined)[] = []
  for (const [x] of json.matchAll(/"(?:[^"\\]|\\.)*"\s*:|"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    if (x === '{' || x === '[') keys.push(x === '{' ? new Set() : undefined)
    else if (x === '}' || x === ']') keys.pop()
    else if (x.endsWith(':')) {
      const k = JSON.parse(x.slice(0, -1)), seen = keys.at(-1)
      if (k === '__proto__' || seen?.has(k)) return true
      seen?.add(k)
    }
  }
  return false
}
/** Throws (code 4100) if a wallet request from the app at `host` must not reach the wallet of `me`. Returns a
 *  site to confirm with the person (see signInCheck), or a key add (keyRequest) for `account`, which only its
 *  custody may sign. */
export function checkWallet(host: string, me: string, method: string, params: any[], account?: { fid?: number; custody?: string }): string | KeyRequest | undefined {
  const no = (why: string) => {
    throw rpcError(4100, why)
  }
  const mine = (a: unknown) => String(a).toLowerCase() === me || no("That address isn't the connected one.")
  const to = (x: unknown) => FARCASTER.has(String(x).toLowerCase()) && no("Mini apps can't send transactions to Farcaster's account contracts.")
  if (method === 'personal_sign') {
    mine(params[1])
    return signInCheck(host, text(params[0]))
  } else if (method === 'eth_signTypedData_v4') {
    mine(params[0])
    let t: any, raw: string | undefined
    try {
      t = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1]
      raw = typeof params[1] === 'string' ? params[1] : JSON.stringify(t, (_, v) => (typeof v === 'bigint' ? String(v) : v))
    } catch {}
    // the wallet gets the app's own string (so numbers past 2^53 stay exact), so it must read as this does
    // and only the keys EIP-712 has, spelled exactly: Go's JSON (geth's signer) reads "PrimaryType" as primaryType
    const only = (o: unknown, keys: string[]) => Object.keys(o ?? {}).every((k) => keys.includes(k))
    if (!t || typeof t !== 'object' || !raw || twoFaced(raw) || !only(t, ['types', 'primaryType', 'domain', 'message']) || !only(t.domain, ['name', 'version', 'chainId', 'verifyingContract', 'salt'])) no("The wallet can't read that request.")
    const k = keyRequest(t)
    if (k) {
      if (k.fid === account?.fid && me === account.custody?.toLowerCase()) return k
      // `custody`: the app only hears no, so Quilcast tells the person how they could approve it (miniapp.tsx)
      throw Object.assign(rpcError(4100, "Connect this account's custody wallet to add a key to it."), { custody: k.fid === account?.fid })
    }
    // a name sent as bytes rather than text would read past the test below, yet some signers hash it as that text;
    // and the struct names are hashed whatever the domain says
    const d = t.domain || {}
    if (['name', 'verifyingContract'].some((f) => d[f] != null && typeof d[f] !== 'string')) no("The wallet can't read that request.")
    if ([t.primaryType, ...Object.keys(t.types || {})].some((x) => /^(KeyAdd|KeyRemove|SignedKeyRequest)$/.test(String(x)))) no("Mini apps can't ask for Farcaster account signatures.")
    if ([d.name, text(d.name)].some((x) => /farcaster|hypersnap/i.test(String(x))) || FARCASTER.has(String(d.verifyingContract).toLowerCase())) no("Mini apps can't ask for Farcaster account signatures.")
  } else if (method === 'eth_sendTransaction') {
    const tx = params[0]
    if (!tx || typeof tx !== 'object') no('Missing transaction.')
    if (tx.from !== undefined) mine(tx.from)
    to(tx.to)
  } else if (method === 'wallet_sendCalls') {
    const p = params[0]
    if (!p || typeof p !== 'object' || !Array.isArray(p.calls)) no('Missing calls.')
    if (p.from !== undefined) mine(p.from)
    for (const c of p.calls) to(c?.to)
  }
}

/** Signs a key add checkWallet handed back, once the person says yes (a no is 4001). What's signed is the key add as
 *  rebuilt, what the prompt showed, never the app's params: an outside wallet gets it as JSON on its own chain, the
 *  Quilcast wallet signs it with viem (which adds EIP712Domain itself). On yes the nonce is kept on the account, as
 *  Hypersnap takes key nonces only rising and Quilcast's own next key add must go above it (write.ts); kept on yes
 *  rather than once signed, as a wallet can still sign after Quilcast stopped waiting, and a higher nonce costs nothing. */
export async function signKeyAdd<A extends { fid?: number; nonce?: number }>(k: KeyRequest, address: string, h: {
  confirm: (k: KeyRequest) => Promise<boolean>
  accounts: () => A[]
  save: (a: A) => void
  wallet: { request: (chain: number, params: unknown[]) => Promise<unknown> } | { signer: () => Promise<{ signTypedData: (t: any) => Promise<unknown> }> }
}) {
  if (!(await h.confirm(k))) throw rpcError(4001, 'You declined.')
  const a = h.accounts().find((x) => x.fid === k.fid)
  if (a && k.nonce > (a.nonce || 0)) h.save({ ...a, nonce: k.nonce })
  if ('request' in h.wallet) return h.wallet.request(k.typed.domain.chainId!, [address, JSON.stringify(k.typed)])
  const { EIP712Domain: _, ...types } = k.typed.types
  return (await h.wallet.signer()).signTypedData({ ...k.typed, types })
}

// --- what a request does, in words: the calls and signatures drainers use ---

const sel = (sig: string) => '0x' + hex(keccak_256(utf8(sig)).slice(0, 4))
const CALLS = Object.fromEntries(([
  ['approve(address,uint256)', 'approve'], ['increaseAllowance(address,uint256)', 'approve'], ['setApprovalForAll(address,bool)', 'approveAll'],
  // Permit2's own approve(token, spender, amount, expiration)
  ['approve(address,address,uint160,uint48)', 'approve2'],
  ['transfer(address,uint256)', 'transfer'], ['transferFrom(address,address,uint256)', 'move'],
  ['safeTransferFrom(address,address,uint256)', 'move'], ['safeTransferFrom(address,address,uint256,bytes)', 'move'],
] as const).map(([sig, kind]) => [sel(sig), { kind, types: sig.slice(sig.indexOf('(') + 1, -1).split(',').filter((t) => t !== 'bytes') }]))

export type TokenCall = { kind: 'approve' | 'approveAll' | 'approve2' | 'transfer' | 'move'; args: (string | bigint | boolean)[] }
/** The token call in a transaction's data, when it's one that gives tokens away or lets someone else take them. */
export function tokenCall(data: unknown): TokenCall | undefined {
  const d = String(data || '').toLowerCase()
  const c = /^0x[0-9a-f]*$/.test(d) ? CALLS[d.slice(0, 10)] : undefined
  const words = c?.types.map((_, i) => d.slice(10 + i * 64, 74 + i * 64))
  if (!c || !words || words.some((w) => w.length < 64)) return
  return { kind: c.kind, args: c.types.map((t, i) => (t === 'address' ? '0x' + words[i].slice(24) : t === 'bool' ? BigInt('0x' + words[i]) !== 0n : BigInt('0x' + words[i]))) }
}
/** Amounts this big are "everything you have", whatever the token. */
export const UNLIMITED = 2n ** 128n

/** A typed-data signature that hands something over: a permit lets `spender` take tokens without asking again, a
 *  Seaport order puts NFTs up for sale. */
export function typedRisk(t: any): { kind: 'permit' | 'listing'; spender?: string } | undefined {
  const name = String(t?.domain?.name || '')
  const type = String(t?.primaryType || '')
  if (type === 'Permit' || name === 'Permit2' || /^Permit(Single|Batch|TransferFrom|BatchTransferFrom|WitnessTransferFrom|BatchWitnessTransferFrom)$/.test(type))
    return { kind: 'permit', spender: typeof t?.message?.spender === 'string' ? t.message.spender : undefined }
  if (name === 'Seaport' || type === 'OrderComponents') return { kind: 'listing' }
}

/** EIP-55 mixed-case address: Sign-In with Ethereum verifiers refuse lowercase ones. */
export const checksum = (a: string) => {
  const low = a.toLowerCase().replace(/^0x/, '')
  const h = hex(keccak_256(utf8(low)))
  return '0x' + [...low].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join('')
}

const iso = (s: unknown) => {
  const t = Date.parse(String(s))
  if (Number.isNaN(t)) throw new Error('Invalid time.')
  return new Date(t).toISOString()
}

/** The Sign In With Farcaster message for the app at `origin`. Everything the app passes in is checked or
 *  re-written first, so it can't add lines (another domain, other resources) to what gets signed. */
export function siwf(o: { origin: string; address: string; fid: number; nonce: unknown; notBefore?: unknown; expirationTime?: unknown; now?: Date }) {
  const nonce = String(o.nonce ?? '')
  if (!/^[a-zA-Z0-9]{8,96}$/.test(nonce)) throw new Error('Invalid nonce.')
  const { host, origin } = new URL(o.origin)
  return [
    `${host} wants you to sign in with your Ethereum account:`,
    checksum(o.address),
    '',
    'Farcaster Auth',
    '',
    `URI: ${origin}`,
    'Version: 1',
    'Chain ID: 10',
    `Nonce: ${nonce}`,
    `Issued At: ${(o.now || new Date()).toISOString()}`,
    ...(o.expirationTime === undefined ? [] : [`Expiration Time: ${iso(o.expirationTime)}`]),
    ...(o.notBefore === undefined ? [] : [`Not Before: ${iso(o.notBefore)}`]),
    'Resources:',
    `- farcaster://fid/${o.fid}`,
  ].join('\n')
}
