import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checksum, checkWallet, signInCheck, siwf } from './guard.ts'

const me = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'
const hexed = (s: string) => '0x' + Buffer.from(s).toString('hex')
const refused = (method: string, params: any[]) => assert.throws(() => checkWallet('app.example', me, method, params), { code: 4100 })

test('checksums like EIP-55', () => assert.equal(checksum(me), '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'))

test('wallet requests that are fine get through', () => {
  checkWallet('app.example', me, 'personal_sign', [hexed('hello'), me])
  checkWallet('app.example', me, 'personal_sign', [hexed('app.example wants you to sign in with your Ethereum account:\n…'), me])
  checkWallet('app.example', me, 'eth_signTypedData_v4', [me, JSON.stringify({ domain: { name: 'USD Coin', verifyingContract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' } })])
  // a version as a number, or a name left null, is how some apps send theirs
  checkWallet('app.example', me, 'eth_signTypedData_v4', [me, { domain: { name: 'Mail', version: 1, chainId: 1 } }])
  checkWallet('app.example', me, 'eth_signTypedData_v4', [me, { domain: { name: null, chainId: 1 } }])
  checkWallet('app.example', me, 'eth_sendTransaction', [{ from: me.toUpperCase().replace('0X', '0x'), to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' }])
  checkWallet('app.example', me, 'wallet_sendCalls', [{ calls: [{ to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' }] }])
})

test('wallet requests that could take over the Farcaster account or another site are refused', () => {
  refused('personal_sign', [hexed('hello'), '0x0000000000000000000000000000000000000001'])
  refused('personal_sign', [hexed('farcaster.xyz wants you to sign in with your Ethereum account:\n…'), me])
  refused('personal_sign', [hexed('https://client.warpcast.com wants you to sign in with your Ethereum account:\n…'), me])
  refused('personal_sign', [hexed('quilcast.com wants you to sign in with your Ethereum account:\n…'), me])
  refused('personal_sign', [hexed('app.example wants you to sign in with your Ethereum account:\n…\n- farcaster://fid/1'), me])
  refused('personal_sign', ['Direct cast authorization for Farcaster FID 1', me])
  refused('personal_sign', [hexed('{"method":"generateToken","params":{}}'), me])
  // the drafts key's signature is the secret the key comes from (write.ts draftKey)
  const drafts = 'Quilcast drafts key for FID 1\n\nSigning this lets Quilcast encrypt your drafts so only you can read them. It sends nothing and costs nothing.'
  refused('personal_sign', [hexed(drafts), me])
  refused('personal_sign', [drafts, me])
  refused('eth_signTypedData_v4', [me, JSON.stringify({ domain: { name: 'Farcaster KeyGateway' } })])
  refused('eth_signTypedData_v4', [me, { domain: { name: 'x', verifyingContract: '0x00000000FC6C5F01FC30151999387BB99A9F489B' } }])
  refused('eth_signTypedData_v4', [me, 'not json'])
  // Hypersnap's native registration hands over a new account
  refused('eth_signTypedData_v4', [me, { domain: { name: 'HypersnapNativeOnboard', version: '1', chainId: 10 } }])
  refused('eth_sendTransaction', [{ to: '0x00000000fc6c5f01fc30151999387bb99a9f489b' }])
  refused('eth_sendTransaction', [{ from: '0x0000000000000000000000000000000000000001', to: '0x1111111111111111111111111111111111111111' }])
  refused('wallet_sendCalls', [{ calls: [{ to: '0x1111111111111111111111111111111111111111' }, { to: '0x00000000fc56947c7e7183f8ca4b62398caadf0b' }] }])
})

test('a sign-in for another site is handed back to ask the person, for Solana too', () => {
  assert.equal(checkWallet('app.example', me, 'personal_sign', [hexed('https://api.example wants you to sign in with your Ethereum account:\n…'), me]), 'api.example')
  assert.equal(checkWallet('app.example', me, 'personal_sign', [hexed('hello'), me]), undefined)
  assert.equal(signInCheck('app.example', 'other.example wants you to sign in with your Solana account:\nAbc'), 'other.example')
  assert.equal(signInCheck('app.example', 'app.example wants you to sign in with your Solana account:\nAbc'), undefined)
  assert.throws(() => signInCheck('app.example', 'farcaster.xyz wants you to sign in with your Solana account:\nAbc'), { code: 4100 })
})

test('Sign In With Farcaster takes nothing from the app it does not check', () => {
  const now = new Date('2026-10-21T00:00:00.000Z')
  const m = siwf({ origin: 'https://app.example', address: me, fid: 42, nonce: 'abcdefgh12', expirationTime: '2026-10-22T00:00:00Z', now })
  assert.equal(m, 'app.example wants you to sign in with your Ethereum account:\n0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed\n\nFarcaster Auth\n\nURI: https://app.example\nVersion: 1\nChain ID: 10\nNonce: abcdefgh12\nIssued At: 2026-10-21T00:00:00.000Z\nExpiration Time: 2026-10-22T00:00:00.000Z\nResources:\n- farcaster://fid/42')
  assert.throws(() => siwf({ origin: 'https://app.example', address: me, fid: 42, nonce: 'abcdefgh\nResources:\n- farcaster://fid/1' }))
  assert.throws(() => siwf({ origin: 'https://app.example', address: me, fid: 42, nonce: 'abcdefgh', notBefore: 'soon\nURI: https://evil' }))
})

test('token calls and typed data that hand tokens over are spelled out', async () => {
  const { encodeFunctionData, erc20Abi, erc721Abi, maxUint256 } = await import('viem')
  const { tokenCall, typedRisk, UNLIMITED } = await import('./guard.ts')
  const spender = '0x' + 'de'.repeat(20)
  const approve = tokenCall(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as `0x${string}`, maxUint256] }))
  assert.deepEqual(approve, { kind: 'approve', args: [spender, maxUint256] })
  assert.ok((approve!.args[1] as bigint) >= UNLIMITED)
  assert.deepEqual(tokenCall(encodeFunctionData({ abi: erc721Abi, functionName: 'setApprovalForAll', args: [spender as `0x${string}`, true] })), { kind: 'approveAll', args: [spender, true] })
  assert.deepEqual(tokenCall(encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [spender as `0x${string}`, 5n] })), { kind: 'transfer', args: [spender, 5n] })
  assert.deepEqual(tokenCall(encodeFunctionData({ abi: erc721Abi, functionName: 'safeTransferFrom', args: [me as `0x${string}`, spender as `0x${string}`, 7n, '0x1234'] })), { kind: 'move', args: [me, spender, 7n] })
  const permit2 = [{ type: 'function', name: 'approve', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }], outputs: [], stateMutability: 'nonpayable' }] as const
  assert.deepEqual(tokenCall(encodeFunctionData({ abi: permit2, functionName: 'approve', args: [me as `0x${string}`, spender as `0x${string}`, 2n ** 160n - 1n, 1900000000] })), { kind: 'approve2', args: [me, spender, 2n ** 160n - 1n, 1900000000n] })
  // anything else, or cut short, is left as bytes
  assert.equal(tokenCall('0xdeadbeef' + '00'.repeat(64)), undefined)
  assert.equal(tokenCall('0x095ea7b3' + '00'.repeat(40)), undefined)
  assert.equal(tokenCall(undefined), undefined)
  assert.deepEqual(typedRisk({ primaryType: 'Permit', domain: { name: 'USD Coin' }, message: { spender } }), { kind: 'permit', spender })
  assert.deepEqual(typedRisk({ primaryType: 'PermitSingle', domain: { name: 'Permit2' }, message: { spender } }), { kind: 'permit', spender })
  assert.deepEqual(typedRisk({ primaryType: 'OrderComponents', domain: { name: 'Seaport' } }), { kind: 'listing' })
  assert.equal(typedRisk({ primaryType: 'Mail', domain: { name: 'Ether Mail' } }), undefined)
})

// #1237: an app may ask for the custody's KeyAdd signature of Hypersnap's gasless key add (that's how other clients
// write), only for the signed-in account, and signed as Quilcast rebuilds it. The key request is the app's own to sign.
test('a Hypersnap key add for the signed-in account gets through, rebuilt to the very same hash', async () => {
  const { keyAddAuth, hashTyped } = await import('./fc.ts')
  const { hashTypedData } = await import('viem')
  const asked: any[] = []
  await keyAddAuth(42, { address: me, typed: async (t) => (asked.push(t), new Uint8Array(65)), message: async () => new Uint8Array(65) }, new Uint8Array(32).fill(7), 3)
  const [skr, add] = asked
  const acct = { fid: 42, custody: checksum(me) }
  // as an app's viem sends it: EIP712Domain in the types (and a shared constant's SignedKeyRequest), numbers as strings
  const sent = { ...add, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }], ...skr.types, ...add.types }, message: JSON.parse(JSON.stringify(add.message, (_, v) => (typeof v === 'number' ? String(v) : v))) }
  const got: any = checkWallet('app.example', me, 'eth_signTypedData_v4', [me, JSON.stringify(sent)], acct)
  assert.equal(got.fid, 42)
  assert.equal(got.key, '0x' + '07'.repeat(32))
  assert.deepEqual(hashTyped(got.typed), hashTyped(add))
  // and what a wallet gets (JSON, with EIP712Domain) hashes the same in viem
  const { EIP712Domain: _, ...types } = JSON.parse(JSON.stringify(got.typed)).types
  assert.equal(hashTypedData({ ...JSON.parse(JSON.stringify(got.typed)), types }), '0x' + Buffer.from(hashTyped(add)).toString('hex'))
  // the key request for the person's own fid is refused, with no custody hint (connecting the custody wouldn't help)
  for (const t of [skr, { ...skr, message: { ...skr.message, requestFid: '0x2a' } }, { ...skr, types: { ...skr.types, ...add.types } }]) {
    assert.throws(() => checkWallet('app.example', me, 'eth_signTypedData_v4', [me, t], acct), (e: any) => e.code === 4100 && e.custody === undefined)
  }
  const k: any = checkWallet('app.example', me, 'eth_signTypedData_v4', [me, add], acct)
  assert.deepEqual([k.scopes, k.ttl], [add.message.scopes, 90 * 86400])

  const no = (t: any, a: any = acct) => assert.throws(() => checkWallet('app.example', me, 'eth_signTypedData_v4', [me, t], a), { code: 4100 })
  const msg = (m: object) => ({ ...add, message: { ...add.message, ...m } })
  no(add, { fid: 43, custody: me })
  no(add, { fid: 42, custody: '0x0000000000000000000000000000000000000001' })
  no(add, {})
  no(msg({ keyType: 2 }))
  no(msg({ key: '0x' + '07'.repeat(31) }))
  no(msg({ scopes: undefined }))
  no(msg({ scopes: [1, -1] }))
  // what Hypersnap would refuse anyway: no scopes, too many, types it doesn't take, no ttl or over 90 days
  no(msg({ scopes: [] }))
  no(msg({ scopes: Array(17).fill(1) }))
  no(msg({ scopes: [1, 16] }))
  no(msg({ scopes: [9] }))
  no(msg({ ttl: 0 }))
  no(msg({ ttl: 90 * 86400 + 1 }))
  // a key nonce far ahead would lock the account's later key adds and removals (Hypersnap takes them only rising)
  const now = Math.floor(Date.now() / 1000)
  no(msg({ nonce: 2 ** 32 - 1 }))
  no(msg({ nonce: now + 3600 }))
  const ahead: any = checkWallet('app.example', me, 'eth_signTypedData_v4', [me, msg({ nonce: now + 60 })], acct)
  assert.deepEqual([ahead.nonce, ahead.typed.message.nonce], [now + 60, now + 60])
  // the deadline is passed through as it is; Hypersnap only needs a non-zero u32 (and doesn't hold the add to it)
  assert.equal(k.typed.message.deadline, add.message.deadline)
  no(msg({ deadline: 0 }))
  no(msg({ nonce: 0 }))
  // a domain name as bytes reads as no Farcaster name, yet some signers hash it as the text: refused, as is any key struct
  const bytes = [...new TextEncoder().encode('Farcaster KeyAdd')]
  no({ ...skr, domain: { ...skr.domain, name: bytes } })
  no({ ...add, domain: { ...add.domain, name: bytes } })
  no({ ...skr, domain: { name: 'Other', version: '1', chainId: 1 } })
  no({ ...add, primaryType: 'Mail', domain: { name: 'Other', version: '1', chainId: 1 } })
  no(msg({ deadline: 2 ** 32 }))
  assert.equal((checkWallet('app.example', me, 'eth_signTypedData_v4', [me, msg({ deadline: 2 ** 32 - 1 })], acct) as any).typed.message.deadline, 2 ** 32 - 1)
  // a key add for the signed-in account from another wallet is flagged, so Quilcast tells the person; another account's isn't
  assert.throws(() => checkWallet('app.example', me, 'eth_signTypedData_v4', [me, add], { fid: 42, custody: '0x0000000000000000000000000000000000000001' }), { code: 4100, custody: true })
  assert.throws(() => checkWallet('app.example', me, 'eth_signTypedData_v4', [me, add], { fid: 43, custody: me }), { code: 4100, custody: false })
  no(msg({ deadline: '115792089237316195423570985008687907853269984665640564039457584007913129639935' }))
  no(msg({ fid: 42.5 }))
  no({ ...add, primaryType: '__proto__' })
  no({ ...add, domain: { ...add.domain, salt: '0x' + '00'.repeat(32) } })
  no({ ...add, primaryType: 'KeyRemove', types: { KeyRemove: add.types.KeyAdd } })
  no({ ...add, types: { KeyAdd: add.types.KeyAdd.slice(1) } })
  no({ ...add, types: { ...add.types, Extra: [] } })
  no({ ...add, domain: { ...add.domain, chainId: 10 } })
  no({ ...add, domain: { ...add.domain, verifyingContract: '0x00000000fc56947c7e7183f8ca4b62398caadf0b' } })
  no({ ...skr, domain: { name: 'Farcaster SignedKeyRequestValidator', version: '1', chainId: 10, verifyingContract: '0x00000000fc700472606ed4fa22623acf62c60553' } })
})

test("typed data a wallet could read otherwise than the guard is refused, and numbers past 2^53 go through exact", async () => {
  const { twoFaced } = await import('./guard.ts')
  const no = (t: any) => refused('eth_signTypedData_v4', [me, t])
  // a parser that keeps the first copy reads a Farcaster key add here, the guard the last
  const types = '"types":{"KeyAdd":[{"name":"fid","type":"uint256"}]},"primaryType":"KeyAdd"'
  no(`{"domain":{"name":"Farcaster KeyAdd","name":"Ok"},${types},"types":{"Mail":[]},"primaryType":"Mail","message":{}}`)
  no('{"domain":{"name":"Farcaster KeyAdd","na\\u006de":"Ok"},"message":{}}')
  no('{"domain":{"name":"Ok"},"message":{"a":{"b":1,"b":2}}}')
  no('{"domain":{"name":"Ok"},"domain":{"name":"Ok"}}')
  // __proto__, as text or as an object's own key, reads as a prototype in some code
  no('{"domain":{"__proto__":{"name":"Farcaster KeyAdd"}}}')
  no(JSON.parse('{"domain":{"__proto__":{"name":"Farcaster KeyAdd"}}}'))
  // no repeat, but Go's JSON (geth's signer) reads keys in any case, and ſ as s: this is a KeyAdd to it
  const add = '"types":{"KeyAdd":[{"name":"fid","type":"uint256"}]}'
  no(`{"domain":{"name":"Mail","Name":"Farcaster KeyAdd"},"types":{"Mail":[]},"Types":{"KeyAdd":[]},"primaryType":"Mail","PrimaryType":"KeyAdd","message":{}}`)
  no(`{"domain":{"name":"Mail"},${add.replace('types', 'Types')},"primaryType":"Mail","message":{}}`)
  no('{"domain":{"name":"Mail","\u017fome":1},"message":{}}')
  no({ domain: { name: 'Mail' }, message: {}, extra: 1 })
  // a name sent as the hex of a Farcaster one, which some signers hash as the text
  no({ domain: { name: hexed('Farcaster KeyAdd') } })
  // the same key in sibling objects (every field of every type has a name and a type), in strings, after escapes
  assert.equal(twoFaced('{"a":[{"name":"x","type":"t"},{"name":"y","type":"t"}],"b":{"a":"{\\"a\\":1,\\"a\\":2}"},"c" : {"a":"\\\\"}}'), false)
  assert.equal(twoFaced('{"a":[{"b":1}],"a" :2}'), true)
  // the app's own string reaches the wallet, so a big number isn't rounded on the way
  const big = '{"domain":{"name":"Mail","chainId":1},"primaryType":"Mail","types":{"Mail":[{"name":"amount","type":"uint256"}]},"message":{"amount":115792089237316195423570985008687907853269984665640564039457584007913129639935}}'
  checkWallet('app.example', me, 'eth_signTypedData_v4', [me, big])
  checkWallet('app.example', me, 'eth_signTypedData_v4', [me, { domain: { name: 'Mail' }, message: { amount: 2n ** 70n } }])
})

// miniapp.tsx's eth() and local() hand a key add to signKeyAdd with the wallet in use
test('a key add is signed as rebuilt, never as sent, after a yes that keeps its nonce', async () => {
  const { keyAddAuth } = await import('./fc.ts')
  const { signKeyAdd } = await import('./guard.ts')
  const { privateKeyToAccount } = await import('viem/accounts')
  const { verifyTypedData } = await import('viem')
  const asked: any[] = []
  await keyAddAuth(42, { address: me, typed: async (t) => (asked.push(t), new Uint8Array(65)), message: async () => new Uint8Array(65) }, new Uint8Array(32).fill(7), 3)
  const add = asked[1]
  // as sent: the same key add plus fields the rebuilt one doesn't have, which must not reach the wallet
  const sent = JSON.stringify({ ...add, types: { ...add.types, SignedKeyRequest: asked[0].types.SignedKeyRequest }, message: { ...add.message, extra: 1 } })
  const k: any = checkWallet('app.example', me, 'eth_signTypedData_v4', [me, sent], { fid: 42, custody: me })
  // the accounts are read after the prompt, which can take a while: one signed in again meanwhile is the one updated
  const run = async (yes: boolean, wallet: any, accounts = [{ fid: 41, nonce: 1 }, { fid: 42, nonce: 2 }]) => {
    const saved: any[] = []
    const asked: any[] = []
    let now: any[] = []
    const r = await signKeyAdd(k, me, { confirm: async (x) => (asked.push(x), (now = accounts), yes), accounts: () => now, save: (a) => void saved.push(a), wallet }).catch((e) => e)
    assert.deepEqual(asked, [k])
    return { r, saved }
  }

  // an outside wallet: the rebuilt JSON, on the key add's own chain
  let calls: any[] = []
  const request = async (chain: number, params: unknown[]) => (calls.push([chain, params]), '0xsig')
  const yes = await run(true, { request })
  assert.equal(yes.r, '0xsig')
  assert.deepEqual(calls, [[1, [me, JSON.stringify(k.typed)]]])
  assert.notEqual(JSON.stringify(k.typed), sent)
  assert.deepEqual(yes.saved, [{ fid: 42, nonce: k.nonce }])
  // a no is 4001, with nothing signed or kept
  calls = []
  const no = await run(false, { request })
  assert.equal(no.r.code, 4001)
  assert.deepEqual([calls, no.saved], [[], []])
  // a nonce already above this one stays
  assert.deepEqual((await run(true, { request }, [{ fid: 42, nonce: k.nonce + 1 }])).saved, [])

  // the Quilcast wallet: viem signs the rebuilt key add, which verifies as the very one Quilcast would sign
  const key = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`)
  let signers = 0
  const signer = async () => (signers++, key)
  const local = await run(true, { signer })
  const { EIP712Domain: _, ...types } = k.typed.types
  assert.ok(await verifyTypedData({ address: key.address, ...add, types: add.types, signature: local.r }))
  assert.ok(await verifyTypedData({ address: key.address, ...k.typed, types, signature: local.r }))
  assert.deepEqual(local.saved, [{ fid: 42, nonce: k.nonce }])
  // a no doesn't even unlock the wallet
  assert.equal((await run(false, { signer })).r.code, 4001)
  assert.equal(signers, 1)
})
