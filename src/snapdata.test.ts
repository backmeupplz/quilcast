import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inputsOf, payloadOf, pick, resolve, type Snap } from './snapdata.ts'

const snap = (elements: Snap['elements'], inputs = {}): Snap => ({ version: '2.0', accent: 'purple', effects: [], root: 'e0', elements, inputs })

test('a submit sends every field: what was picked, else its default, and the state\'s other values', () => {
  const s = snap({
    e0: { type: 'input', props: { name: 'name' } },
    e1: { type: 'slider', props: { name: 'n', min: 0, max: 10 } },
    e2: { type: 'switch', props: { name: 'on', defaultChecked: true } },
    e3: { type: 'toggle_group', props: { name: 'one', options: ['a', 'b'] } },
    e4: { type: 'toggle_group', props: { name: 'many', options: ['a', 'b'], multiple: true, defaultValue: ['b'] } },
  }, { from: 'state', name: 'Ann' })
  assert.deepEqual(Object.fromEntries(inputsOf(s, new Map())), { from: 'state', name: 'Ann', n: 5, on: true, many: ['b'] })
  assert.deepEqual(Object.fromEntries(inputsOf(s, new Map<string, unknown>([['n', 7], ['one', 'a'], ['grid_tap', '1,2']]))), { from: 'state', name: 'Ann', n: 7, on: true, many: ['b'], one: 'a', grid_tap: '1,2' })
})

test('a tap\'s params read the card\'s state by JSON pointer, own values only', () => {
  const state = { inputs: { q: 'a b', 'x/y': 1 } }
  assert.equal(pick(state, '/inputs/q'), 'a b')
  assert.equal(pick(state, '/inputs/x~1y'), 1)
  assert.equal(pick(state, '/inputs/constructor'), undefined)
  assert.equal(pick(state, '/inputs/q/length'), undefined)
  assert.equal(resolve({ $state: '/inputs/q' }, state), 'a b')
  assert.equal(resolve({ $template: 'https://e.com/?q=${/inputs/q}&n=${/inputs/none}' }, state), 'https://e.com/?q=a b&n=')
  assert.deepEqual(resolve(['x', { $state: '/inputs/q' }], state), ['x', 'a b'])
  assert.equal(resolve('plain', state), 'plain')
})

test('what a tap signs: our keys at the top, the snap\'s choices only under inputs, bound to its target', () => {
  const inputs = new Map<string, unknown>([['type', 'cast_action'], ['event', 'notifications_enabled'], ['url', 'https://quilcast.com/api/action'], ['__proto__', 'x']])
  const p = payloadOf('https://snap.example.com/vote?v=1', 7, inputs, { hash: 'ab'.repeat(20), author: { fid: 9 } }, 1_700_000_000_000)
  assert.deepEqual(Object.keys(p).sort(), ['audience', 'fid', 'inputs', 'nonce', 'surface', 'target', 'timestamp', 'user'])
  assert.equal(p.audience, 'https://snap.example.com')
  assert.equal(p.target, 'https://snap.example.com/vote?v=1')
  assert.equal(p.timestamp, 1_700_000_000)
  assert.deepEqual(p.surface, { type: 'cast', cast: { hash: '0x' + 'ab'.repeat(20), author: { fid: 9 } } })
  assert.match(p.nonce, /^[0-9a-f]{32}$/)
  // a one-click tap (server/remind.mjs) needs `type` and `url` at the top, a webhook event (server/notify.mjs) `event`
  assert.equal((p as any).type, undefined)
  assert.equal((p as any).event, undefined)
  assert.equal((p as any).url, undefined)
  assert.equal(JSON.parse(JSON.stringify(p)).inputs.__proto__, 'x')
  assert.deepEqual(payloadOf('https://s.example/', 1, new Map()).surface, { type: 'standalone' })
})
