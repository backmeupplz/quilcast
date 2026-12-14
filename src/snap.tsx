// A Farcaster snap in a cast (public/developers/snaps.html, docs.farcaster.xyz/snap): a card the link's server
// describes in JSON, drawn here from server/snap.mjs's cleaned tree (known elements only, ids e0…, https pictures),
// so nothing of the snap's runs and its pictures come through /api/img. Loaded the first time a snap shows.
// A tap on a `submit` button signs what it sends with the account's key (a JSON Farcaster Signature, write.ts
// signEvent) and POSTs it through /api/snap; the answer is the card's next page. Everything else stays in Quilcast.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import { account, go, myUser, read, save, safeUrl, type Cast } from './api.ts'
import { t } from './i18n.ts'
import { lookalike, nativeFid } from './shared.ts'
import { handle, Img, launchUrl, requireAccount, shell, stop, toast, unfurl, w } from './ui.tsx'
import { inputsOf, payloadOf, resolve, type El, type Press, type Snap } from './snapdata.ts'
export type { Snap }

type Say = { title: string; body: string; yes: string; done: (ok: boolean) => void } | null

// lucide's icons (ISC licence), the spec's set, each as one path
const ICON: Record<string, string> = {
  'arrow-right': 'M5 12h14M12 5l7 7-7 7',
  'arrow-left': 'M12 19l-7-7 7-7M19 12H5',
  'external-link': 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  'chevron-right': 'M9 18l6-6-6-6',
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18M6 6l12 12',
  'alert-triangle': 'M21.73 18l-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01',
  info: 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0M12 16v-4M12 8h.01',
  clock: 'M12 6v6l4 2M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0',
  heart: 'M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5',
  'message-circle': 'M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719',
  repeat: 'M17 2l4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3',
  share: 'M12 2v13M16 6l-4-4-4 4M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8',
  user: 'M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M8 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3.128a4 4 0 0 1 0 7.744M22 21v-2a4 4 0 0 0-3-3.87M5 7a4 4 0 1 0 8 0a4 4 0 1 0 -8 0',
  star: 'M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z',
  trophy: 'M10 14.66v1.626a2 2 0 0 1-.976 1.696A5 5 0 0 0 7 21.978M14 14.66v1.626a2 2 0 0 0 .976 1.696A5 5 0 0 1 17 21.978M18 9h1.5a1 1 0 0 0 0-5H18M4 22h16M6 9a6 6 0 0 0 12 0V3a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1zM6 9H4.5a1 1 0 0 1 0-5H6',
  zap: 'M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z',
  flame: 'M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4',
  gift: 'M12 7v14M20 11v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8M7.5 7a1 1 0 0 1 0-5A4.8 8 0 0 1 12 7a4.8 8 0 0 1 4.5-5 1 1 0 0 1 0 5M4 7h16a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 9a2 2 0 1 0 4 0a2 2 0 1 0 -4 0M21 15l-3.086-3.086a2 2 0 0 0-2.828 0L6 21',
  play: 'M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z',
  pause: 'M15 3h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM6 3h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z',
  wallet: 'M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4',
  coins: 'M13.744 17.736a6 6 0 1 1-7.48-7.48M15 6h1v4M6.134 14.768l.866-.5 2 3.464M10 8a6 6 0 1 0 12 0a6 6 0 1 0 -12 0',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  'refresh-cw': 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5',
  bookmark: 'M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z',
  'thumbs-up': 'M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88M7 10v12',
  'thumbs-down': 'M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88M17 14V2',
  'trending-up': 'M16 7h6v6M22 7l-8.5 8.5-5-5L2 17',
  'trending-down': 'M16 17h6v-6M22 17l-8.5-8.5-5 5L2 7',
}
const Ico = ({ name, size = 16, color }: { name: string; size?: number; color?: string }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style={color ? { color } : undefined}>
    <path d={ICON[name]} />
  </svg>
)

const PALETTE = ['gray', 'blue', 'red', 'amber', 'green', 'teal', 'purple', 'pink']
/** A snap color (a palette name, `accent` or #rrggbb) as CSS: the palette's light and dark values live in style.css. */
const color = (c?: string) => (!c || c === 'accent' ? 'var(--sa)' : PALETTE.includes(c) ? `var(--snap-${c})` : /^#[0-9a-f]{6}$/i.test(c) ? c : 'var(--sa)')

// the spec's limit for buttons side by side, by their labels' length (docs.farcaster.xyz/snap/buttons): past it they stack
const ROW = [0, 0, 20, 15, 11, 8]
// the first pages whose effects have played (SnapCard)
const played = new Set<string>()
/** What a tap can do where the card isn't in a cast (the composer's preview): turn its own pages, nothing else. */
const works = (press: Press | undefined, c?: Cast) => !!press && (!!c || press.action.startsWith('paginator_'))

// --- signing ---

// what each account said yes to: taps from a card served by one origin, sent to a target origin (`from>to`). A yes to
// one host's own snap doesn't let another host's card send taps there in your name
const HOSTS = 'quilcast:snapHosts'
const allowed = (fid: number, pair: string) => (read<Record<string, string[]>>(HOSTS, {})[fid] || []).includes(pair)
const allow = (fid: number, pair: string) => {
  const all = read<Record<string, string[]>>(HOSTS, {})
  save(HOSTS, { ...all, [fid]: [...new Set([...(all[fid] || []), pair])].slice(-200) })
}

/** The snap's answer through /api/snap; `ours` when our server turned the tap down itself (its words, no host's). */
async function relay(target: string, jfs: object): Promise<{ snap?: Snap; status?: number; error?: string; ours?: boolean }> {
  const r = await fetch('/api/snap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target, jfs }) })
  const j = await r.json().catch(() => ({}))
  // `ours` with a 200 too: the snap answered with something our server wouldn't draw (server/snap.mjs answerOf)
  return r.ok ? (j.ours ? { ...j, error: t(j.error) } : j) : { error: t(j?.error || "Couldn't reach the snap."), ours: true, status: r.status }
}

// --- the card ---

/** A snap embed: `first` is the page server/unfurl.mjs read. In a cast (`c`) its buttons work; in the composer's
 *  preview (no `c`) it's only shown. */
export function SnapCard({ u, first, c }: { u: string; first: Snap; c?: Cast }) {
  const [snap, setSnap] = useState(first)
  // the address the page showing came from: the cast's link, a tap's target, an open_snap's
  const [at, setAt] = useState(first.url || u)
  const [vals, setVals] = useState(() => new Map<string, unknown>())
  const [page, setPage] = useState(0)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [say, setSay] = useState<Say>(null)
  const [fx, setFx] = useState(0)
  const [full, setFull] = useState(false)
  const [tall, setTall] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const show = (s: Snap, from: string, fxToo = true) => {
    setSnap(s)
    setAt(from)
    setVals(new Map())
    const pager = Object.values(s.elements).find((e) => e.type === 'paginator')
    setPage(Math.min(pager?.props.initialPage || 0, Math.max(0, (pager?.children?.length || 1) - 1)))
    setError('')
    if (fxToo && s.effects.length) setFx((x) => x + 1)
  }
  // the same page read again (an hour on) doesn't start the card over
  const same = useMemo(() => JSON.stringify(first), [first])
  // its effects play the first time it shows in a cast in this tab, not each time the card is drawn again (scrolled
  // back to), nor in the composer's preview
  useEffect(() => show(first, first.url || u, !!c && !played.has(same) && !!played.add(same)), [same])
  // past 500px the card is cut off, with a button to see the rest
  useLayoutEffect(() => setTall(!!body.current && body.current.scrollHeight > 500), [snap, page, vals])
  // `more`: a value set by the same tap (a cell), which the state doesn't have yet
  const fields = (more?: [string, unknown]) => (more ? inputsOf(snap, new Map(vals).set(...more)) : inputsOf(snap, vals))
  // what the fields show: the same values a submit would send
  const now = fields()
  // someone signed out sees the card as it is (a button that needs an account asks them to join)
  const live = !!c && !!account?.done
  const set = (name: string, v: unknown) => setVals((m) => new Map(m).set(name, v))
  const ask = (title: string, body: string, yes: string) => new Promise<boolean>((done) => setSay({ title, body, yes, done: (ok) => (setSay(null), done(ok)) }))

  async function submit(target: string, inputs: Map<string, unknown>) {
    if (!c || !requireAccount()) return
    const a = account!
    const fid = a.fid!
    const { origin, host } = new URL(target)
    const shown = lookalike(target) || host
    const pair = `${new URL(at).origin}>${origin}`
    if (!allowed(fid, pair)) {
      const ok = await ask(t('Send this to {host}?', { host: shown }), t('{host} gets your FID ({name}) and what you picked in this card, signed with your Quilcast key. The signature only works for {host}: it can\'t post, follow or change anything on your account.', { host: shown, name: `@${handle(myUser()!)}` }), t('Send'))
      // another account picked while the prompt was up: its key would sign this account's FID
      if (!ok || account?.fid !== fid) return
      allow(fid, pair)
    }
    setBusy(t('Sending…'))
    setError('')
    try {
      const write = await w()
      // never a transaction here: the one that adds a key is asked about below
      const send = async (appKey: boolean) => relay(target, await write.signEvent(payloadOf(target, fid, inputs, c), appKey, undefined, false))
      let r = await send(false)
      // a snap that checks keys on Farcaster's Optimism contracts (the stock verifier) doesn't know this browser's
      // Hypersnap key: an account registered there can sign with its on-chain key instead. One it has is used as is;
      // adding one (or one in place of a removed key) is a transaction, which the person says yes to first
      if (r.status === 401 && !nativeFid(fid)) {
        let ok = await write.ensureAppKey(setBusy, undefined, a, false).then(() => true, (e) => (e?.code === 'tx' ? false : Promise.reject(e)))
        if (!ok && (await ask(t('{host} only accepts keys registered on Optimism', { host: shown }), t('Add one to your account? It takes one transaction on Optimism, and mini app notifications use the same key.'), t('Add key'))))
          ok = !!(await write.ensureAppKey(setBusy, undefined, a))
        // still the same account after the prompt and the key's wait
        if (ok && account?.fid === fid) {
          setBusy(t('Sending…'))
          r = await send(true)
          // a key added just now may take Snapchain a few seconds to list, and our server checks it there
          if (r.ours && r.status === 403) r = await new Promise((ok) => setTimeout(ok, 5000)).then(() => send(true))
        }
      }
      if (r.snap) show(r.snap, target)
      else setError(r.ours ? r.error! : r.error ? `${shown}: ${r.error}` : t("{host} didn't take that ({status}).", { host: shown, status: r.status || 0 }))
    } catch (e: any) {
      setError(t(e?.message || "Couldn't reach the snap."))
    }
    setBusy('')
  }

  async function act(press: Press, more?: [string, unknown]) {
    if (busy || say) return
    const { action } = press
    const inputs = fields(more)
    const s = { ...snap.state, inputs: Object.fromEntries(inputs), theme: { accent: snap.accent } }
    const p = (k: string) => resolve(press.params[k], s)
    const str = (k: string) => (p(k) == null ? undefined : String(p(k)))
    const link = () => {
      const x = safeUrl(str('target'))
      if (!x?.startsWith('https://')) return toast('That is not a web link.'), undefined
      return x
    }
    const pages = Object.values(snap.elements).find((e) => e.type === 'paginator')?.children?.length || 0
    if (action === 'submit') return submit(press.params.target, inputs)
    if (action === 'paginator_next') return setPage((x) => Math.min(pages - 1, x + 1))
    if (action === 'paginator_prev') return setPage((x) => Math.max(0, x - 1))
    if (action === 'paginator_go_to') return setPage(Math.min(Math.max(0, pages - 1), press.params.page))
    if (!c) return
    if (action === 'open_url') {
      const x = link()
      if (x && !(lookalike(x) && shell.link(x))) open(x, '_blank', 'noopener,noreferrer')
    } else if (action === 'open_snap') {
      const x = link()
      if (!x) return
      setBusy(t('Loading…'))
      const d = await unfurl(x)
      setBusy('')
      // not a snap after all: the link, behind its sheet (a tab opened after the wait would be taken for a popup)
      d?.snap ? show(d.snap as Snap, d.snap.url || x) : shell.link(x)
    } else if (action === 'open_mini_app') {
      const x = link()
      if (x) launchUrl(x)
    } else if (action === 'view_cast') {
      const h = str('hash')?.replace(/^0x/i, '')
      h && /^[0-9a-f]{40}$/i.test(h) ? go(`/c/${h.toLowerCase()}`) : toast('Invalid cast hash.')
    } else if (action === 'view_profile') {
      const fid = Number(p('fid'))
      Number.isSafeInteger(fid) && fid > 0 ? go(`/u/${fid}`) : toast('Invalid fid.')
    } else if (action === 'view_channel') {
      const k = str('channelKey')?.replace(/^\//, '').toLowerCase()
      if (k && /^[a-z0-9-]{1,64}$/.test(k)) go(`/channel/${k}`)
    } else if (action === 'compose_cast') {
      if (!requireAccount()) return
      const k = str('channelKey')?.toLowerCase()
      const embeds = [p('embeds')].flat().map((x) => safeUrl(x == null ? undefined : String(x))).filter((x): x is string => !!x).slice(0, 2)
      shell.compose({ text: (str('text') || '').slice(0, 1024), embeds, channel: k && /^[a-z0-9-]{1,64}$/.test(k) ? k : undefined })
    } else if (action === 'view_token' || action === 'send_token' || action === 'swap_token') {
      if (action !== 'view_token' && !requireAccount()) return
      const m = await import('./walletui.tsx')
      try {
        action === 'view_token' ? shell.link(m.tokenPage(str('token'))) : await m.askMove(action === 'send_token'
          ? { kind: 'send', token: str('token'), amount: str('amount'), to: str('recipientAddress'), fid: Number(p('recipientFid')) || undefined }
          : { kind: 'swap', token: str('sellToken'), buy: str('buyToken') })
      } catch (e: any) {
        toast(e.message)
      }
    }
  }

  const els = snap.elements
  const kids = (e: El) => (e.children || []).map(draw)
  function draw(id: string): ComponentChildren {
    const e = els[id]
    if (!e) return null
    const p = e.props
    const press = e.on?.press
    switch (e.type) {
      case 'stack': {
        const n = e.children?.length || 0
        // buttons side by side only while their labels fit (the reference cards' rule)
        const allButtons = n > 1 && e.children!.every((k) => els[k]?.type === 'button')
        const across = p.direction === 'horizontal' && !(allButtons && (n > 5 || e.children!.reduce((s, k) => s + els[k].props.label.length, 0) > ROW[n]))
        const gap = p.gap || (across ? (n === 2 ? 'lg' : n === 3 ? 'md' : n >= 4 ? 'sm' : 'md') : 'md')
        return <div class={`sn-stack ${across ? 'sn-row' : 'sn-col'} sn-gap-${gap} sn-j-${p.justify || 'start'}${p.columns && across ? ' sn-grid' : ''}${p.equalWidth ? ' sn-eq' : ''}`} style={p.columns && across ? { gridTemplateColumns: `repeat(${p.columns}, minmax(0, 1fr))` } : undefined}>{kids(e)}</div>
      }
      case 'text':
        return <p class={`sn-text sn-${p.size} sn-${p.weight}`} style={{ textAlign: p.align, ...(p.maxLines && { WebkitLineClamp: p.maxLines, display: '-webkit-box', WebkitBoxOrient: 'vertical', overflow: 'hidden' }) }}>{p.content}</p>
      case 'button':
        return (
          <button type="button" class={`sn-btn sn-${p.variant}`} disabled={p.disabled || !works(press, c) || !!busy} onClick={() => press && act(press)}>
            {p.icon && <Ico name={p.icon} />}<span>{p.label}</span>
          </button>
        )
      case 'badge':
        return <span class={`sn-badge sn-${p.variant}`} style={{ '--sc': color(p.color) }}>{p.icon && <Ico name={p.icon} size={12} />}{p.label}</span>
      case 'icon':
        return <Ico name={p.name} size={p.size === 'sm' ? 16 : 20} color={color(p.color)} />
      case 'image':
        return (
          <div class="sn-img" style={{ aspectRatio: p.aspect.replace(':', ' / ') }}>
            <Img src={p.url} low />
            {(p.title || p.subtitle) && <span class="sn-img-text">{p.title && <b>{p.title}</b>}{p.subtitle && <span>{p.subtitle}</span>}</span>}
          </div>
        )
      case 'item': {
        const m = p.media
        return (
          <div class="sn-item">
            {m?.variant === 'icon' && <span class="sn-media"><Ico name={m.name} size={20} color={color(m.color)} /></span>}
            {m?.variant === 'image' && <span class={`sn-media${m.round ? ' sn-round' : ''}`}><Img src={m.url} low /></span>}
            <span class="sn-item-text"><b>{p.title}</b>{p.description && <span>{p.description}</span>}</span>
            {!!e.children?.length && <span class="sn-item-act">{kids(e)}</span>}
          </div>
        )
      }
      case 'item_group':
        return <div class={`sn-group sn-gap-${p.gap || 'none'}${p.border ? ' sn-border' : ''}${p.separator ? ' sn-sep' : ''}`}>{kids(e)}</div>
      case 'progress':
        return (
          <div class="sn-progress">
            {p.label && <span>{p.label}</span>}
            <div role="progressbar" aria-valuemin={0} aria-valuemax={p.max} aria-valuenow={p.value}><i style={{ width: `${(p.value / p.max) * 100}%` }} /></div>
          </div>
        )
      case 'separator':
        return <hr class={`sn-separator sn-${p.orientation}`} />
      case 'bar_chart': {
        const max = p.max || Math.max(...p.bars.map((b: any) => b.value)) || 1
        return (
          <div class="sn-bars">
            {p.bars.map((b: any) => (
              <div class="sn-bar"><span class="sn-bar-label">{b.label}</span><span class="sn-bar-track"><i style={{ width: `${Math.min(100, (b.value / max) * 100)}%`, background: color(b.color || p.color) }} /></span><span class="sn-bar-value">{b.value.toLocaleString()}</span></div>
            ))}
          </div>
        )
      }
      case 'cell_grid': {
        const cells = new Map<string, any>(p.cells.map((x: any) => [`${x.row},${x.col}`, x]))
        const value = (r: number, col: number) => cells.get(`${r},${col}`)?.value ?? `${r},${col}`
        const got = now.get(p.name)
        const picked = new Set(typeof got === 'string' && got ? (p.select === 'multiple' ? got.split('|') : [got]) : [])
        const tap = (r: number, col: number) => {
          const v = value(r, col)
          const next = new Set(picked)
          next.has(v) ? next.delete(v) : next.add(v)
          const got = p.select === 'multiple' ? [...next].join('|') : v
          set(p.name, got)
          // the tapped cell's value is what its action sees
          if (p.select === 'off' && works(press, c)) act(press!, [p.name, got])
        }
        const tappable = p.select !== 'off' || works(press, c)
        return (
          <div class={`sn-grid-cells sn-gap-${p.gap} sn-w-${p.maxWidth}`} style={{ gridTemplateColumns: `repeat(${p.cols}, minmax(0, 1fr))` }}>
            {Array.from({ length: p.rows * p.cols }, (_, i) => {
              const [r, col] = [Math.floor(i / p.cols), i % p.cols]
              const x = cells.get(`${r},${col}`)
              const style = { background: x?.color ? color(x.color) : undefined, color: x?.textColor ? color(x.textColor) : undefined, ...(p.cellAspectRatio === 'square' ? { aspectRatio: '1' } : { height: `${p.rowHeight}px` }) }
              return tappable
                ? <button type="button" class={`sn-cell${p.select !== 'off' && picked.has(value(r, col)) ? ' on' : ''}${x?.color ? ' sn-filled' : ''}`} style={style} disabled={!!busy || (p.select !== 'off' && !live)} aria-label={x?.content || value(r, col)} onClick={() => tap(r, col)}>{x?.content}</button>
                : <span class={`sn-cell${x?.color ? ' sn-filled' : ''}`} style={style}>{x?.content}</span>
            })}
          </div>
        )
      }
      case 'paginator': {
        const n = e.children?.length || 0
        const at = Math.min(page, Math.max(0, n - 1))
        const bar = (p.showControls || p.showIndicators) && n > 1 && (
          <div class="sn-pager">
            {p.showControls && <button type="button" class="sn-pg" aria-label={t('Previous')} disabled={at === 0} onClick={() => setPage(at - 1)}><Ico name="arrow-left" /></button>}
            {p.showIndicators && <span class="sn-dots">{e.children!.map((_, i) => <i class={i === at ? 'on' : ''} />)}</span>}
            {p.showControls && <button type="button" class="sn-pg" aria-label={t('Next')} disabled={at >= n - 1} onClick={() => setPage(at + 1)}><Ico name="arrow-right" /></button>}
          </div>
        )
        return <div class="sn-paginator">{p.controlsPosition === 'top' && bar}<div key={at} class={`sn-page sn-${p.transition}`}>{n ? draw(e.children![at]) : null}</div>{p.controlsPosition !== 'top' && bar}</div>
      }
      case 'input': {
        const v = now.get(p.name)
        return (
          <label class="sn-field">
            {p.label && <span>{p.label}</span>}
            <input type="text" inputMode={p.type === 'number' ? 'decimal' : undefined} placeholder={p.placeholder} maxLength={p.maxLength} value={String(v ?? '')} disabled={!live} onInput={(x) => set(p.name, x.currentTarget.value)} />
          </label>
        )
      }
      case 'slider': {
        const v = Number(now.get(p.name))
        return (
          <label class="sn-field">
            {(p.label || p.showValue) && <span class="sn-field-row"><span>{p.label}</span>{p.showValue && <b>{Math.round(v * 1000) / 1000}</b>}</span>}
            <input type="range" min={p.min} max={p.max} step={p.step} value={v} disabled={!live} onInput={(x) => set(p.name, Number(x.currentTarget.value))} />
          </label>
        )
      }
      case 'switch': {
        const on = Boolean(now.get(p.name))
        return (
          <label class="sn-field sn-switch">
            <span>{p.label}</span>
            <input type="checkbox" role="switch" checked={on} disabled={!live} onChange={(x) => set(p.name, x.currentTarget.checked)} />
          </label>
        )
      }
      case 'toggle_group': {
        const v = now.get(p.name)
        const on = new Set(Array.isArray(v) ? v : v == null ? [] : [v])
        // options side by side while they fit, as buttons do
        const across = p.orientation === 'horizontal' && p.options.reduce((s: number, o: string) => s + o.length, 0) <= (ROW[p.options.length] || 0)
        return (
          <div class="sn-field">
            {p.label && <span>{p.label}</span>}
            <div class={`sn-toggles ${across ? 'sn-row' : 'sn-col'} sn-${p.variant}`} role="group">
              {p.options.map((o: string) => (
                <button type="button" aria-pressed={on.has(o)} class={on.has(o) ? 'on' : ''} disabled={!live}
                  onClick={() => set(p.name, p.multiple ? (on.has(o) ? [...on].filter((x) => x !== o) : [...on, o]) : o)}>{o}</button>
              ))}
            </div>
          </div>
        )
      }
    }
    return null
  }

  const host = new URL(at).hostname.replace(/^www\./, '')
  return (
    <div class="snap" style={{ '--sa': color(snap.accent) }} onClick={stop}>
      <div ref={body} class={`sn-body${tall && !full ? ' sn-cut' : ''}`} aria-busy={!!busy}>
        {draw(snap.root)}
        {fx > 0 && <Effects key={fx} kinds={snap.effects} />}
      </div>
      {tall && <button type="button" class="sn-more" onClick={() => setFull(!full)}>{full ? t('Show less') : t('Show more')}</button>}
      {error && <p class="sn-error" role="alert">{error}</p>}
      <a class="sn-foot" href={at} target="_blank" rel="noopener noreferrer nofollow" onClick={(e) => lookalike(at) && shell.link(at) && e.preventDefault()}>
        <span>{lookalike(at) || host}</span>{busy && <span class="sn-busy">{busy}</span>}
      </a>
      {say && (
        <div class="lc-say" role="dialog" aria-label={say.title}>
          <b>{say.title}</b>
          <span>{say.body}</span>
          <span class="btns">
            <button class="btn ghost small" onClick={() => say.done(false)}>{t('Cancel')}</button>
            <button class="btn small" onClick={() => say.done(true)}>{say.yes}</button>
          </span>
        </div>
      )}
    </div>
  )
}

/** Confetti falling, or fireworks bursting, once over the card (style.css; none when motion is reduced). */
function Effects({ kinds }: { kinds: string[] }) {
  const [on, setOn] = useState(true)
  useEffect(() => void setTimeout(() => setOn(false), 3000), [])
  // placed once, so the card drawing again (typing in a field) doesn't move them
  const [bits] = useState(() => {
    const hue = (i: number) => `var(--snap-${PALETTE[i % PALETTE.length]})`
    const out: { class: string; style: Record<string, string> }[] = []
    if (kinds.includes('confetti'))
      for (let i = 0; i < 40; i++) out.push({ class: 'sn-confetti', style: { left: `${Math.random() * 100}%`, background: hue(i), animationDelay: `${Math.random() * 0.6}s`, '--r': `${Math.random() * 720 - 360}deg` } })
    if (kinds.includes('fireworks'))
      for (let b = 0; b < 4; b++) {
        const [x, y] = [15 + Math.random() * 70, 15 + Math.random() * 45]
        for (let i = 0; i < 14; i++) {
          const a = (i / 14) * Math.PI * 2
          out.push({ class: 'sn-spark', style: { left: `${x}%`, top: `${y}%`, background: hue(b * 3 + i), animationDelay: `${b * 0.35}s`, '--dx': `${Math.cos(a) * 60}px`, '--dy': `${Math.sin(a) * 60}px` } })
        }
      }
    return out
  })
  return on ? <div class="sn-fx" aria-hidden="true">{bits.map((x) => <i class={x.class} style={x.style} />)}</div> : null
}
