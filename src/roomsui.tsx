// Vibeshift Rooms' pages: the featured list, and a room — its root cast, its chat and the composer that seals
// every message before it's signed (src/rooms.ts). The messages are the replies of the room's root cast and ride
// the node like any other thread, so people on any client can see that the room is there; only members, with a
// key Vibeshift released to this device, read and write what's in it.
import { useEffect, useRef, useState } from 'preact/hooks'
import { account, byName, get, loadUsers, mine as myLikes, posting, taps, tapped, users, type Cast, type User } from './api.ts'
import { fromNode, type Part } from './article.ts'
import { t, tn } from './i18n.ts'
import { isRoomRoot, MENTION_NAME, mentionTries, n, ROOM_ID, roomIdOf, roomName } from './shared.ts'
import { ago, Avatar, fetchCast, Header, Icon, nameOf, P, requireAccount, toast, useRerenderOn, userPath, w } from './ui.tsx'
import { post } from './write.ts'
import { bytes, claim, discover, encrypt, forgetRoom, keepRoomKeys, markSeen, newestKey, newestRaw, openMessage, ownRooms, parseEnvelope, PLAINTEXT_BYTES, rememberRoom, roomKeys, VIBESHIFT, withMentions, type Envelope, type Listed, type RoomMedia } from './rooms.ts'

/** The node's message about a room reply, with the parent a v2 envelope is bound to (fromNode leaves it off). */
type RoomReply = { p: Part; parent?: { fid: number; hash: string }; local?: boolean }
type Open = { e: Envelope; text: string; media?: RoomMedia } | null
/** Public reaction counts the bulk refetch fills in (v2 casts by hash). */
type Meta = Map<string, { likes: number; liked?: boolean }>

const isoOf = (at: number) => new Date((at + 1609459200) * 1000).toISOString()
const lower = (h: string) => h.replace(/^0x/, '').toLowerCase()

/** Every reply of `hash` (the room root), all pages, plus one level of the answers a v2 message had, oldest first. */
async function repliesOf(fid: number, hash: string): Promise<RoomReply[]> {
  const out = new Map<string, RoomReply>()
  const page = async (pf: number, ph: string) => {
    for (let token: string | undefined, i = 0; i < 40; i++) {
      const r = await get('/v1/castsByParent', { fid: pf, hash: ph, pageSize: 500, ...(token && { pageToken: token }) }, true).catch(() => null)
      if (!r) break
      for (const m of r.messages || []) {
        const p = fromNode(m)
        const b = m?.data?.castAddBody
        const parent = b?.parentCastId && p ? { fid: Number(b.parentCastId.fid), hash: String(b.parentCastId.hash) } : undefined
        if (p && !out.has(p.hash)) out.set(p.hash, { p, parent })
      }
      token = r.nextPageToken
      if (!token || !(r.messages || []).length) return
    }
  }
  await page(fid, hash)
  // a v2 message answers a message, so the room's tree goes deeper than the root's direct replies
  const kids = [...out.values()].filter((x) => x.parent && lower(x.parent.hash) === lower(hash)).slice(0, 40)
  await Promise.all(kids.map((x) => page(x.p.fid, x.p.hash)))
  await loadUsers([...out.values()].map((x) => x.p.fid))
  return [...out.values()].sort((a, b) => a.p.at - b.p.at)
}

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
  const [unread, setUnread] = useState<Map<string, number>>(new Map())
  useRerenderOn('rooms')
  const own = ownRooms()
  useEffect(() => {
    discover().then(async (rs) => {
      await loadUsers(rs.map((r) => r.fid))
      setRooms(rs)
    })
  }, [])
  // "new" is countable from the open casts: the replies newer than the last read (one small ask per room)
  useEffect(() => {
    for (const r of own) {
      const [fid, hash] = [Number(r.id.split('.')[0]), r.id.split('.')[1]]
      get('/v1/castsByParent', { fid, hash, pageSize: 25 }, true).then((res) => {
        const msgs: any[] = res?.messages || []
        const seen = r.seen
        if (!msgs.length || seen === undefined) return
        setUnread((old) => new Map(old).set(r.id, msgs.filter((m) => m?.data?.timestamp > seen).length))
      }, () => {})
    }
  }, [])
  return (
    <>
      <Header title={t('Rooms')} />
      {!!own.length && (
        <>
          <h3 class="space-h pad">{t('Your rooms')}</h3>
          {own.map((r) => <RoomRow onForget={() => forgetRoom(r.id)} lastVisit={r.at} newCount={unread.get(r.id)} vibeshift={!!rooms?.some((f) => f.id === r.id)} r={{ id: r.id, fid: Number(r.id.split('.')[0]), hash: r.id.split('.')[1], title: r.title }} />)}
        </>
      )}
      <h3 class="space-h pad">{t('Featured rooms')}</h3>
      {!rooms ? <div class="spinner" /> : (() => {
        // a room this device already remembers sits in Your rooms above; it doesn't repeat here
        const seen = new Set(own.map((r) => r.id))
        const featured = rooms.filter((r) => !seen.has(r.id))
        return featured.length ? featured.map((r) => <RoomRow r={r} />) : rooms.length ? null : <div class="note">{t('No rooms are featured right now.')}</div>
      })()}
      <p class="hint pad">{t('Rooms are encrypted group chats on Vibeshift, kept as ordinary casts: anyone can see that a room is there, and only its members read what is in it.')}</p>
    </>
  )
}

function RoomRow({ r, vibeshift, onForget, lastVisit, newCount }: { r: Listed; vibeshift?: boolean; onForget?: () => void; lastVisit?: number; newCount?: number }) {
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
        {lastVisit !== undefined && <small>{ago(new Date(lastVisit).toISOString())}</small>}
        {newCount !== undefined && newCount > 0 && <b class="room-new">{newCount >= 25 ? '25+' : n(newCount)}</b>}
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
  // a chat opens at its end and stays there while you're at the bottom (a scroll up lets new ones wait)
  // a chat opens at its end and stays there while you're at the bottom (a scroll up lets new messages wait) —
  // but the jump waits for the keys: someone still connecting keeps their focus on the prompt at the top
  const stick = useRef(true)
  const jumped = useRef(false)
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
    const load = () => repliesOf(fid, hash).then((rs) => !stop && setReplies(rs), () => !stop && setReplies([]))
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
    get('/v2/farcaster/casts', { casts: replies.map((x) => x.p.hash).join(',') }).then((r) => {
      const m: Meta = new Map()
      for (const c of r?.casts || []) m.set(String(c.hash).replace(/^0x/, '').toLowerCase(), { likes: c.reactions?.likes_count || 0, liked: !!c.viewer_context?.liked })
      setMeta(m)
    }, () => {})
  }, [replies])
  useEffect(() => {
    const f = () => (stick.current = window.innerHeight + window.scrollY >= document.body.scrollHeight - 300)
    addEventListener('scroll', f, { passive: true })
    return () => removeEventListener('scroll', f)
  }, [])
  const nMsgs = replies?.length || 0
  useEffect(() => {
    if (!nMsgs) return
    if (!jumped.current) {
      // the once-per-room jump decides with the keys in hand: members land at the end, strangers stay up top
      if (!keys) return
      jumped.current = true
    }
    if (stick.current && newestKey(keys!) > 0) requestAnimationFrame(() => bottom.current?.scrollIntoView())
  }, [nMsgs, keys])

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
  return (
    <>
      <Header title={roomName(root) || t('Rooms')} action={<a class="icon-btn" href={`${VIBESHIFT}/rooms?room=${roomId}`} target="_blank" title={t('Open in Vibeshift')} aria-label={t('Open in Vibeshift')}><Icon d={P.link} /></a>} />
      <div class="room-head">
        <b>{roomName(root) || t('Untitled room')}</b>
        <small>{member ? t('This device is connected.') : t('Join this room on Vibeshift, then connect this device here to read and write.')}</small>
        {people.length > 0 && <button class="btn small ghost" aria-expanded={showPeople} onClick={() => setShowPeople(!showPeople)}>{t('People')} <b>{n(people.length)}</b></button>}
        {account?.done && !member && <Connect roomId={roomId} onKeys={setKeys} />}
        {seen > held && <div class="note room-rotated">{t("The room's key changed. Connect this device again to read the new messages.")} {account?.done && <Connect roomId={roomId} onKeys={(ks) => setKeys((old) => ({ ...old, ...ks }))} />}</div>}
      </div>
      {showPeople && (
        <section class="room-people">
          {people.map((fid) => {
            const u = users.get(fid) || { fid }
            return <a class="row room-person" href={userPath(u)}><Avatar u={u} size={30} /><span class="row-main"><b>{nameOf(u)}</b>{u.username && <span class="row-sub">@{u.username}</span>}</span></a>
          })}
        </section>
      )}
      <section class="room">
        {!replies ? <div class="spinner" /> : replies.map((x) => <Message key={x.p.hash} x={x} o={open.get(x.p.hash)} meta={meta} rootHash={root.hash} own={account?.fid === x.p.fid} onReply={() => setReplyTo(x)} viewers={member} />)}
        {replies && !replies.length && <div class="note">{t('No messages yet.')}</div>}
        <div ref={bottom} />
      </section>
      {account?.done && member && keys && (
        <Composer
          roomId={roomId}
          root={{ fid: root.author.fid, hash: root.hash }}
          replyTo={replyTo}
          drop={() => setReplyTo(null)}
          keys={keys}
          onSent={(x) => {
            stick.current = true
            setReplies([...(replies || []), x])
            setTimeout(() => repliesOf(fid, hash).then(setReplies, () => {}), 2000)
            setTimeout(() => repliesOf(fid, hash).then(setReplies, () => {}), 7000)
          }}
        />
      )}
    </>
  )
}

/** Get the room's keys released to this device: approve in the tab Vibeshift opens. */
function Connect({ roomId, onKeys }: { roomId: string; onKeys: (ks: Record<string, string>) => void }) {
  const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true)
    // the tab opens inside the tap, before the request goes, so the browser doesn't count it a popup
    const tab = window.open('', '_blank')
    try {
      const ks = await claim(account!.fid!, roomId, (url) => (tab ? (tab.location.href = url) : window.open(url, '_blank')))
      if (ks) {
        await keepRoomKeys(account!.fid!, roomId, ks)
        onKeys(ks)
        toast(t('This device is connected.'))
        tab?.close()
      } else {
        tab?.close()
        toast(t("Vibeshift didn't get an approval in time. Connect again to try once more."))
      }
    } catch (e: any) {
      tab?.close()
      toast(e.message)
    }
    setBusy(false)
  }
  return busy ? (
    <small class="room-waiting"><span class="pulse" /> {t('Waiting for approval — Vibeshift has opened in a new tab. Approve this device there; you have five minutes.')}</small>
  ) : (
    <button class="btn small" onClick={() => void go()}>{t('Connect this device')}</button>
  )
}

function Message({ x, o, meta, rootHash, own, onReply, viewers }: { x: RoomReply; o?: Open; meta: Meta; rootHash: string; own?: boolean; onReply: () => void; viewers?: boolean }) {
  const [, redraw] = useState(0)
  const u = users.get(x.p.fid) || { fid: x.p.fid }
  const root = x.parent && lower(x.parent.hash) === lower(rootHash)
  const parent = !root && x.parent ? users.get(x.parent.fid) || { fid: x.parent.fid } : null
  // while the keys haven't had their say yet, an envelope waits as the quiet placeholder instead of flashing its bytes
  const blind = o === undefined && !!parseEnvelope(x.p.text || '')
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
  return (
    <div class={`room-msg${own ? ' mine' : ''}${x.local ? ' local' : ''}`}>
      <Avatar u={u} size={36} />
      <div class="b">
        <div class="room-msg-top">
          <a href={userPath(u)}>{nameOf(u)}</a>
          <time dateTime={isoOf(x.p.at)} title={new Date(isoOf(x.p.at)).toLocaleString()}>{ago(isoOf(x.p.at))}</time>
        </div>
        {parent && <div class="replying">{t('Replying to')} <a href={userPath(parent)}>@{nameOf(parent)}</a></div>}
        <div class="room-line">
          {o === null || blind ? <span class="note room-quiet"><Icon d={P.shield} size={14} /> {t('Encrypted room message')}</span> : o === undefined ? <span class="room-text">{x.p.text}</span> : <span class="room-text">{o.text}</span>}
          {viewers && <button class="room-act room-reply" aria-label={t('Reply')} onClick={onReply}><Icon d={P.forward} size={14} /></button>}
        </div>
        {o?.media?.type === 'image' && <img class="room-media" src={o.media.url} alt={o.text || ''} loading="lazy" />}
        {o?.media?.type === 'video' && <video class="room-media" src={o.media.url} controls preload="metadata" />}
        {viewers && (
          <div class="room-acts">
            <button class={`room-act${liked ? ' lk on' : ''}`} aria-pressed={liked} aria-label={t('Like')} onClick={like}><Icon d={P.like} size={15} />{likes > 0 && <small>{likes}</small>}</button>
          </div>
        )}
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
      onSent({ p: { fid, hash: hash.startsWith('0x') ? hash : '0x' + hash, at: Math.floor(Date.now() / 1000) - 1609459200, text: plain, mentions: said.mentions, positions: said.positions, embeds: [], format: 0 }, parent: replyTo ? parent : root, local: true })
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
    <div class="room-compose">
      {to && (
        <div class="replying room-replying">
          {t('Replying to')} <a href={userPath(to)}>@{nameOf(to)}</a>
          <button class="icon-btn" aria-label={t('Cancel')} onClick={drop}><Icon d={P.x} size={14} /></button>
        </div>
      )}
      <div class="room-compose-row">
        <textarea
          rows={2}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void send0() }}
          placeholder={t('Write to the room…')}
          aria-label={t('Write to the room…')}
        />
        <button class="btn" disabled={busy || !text.trim() || long} onClick={() => void send0()}>{busy ? t('Sending…') : t('Send')}</button>
      </div>
      {long && <small class="note">{t('This message is too long for one room message.')}</small>}
    </div>
  )
}
