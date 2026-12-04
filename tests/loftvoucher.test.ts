import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as unsea from 'unsea'
import { checkVoucher, CHESS_LOFT_APP } from '../src/utils/loft'

// A voucher as Loft makes it (Loft's src/lib/appkey.ts): the account signs Chess's own key for the person.
const vouch = async (account: any, alias: string, app: string) => {
  const key = await unsea.generateRandomPair()
  const k = { pub: key.pub, qpub: key.qpub }
  const sig = await unsea.signMessage(`loft-app-key-v1|${app}|${alias}|${k.pub}|${k.qpub ?? ''}`, account)
  return { key, voucher: { v: 1 as const, app, alias, account: { pub: account.pub, qpub: account.qpub }, key: k, sig } }
}

test('a Loft voucher names the player only for Chess, that key and that account', async () => {
  const alice = await unsea.generateRandomPair()
  const record = { alias: 'alice', pub: alice.pub, qpub: alice.qpub }
  const { key, voucher } = await vouch(alice, 'alice', CHESS_LOFT_APP)
  assert.equal(await checkVoucher(voucher, key.pub, record), true)
  assert.equal(await checkVoucher(voucher, key.pub, { ...record, alias: 'Alice' }), true)
  // Another app's voucher, another key, another account, another name: no.
  assert.equal(await checkVoucher((await vouch(alice, 'alice', 'b'.repeat(32))).voucher, key.pub, record), false)
  assert.equal(await checkVoucher(voucher, (await unsea.generateRandomPair()).pub, record), false)
  const bob = await unsea.generateRandomPair()
  assert.equal(await checkVoucher(voucher, key.pub, { alias: 'alice', pub: bob.pub, qpub: bob.qpub }), false)
  assert.equal(await checkVoucher({ ...voucher, alias: 'bob' }, key.pub, { ...record, alias: 'bob' }), false)
  assert.equal(await checkVoucher(voucher, key.pub, null), false)
})
