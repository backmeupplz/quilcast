// Vibeshift Rooms' pages: the featured list, and a room — its root cast, its chat and the composer that seals
// every message before it's signed (src/rooms.ts). The messages are the replies of the room's root cast and ride
// the node like any other thread, so people on any client can see that the room is there; only members, with a
// key Vibeshift released to this device, read and write what's in it.
import { Fragment } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { account, byName, get, loadUsers, mine as myLikes, posting, settings, taps, tapped, users, type Cast, type User } from './api.ts'
import { lang, t, tn } from './i18n.ts'
import { isRoomRoot, MENTION_NAME, mentionTries, n, ROOM_ID, roomIdOf, roomName } from './shared.ts'
import { ago, Avatar, fetchCast, Header, Icon, Img, nameOf, P, requireAccount, RichText, toast, useRerenderOn, userPath, w } from './ui.tsx'
import { post, roomSigner } from './write.ts'
import { hostedSlug } from './roomhost.ts'
import { asksIn, HostedBar, HostedPeople, NewRoom, useHosted } from './roomhostui.tsx'
import { activityOf, bytes, claim, discover, join, encrypt, forgetRoom, keepRoomKeys, lockOf, markSeen, newestKey, newestRaw, openMessage, ownRooms, parseEnvelope, pickUpRooms, PLAINTEXT_BYTES, rememberRoom, repliesOf, roomKeys, VIBESHIFT, withMentions, type Envelope, type Listed, type Lock, type Refusal, type RoomMedia, type RoomReply } from './rooms.ts'

type Open = { e: Envelope; text: string; media?: RoomMedia } | null
/** Public reaction counts the bulk refetch fills in (v2 casts by hash). */
type Meta = Map<string, { likes: number; liked?: boolean }>

const isoOf = (at: number) => new Date((at + 1609459200) * 1000).toISOString()
const when = (at: number) => new Date(isoOf(at)).toLocaleString(lang, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const lower = (h: string) => h.replace(/^0x/, '').toLowerCase()
/** The node, as repliesOf reads it. */
const ask = (path: string, q: Record<string, string | number | undefined>) => get(path, q, true)

/** The accounts named "@…" in a plaintext, resolved as far as the network knows them; a name nobody has stays text. */
async function resolveMentions(plain: string) {
  const out: { fid: number; name: string }[] = []
  const asked = new Map<string, Promise<User | undefined>>()
  const ask = (n: string) => {
    n = n.toLowerCase()
    if (!asked.has(n)) asked.set(n, byName(n).catch((e) => (e?.status === 404 ? undefined : Promise.reject(e))))
    return asked.get(n)!
  }
  for (const m of plain.matchAll(new RegExp(`(^|\\s)@(${MENTION_NAME})`, 'g'))) {
    let fid: number | undefined, name = ''
    try {
      for (name of mentionTries(m[2])) if ((fid = (await ask(name))?.fid)) break
    } catch {
      continue
    }
    if (fid && out.length < 10) out.push({ fid, name })
  }
  return out
}

/** /rooms: the rooms this device has opened, and what Vibeshift features. */
export function Rooms() {
  const [rooms, setRooms] = useState<Listed[] | null>(null)
  // each own room's last message time and unread count, all at once so the list reorders only one time
  const [act, setAct] = useState<Map<string, { last: number; unread: number }>>(new Map())
  const [making, setMaking] = useState(false)
  useRerenderOn('rooms')
  const own = ownRooms()
  useEffect(() => {
    discover().then(async (rs) => {
      await loadUsers(rs.map((r) => r.fid))
      setRooms(rs)
    })
  }, [])
  // back from making a room on Vibeshift: its root cast takes a moment to reach the node, so keep looking while here
  useEffect(() => {
    const fid = account?.fid
    if (!fid) return
    const look = () => document.visibilityState === 'visible' && void pickUpRooms(fid, ask)
    look()
    const timer = setInterval(look, 15e3)
    document.addEventListener('visibilitychange', look)
    return () => (clearInterval(timer), document.removeEventListener('visibilitychange', look))
  }, [account?.fid])
  // per room, the whole conversation for its newest message and the ones newer than the last read, plus the newest
  // direct messages for a room too big for the tree; every room at once so the list reorders only one time, and a
  // room that hangs gives up after 10 s
  useEffect(() => {
    const one = (r: (typeof own)[number]) => {
      const [fid, hash] = [Number(r.id.split('.')[0]), r.id.split('.')[1]]
      return Promise.all([
        get('/v2/farcaster/cast/conversation', { identifier: hash.replace(/^0x/, ''), type: 'hash', reply_depth: 5 }, true).then((res) => res?.conversation?.cast, () => undefined),
        get('/v1/castsByParent', { fid, hash, pageSize: 25, reverse: 'true' }, true).then((res) => ((res?.messages || []) as any[]).map((m) => m?.data?.timestamp).filter(Number.isFinite), () => []),
      ]).then(([root, newest]) => {
        // a room opened while nobody had written yet has no `seen`: what came after that visit is new
        const a = activityOf(root, r.seen ?? r.at / 1000 - 1609459200, newest)
        return Number.isFinite(a.last) ? [[r.id, a] as const] : []
      })
    }
    Promise.all(own.map((r) => Promise.race([one(r).catch(() => []), new Promise<[]>((ok) => setTimeout(() => ok([]), 10_000))])))
      .then((rs) => setAct(new Map(rs.flat())))
  }, [])
  // newest activity first; a room without any (the node didn't answer, or it was picked up from Vibeshift after the
  // list loaded) goes by when this device took it in
  const last = (r: (typeof own)[number]) => act.get(r.id)?.last ?? r.at / 1000 - 1609459200
  const sorted = [...own].sort((a, b) => last(b) - last(a))
  return (
    <>
      <Header title={t('Rooms')} action={account?.done && !making ? <button class="icon-btn" title={t('New room')} aria-label={t('New room')} onClick={() => setMaking(true)}><Icon d={P.plus} /></button> : undefined} />
      {making && <NewRoom close={() => setMaking(false)} />}
      {!!own.length && (
        <>
          <h3 class="space-h pad">{t('Your rooms')}</h3>
          {sorted.map((r) => <RoomRow key={r.id} onForget={() => forgetRoom(r.id)} last={act.get(r.id)?.last} newCount={(act.get(r.id)?.unread || 0) + asksIn(r.id)} vibeshift={!!rooms?.some((f) => f.id === r.id)} r={{ id: r.id, fid: Number(r.id.split('.')[0]), hash: r.id.split('.')[1], title: r.title }} />)}
        </>
      )}
      <h3 class="space-h pad">{t('Featured rooms')}</h3>
      {!rooms ? <div class="spinner" /> : (() => {
        // a room this device already remembers sits in Your rooms above; it doesn't repeat here
        const seen = new Set(own.map((r) => r.id))
        const featured = rooms.filter((r) => !seen.has(r.id))
        return featured.length ? featured.map((r) => <RoomRow key={r.id} r={r} />) : rooms.length ? null : <div class="note">{t('No rooms are featured right now.')}</div>
      })()}
      <p class="hint pad">{t('Rooms are encrypted group chats on Vibeshift, kept as ordinary casts: anyone can see that a room is there, and only its members read what is in it.')}</p>
    </>
  )
}

function RoomRow({ r, vibeshift, onForget, last, newCount }: { r: Listed; vibeshift?: boolean; onForget?: () => void; last?: number; newCount?: number }) {
  const host = users.get(r.fid)
  return (
    <a class="row space-row" href={`/rooms/${r.id}`}>
      <Avatar u={host || { fid: r.fid }} link={false} />
      <span class="row-main">
        <span class="row-top">{vibeshift && <img class="room-src" src="/vibeshift.png" alt="" title={t('Featured on Vibeshift')} />}<b>{r.title || t('Untitled room')}</b></span>
        <span class="row-sub">{host ? nameOf(host) : `FID ${r.fid}`}</span>
      </span>
      <span class="row-meta">
        {r.gated && <small>{t('Members only')}</small>}
        {r.memberCount !== undefined && <small>{tn(r.memberCount, '{n} member', '{n} members')}</small>}
        {r.messageCount !== undefined && <small>{tn(r.messageCount, '{n} message', '{n} messages')}</small>}
        {last !== undefined && <small>{ago(isoOf(last))}</small>}
        {newCount !== undefined && newCount > 0 && <b class="room-new">{n(newCount)}</b>}
      </span>
      {onForget && (
        <button class="room-forget" aria-label={t('Forget')} title={t('Forget')} onClick={(e) => (e.preventDefault(), e.stopPropagation(), onForget())}><Icon d={P.x} size={14} /></button>
      )}
    </a>
  )
}

/** /rooms/<id>: the room. */
export function RoomView({ id }: { id: string }) {
  const ok = ROOM_ID.test(id)
  const [fid, hash] = ok ? [Number(id.split('.')[0]), id.split('.')[1]] : [0, '']
  const [root, setRoot] = useState<Cast | null>(null)
  const [lost, setLost] = useState(false)
  const [replies, setReplies] = useState<RoomReply[] | null>(null)
  const [keys, setKeys] = useState<Record<string, string>>()
  const [open, setOpen] = useState<Map<string, Open>>(new Map())
  const [meta, setMeta] = useState<Meta>(new Map())
  const [replyTo, setReplyTo] = useState<RoomReply | null>(null)
  const [showPeople, setShowPeople] = useState(false)
  const roomId = root ? roomIdOf(root) : id
  // what Vibeshift said keeps this account out of this room (rooms.ts lockOf); another account or room starts afresh,
  // and keys that arrive after all (an invite accepted on Vibeshift, then Connect this device) put it away
  const [locked, setLocked] = useState<{ fid?: number; room: string; lock: Lock }>()
  const lock = locked && locked.fid === account?.fid && locked.room === roomId ? locked.lock : undefined
  const onLock = (l: Lock) => setLocked({ fid: account?.fid, room: roomId, lock: l })
  useEffect(() => setLocked(undefined), [keys])
  // a room Quilcast hosts (its root cast embeds our descriptor) joins and grants here; any other is Vibeshift's
  const h = useHosted(root ? hostedSlug(root, location.origin) : undefined, roomId, root?.hash || hash, keys, setKeys)
  // a chat opens at its end and stays there while you're at the bottom (a scroll up lets new messages wait) —
  // but the jump waits for the keys: someone still connecting keeps their focus on the prompt at the top
  const stick = useRef(true)
  const latest = useRef<RoomReply[] | null>(null)
  const show = (rs: RoomReply[]) => {
    const was = latest.current
    if (was && was.length === rs.length && was.every((x, i) => x.p.hash === rs[i].p.hash && !!x.local === !!rs[i].local)) return
    latest.current = rs
    // the names come with the messages, not a moment after
    loadUsers(rs.map((x) => x.p.fid)).catch(() => {}).then(() => latest.current === rs && setReplies(rs))
  }
  const refresh = () => repliesOf(fid, hash, latest.current || [], ask).then(show)
  const jumped = useRef(false)
  const toEnd = () => scrollTo(0, document.documentElement.scrollHeight)
  const bottom = useRef<HTMLDivElement>(null)

  // a room made a moment ago isn't on the node yet: a cast takes a few seconds to be indexed, and one ask would leave
  // the page waiting for good. Start from what this tab just posted, and keep asking for the node's copy
  useEffect(() => {
    if (!ok) return
    const seeded = posting.get(hash.replace(/^0x/, ''))
    if (seeded) setRoot(seeded)
    let stop = false, tries = 0
    const ask = () =>
      fetchCast(hash)
        .then((c) => c ?? null, () => null)
        .then((c) => {
          if (stop) return
          if (c) return setRoot(c), void (isRoomRoot(c) && rememberRoom(roomIdOf(c), roomName(c)))
          // about a minute of asking; then the room is not there
          if (++tries < 30) setTimeout(ask, 2000)
          else setLost(true)
        })
    ask()
    return () => (stop = true)
  }, [hash])
  useEffect(() => {
    if (!account?.fid) return
    roomKeys(account.fid, roomId).then(setKeys)
  }, [account?.fid, roomId])
  useEffect(() => {
    if (!ok) return
    let stop = false
    latest.current = null
    const load = () => repliesOf(fid, hash, latest.current || [], ask).then((rs) => !stop && show(rs), () => !stop && !latest.current && show([]))
    load()
    const timer = setInterval(load, 10e3)
    return () => ((stop = true), clearInterval(timer))
  }, [hash])
  // the keys at hand decide which of these messages can open: try them all again whenever either changes
  useEffect(() => {
    if (!replies || !keys) return
    Promise.all(replies.map(async (x) => [x.p.hash, await openMessage(roomId, { text: x.p.text, author: { fid: x.p.fid }, parent_author: x.parent ? { fid: x.parent.fid } : null, parent_hash: x.parent?.hash ?? null }, keys)] as const)).then((os) => setOpen(new Map(os as [string, Open][])))
  }, [replies, keys, roomId])
  // what's on screen counts as seen, so Your rooms can say what's new later
  useEffect(() => {
    if (replies?.length) markSeen(roomId, Math.max(...replies.map((x) => x.p.at)))
  }, [replies, roomId])
  // likes are public, so the counts come from the node's bulk cast refetch (viewer_fid rides along)
  useEffect(() => {
    if (!replies?.length) return
    // the node takes 50 hashes a request
    const hs = replies.filter((x) => !x.local).map((x) => x.p.hash)
    Promise.all(Array.from({ length: Math.ceil(hs.length / 50) }, (_, i) => get('/v2/farcaster/casts', { casts: hs.slice(i * 50, i * 50 + 50).join(',') }).catch(() => null))).then((rs) => {
      const m: Meta = new Map()
      for (const c of rs.flatMap((r) => r?.casts || [])) m.set(String(c.hash).replace(/^0x/, '').toLowerCase(), { likes: c.reactions?.likes_count || 0, liked: !!c.viewer_context?.liked })
      setMeta(m)
    })
  }, [replies])
  useEffect(() => {
    const f = () => (stick.current = window.innerHeight + window.scrollY >= document.body.scrollHeight - 300)
    addEventListener('scroll', f, { passive: true })
    return () => removeEventListener('scroll', f)
  }, [])
  const nMsgs = replies?.length || 0
  // a room opens at its newest message, as a chat does, once the keys have said which messages fold away (that changes
  // the page's height); after that it follows new messages while you're at the bottom
  useEffect(() => {
    if (!nMsgs || !keys || open.size < nMsgs) return
    if (!jumped.current || stick.current) requestAnimationFrame(toEnd)
    jumped.current = true
  }, [nMsgs, keys, open])
  // pictures and faces load after the jump and push the end down: stay with it unless you've scrolled up
  useEffect(() => {
    const chat = bottom.current?.parentElement
    if (!chat) return
    const ro = new ResizeObserver(() => jumped.current && stick.current && toEnd())
    ro.observe(chat)
    return () => ro.disconnect()
  }, [!!replies, !!root])

  if (!ok || (root && !isRoomRoot(root))) return <><Header title={t('Rooms')} /><div class="note">{t('This is not a Vibeshift room.')}</div></>
  if (!root) return <><Header title={t('Rooms')} />{lost ? <div class="note">{t('This is not a Vibeshift room.')}</div> : <div class="spinner" />}</>

  const seen = Math.max(0, ...[...open.values()].map((o) => o?.e.key || 0))
  const held = newestKey(keys || {})
  const member = held > 0
  // the people in the room: everyone who has posted here, newest voice first (the casts are public, so this much
  // is visible to anyone; the member list itself stays behind Vibeshift's sign-in)
  const lastAt = new Map<number, number>()
  for (const x of replies || []) lastAt.set(x.p.fid, x.p.at)
  const people = [...lastAt.keys()].sort((a, b) => lastAt.get(b)! - lastAt.get(a)!)
  // the chat as Messages draws a group: a run of one person's messages carries their name on the first and their face
  // on the last, a break of an hour gets the time, and messages this device can't open fold into one line per run
  type Item = { sealed: RoomReply[] } | { x: RoomReply; o: Open | undefined }
  const items: Item[] = []
  for (const x of replies || []) {
    if (h.hidden(x.p.fid, x.p.at)) continue
    const o = open.get(x.p.hash)
    const closed = o === null || (o === undefined && !!parseEnvelope(x.p.text || ''))
    const last = items[items.length - 1]
    if (closed && last && 'sealed' in last) last.sealed.push(x)
    else items.push(closed ? { sealed: [x] } : { x, o })
  }
  const byHash = new Map((replies || []).map((x) => [lower(x.p.hash), x]))
  const startOf = (it: Item) => ('sealed' in it ? it.sealed[0] : it.x).p.at
  const endOf = (it: Item) => ('sealed' in it ? it.sealed[it.sealed.length - 1] : it.x).p.at
  const gap = (a?: Item, b?: Item) => !a || !b || startOf(b) - endOf(a) > 3600
  const same = (a?: Item, b?: Item) => !!a && !!b && !('sealed' in a) && !('sealed' in b) && a.x.p.fid === b.x.p.fid && !gap(a, b)
  return (
    <>
      <Header title={roomName(root) || t('Untitled room')} action={h.hosted ? undefined : <a class="icon-btn" href={`${VIBESHIFT}/rooms?room=${roomId}`} target="_blank" title={t('Open in Vibeshift')} aria-label={t('Open in Vibeshift')}><Icon d={P.link} /></a>} />
      <div class="dm room">
        <div class="room-bar">
          {h.hosted ? <HostedBar h={h} member={member} mine={root.author.fid === account?.fid} /> : <>
            <span class="room-status"><Icon d={P.shield} size={14} /> {member ? t('This device is connected.') : t('Join this room to read and write.')}</span>
            <span class="room-bar-acts">
              {account?.done && !member && <Connect roomId={roomId} onKeys={setKeys} label={t('Join')} lock={lock} onLock={onLock} />}
            </span>
            {seen > held && <div class="room-rotated">{t("The room's key changed. Connect this device again to read the new messages.")} {account?.done && <Connect roomId={roomId} onKeys={(ks) => setKeys((old) => ({ ...old, ...ks }))} lock={lock} onLock={onLock} />}</div>}
          </>}
          {(h.creator ? !!h.inbox?.people?.length : people.length > 0) && <button class="btn small ghost room-people-btn" aria-expanded={showPeople} onClick={() => setShowPeople(!showPeople)}>{t('People')} <b>{n(h.creator ? h.inbox!.people!.length : people.length)}</b></button>}
        </div>
        {showPeople && h.creator && <HostedPeople h={h} userPath={userPath} />}
        {showPeople && !h.creator && (
          <section class="room-people">
            {people.map((fid) => {
              const u = users.get(fid) || { fid }
              return <a class="row room-person" href={userPath(u)}><Avatar u={u} size={30} /><span class="row-main"><b>{nameOf(u)}</b>{u.username && <span class="row-sub">@{u.username}</span>}</span></a>
            })}
          </section>
        )}
        <div class="chat">
          {!replies ? <div class="spinner" /> : items.map((it, i) => {
            const prev = items[i - 1]
            const time = gap(prev, it) && <time class="msg-note" dateTime={isoOf(startOf(it))}>{when(startOf(it))}</time>
            if ('sealed' in it) {
              const fids = [...new Set(it.sealed.map((x) => x.p.fid))].slice(0, 3)
              return (
                <Fragment key={it.sealed[0].p.hash}>
                  {time}
                  <div class="room-sealed">
                    <span class="room-faces">{fids.map((f) => <Avatar u={users.get(f) || { fid: f }} size={20} link={false} />)}</span>
                    <Icon d={P.shield} size={13} /> {tn(it.sealed.length, '{n} encrypted message', '{n} encrypted messages')}
                  </div>
                </Fragment>
              )
            }
            const parent = it.x.parent && lower(it.x.parent.hash) !== lower(root.hash) ? byHash.get(lower(it.x.parent.hash)) : undefined
            return (
              <Fragment key={it.x.p.hash}>
                {time}
                <Message x={it.x} o={it.o} meta={meta} own={account?.fid === it.x.p.fid} first={!same(prev, it)} last={!same(it, items[i + 1])}
                  quote={it.x.parent && lower(it.x.parent.hash) !== lower(root.hash) ? { fid: it.x.parent.fid, text: parent ? open.get(parent.p.hash)?.text : undefined } : undefined}
                  onReply={member && !h.removed ? () => setReplyTo(it.x) : undefined} />
              </Fragment>
            )
          })}
          {!lock && replies && !replies.length && <div class="note">{t('No messages yet.')}</div>}
          {/* there before the notice is, so screen readers say it when it comes */}
          <div class="room-shut-live" role="status">{lock && <Locked lock={lock} />}</div>
          <div ref={bottom} />
        </div>
        {account?.done && member && !h.removed && keys && (
          <Composer
            roomId={roomId}
            root={{ fid: root.author.fid, hash: root.hash }}
            replyTo={replyTo}
            drop={() => setReplyTo(null)}
            keys={keys}
            onSent={(x) => {
              stick.current = true
              show([...(latest.current || []), x])
              setTimeout(() => refresh().catch(() => {}), 2000)
              setTimeout(() => refresh().catch(() => {}), 7000)
            }}
          />
        )}
      </div>
    </>
  )
}

/** Why the room keeps this account out, said where the messages would be, with @cassie (in a Santa hat in December
 *  and into January) so a closed door reads a bit kinder. */
function Locked({ lock }: { lock: Lock }) {
  const [, loaded] = useState(0)
  useEffect(() => void loadUsers([CASSIE]).then(() => loaded(1), () => {}), [])
  const d = new Date()
  // Settings → Holiday themes off leaves the hat off too
  const festive = settings.holidays !== false && (d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6))
  // each said in full here, so every language file has them (scripts/i18n-keys.mjs reads t('…') calls)
  const says = {
    client: t('This room’s creator hasn’t turned on Quilcast for it, and they may keep it off on purpose. You can still read the room on Vibeshift, or ask its creator to turn Quilcast on in the room’s settings.'),
    invite: t('This room is invite-only. Ask its creator for an invitation, then join on Vibeshift and connect this device.'),
    wallet: t('Your linked wallets don’t hold what this room asks for. Vibeshift shows its requirements.'),
    gated: t('This room has rules only Vibeshift checks. Join it on Vibeshift, then connect this device.'),
    closed: t('This room isn’t taking new members right now.'),
    banned: t('This room’s creator has removed you from it.'),
    paused: t('Vibeshift’s moderators have paused this room, so it isn’t taking new members for now.'),
  }
  return (
    <div class="room-shut">
      <span class={`room-cassie${festive ? ' festive' : ''}`} aria-hidden="true">
        <Avatar u={users.get(CASSIE) || { fid: CASSIE }} size={56} link={false} />
        {festive && (
          <svg class="room-hat" viewBox="0 0 40 32" aria-hidden="true">
            <path d="M5 26 C8 12 18 3 30 6 C33 12 34 18 35 26 Z" fill="#d42b2b" />
            <circle cx="31" cy="6" r="4.5" fill="#fff" />
            <rect x="2" y="23" width="36" height="8" rx="4" fill="#fff" />
          </svg>
        )}
      </span>
      <p>{says[lock]}</p>
    </div>
  )
}
/** @cassie, whose face makes a refusal friendlier. */
const CASSIE = 1325

/** Get the room's keys released to this device. First straight from here (rooms.ts join), asking for the room's
 *  password when it has one; when Vibeshift wants the member on its own page (a gated room), the older way: join
 *  there, then approve this device in the tab Vibeshift opens. Both need the creator to have enabled Quilcast; a
 *  refusal that trying again won't change goes to `onLock`, and only the ways still open stay on offer. */
function Connect({ roomId, onKeys, label, lock, onLock }: { roomId: string; onKeys: (ks: Record<string, string>) => void; label?: string; lock?: Lock; onLock: (l: Lock) => void }) {
  const [busy, setBusy] = useState<'' | 'join' | 'tab'>('')
  // the button tapped is gone once the room says no: the way that's left takes the focus
  const left = useRef<HTMLAnchorElement>(null)
  // only when the lock comes, not when a second Connect (the key-changed bar) mounts under one already there
  const was = useRef(lock)
  useEffect(() => void (lock && !was.current && left.current?.focus(), (was.current = lock)), [lock])
  // the room's password, while Vibeshift asks for one; never kept past this prompt
  const [pw, setPw] = useState<string | null>(null)
  // Vibeshift's own join page, once a direct join was turned away
  const [host, setHost] = useState<string | null>(null)
  // the keys go to the account that asked for them, even when another one is picked meanwhile
  const got = async (fid: number, ks: Record<string, string>) => {
    await keepRoomKeys(fid, roomId, ks)
    onKeys(ks)
    toast(t('This device is connected.'))
  }
  const direct = async (e?: Event) => {
    e?.preventDefault()
    setBusy('join')
    const a = account!
    try {
      await got(a.fid!, await join(a.fid!, roomId, await roomSigner(a), pw || undefined))
      setPw(null)
    } catch (err) {
      const r = err as Refusal
      const l = lockOf(r)
      if (r.code === 'room_password_required') setPw('')
      else if (l) setPw(null), setHost(r.joinUrl || `${VIBESHIFT}/rooms?room=${roomId}`), onLock(l)
      else {
        // a wrong or rate-limited password can be tried again; a refusal also offers Vibeshift's own page, with Join
        // still there (a 503 or a dropped connection can pass)
        if (r.status && !r.code?.startsWith('room_password_')) setPw(null), setHost(r.joinUrl || `${VIBESHIFT}/rooms?room=${roomId}`)
        toast(r.message)
      }
    }
    setBusy('')
  }
  const approve = async () => {
    setBusy('tab')
    // the tab opens inside the tap, before the request goes, so the browser doesn't count it a popup
    const tab = window.open('', '_blank')
    const fid = account!.fid!
    try {
      const ks = await claim(fid, roomId, (url) => (tab ? (tab.location.href = url) : window.open(url, '_blank')))
      tab?.close()
      if (ks) await got(fid, ks)
      else toast(t("Vibeshift didn't get an approval in time. Connect again to try once more."))
    } catch (e: any) {
      tab?.close()
      const l = lockOf(e)
      l ? onLock(l) : toast(e.message)
    }
    setBusy('')
  }
  if (busy === 'tab') return <small class="room-waiting"><span class="pulse" /> {t('Waiting for approval — Vibeshift has opened in a new tab. Approve this device there; you have five minutes.')}</small>
  if (pw != null)
    return (
      <form class="room-pw" onSubmit={direct}>
        <input type="password" value={pw} placeholder={t('Room password')} aria-label={t('Room password')} autoComplete="off" onInput={(e) => setPw(e.currentTarget.value)} autoFocus />
        <button class="btn small" disabled={!!busy || !pw}>{t('Join')}</button>
        <button type="button" class="btn small ghost" disabled={!!busy} onClick={() => setPw(null)}>{t('Cancel')}</button>
        <a class="btn small ghost" href={host || `${VIBESHIFT}/rooms?room=${roomId}`} target="_blank" rel="noopener">{t('Join on Vibeshift')}</a>
      </form>
    )
  const vs = host || `${VIBESHIFT}/rooms?room=${roomId}`
  // Quilcast not enabled or a ban: no tap here can get in, Vibeshift's page is what's left. An invite, the wallets or a
  // gated room's rules are met on Vibeshift, and a member already in a closed or paused room may still approve this device
  if (lock)
    return (
      <>
        <a ref={left} class="btn small" href={vs} target="_blank" rel="noopener">{t('Join on Vibeshift')}</a>
        {lock !== 'client' && lock !== 'banned' && <button class="btn small ghost" disabled={!!busy} onClick={() => void approve()}>{t('Connect this device')}</button>}
      </>
    )
  const joinBtn = <button class="btn small" disabled={!!busy} onClick={() => void direct()}>{busy ? t('Joining…') : label || (host ? t('Try again') : t('Connect this device'))}</button>
  if (host)
    return (
      <>
        {joinBtn}
        <a class="btn small ghost" href={host} target="_blank" rel="noopener">{t('Join on Vibeshift')}</a>
        <button class="btn small" disabled={!!busy} onClick={() => void approve()}>{t('Connect this device')}</button>
      </>
    )
  return joinBtn
}

function Message({ x, o, meta, own, first, last, quote, onReply }: { x: RoomReply; o?: Open; meta: Meta; own?: boolean; first: boolean; last: boolean; quote?: { fid: number; text?: string }; onReply?: () => void }) {
  const [, redraw] = useState(0)
  const u = users.get(x.p.fid) || { fid: x.p.fid }
  // a like on the message is a like on its cast: the optimistic tap rides the same book the cards use
  const k = lower(x.p.hash)
  const m0 = meta.get(k)
  const [liked, likes] = tapped(1, k, m0 ? !!m0.liked : myLikes.likes.has(k), m0?.likes || 0)
  const like = () => {
    if (!requireAccount()) return
    const before = taps.get('1' + k)
    taps.set('1' + k, { on: !liked, count: likes })
    redraw((v) => v + 1)
    w().then((m) => m.react(1, !liked, { author: { fid: x.p.fid }, hash: x.p.hash })).catch((e) => (before ? taps.set('1' + k, before) : taps.delete('1' + k), redraw((v) => v + 1), toast(e.message)))
  }
  const to = quote && (users.get(quote.fid) || { fid: quote.fid })
  // an ordinary reply under the root (not an envelope) shows as it is
  const text = o ? o.text : x.p.text
  return (
    <div class={`msg room-msg${own ? ' mine' : ''}${first ? ' first' : ''}`} title={new Date(isoOf(x.p.at)).toLocaleString()}>
      {!own && <span class="msg-face">{last && <Avatar u={u} size={28} />}</span>}
      <div class="msg-col">
        {first && !own && <a class="msg-who" href={userPath(u)}>{nameOf(u)}</a>}
        {to && <div class="room-quote">{quote!.text === undefined ? <>{t('Replying to')} <b>{nameOf(to)}</b></> : <><b>{nameOf(to)}</b> {quote!.text}</>}</div>}
        {o?.media?.type === 'image' && <Img class="room-media" src={o.media.url} />}
        {o?.media?.type === 'video' && <video class="room-media" src={o.media.url} controls preload="metadata" />}
        <div class="room-line">
          {text && <div class={`bubble${x.local ? ' sending' : ''}`}><RichText text={text} /></div>}
          {(onReply || likes > 0) && (
            <div class="room-acts">
              {onReply && <button class="room-act" aria-label={t('Reply')} title={t('Reply')} onClick={onReply}><Icon d={P.forward} size={14} /></button>}
              <button class={`room-act${liked ? ' on' : ''}`} aria-pressed={liked} aria-label={t('Like')} title={t('Like')} onClick={like}><Icon d={P.like} size={14} />{likes > 0 && <small>{n(likes)}</small>}</button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** The room's composer: the plaintext never leaves this browser unsealed. A message that answers another one goes
 *  out as v2 (bound to it), the rest as v1 replies of the room root. */
function Composer({ roomId, root, replyTo, drop, keys, onSent }: { roomId: string; root: { fid: number; hash: string }; replyTo: RoomReply | null; drop: () => void; keys: Record<string, string>; onSent: (x: RoomReply) => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const raw = newestRaw(keys)
  const send0 = async () => {
    const plain = text.trim()
    const fid = account?.fid
    if (!fid || busy || !plain || !raw) return
    setBusy(true)
    try {
      if (bytes(plain) > PLAINTEXT_BYTES) throw new Error(t('This message is too long for one room message.'))
      const parent = replyTo ? { fid: replyTo.p.fid, hash: replyTo.p.hash } : root
      const env = await encrypt(roomId, fid, newestKey(keys), raw, plain, replyTo ? parent : undefined)
      const said = withMentions(env, await resolveMentions(plain))
      const hash = await post(said.text, { parent, said })
      onSent({ p: { fid, hash: lower(hash), at: Math.floor(Date.now() / 1000) - 1609459200, text: plain, mentions: said.mentions, positions: said.positions, embeds: [], format: 0 }, parent: replyTo ? parent : root, local: true })
      setText('')
      drop()
    } catch (e: any) {
      toast(e.message)
    }
    setBusy(false)
  }
  const long = bytes(text) > PLAINTEXT_BYTES
  const to = replyTo ? users.get(replyTo.p.fid) || { fid: replyTo.p.fid } : null
  return (
    <div class="dm-compose room-compose">
      {to && (
        <div class="room-replying">
          <Icon d={P.forward} size={14} /> {t('Replying to')} <a href={userPath(to)}>@{nameOf(to)}</a>
          <button class="icon-btn" aria-label={t('Cancel')} onClick={drop}><Icon d={P.x} size={14} /></button>
        </div>
      )}
      <textarea
        dir="auto"
        rows={1}
        value={text}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) (e.preventDefault(), void send0()) }}
        placeholder={t('Write to the room…')}
        aria-label={t('Write to the room…')}
      />
      <button class="btn small" disabled={busy || !text.trim() || long} onClick={() => void send0()}>{busy ? t('Sending…') : t('Send')}</button>
      {long && <small class="warn room-long">{t('This message is too long for one room message.')}</small>}
    </div>
  )
}
