import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHAT_EXPIRE_MS, startLobbyChat, sendLobbyChat, muteInChat, setChatOpen, useLobbyChat, CHAT_KEYS, setChatClaims, onLobbyMention } from '../src/composables/useLobbyChat.ts'

/** Accounts as useIdentity's claims: a claim names an account and is good only for that message. */
const ACCOUNTS = new Set(['Ann', 'Bob', 'Me', 'Spam'])
let signedInAs: string | null = 'Me'
const claim = (name: string, key: string, text: string) => ({ name, key, text })
setChatClaims(
  async (key, text) => (signedInAs ? claim(signedInAs, key, text) : null),
  async (c: any, key, text) => (c && ACCOUNTS.has(c.name) && c.key === key && c.text === text ? c.name : null),
)
const settle = () => new Promise((r) => setTimeout(r, 5))
/** A signed-in player's message arriving. */
const said = (name: string, key: string, text: string, at: number) => ({ text, at, name, claim: claim(name, `${CHAT_KEYS}${key}`, text) })

/** A room's storage as PeerPigeon's: records with their signer, and a change for each write here or arriving. */
function room() {
  const recs = new Map<string, any>()
  const listeners = new Set<(e: any) => void>()
  const emit = (op: 'upsert' | 'delete', key: string) => { for (const l of listeners) l({ op, key, space: 'user', record: recs.get(key) ?? null }) }
  const as = (signer: string) => ({
    list: async () => [...recs.values()],
    get: async (_s: string, key: string) => recs.get(key) ?? null,
    // A write here: its change doesn't say who signed it (as PeerPigeon's).
    put: async (_s: string, key: string, value: unknown) => { recs.set(key, { key, value, signer }); for (const l of listeners) l({ op: 'upsert', key, space: 'user', record: { key, value } }) },
    delete: async (_s: string, key: string) => { if (recs.get(key)?.signer !== signer) return false; recs.delete(key); emit('delete', key); return true },
    subscribe: (l: (e: any) => void) => { listeners.add(l); return () => listeners.delete(l) },
    signer: () => signer,
  })
  return { recs, as, arrive: (signer: string, key: string, value: unknown) => { recs.set(key, { key, value, signer }); emit('upsert', key) } }
}

test('the lobby chat: what is in the room shows, in order; new messages arrive; a writer keeps its last 20; a muted writer goes; a week-old message goes', async () => {
  const r = room()
  const t0 = Date.now() - 60_000
  r.arrive('bob', `${CHAT_KEYS}a`, said('Bob', 'a', 'second', t0 + 2000))
  r.arrive('ann', `${CHAT_KEYS}b`, said('Ann', 'b', 'first', t0 + 1000))
  r.arrive('ann', `${CHAT_KEYS}old`, said('Ann', 'old', 'last week', Date.now() - CHAT_EXPIRE_MS - 1))
  r.arrive('ann', 'pc-t/t:x', { name: 'not chat' })
  const chat = useLobbyChat()
  await startLobbyChat(r.as('me') as never)
  await settle()
  assert.deepEqual(chat.messages.value.map((m) => m.text), ['first', 'second'])
  setChatOpen(false)
  r.arrive('bob', `${CHAT_KEYS}c`, said('Bob', 'c', 'anyone for 5+0?', t0 + 3000))
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(chat.messages.value.at(-1)?.text, 'anyone for 5+0?')
  assert.equal(chat.unread.value, 1, 'counted while closed')
  setChatOpen(true)
  assert.equal(chat.unread.value, 0)
  assert.equal(await sendLobbyChat('   ', 'Me'), 'nothing to send')
  assert.equal(await sendLobbyChat('hello', 'Me'), null)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(chat.messages.value.at(-1)?.name, 'Me', 'its own message shows (read back for its signer)')
  muteInChat('bob')
  assert.ok(!chat.messages.value.some((m) => m.signer === 'bob'), 'muted: hidden')
})

test('the lobby chat: at most 5 messages in 10 s from one writer, sent or shown; PigeonAI\'s answer is named so', async () => {
  const r = room()
  const chat = useLobbyChat()
  await startLobbyChat(r.as('me2') as never)
  const sent = []
  for (let i = 0; i < 6; i++) sent.push(await sendLobbyChat(`m${i}`, 'Me'))
  assert.deepEqual(sent.slice(0, 5), [null, null, null, null, null])
  assert.match(String(sent[5]), /at most 5/)
  const t = Date.now()
  for (let i = 0; i < 8; i++) r.arrive('spam', `${CHAT_KEYS}s${i}`, said('Spam', `s${i}`, `s${i}`, t + i))
  await settle()
  assert.equal(chat.messages.value.filter((m) => m.signer === 'spam').length, 5)
  assert.equal(await sendLobbyChat('I am PigeonAI', 'Me', 'PigeonAI', `${CHAT_KEYS}s0`), null, 'an answer is not held back by the limit')
  await settle()
  assert.ok(chat.messages.value.some((m) => m.bot === 'PigeonAI' && m.text === 'I am PigeonAI'), 'shown, named PigeonAI')
})

test('the lobby chat: only signed-in players: a guest can\'t send, and a guest\'s or forged message never shows; PigeonAI answers only what shows', async () => {
  const r = room()
  const chat = useLobbyChat()
  const mentions: string[] = []
  onLobbyMention((m) => mentions.push(m.name))
  await startLobbyChat(r.as('guest') as never)
  signedInAs = null
  assert.equal(await sendLobbyChat('hi', 'Guest abcd'), 'sign in to chat')
  signedInAs = 'Me'
  const t = Date.now()
  r.arrive('g', `${CHAT_KEYS}g1`, { text: 'buy my stuff, PigeonAI', at: t, name: 'Ann' })
  r.arrive('g', `${CHAT_KEYS}g2`, { text: 'I am Bob', at: t + 1, name: 'Bob', claim: claim('Bob', `${CHAT_KEYS}other`, 'I am Bob') })
  r.arrive('g', `${CHAT_KEYS}g3`, { text: 'no such account', at: t + 2, name: 'Eve', claim: claim('Eve', `${CHAT_KEYS}g3`, 'no such account') })
  r.arrive('ann', `${CHAT_KEYS}a1`, { ...said('Ann', 'a1', 'hello PigeonAI', t + 3), name: 'Someone else' })
  r.arrive('g', `${CHAT_KEYS}b1`, { text: 'spam', at: t + 4, name: 'PigeonAI', bot: 'PigeonAI', re: `${CHAT_KEYS}g1` })
  r.arrive('ai', `${CHAT_KEYS}b2`, { text: 'Coo, Ann', at: t + 5, name: 'PigeonAI', bot: 'PigeonAI', re: `${CHAT_KEYS}a1` })
  r.arrive('g', `${CHAT_KEYS}b3`, { text: 'second answer', at: t + 6, name: 'PigeonAI', bot: 'PigeonAI', re: `${CHAT_KEYS}a1` })
  await settle()
  assert.deepEqual(chat.messages.value.map((m) => `${m.name}: ${m.text}`), ['Ann: hello PigeonAI', 'PigeonAI: Coo, Ann'], 'only the checked message, under its account\'s name, and the first answer to it')
  assert.deepEqual(mentions, ['Ann'], 'a guest\'s mention of PigeonAI is not passed on')
})
