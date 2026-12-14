import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { answerOf, relay, SNAP, snapOf } from './snap.mjs'
import { read, snapLink } from './unfurl.mjs'

const btn = (label, action, params) => ({ type: 'button', props: { label }, on: { press: { action, params } } })
/** One of every element the spec has, and every action. */
export const KITCHEN = {
  version: '2.0', theme: { accent: 'teal' }, effects: ['confetti', 'confetti', 'smoke'],
  ui: {
    root: 'page', state: { inputs: { mood: 'Good', __proto__: 'x', n: 3 } },
    elements: {
      page: { type: 'stack', props: { gap: 'md' }, children: ['hero', 'title', 'row', 'pages', 'form', 'grid', 'go'] },
      hero: { type: 'image', props: { url: 'https://example.com/a.png', aspect: '4:1', title: 'Title', subtitle: 'Sub' } },
      title: { type: 'item', props: { title: 'An item', description: 'Its words', media: { variant: 'icon', name: 'trophy', color: 'amber' } }, children: ['badge'] },
      badge: { type: 'badge', props: { label: 'New', icon: 'star' } },
      row: { type: 'stack', props: { direction: 'horizontal' }, children: ['yes', 'no'] },
      yes: btn('Yes', 'submit', { target: 'https://snap.example.com/vote?v=yes' }),
      no: btn('No', 'open_url', { target: { $template: 'https://example.com/?q=${/inputs/name}' } }),
      pages: { type: 'paginator', props: { showIndicators: true }, children: ['p1', 'p2'] },
      p1: { type: 'stack', children: ['text', 'bars'] },
      p2: { type: 'stack', children: ['prog', 'sep', 'icon', 'group'] },
      text: { type: 'text', props: { content: 'Hello', weight: 'bold', maxLines: 2 } },
      bars: { type: 'bar_chart', props: { bars: [{ label: 'A', value: 3 }, { label: 'B', value: 5, color: 'pink' }] } },
      prog: { type: 'progress', props: { value: 7, max: 10, label: 'Seven' } },
      sep: { type: 'separator' },
      icon: { type: 'icon', props: { name: 'zap', size: 'sm' } },
      group: { type: 'item_group', props: { border: true, separator: true }, children: ['i1', 'text'] },
      i1: { type: 'item', props: { title: 'In a group', media: { variant: 'image', url: 'https://example.com/p.png', round: true } } },
      form: { type: 'stack', children: ['name', 'slide', 'sw', 'tg'] },
      name: { type: 'input', props: { name: 'name', label: 'Name', placeholder: 'You', maxLength: 20 } },
      slide: { type: 'slider', props: { name: 'n', min: 0, max: 10, defaultValue: 30, showValue: true, label: 'How many' } },
      sw: { type: 'switch', props: { name: 'on', label: 'On', defaultChecked: true } },
      tg: { type: 'toggle_group', props: { name: 'mood', options: ['Good', 'Bad', 'Good'], defaultValue: 'Bad' } },
      grid: { type: 'cell_grid', props: { cols: 3, rows: 2, cells: [{ row: 0, col: 0, color: 'red', content: 'X' }, { row: 1, col: 2, color: '#123abc', value: 'b' }, { row: 5, col: 0 }], select: 'off' }, on: { press: { action: 'submit', params: { target: 'https://snap.example.com/tap' } } } },
      go: btn('Pay', 'send_transaction', { chainId: 'eip155:8453', to: '0x0' }),
    },
  },
}

test('a snap is redrawn from known parts only, its ids renamed and its limits kept', () => {
  const s = snapOf(KITCHEN)
  assert.equal(s.version, '2.0')
  assert.equal(s.accent, 'teal')
  assert.deepEqual(s.effects, ['confetti'])
  // the page's own ids never reach the app
  assert.ok(Object.keys(s.elements).every((k) => /^e\d+$/.test(k)))
  const root = s.elements[s.root]
  assert.equal(root.type, 'stack')
  assert.equal(root.children.length, 7)
  const byType = (t) => Object.values(s.elements).filter((e) => e.type === t)
  // an action the app doesn't do: the button shows, but can't be tapped
  const pay = byType('button').find((b) => b.props.label === 'Pay')
  assert.equal(pay.on, undefined)
  assert.equal(pay.props.disabled, true)
  assert.deepEqual(byType('button').find((b) => b.props.label === 'Yes').on.press, { action: 'submit', params: { target: 'https://snap.example.com/vote?v=yes' } })
  assert.deepEqual(byType('button').find((b) => b.props.label === 'No').on.press.params.target, { $template: 'https://example.com/?q=${/inputs/name}' })
  // a cell off the grid is dropped; a hex color stays
  assert.deepEqual(byType('cell_grid')[0].props.cells.map((c) => [c.row, c.col, c.color]), [[0, 0, 'red'], [1, 2, '#123abc']])
  // a default outside the range is held to it, repeated options go, defaults that aren't options go
  assert.equal(byType('slider')[0].props.defaultValue, 10)
  assert.deepEqual(byType('toggle_group')[0].props.options, ['Good', 'Bad'])
  // the shared `text` is drawn once, where it's first reached
  assert.equal(byType('text').length, 1)
  assert.equal(byType('item_group')[0].children.length, 1)
  // only plain starting values, by safe names
  assert.deepEqual(s.inputs, { mood: 'Good', n: 3 })
  assert.deepEqual(snapOf({ ...KITCHEN, ui: { ...KITCHEN.ui, state: { inputs: {}, game: { turn: 2 } } } }).state, { game: { turn: 2 } })
  assert.equal(Object.hasOwn(s.inputs, '__proto__'), false)
})

test('a snap past the spec\'s limits is cut off there; a loop ends; anything that isn\'t a snap is null', () => {
  const elements = { root: { type: 'stack', children: Array.from({ length: 10 }, (_, i) => `s${i}`) } }
  for (let i = 0; i < 10; i++) {
    elements[`s${i}`] = { type: 'stack', children: Array.from({ length: 10 }, (_, j) => `t${i}-${j}`) }
    for (let j = 0; j < 10; j++) elements[`t${i}-${j}`] = { type: 'text', props: { content: 'x'.repeat(400) } }
  }
  const s = snapOf({ version: '1.0', ui: { root: 'root', elements } })
  assert.equal(s.elements[s.root].children.length, 7)
  assert.ok(Object.keys(s.elements).length <= 64)
  assert.ok(Object.values(s.elements).every((e) => !e.children || e === s.elements[s.root] || e.children.length <= 6))
  assert.equal(Object.values(s.elements).find((e) => e.type === 'text').props.content.length, 320)
  // depth: root → 5 more levels at most
  const deep = { a: { type: 'stack', children: ['b'] }, b: { type: 'stack', children: ['c'] }, c: { type: 'stack', children: ['d'] }, d: { type: 'stack', children: ['e'] }, e: { type: 'stack', children: ['f'] }, f: { type: 'stack', children: ['g'] }, g: { type: 'text', props: { content: 'deep' } } }
  assert.equal(Object.keys(snapOf({ version: '2.0', ui: { root: 'a', elements: deep } }).elements).length, 6)
  // a paginator's pages are past the per-container limits, at the root too
  const pages = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, { type: 'text', props: { content: `page ${i}` } }]))
  const pg = snapOf({ version: '2.0', ui: { root: 'pg', elements: { pg: { type: 'paginator', children: Object.keys(pages) }, ...pages } } })
  assert.equal(pg.elements[pg.root].children.length, 10)
  const loop = snapOf({ version: '2.0', ui: { root: 'a', elements: { a: { type: 'stack', children: ['b'] }, b: { type: 'stack', children: ['a', 'b'] } } } })
  assert.equal(Object.keys(loop.elements).length, 2)
  assert.equal(snapOf({ version: '3.0', ui: { root: 'a', elements: { a: { type: 'text', props: { content: 'x' } } } } }), null)
  assert.equal(snapOf({ version: '2.0', ui: { root: 'missing', elements: {} } }), null)
  assert.equal(snapOf({ version: '2.0', ui: { root: 'toString', elements: {} } }), null)
  assert.equal(snapOf(null), null)
  // nothing but https pictures and targets
  const bad = snapOf({ version: '2.0', ui: { root: 'a', elements: { a: { type: 'stack', children: ['i', 'b', 'c'] }, i: { type: 'image', props: { url: 'javascript:alert(1)', aspect: '1:1' } }, b: btn('B', 'submit', { target: 'http://snap.example.com/' }), c: btn('C', 'open_url', { target: 'javascript:alert(1)' }) } } })
  assert.deepEqual(Object.values(bad.elements).map((e) => e.type), ['button', 'button', 'stack'])
  assert.equal(Object.values(bad.elements)[0].props.disabled, true)
  // open_url's literal is checked again when tapped (src/snap.tsx), as its template's would be
  assert.equal(Object.values(bad.elements)[1].on.press.params.target, 'javascript:alert(1)')
})

test('a page names its snap in a Link header', () => {
  assert.equal(snapLink(`</>; rel="alternate"; type="${SNAP}", </>; rel="alternate"; type="text/html"`, 'https://a.example/x'), 'https://a.example/')
  assert.equal(snapLink(`<https://b.example/s>;type="${SNAP}";rel=alternate`, 'https://a.example/'), 'https://b.example/s')
  assert.equal(snapLink('</s>; rel="alternate"; type="text/html"', 'https://a.example/'), undefined)
  assert.equal(snapLink(`</s>; rel="preload"; type="${SNAP}"`, 'https://a.example/'), undefined)
  assert.equal(snapLink('', 'https://a.example/'), undefined)
})

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const priv = ed25519.utils.randomSecretKey()
const KEY = '0x' + Buffer.from(ed25519.getPublicKey(priv)).toString('hex')
/** A tap as src/snap.tsx signs it (write.ts signEvent), by fid 7's key, with `o` changed. */
const envelope = (target, o = {}) => {
  const header = b64({ fid: 7, type: 'app_key', key: KEY, ...o.header })
  const payload = b64({ fid: 7, user: { fid: 7 }, inputs: {}, timestamp: Math.floor(Date.now() / 1000), audience: new URL(target).origin, target, nonce: 'n', surface: { type: 'standalone' }, ...o.payload })
  return { header, payload, signature: Buffer.from(ed25519.sign(Buffer.from(`${header}.${payload}`), priv)).toString('base64url') }
}
// the node lists KEY for fid 7 only
const isKey = async (fid, key) => fid === 7 && key === KEY

test('the relay sends on only a snap payload signed for exactly its target, just now', async () => {
  const t = 'https://snap.example.com/vote'
  const refused = async (b, status = 400) => assert.equal((await relay(b, { isKey }).catch((e) => e)).status, status)
  await refused({ target: t })
  await refused({ target: 'http://snap.example.com/vote', jfs: envelope('http://snap.example.com/vote') })
  await refused({ target: t, jfs: envelope('https://other.example/vote') })
  await refused({ target: t, jfs: envelope(t, { payload: { target: 'https://snap.example.com/other' } }) })
  await refused({ target: t, jfs: envelope(t, { payload: { timestamp: Math.floor(Date.now() / 1000) - 3600 } }) })
  await refused({ target: t, jfs: envelope(t, { payload: { user: { fid: 8 } } }) })
  await refused({ target: t, jfs: envelope(t, { header: { type: 'custody' } }) })
  await refused({ target: t, jfs: { ...envelope(t), signature: 'not base64url!' } })
  // a signature that doesn't check out, or a key the FID doesn't hold: nothing goes out for anyone
  await refused({ target: t, jfs: { ...envelope(t), signature: envelope(t, { payload: { nonce: 'm' } }).signature } }, 403)
  const other = ed25519.utils.randomSecretKey()
  const h = b64({ fid: 7, type: 'app_key', key: '0x' + Buffer.from(ed25519.getPublicKey(other)).toString('hex') })
  const p = envelope(t).payload
  await refused({ target: t, jfs: { header: h, payload: p, signature: Buffer.from(ed25519.sign(Buffer.from(`${h}.${p}`), other)).toString('base64url') } }, 403)
  // a well-formed one goes out, as it was signed, and the answer comes back cleaned
  const sent = []
  const get = async (url, o) => (sent.push({ url, ...o }), { status: 200, type: SNAP, body: Buffer.from(JSON.stringify({ version: '2.0', ui: { root: 'a', elements: { a: { type: 'text', props: { content: 'Voted' } } } } })) })
  const jfs = envelope(t)
  assert.equal((await relay({ target: t, jfs }, { isKey, get })).snap.elements.e0.props.content, 'Voted')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, t)
  assert.equal(sent[0].method, 'POST')
  assert.deepEqual(JSON.parse(sent[0].body), jfs)
  // to a host the server may not reach, which is a 502 rather than a crash
  assert.equal((await relay({ target: 'https://localhost/vote', jfs: envelope('https://localhost/vote') }, { isKey }).catch((e) => e)).status, 502)
})

test('a snap\'s answer to a tap: its next page, cleaned, or its error', () => {
  const r = (status, type, body) => answerOf({ status, type, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) })
  const page = { version: '2.0', ui: { root: 'a', elements: { a: { type: 'text', props: { content: 'Thanks' } } } } }
  assert.equal(r(200, `${SNAP}; charset=utf-8`, page).snap.elements.e0.props.content, 'Thanks')
  assert.deepEqual(r(200, 'text/html', '<html>'), { status: 502, error: "The snap's answer couldn't be shown.", ours: true })
  assert.deepEqual(r(200, SNAP, { version: '2.0' }), { status: 502, error: "The snap's answer couldn't be shown.", ours: true })
  assert.deepEqual(r(401, 'application/json', { error: 'active hub signer list does not include JFS header key' }), { status: 401, error: 'active hub signer list does not include JFS header key' })
  assert.deepEqual(r(500, 'text/plain', 'boom'), { status: 500, error: undefined })
  assert.equal(r(400, 'application/json', { error: 'x'.repeat(500) }).error.length, 200)
})

test('a snap too big once cleaned isn\'t drawn', () => {
  const cells = Array.from({ length: 512 }, (_, i) => ({ row: i >> 5, col: i & 31, color: '#123456', textColor: '#654321', content: 'x', value: 'y'.repeat(6) }))
  const grid = (n) => ({ type: 'cell_grid', props: { cols: 32, rows: 16, cells } })
  const snap = (n) => ({ version: '2.0', ui: { root: 'r', elements: { r: { type: 'stack', children: Array.from({ length: n }, (_, i) => `g${i}`) }, ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`g${i}`, grid()])) } } })
  assert.ok(snapOf(snap(1)))
  assert.equal(snapOf(snap(7)), null)
})

test('a link\'s card: its snap next to its page, or the page as before', async () => {
  const S = { version: '2.0', ui: { root: 'a', elements: { a: { type: 'text', props: { content: 'Hi' } } } } }
  const HTML = '<html><head><meta property="og:title" content="Page"></head></html>'
  const res = (url, type, body, link = '') => ({ status: 200, url, type, link, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) })
  /** a server answering each Accept from `by` ({ snap, html } give the answer per type; `link` a Link header) */
  const site = (by) => {
    const asked = []
    const get = async (url, o) => {
      asked.push([url, o.headers.accept])
      const a = o.headers.accept
      return a.startsWith(SNAP) && by.snap ? by.snap(url) : by.html(url)
    }
    return { asked, get }
  }
  const page = site({ html: (u) => res(u, 'text/html; charset=utf-8', HTML) })
  const plain = await read('https://a.example/p', page.get)
  // a plain page: one fetch, and the card it always gave
  assert.equal(plain.title, 'Page')
  assert.equal(plain.snap, undefined)
  assert.equal(page.asked.length, 1)
  // a snap: drawn, with the page's title kept for where it isn't, and its own address after redirects
  const both = await read('https://a.example/p', site({ snap: () => res('https://s.example/p', SNAP, S), html: (u) => res(u, 'text/html', HTML) }).get)
  assert.equal(both.title, 'Page')
  assert.equal(both.snap.elements.e0.props.content, 'Hi')
  assert.equal(both.snap.url, 'https://s.example/p')
  // a snap-only server: the snap, no page
  const only = await read('https://a.example/p', site({ snap: (u) => res(u, SNAP, S), html: (u) => res(u, SNAP, S) }).get)
  assert.equal(only.snap.url, 'https://a.example/p')
  // a broken snap, or one over http: the page as before
  assert.equal((await read('https://a.example/p', site({ snap: (u) => res(u, SNAP, { version: '9' }), html: (u) => res(u, 'text/html', HTML) }).get)).snap, undefined)
  assert.equal((await read('http://a.example/p', site({ snap: (u) => res(u, SNAP, S), html: (u) => res(u, 'text/html', HTML) }).get)).snap, undefined)
  // a page naming its snap in a Link header, from a server that sent the page anyway
  const linked = site({ snap: (u) => (u.endsWith('/snap') ? res(u, SNAP, S) : res(u, 'text/html', HTML, '</snap>; rel="alternate"; type="' + SNAP + '"')), html: (u) => res(u, 'text/html', HTML) })
  const l = await read('https://a.example/p', linked.get)
  assert.equal(l.title, 'Page')
  assert.equal(l.snap.url, 'https://a.example/snap')
  assert.deepEqual(linked.asked[1], ['https://a.example/snap', SNAP])
})
