import { ref } from 'vue'

import * as unsea from 'unsea'
import { aliasKey, createAccountRecord, decryptKeys, isPostQuantumRecord, openAccountRecord, upgradeAccountRecord, validAlias } from 'pigeonidp/records'
import { createAccountStore } from 'pigeonidp/accounts'
import { IN_LOFT, loft, checkVoucher, type Voucher } from '../utils/loft'

/**
 * Staying signed in on this device until logging out: the account's keys, encrypted with an AES key the
 * browser keeps and will not hand out (non-extractable), both in IndexedDB. (Before, the keys sat in
 * sessionStorage, gone with the tab, and for 24 hours at most.)
 */
const SESSION_DB = 'pigeonchess-session'
const openSessionDb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  const req = indexedDB.open(SESSION_DB, 1)
  req.onupgradeneeded = () => req.result.createObjectStore('kv')
  req.onsuccess = () => resolve(req.result)
  req.onerror = () => reject(req.error)
})
const idb = async <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> => {
  const db = await openSessionDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = run(db.transaction('kv', mode).objectStore('kv'))
      req.onsuccess = () => resolve(req.result as T)
      req.onerror = () => reject(req.error)
    })
  } finally { db.close() }
}
const deviceKey = async (): Promise<CryptoKey> => {
  const kept = await idb<CryptoKey | undefined>('readonly', (s) => s.get('device-key'))
  if (kept) return kept
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  await idb('readwrite', (s) => s.put(key, 'device-key'))
  return key
}
async function keepSession(session: { alias: string; keys: any }): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await deviceKey(), new TextEncoder().encode(JSON.stringify(session)))
  await idb('readwrite', (s) => s.put({ iv, data }, 'session'))
}
async function keptSession(): Promise<{ alias: string; keys: any } | null> {
  const kept = await idb<{ iv: Uint8Array; data: ArrayBuffer } | undefined>('readonly', (s) => s.get('session'))
  if (!kept) return null
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.iv }, await deviceKey(), kept.data)
  return JSON.parse(new TextDecoder().decode(plain))
}
async function forgetSession(): Promise<void> {
  await idb('readwrite', (s) => s.delete('session'))
}

export function useIdentity() {
  const currentIdentity = ref<any>(null)
  const isAuthenticated = ref(false)
  const username = ref<string>('')
  /** Said to the player when their account couldn't be kept on the storage servers (keepAccount). */
  const accountNote = ref('')
  const publicKeys = ref<any>(null)

  // Session management constants
  const SESSION_KEY = 'chess-session'

  /** In Loft: the account's voucher for Chess's own key (sent with the name, so others can check it). */
  const voucher = ref<Voucher | null>(null)

  /** In Loft: the person is Loft's, signing with Chess's own key for them (utils/loft.ts). No log in here. */
  const initFromLoft = async () => {
    const l = await loft()
    if (!l) return false
    try {
      const me = await l.identity()
      const k = await l.appKey()
      currentIdentity.value = k.keys
      username.value = me.alias
      publicKeys.value = unsea.publicKeysOf(k.keys as any)
      voucher.value = k.voucher
      isAuthenticated.value = true
      return true
    } catch (error) {
      console.warn('PigeonChess: not signed in to Loft:', error)
      return false
    }
  }

  const initializeIdP = async () => {
    if (IN_LOFT) return initFromLoft()
    try {
      console.log('Identity system initialized with UnSEA')
      
      // Signed in on this device before (until logging out).
      let session: { alias: string; keys: any } | null = await keptSession().catch(() => null)
      // A session from before (in this tab only): kept the new way from now on.
      if (!session) {
        try {
          const old = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null')
          if (old?.alias && old?.keys) { session = { alias: old.alias, keys: old.keys }; void keepSession(session).catch(() => {}) }
        } catch {}
      }
      sessionStorage.removeItem(SESSION_KEY)
      if (session?.alias && session.keys) {
        try {
          currentIdentity.value = session.keys
          username.value = session.alias
          publicKeys.value = unsea.publicKeysOf(session.keys)
          isAuthenticated.value = true
          localStorage.setItem('chess-username', session.alias)
          return true
        } catch (sessionError) {
          console.warn('Failed to restore session:', sessionError)
          void forgetSession().catch(() => {})
        }
      }

      // Check if there's a stored username (but don't auto-load encrypted keys)
      const storedUsername = localStorage.getItem('chess-username')
      if (storedUsername) {
        username.value = storedUsername
        console.log('Found stored username:', storedUsername)
        // Note: User will need to login with password to decrypt keys
      }
      
      return true
    } catch (error) {
      console.error('Failed to initialize identity system:', error)
      return false
    }
  }

  const saveSession = (alias: string, keys: any) => {
    void keepSession({ alias, keys }).catch((error) => console.warn('Failed to save session:', error))
  }

  const clearSession = () => {
    sessionStorage.removeItem(SESSION_KEY)
    void forgetSession().catch(() => {})
  }

  // Accounts are signed records (pigeonidp/records): name, public keys, and
  // the private keys encrypted with the password, signed with the account's
  // own key. The mesh's storage servers keep them (pigeonidp/accounts), not
  // relays: a name belongs to the key that claimed it first, and any PeerPigeon
  // app finds any account, whatever relay it is on.
  //
  // Accounts are post-quantum (version 2 records, unsea 3): the key pair has
  // ML-DSA-65 and ML-KEM-768 keys next to its P-256 ones, records and player
  // claims are signed with both, and keys are sealed with Argon2id. An older
  // account is moved over at its next login, keeping its name and P-256 key.
  type DhtGet = (key: string, options?: { waitMs?: number }) => Promise<any>
  type DhtPut = (key: string, value: any) => Promise<any>
  type OpenRoom = (room: string, options: { owner?: string; signingKeys?: { pub: string; priv: string; qpub?: string; qpriv?: string } | null }) => Promise<any>
  const NAMESPACE = 'pigeon-chess'

  /**
   * The same rooms, but only once the storage servers are linked to them. A room opened before the page's
   * link to the servers is up is written only into this browser: PigeonIdP then reads that copy back and
   * calls the account kept (Dec 12: accounts made on Chess, "mike" among them, that no other app could
   * find). Making an account, and keeping one on the servers, go through this; a room still without a
   * server after LINK_MS refuses (noServers), rather than keeping the account here alone.
   */
  const LINK_MS = 30_000
  const noServers = () => {
    const error = new Error('No storage server could be reached, so the account was not kept. Try again in a moment.')
    ;(error as any).code = 'no-servers'
    return error
  }
  const linkedOpens = new WeakMap<OpenRoom, OpenRoom>()
  const linked = (open: OpenRoom): OpenRoom => {
    let wrapped = linkedOpens.get(open)
    if (!wrapped) {
      wrapped = async (room, options) => {
        const storage = await open(room, options)
        if (typeof storage?.serverCount !== 'function') return storage
        const deadline = Date.now() + LINK_MS
        while (storage.serverCount() < 1) {
          if (Date.now() >= deadline) throw noServers()
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        return storage
      }
      linkedOpens.set(open, wrapped)
    }
    return wrapped
  }

  const stores = new WeakMap<OpenRoom, ReturnType<typeof createAccountStore>>()
  const storeFor = (open: OpenRoom) => {
    let store = stores.get(open)
    if (!store) stores.set(open, (store = createAccountStore({ open })))
    return store
  }

  /** Keep a record on the storage servers (with the account's keys, newer versions too). 'taken': the name is another key's. */
  const publishRecord = async (record: any, open?: OpenRoom, keys: any = null) => {
    if (!open) throw new Error('No place to keep the account')
    return storeFor(open).publish(record, keys)
  }

  /** The verified record for a name, from the storage servers. */
  const findRecord = async (alias: string, open?: OpenRoom, waitMs = 0) => {
    if (!open) return null
    return storeFor(open).find(NAMESPACE, alias, { waitMs })
  }

  /**
   * Puts what the storage servers hold of the signed-in account in the list its post-quantum key signs (PigeonIdP
   * spec §11.4). Never in the way: what fails is done the next time. In Loft the keys are Chess's own, not the
   * account's: nothing to do.
   */
  const coverAccount = async (open: OpenRoom) => {
    const keys = currentIdentity.value as any, alias = username.value
    if (IN_LOFT || !isAuthenticated.value || !keys?.qpriv || !alias) return
    try {
      const record = await findRecord(alias, open, 15000)
      if (record?.pub === keys.pub && (currentIdentity.value as any)?.pub === keys.pub) await storeFor(open).cover(record, keys)
    } catch { /* the next time */ }
  }

  const signIn = (alias: string, keys: any) => {
    currentIdentity.value = keys
    username.value = alias
    publicKeys.value = unsea.publicKeysOf(keys)
    isAuthenticated.value = true
    localStorage.setItem('chess-username', alias)
    saveSession(alias, keys)
  }

  const nameTaken = () => {
    const error = new Error('That name is already taken')
    ;(error as any).code = 'name-taken'
    return error
  }

  const createIdentity = async (alias: string, password: string, _dhtPut?: DhtPut, dhtGet?: DhtGet, open?: OpenRoom) => {
    if (!open) throw new Error('No place to keep the account')
    // Only with the storage servers linked: otherwise the account would be kept in this browser alone.
    open = linked(open)
    // Already someone's: refused before making keys. The mesh is asked as
    // well, for accounts made before signed records.
    if (await findRecord(alias, open, 1000)) throw nameTaken()
    if (dhtGet && await dhtGet(`identity:${alias}:${NAMESPACE}`, { waitMs: 0 }).catch(() => null)) throw nameTaken()

    const keys = await unsea.generateRandomPair() // with post-quantum keys
    const record = await createAccountRecord({ alias, namespace: NAMESPACE, keys, password })
    if (await publishRecord(record, open, keys) === 'taken') throw nameTaken()
    await unsea.saveKeys(alias, keys, password)
    signIn(alias, keys)
    return keys
  }

  const loadIdentity = async (alias: string, password: string, dhtGet?: DhtGet, dhtPut?: DhtPut, open?: OpenRoom) => {
    // This device first: keys saved here at registration or an earlier login.
    let keys: any = null
    try { keys = await unsea.loadKeys(alias, password) } catch { keys = null }

    const hadKeys = keys
    let record: any = null
    if (!keys) {
      // Another device's account: the signed record from the storage servers.
      // Right after the page opens the links that hold it may still be forming.
      record = await findRecord(alias, open, 15000)
      if (record) {
        keys = await openAccountRecord(record, password) // throws on a wrong password
      } else if (dhtGet) {
        // An account from before signed records: the old encrypted blob.
        const blob = await dhtGet(`identity-keys:${alias}:${NAMESPACE}`, { waitMs: 3000 }).catch(() => null)
        if (!blob?.encrypted) {
          const error = new Error('Account not found')
          ;(error as any).code = 'not-found'
          throw error
        }
        keys = await decryptKeys(blob, password) // throws on a wrong password
      } else {
        const error = new Error('Account not found')
        ;(error as any).code = 'not-found'
        throw error
      }
    }

    if (keys !== hadKeys) await unsea.saveKeys(alias, keys, password).catch(() => {})
    signIn(record?.alias || alias, keys)
    // Then, without holding up the sign-in, the account is made sure of on the storage servers (keepAccount).
    void keepAccount(alias, password, keys, record, open, dhtPut)
    return keys
  }

  /**
   * Bring the account up to date where accounts are kept: post-quantum keys, a version 2 record, and the
   * account itself if the storage servers don't have it (made before they kept accounts, or whose giving
   * failed). It used to be tried once, right after the page opened, asking the servers for no time at all:
   * with the links still forming, the servers "didn't have" the account, the giving failed too, and only a
   * console line said so. The account then lived on that one device (Dec 12: "mike" signed in on Chess but
   * not in the Console). Now: the servers are given time to answer, it is tried again for a few minutes,
   * and if they never take it the player is told (accountNote).
   */
  const keepAccount = async (alias: string, password: string, keys: any, record: any, open: OpenRoom | undefined, dhtPut?: DhtPut) => {
    if (!open) return
    open = linked(open)
    const same = () => username.value.trim().toLowerCase() === alias.trim().toLowerCase()
    accountNote.value = ''
    for (let attempt = 0; attempt < 10; attempt++) {
      if (!same()) return // signed out, or someone else signed in
      try {
        if (!record) record = await findRecord(alias, open, 15000)
        if (record && record.pub !== keys.pub) {
          accountNote.value = `The name ${alias} on the storage servers belongs to another account, so this one stays on this device only.`
          return
        }
        let next = keys
        if (record && isPostQuantumRecord(record)) {
          // Upgraded already (maybe from another device): use those keys.
          if (keys.qpub !== record.qpub || !keys.qpriv || !keys.kpriv) next = await openAccountRecord(record, password)
        } else if (record) {
          // Signed by the P-256 key and the new post-quantum key together, while P-256 still holds.
          const upgraded = await upgradeAccountRecord(record, password)
          next = upgraded.keys
          if (await publishRecord(upgraded.record, open, next) === 'taken') throw new Error('taken')
          record = upgraded.record
          // The old copies were sealed with PBKDF2 under the same password; replace the one pages from
          // before signed records read, so it is not left out there to guess the password from.
          if (dhtPut) await dhtPut(`identity-keys:${alias}:${NAMESPACE}`, { migrated: true }).catch(() => {})
        } else {
          // An account the storage servers do not have: given to them now, post-quantum.
          if (!unsea.hasPostQuantumKeys(next)) next = unsea.upgradePair(next)
          const made = await createAccountRecord({ alias, namespace: NAMESPACE, keys: next, password })
          if (await publishRecord(made, open, next) === 'taken') { record = null; continue }
          record = made
        }
        if (next !== keys && same()) {
          await unsea.saveKeys(alias, next, password).catch(() => {})
          signIn(record?.alias || alias, next)
        }
        accountNote.value = ''
        return
      } catch (error) {
        console.warn('Could not bring the account up to date:', error)
        record = null
      }
      await new Promise((resolve) => setTimeout(resolve, 15_000))
    }
    if (same()) accountNote.value = `Your account is only on this device for now: no storage server took it, so you can't sign in as ${alias} elsewhere (the Console, another device). Log in again later to try once more.`
  }

  // Who the opponent is: a page that is logged in tells its opponent its
  // name with a signature over this game and its peer id, made with the
  // account key. The other side shows the name only when the signature checks
  // out and the account record for that name has the same key, so nobody can
  // show up under someone else's name.
  const claimText = (gameId: string, peerId: string, alias: string) =>
    JSON.stringify(['pigeonchess-player', gameId, peerId, aliasKey(alias)])

  const signPlayerClaim = async (gameId: string, peerId: string) => {
    const keys = currentIdentity.value
    if (!isAuthenticated.value || !keys?.priv || !username.value) return null
    return {
      name: username.value,
      pub: keys.pub,
      // In Loft: Chess's own key for this person, and their account's word for it.
      ...(voucher.value ? { voucher: voucher.value } : {}),
      ...(unsea.hasPostQuantumKeys(keys) ? { qpub: keys.qpub } : {}),
      // A hybrid (ECDSA + ML-DSA) signature when the account is post-quantum.
      sig: await unsea.signMessage(claimText(gameId, peerId, username.value), keys),
    }
  }

  const verifyPlayerClaim = async (claim: any, gameId: string, peerId: string, _dhtGet?: DhtGet, open?: OpenRoom) => {
    if (!claim || typeof claim.name !== 'string' || typeof claim.pub !== 'string' || typeof claim.sig !== 'string') return null
    if (!validAlias(claim.name)) return null
    if (claim.qpub !== undefined && typeof claim.qpub !== 'string') return null
    try {
      const record = await findRecord(claim.name, open, 5000)
      if (!record) return null
      let keys: any
      if (claim.voucher) {
        // Playing in Loft: signed with Chess's own key for them, which their account vouches for.
        if (!await checkVoucher(claim.voucher, claim.pub, { alias: record.alias, pub: record.pub, ...(isPostQuantumRecord(record) ? { qpub: record.qpub } : {}) })) return null
        keys = claim.voucher.key.qpub ? { pub: claim.pub, qpub: claim.voucher.key.qpub } : claim.pub
        if (claim.qpub !== undefined && claim.qpub !== claim.voucher.key.qpub) return null
      } else {
        if (record.pub !== claim.pub) return null
        // A post-quantum account's claim must be signed with its post-quantum
        // key too (verifyMessage refuses a plain signature once qpub is given).
        keys = isPostQuantumRecord(record) ? { pub: record.pub, qpub: record.qpub } : record.pub
      }
      if (!await unsea.verifyMessage(claimText(gameId, peerId, claim.name), claim.sig, keys)) return null
      return record.alias
    } catch {
      return null
    }
  }

  const logout = async () => {
    if (IN_LOFT) return // Loft signs in and out.
    username.value = ''
    accountNote.value = ''
    currentIdentity.value = null
    publicKeys.value = null
    isAuthenticated.value = false
    localStorage.removeItem('chess-username')
    clearSession()
  }

  const lookupPlayer = async (publicKey: string, dhtGet?: (key: string) => Promise<any>) => {
    if (!dhtGet) return null
    
    try {
      // Try to find the player's identity in DHT
      const identity = await dhtGet(`identity:${publicKey}:pigeon-chess`)
      return identity
    } catch (error) {
      console.error('Failed to lookup player:', error)
      return null
    }
  }

  return {
    currentIdentity,
    isAuthenticated,
    username,
    voucher,
    publicKeys,
    initializeIdP,
    createIdentity,
    loadIdentity,
    accountNote,
    coverAccount,
    logout,
    lookupPlayer,
    signPlayerClaim,
    /** An account's public key, by its name (null when the servers don't know it). */
    accountKey: async (alias: string, open?: OpenRoom) => (await findRecord(alias, open, 8000).catch(() => null))?.pub ?? null,
    verifyPlayerClaim
  }
}
