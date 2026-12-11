// /api/rooms/<op>: Vibeshift Rooms (encrypted chat rooms kept as casts on the Farcaster network, src/rooms.ts).
// Discovery of featured rooms needs no sign-in, and the connected-clients key exchange carries a device's public
// key, the account signer's proof and its sealed answer (and, joining a password room, the password the member typed) — but Vibeshift's API answers only origins it knows, so the browser's calls
// pass through here like direct casts do (dm.mjs). Nothing is stored or logged: requests are relayed and the
// answers go back, and the room keys themselves are sealed to a key that never leaves the member's browser.
import { fail, fresh, readJson as json } from './net.mjs'

const HOST = process.env.ROOMS_URL || 'https://vibeshift.onchain.cooking'
const OPS = {
  discover: ['GET', '/api/vibeshift/rooms', ['discover', 'cursor', 'limit']],
  connect: ['POST', '/api/vibeshift/rooms/connect'],
}
const seen = new Map()

/** Relay one call; resolves { status, body } with Vibeshift's own answer. */
export async function rooms(req, op, url) {
  if (!Object.hasOwn(OPS, op)) throw fail(404, 'not found')
  const [method, path, params = []] = OPS[op]
  if (req.method !== method) throw fail(405, `${method} only`)
  const qs = new URLSearchParams(params.flatMap((k) => (url.searchParams.has(k) ? [[k, url.searchParams.get(k).slice(0, 200)]] : [])))
  const send = async () => {
    // Vibeshift checks the browser's origin server-side (the connected-clients allowlist), so it rides along —
    // https origins only, and only the origin, never the rest of the request's headers
    const origin = String(req.headers.origin || '')
    const r = await fetch(HOST + path + (qs.size ? `?${qs}` : ''), {
      method,
      headers: { accept: 'application/json', ...(method !== 'GET' && { 'content-type': 'application/json' }), ...(/^https:\/\/[^\s/]+$/.test(origin) ? { origin } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify(await json(req, 4000)),
      signal: AbortSignal.timeout(15000),
    })
    const body = await r.json().catch(() => ({}))
    // an error isn't kept for five minutes: fresh() forgets a load that fails
    if (method === 'GET' && !r.ok) throw fail(r.status, typeof body?.error === 'string' ? body.error : "Vibeshift didn't answer.")
    return { status: r.status, body }
  }
  // the featured list changes slowly; a claim's answer is the member's own, five minutes apart at most anyway
  return method === 'GET' ? fresh(seen, 100, 300e3, String(qs), send) : send()
}
