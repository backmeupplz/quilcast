// The parts of a room's page that belong to rooms Quilcast hosts (src/roomhost.ts, server/roomhost.mjs): making one,
// asking to join and waiting, and — on the creator's device — letting people in, removing them and moving the key on.
// All of it runs in this browser: the keys never leave it except sealed to a device whose account signed for it.
import { useEffect, useRef, useState } from 'preact/hooks'
import { account, get, go, loadUsers, users } from './api.ts'
import { t } from './i18n.ts'
import { ROOM_PREFIX } from './shared.ts'
import { Avatar, Icon, nameOf, P, toast } from './ui.tsx'
import { deviceProof, post, roomHost } from './write.ts'
import { deviceKey, dropRoomKeys, forgetRoom, keepRoomKeys, newestKey, noteHandoff, openSealed, rememberRoom, roomKeys, VIBESHIFT } from './rooms.ts'
import { bannedAt, fullSigners, newKey, plan, proofBody, sealTo, type Inbox, type Request } from './roomhost.ts'

export type Info = { room: string; creator: number; name: string; open: boolean; version: number; members: number; banned: { fid: number; at: number }[] }

const lower = (h: string) => h.replace(/^0x/, '').toLowerCase()
/** The keys the node lists for an account now that may vouch for a device (src/roomhost.ts fullSigners). */
const signersOf = (fid: number): Promise<string[]> => get('/v1/signersByFid', { fid }, true).then(fullSigners)
// this device's own list of the accounts its creator removed from a room, which the sealing trusts (not the server's)
const bansKey = (room: string) => `quilcast:roombans:${room}`
const bansOf = (room: string): number[] => {
  try {
    return JSON.parse(localStorage.getItem(bansKey(room)) || '[]').filter(Number.isSafeInteger)
  } catch {
    return []
  }
}
// a join request waiting for the creator: its claim token is no use without this device's private key
const askKey = (fid: number, room: string) => `quilcast:roomask:${fid}:${room}`
const asked = (fid: number, room: string): { id: string; claimToken: string } | null => {
  try {
    return JSON.parse(localStorage.getItem(askKey(fid, room)) || 'null')
  } catch {
    return null
  }
}
const store = (k: string, v: unknown) => {
  try {
    v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v))
  } catch {}
}
// the rooms this account created on this device, which it tends wherever in the app it is (tendAll)
const hostedKey = (fid: number) => `quilcast:roomhosted:${fid}`
const hostedBy = (fid: number): string[] => {
  try {
    return JSON.parse(localStorage.getItem(hostedKey(fid)) || '[]').filter((x: unknown) => typeof x === 'string')
  } catch {
    return []
  }
}
const markHosted = (fid: number, room: string) => hostedBy(fid).includes(room) || store(hostedKey(fid), [...hostedBy(fid), room].slice(-20))
// asks waiting in the rooms this account created, for /rooms' badges
const ASKS = 'quilcast:roomasks'
export const asksIn = (room: string): number => {
  try {
    return JSON.parse(localStorage.getItem(ASKS) || '{}')[room] || 0
  } catch {
    return 0
  }
}
const noteAsks = (room: string, n: number) => {
  if (asksIn(room) === n) return
  try {
    store(ASKS, { ...JSON.parse(localStorage.getItem(ASKS) || '{}'), [room]: n })
  } catch {}
  dispatchEvent(new Event('rooms'))
}

/** One round of a member's device in a room: collect the keys sealed to it, then do what it does on its own (the
 *  creator's: let people into a room anyone can join, give devices a new key version). Background work: signed only
 *  with the key this browser has, so it never asks for anything. Resolves the inbox, the keys now and what needs a
 *  person. */
export async function tend(fid: number, room: string, open: boolean, keys: Record<string, string>) {
  const d = await deviceKey(fid)
  const box: Inbox = await roomHost('inbox', { room, device: d.spki }, true)
  let ks = keys
  if (box.sealed.length) {
    const got = await openSealed(d.pair.privateKey, box.sealed)
    if (Object.keys(got).length) {
      ks = { ...ks, ...got }
      await keepRoomKeys(fid, room, ks)
    }
    await roomHost('grant', { room, collected: d.spki }, true)
  }
  const p = await plan(box, ks, open, room, signersOf, bansOf(room))
  if (p.grants.length || p.deny.length) await roomHost('grant', { room, grants: p.grants, deny: p.deny }, true)
  if (box.creator) noteAsks(room, p.ask.length)
  return { box, ks, ask: p.ask }
}

/** Every 30 s while Quilcast is open: tend the rooms this account created here, so a room anyone can join lets people
 *  in without its page open, and /rooms can show who's waiting in the others. */
let tending = false
export function tendAll() {
  if (tending) return
  tending = true
  const round = async () => {
    const fid = account?.fid
    if (!fid || !account?.done) return
    for (const room of hostedBy(fid)) {
      const ks = await roomKeys(fid, room)
      if (!newestKey(ks)) continue
      const info: Info | null = await fetch(`/api/roomhost/room/${room}`).then((r) => (r.ok ? r.json() : null), () => null)
      if (info?.creator === fid) await tend(fid, room, info.open, ks).catch(() => {})
    }
  }
  round()
  setInterval(round, 30e3)
}
export const hostsRooms = (fid: number | undefined) => !!fid && hostedBy(fid).length > 0

const connect = (body: object) => fetch('/api/roomhost/connect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))

/** Make a room: the descriptor is reserved, the room's first key is kept in the vault before anything is cast, then
 *  the root cast goes out with the descriptor embedded. The room page finishes the setup (useHosted's activation), so a
 *  tab closed halfway picks up where it stopped. */
export async function createRoom(name: string, open: boolean) {
  const fid = account!.fid!
  const { slug, descriptor } = await roomHost('reserve', { name, open })
  const k = { 1: newKey() }
  await keepRoomKeys(fid, `pending:${slug}`, k)
  const hash = '0x' + lower(await post(ROOM_PREFIX + name.trim(), { media: [descriptor] }))
  const room = `${fid}.${hash}`
  await keepRoomKeys(fid, room, k)
  markHosted(fid, room)
  rememberRoom(room, name.trim())
  tendAll()
  go(`/rooms/${room}`)
}

/** /rooms' form for a new room: one Quilcast hosts, or a gated one, which only Vibeshift's own site can make. */
export function NewRoom({ close }: { close: () => void }) {
  const [gated, setGated] = useState(false)
  const [name, setName] = useState('')
  const [open, setOpen] = useState(true)
  const [busy, setBusy] = useState(false)
  const make = async (e: Event) => {
    e.preventDefault()
    if (gated || !name.trim() || busy) return
    setBusy(true)
    try {
      await createRoom(name, open)
    } catch (e: any) {
      toast(e.message)
      setBusy(false)
    }
  }
  return (
    <form class="room-make" onSubmit={make}>
      <div class="room-kinds" role="radiogroup" aria-label={t('New room')}>
        <label class="room-kind"><input type="radio" name="room-kind" checked={!gated} onChange={() => setGated(false)} /><span><b>{t('Quilcast room')}</b><small class="muted">{t('People ask to join and your device lets them in. Everyone you let in can read the whole room, earlier messages too, and what they’ve read can’t be taken back. Removing someone changes the key, so they can’t read what comes after.')}</small></span></label>
        <label class="room-kind"><input type="radio" name="room-kind" checked={gated} onChange={() => setGated(true)} /><span><b>{t('Gated room')}</b><small class="muted">{t('Vibeshift checks each person’s wallet when they join, for example for an NFT or a token. The room can also be open to anyone or ask for a password.')}</small></span></label>
      </div>
      {gated ? <small class="muted">{t('You make it on Vibeshift and type its name there. Come back here afterwards and it shows up under Your rooms.')}</small> : <>
        <input value={name} maxLength={80} placeholder={t('Room name')} aria-label={t('Room name')} onInput={(e) => setName(e.currentTarget.value)} autoFocus />
        <label class="check"><input type="checkbox" checked={open} onChange={(e) => setOpen(e.currentTarget.checked)} /> {t('Anyone can join')}</label>
        <small class="muted">{open ? t('Your device lets each person in when they ask, while Quilcast is open on it.') : t('You let each person in yourself.')}</small>
      </>}
      <span class="room-make-acts">
        <button type="button" class="btn small ghost" onClick={close}>{t('Cancel')}</button>
        {gated
          ? <a class="btn small" href={`${VIBESHIFT}/rooms`} target="_blank" rel="noopener" onClick={() => (noteHandoff(account?.fid), close())} onAuxClick={(e) => e.button === 1 && noteHandoff(account?.fid)}>{t('Create on Vibeshift')}</a>
          : <button class="btn small" disabled={busy || !name.trim()}>{busy ? t('Creating…') : t('Create room')}</button>}
      </span>
    </form>
  )
}

/** A room Quilcast hosts, on its page: its public facts, this device's part in it, and what the bar and the chat need.
 *  `slug` is undefined for any other room (Vibeshift's), and then this does nothing. */
export function useHosted(slug: string | undefined, room: string, rootHash: string, keys: Record<string, string> | undefined, setKeys: (ks: Record<string, string>) => void) {
  const [info, setInfo] = useState<Info | null>()
  const [inbox, setInbox] = useState<Inbox>()
  const [asks, setAsks] = useState<Request[]>([])
  const [waiting, setWaiting] = useState(false)
  const [tick, setTick] = useState(0)
  const fid = account?.fid
  const keysRef = useRef(keys)
  keysRef.current = keys
  const again = () => setTick((n) => n + 1)

  // the room's public facts: who made it, who can join, the key version, the bans
  useEffect(() => {
    if (!slug) return
    let stop = false
    const load = () => fetch(`/api/roomhost/room/${room}`).then((r) => (r.status === 404 ? null : r.ok ? r.json() : Promise.reject()), () => undefined)
      .then(async (i) => (i && (await loadUsers([i.creator]).catch(() => {})), !stop && i !== undefined && setInfo(i)), () => {})
    load()
    const timer = setInterval(load, 30e3)
    return () => ((stop = true), clearInterval(timer))
  }, [slug, room, tick])

  // the creator's room that isn't set up yet (the cast is still being indexed, or the tab closed halfway): finish it
  useEffect(() => {
    if (!slug || info !== null || !fid || Number(room.split('.')[0]) !== fid) return
    let stop = false
    ;(async () => {
      let ks = await roomKeys(fid, room)
      if (!newestKey(ks)) {
        ks = await roomKeys(fid, `pending:${slug}`)
        if (!newestKey(ks)) return
        await keepRoomKeys(fid, room, ks)
        setKeys(ks)
      }
      const d = await deviceKey(fid)
      for (let i = 0; i < 40 && !stop; i++) {
        try {
          await roomHost('activate', { slug, hash: '0x' + lower(rootHash), device: d.spki, proof: await deviceProof(proofBody(room, d.spki)) })
          await dropRoomKeys(fid, `pending:${slug}`).catch(() => {})
          return again()
        } catch (e: any) {
          // the network hasn't indexed the room's cast yet: ask again in a moment
          if (!/hasn't got the room's cast/.test(e.message)) return toast(e.message)
          await new Promise((r) => setTimeout(r, 3000))
        }
      }
    })()
    return () => void (stop = true)
  }, [slug, info === null, fid, room])

  // a member's device, every 15 s: collect keys sealed to it, and do what it does on its own (the creator's: let people
  // into a room anyone can join, give devices a new key version); what needs a person is shown as asks
  const member = newestKey(keys || {}) > 0
  useEffect(() => {
    if (!slug || !info || !fid || !member) return
    let stop = false
    if (info.creator === fid) markHosted(fid, room)
    const run = async () => {
      const before = keysRef.current || {}
      const { box, ks, ask } = await tend(fid, room, info.open, before)
      await loadUsers([...box.requests.map((q) => q.fid), ...(box.people || []).map((p) => p.fid)]).catch(() => {})
      if (stop) return
      setInbox(box)
      if (ks !== before) setKeys(ks)
      setAsks(ask)
    }
    const go = () => run().catch(() => {})
    go()
    const timer = setInterval(go, 15e3)
    return () => ((stop = true), clearInterval(timer))
  }, [slug, !!info, info?.open, fid, member, room, tick])

  // asked to join (or asked again from a device the room doesn't know) and waiting: claim every 10 s until the
  // creator says yes or no
  useEffect(() => {
    if (!slug || !fid) return
    const a = asked(fid, room)
    setWaiting(!!a)
    if (!a) return
    let stop = false
    const run = async () => {
      const r = await connect({ action: 'claim', ...a }).catch(() => null)
      if (stop || !r || r.status === 202) return
      // a final answer: the request is used up, so this loop is done
      stop = true
      clearInterval(timer)
      store(askKey(fid, room), null)
      setWaiting(false)
      if (r.status === 200) {
        const got = await openSealed((await deviceKey(fid)).pair.privateKey, r.body.sealedKeys || [])
        if (!Object.keys(got).length) return toast(t("The room's keys didn't open on this device. Ask again."))
        const ks = { ...(keysRef.current || {}), ...got }
        await keepRoomKeys(fid, room, ks)
        setKeys(ks)
        toast(t("You're in."))
      } else toast(r.status === 403 ? t("You weren't let in.") : t('Ask again.'))
    }
    run()
    const timer = setInterval(run, 10e3)
    return () => ((stop = true), clearInterval(timer))
  }, [slug, fid, room, tick])

  const join = async () => {
    try {
      const d = await deviceKey(fid!)
      const r = await connect({ action: 'start', room, fid, deviceKey: d.spki, proof: await deviceProof(proofBody(room, d.spki)) })
      if (r.status !== 200) throw new Error(r.body?.error || t('Ask again.'))
      store(askKey(fid!, room), { id: r.body.id, claimToken: r.body.claimToken })
      again()
    } catch (e: any) {
      toast(e.message)
    }
  }
  const letIn = async (q: Request, yes: boolean) => {
    try {
      await roomHost('grant', yes ? { room, grants: [{ id: q.id, sealed: await sealTo(q.deviceKey, keysRef.current || {}) }] } : { room, deny: [q.id] })
      setAsks((xs) => xs.filter((x) => x.id !== q.id))
    } catch (e: any) {
      toast(e.message)
    }
  }
  /** Remove `who`: a new key version is made and kept here first, then the server moves the room on to it. */
  const remove = async (who: number) => {
    const ks = keysRef.current || {}
    const v = (info?.version || newestKey(ks)) + 1
    try {
      await keepRoomKeys(fid!, room, { ...ks, [v]: newKey() })
      store(bansKey(room), [...new Set([...bansOf(room), who])])
      const d = await deviceKey(fid!)
      const r = await roomHost('ban', { room, fid: who, device: d.spki })
      if (r.version !== v) throw new Error(t('Something went wrong.'))
      setKeys(await roomKeys(fid!, room))
      again()
    } catch (e: any) {
      // only if the server didn't move on does this device go back, or its next message would be sealed with a key
      // nobody else has; if it did (an answer lost on the way), the new key is the room's now
      const now: Info | null = await fetch(`/api/roomhost/room/${room}`).then((r) => (r.ok ? r.json() : null), () => null)
      if (now?.version === v) setKeys(await roomKeys(fid!, room))
      else await keepRoomKeys(fid!, room, ks).catch(() => {})
      toast(e.message)
    }
  }
  const removed = !!info?.banned.some((b) => b.fid === fid)
  const leave = async () => {
    try {
      // a removed account isn't a member on the server any more: it only forgets the room here
      if (!removed && inbox?.member !== false) await roomHost('leave', { room })
      await dropRoomKeys(fid!, room)
      forgetRoom(room)
      go('/rooms')
    } catch (e: any) {
      toast(e.message)
    }
  }
  return {
    hosted: !!slug,
    info,
    inbox,
    asks,
    waiting,
    creator: !!info && info.creator === fid,
    /** This account was removed from the room: it reads what came before, and can't write. */
    removed,
    join,
    letIn,
    remove,
    leave,
    /** Messages a removed account signed after its removal aren't shown. */
    hidden: (author: number, at: number) => !!info && bannedAt(info.banned, author, at),
  }
}
export type Hosted = ReturnType<typeof useHosted>

/** The bar's part for a hosted room: what this device can do, and the asks waiting for it. */
export function HostedBar({ h, member, mine }: { h: Hosted; member: boolean; mine: boolean }) {
  const creator = h.info ? users.get(h.info.creator) || { fid: h.info.creator } : null
  const removed = h.removed
  const status = h.info === null
    ? (mine ? t('Setting up the room…') : t("This room isn't set up yet."))
    : !h.info ? '…'
      : removed ? t('You were removed from this room.')
      : member ? t('This device is connected.')
        : h.waiting ? t('Waiting for {name} to let you in.', { name: nameOf(creator!) })
          : h.info.open ? t('Anyone can join this room. Only its members can read it.')
            : t('{name} lets people into this room. Only its members can read it.', { name: nameOf(creator!) })
  return (
    <>
      <span class="room-status"><Icon d={P.shield} size={14} /> {status}</span>
      <span class="room-bar-acts">
        {h.info && account?.done && !removed && (!member || h.inbox?.known === false) && !h.waiting && <button class="btn small" onClick={() => void h.join()}>{h.info.open ? t('Join') : t('Ask to join')}</button>}
        {h.info && member && !h.creator && <button class="btn small ghost" onClick={() => void h.leave()}>{t('Leave')}</button>}
      </span>
      {h.asks.length > 0 && (
        <div class="room-asks">
          {h.asks.map((q) => {
            const u = users.get(q.fid) || { fid: q.fid }
            return (
              <div class="room-ask">
                <Avatar u={u} size={28} />
                <span>{q.kind === 'device' ? t('Another device of yours asks for this room’s keys.') : t('{name} asks to join.', { name: nameOf(u) })}</span>
                <button class="btn small ghost" onClick={() => void h.letIn(q, false)}>{t('Say no')}</button>
                <button class="btn small" onClick={() => void h.letIn(q, true)}>{q.kind === 'device' ? t('Allow') : t('Let in')}</button>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

/** The creator's people list: the room's members, each removable (which moves the room's key on). */
export function HostedPeople({ h, userPath }: { h: Hosted; userPath: (u: any) => string }) {
  const [sure, setSure] = useState<number>()
  return (
    <section class="room-people">
      {(h.inbox?.people || []).map(({ fid }) => {
        const u = users.get(fid) || { fid }
        return (
          <div class="row room-person">
            <a class="room-person-who" href={userPath(u)}><Avatar u={u} size={30} link={false} /><span class="row-main"><b>{nameOf(u)}</b>{u.username && <span class="row-sub">@{u.username}</span>}</span></a>
            {fid !== account?.fid && (sure === fid
              ? <button class="btn small danger" onClick={() => (setSure(undefined), void h.remove(fid))}>{t('Remove {name}?', { name: nameOf(u) })}</button>
              : <button class="btn small ghost" onClick={() => setSure(fid)}>{t('Remove')}</button>)}
          </div>
        )
      })}
    </section>
  )
}
