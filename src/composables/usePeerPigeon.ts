import { signingOf } from '../utils/signing'
import { KEYS as TOURNAMENT_KEYS } from '../utils/tournament'
import { CHAT_KEYS } from './useLobbyChat'
import { ref, shallowRef, triggerRef, onUnmounted } from 'vue'
import { PeerPigeonNode } from 'peerpigeon'
import { noteWork, startStallRecorder, timed } from './stallRecorder'

/**
 * PigeonChess on PeerPigeon (PeerPigeonNode) with freertc signaling.
 *
 * The rest of the app was written against the PeerPigeon 1.x mesh, so this
 * composable hands out a small `mesh` object with the same shape: `peerId`,
 * `addEventListener` / `on`, `sendDirectMessage`, `sendMessage`. It exists
 * from the start, so listeners can be attached before the node is running.
 */

// Keep the last few peer connections reachable from the console
// (__pigeonchess.pcs), so a link that never opens can be looked at.
const recentPcs: RTCPeerConnection[] = []
const signalLog: string[] = []
if (typeof window !== 'undefined' && window.RTCPeerConnection && !(window as any).__pcWrapped) {
  const Native = window.RTCPeerConnection
  const Wrapped = function (this: any, config?: RTCConfiguration) {
    const pc = new Native(config)
    recentPcs.push(pc)
    if (recentPcs.length > 20) recentPcs.shift()
    return pc
  } as any
  Wrapped.prototype = Native.prototype
  Object.setPrototypeOf(Wrapped, Native)
  ;(window as any).RTCPeerConnection = Wrapped
  ;(window as any).__pcWrapped = true
}

export const DEFAULT_SIGNALING_URLS = ['wss://peer.ooo/ws', 'wss://ef0d4c0a988ec0d2.decentralize.ooo:8443/ws']
const RETIRED_SIGNALING_HOSTS = ['pigeonhub.fly.dev', 'pigeonhobbs.to']

/** Saved settings from before freertc pointed at PigeonHub; move them over. */
export function migrateSignalingUrls(urls: string[] | undefined): string[] {
  const kept = (urls || []).filter((url) => !RETIRED_SIGNALING_HOSTS.some((host) => url.includes(host)))
  // The default relays are always there, after the saved ones: a list saved when the default was peer.ooo
  // alone never got the local relay, and with peer.ooo out of requests Chess found 0 peers (Dan, Dec 24).
  return [...kept, ...DEFAULT_SIGNALING_URLS.filter((url) => !kept.includes(url))]
}

export interface PeerPigeonOptions {
  networkName?: string
  maxPeers?: number
  minPeers?: number
  enableCrypto?: boolean
}

type Listener = (event: any) => void

/** How long to wait for a peer's key before sending a direct message in the clear. */
const KEY_WAIT_MS = 4000

class CompatMesh {
  node: any = null
  private listeners = new Map<string, Set<Listener>>()

  get peerId(): string | null {
    return this.node?.getClientId?.() ?? null
  }

  addEventListener(event: string, listener: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event)!.add(listener)
  }

  removeEventListener(event: string, listener: Listener) {
    this.listeners.get(event)?.delete(listener)
  }

  on(event: string, listener: Listener) {
    this.addEventListener(event, listener)
  }

  emit(event: string, payload: any = {}) {
    this.listeners.get(event)?.forEach((listener) => {
      try {
        listener(payload)
      } catch (err) {
        console.error(`PigeonChess ${event} listener failed:`, err)
      }
    })
  }

  getConnectedPeerIds(): string[] {
    return (this.node?.getConnectedPeers?.() || []).map(String)
  }

  async sendDirectMessage(peerId: string, message: any) {
    return sendDirect(this.node, peerId, message)
  }

  async sendMessage(message: any) {
    if (!this.node) throw new Error('Mesh not started')
    return this.node.broadcast(message)
  }
}

const text = (message: any) => (typeof message === 'string' ? message : JSON.stringify(message))

/**
 * Messages to one peer leave in the order they were sent. Encryption is async,
 * so without this a timer sync could overtake the move sent just before it.
 */
const sendQueues = new Map<string, Promise<unknown>>()

function sendDirect(node: any, peerId: string, message: any): Promise<unknown> {
  const previous = sendQueues.get(peerId) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(() => sendDirectNow(node, peerId, message))
  sendQueues.set(peerId, next)
  next.finally(() => { if (sendQueues.get(peerId) === next) sendQueues.delete(peerId) }).catch(() => {})
  return next
}

async function sendDirectNow(node: any, peerId: string, message: any) {
  if (!node) throw new Error('Mesh not started')
  const body = text(message)
  if (node.crypto) {
    try {
      if (!node.getPublicKey(peerId)) await node.waitForPeerKey(peerId, KEY_WAIT_MS)
      return await node.sendEncryptedDirect(peerId, body, KEY_WAIT_MS)
    } catch (err) {
      console.warn(`No key from ${peerId.slice(0, 8)} yet; sending unencrypted`, err)
    }
  }
  const id = node.sendDirect(peerId, body)
  if (!id) throw new Error(`No route to ${peerId}`)
  return id
}

export function usePeerPigeon(options: PeerPigeonOptions = {}) {
  const compat = new CompatMesh()
  const mesh = shallowRef<CompatMesh | null>(null)
  const isConnected = ref(false)
  const isInitialized = ref(false)
  const connectedPeerIds = ref<string[]>([])
  // Everyone in the room right now, as the PeerPigeon demo counts them: the
  // mesh's membership (leased records that expire, and peers that said
  // goodbye removed at once) plus our own links, without us.
  const onlinePeerIds = ref<string[]>([])
  const error = ref<string | null>(null)
  const status = ref<any>(null)
  /** The relays cut on purpose (a demo of a room whose relays are gone): PeerPigeon's pauseRelay. */
  const relayPaused = ref(false)
  /** Cut this page off its relays, or bring them back; open links to other players stay. False when it can't. */
  const pauseRelay = (on: boolean): boolean => {
    if (!node || typeof node.pauseRelay !== 'function') return false
    if (on) node.pauseRelay(); else node.resumeRelay()
    relayPaused.value = on
    return true
  }

  const messageHandlers = new Set<Listener>()
  const peerConnectHandlers = new Set<(peerId: string) => void>()
  let node: any = null
  let starting: Promise<void> | null = null

  // Listeners attached before the node runs (App.vue does this) must still fire.
  mesh.value = compat

  const refreshOnline = () => {
    if (!node) {
      onlinePeerIds.value = []
      return
    }
    const self = String(node.getClientId?.() ?? '')
    const members: string[] = node.mesh?.getGlobalPeers?.() ?? node.getGlobalPeers?.() ?? []
    // Not players: peers a relay lists with the role 'bot' (the PigeonAI server in the lobby chat).
    const ids = [...new Set([...members, ...compat.getConnectedPeerIds()])].filter((id) => id && id !== self && node.getPeerRole?.(id) !== 'bot').sort()
    if (ids.join() !== onlinePeerIds.value.join()) onlinePeerIds.value = ids
  }
  const onlineTimer = setInterval(refreshOnline, 2000)
  onUnmounted(() => clearInterval(onlineTimer))

  // A tab closing or navigating away tells its neighbours, as the PeerPigeon
  // demo does, so other players' counts drop it now instead of when its
  // membership lease runs out.
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.persisted) return
    try { node?.mesh?.announceLeave?.() } catch { /* best effort */ }
  }
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide)
  onUnmounted(() => { if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide) })

  const refreshStatus = () => {
    if (!node) return
    // peerId is a getter on the node; let computed values that read it update.
    triggerRef(mesh)
    connectedPeerIds.value = compat.getConnectedPeerIds()
    refreshOnline()
    isConnected.value = connectedPeerIds.value.length > 0 || isConnected.value
    status.value = {
      connected: isConnected.value,
      peerId: compat.peerId,
      connectedCount: connectedPeerIds.value.length,
      relays: node.getActiveSignalingPeers?.() ?? [],
    }
  }

  const bind = (instance: any) => {
    instance.on('ready', () => {
      isConnected.value = true
      refreshStatus()
      compat.emit('connected')
    })
    instance.on('peerConnected', (peerId: string) => {
      noteWork(`link up ${String(peerId).slice(0, 8)}`)
      isConnected.value = true
      refreshStatus()
      compat.emit('peerConnected', { peerId })
      peerConnectHandlers.forEach((handler) => handler(peerId))
    })
    instance.on('peerDisconnected', (peerId: string) => {
      noteWork(`link down ${String(peerId).slice(0, 8)}`)
      refreshStatus()
      compat.emit('peerDisconnected', { peerId })
    })
    instance.on('keyDiscovered', (key: any) => {
      compat.emit('cryptoReady', { peerId: key?.peerId })
    })
    instance.on('message', (message: any) => {
      if (message.local) return
      // A broadcast's sender is its origin; fromPeerId may be the neighbour that forwarded it.
      const from = message.kind === 'broadcast'
        ? (message.message?.sender ?? message.fromPeerId)
        : message.fromPeerId
      if (!from) return
      const event = {
        from,
        content: message.data,
        encrypted: message.encrypted,
        broadcast: message.kind === 'broadcast',
        messageId: message.messageId,
        hops: message.hops,
      }
      const type = typeof message.data === 'string' ? (/"type":"([^"]{1,40})"/.exec(message.data)?.[1] ?? 'text') : 'object'
      timed(`message ${type}${message.kind === 'broadcast' ? ' (broadcast)' : ''}`, () => {
        compat.emit('messageReceived', event)
        messageHandlers.forEach((handler) => handler(event))
      })
    })
    instance.on('error', (err: Error) => {
      console.warn('PeerPigeon:', err?.message ?? err)
    })
  }

  /** Builds the node; it starts when connect() is given the relays. */
  const init = async () => {
    isInitialized.value = true
  }

  /**
   * Starts the node on the given relays. The first is the bootstrap; freertc
   * then chooses the room's relays itself (healthy local relays first).
   * Accepts one URL or a list; later calls while running are ignored.
   */
  const connect = async (signalingUrls: string | string[] = DEFAULT_SIGNALING_URLS) => {
    if (node) return starting ?? undefined
    const urls = migrateSignalingUrls(Array.isArray(signalingUrls) ? signalingUrls : [signalingUrls])
    error.value = null
    node = new PeerPigeonNode({
      networkId: 'pigeonchess',
      sessionId: options.networkName || 'global',
      signalingServer: urls[0],
      signalingServers: urls.slice(1),
      automaticSignalingServer: true,
      minPeers: options.minPeers ?? 2,
      maxPeers: options.maxPeers ?? 10,
      crypto: options.enableCrypto === false ? false : {},
      // Every tournament record (utils/tournament.ts) and the lobby's chat (useLobbyChat.ts): kept by
      // every peer in that room, not only the servers.
      storage: { replicate: [TOURNAMENT_KEYS, CHAT_KEYS] },
    })
    compat.node = node
    // For looking at a running page from the console; read-only by intent.
    ;(globalThis as any).__pigeonchess = { node, compat, pcs: recentPcs, log: signalLog }
    // The last few hundred relay and link events, for looking at from the console.
    node.mesh?.on?.('signaling:log', (data: { message?: string }) => {
      signalLog.push(`${new Date().toLocaleTimeString([], { hour12: false })} ${data?.message ?? ''}`)
      if (signalLog.length > 400) signalLog.splice(0, signalLog.length - 400)
    })
    bind(node)
    const started = node
    startStallRecorder({
      peerId: () => started.getClientId?.() ?? null,
      signalLog,
      linkLog: () => started.mesh?.getLinkLog?.() ?? [],
      links: () => started.getConnectedPeers?.().length ?? 0,
      relay: () => String(started.mesh?.signalingClient?.currentSignalUrl ?? ''),
      publish: async (key, value) => started.storage?.put('public', key, value),
    })
    starting = node.start().then(() => {
      // This browser's own key (before any account): games played here signed out are kept under it.
      noteBrowserSigner(started.storage?.signer?.())
      // Signed in before the mesh was up: sign as the account from the start.
      if (accountKeys) started.storage?.signAs?.(accountKeys)
      // Started means the relays have us; other players may not be there yet.
      isInitialized.value = true
      isConnected.value = true
      refreshStatus()
    }).catch((err: unknown) => {
      error.value = err instanceof Error ? err.message : String(err)
      node = null
      compat.node = null
      throw err
    }).finally(() => {
      starting = null
    })
    return starting
  }

  const disconnect = () => {
    const current = node
    node = null
    compat.node = null
    connectedPeerIds.value = []
    isConnected.value = false
    status.value = null
    if (current) {
      // destroy() tells neighbours we are leaving, then closes the links;
      // it returns a number, not a promise.
      try { current.destroy() } catch {}
      compat.emit('disconnected')
    }
  }

  const sendMessage = async (peerId: string, message: any) => sendDirect(node, peerId, message)

  const broadcast = async (message: any, encrypted: boolean = false) => {
    if (!node) throw new Error('Mesh not started')
    if (encrypted && node.crypto) return node.broadcastEncrypted(text(message))
    return node.broadcast(text(message))
  }

  const onMessage = (handler: Listener) => {
    messageHandlers.add(handler)
    return () => { messageHandlers.delete(handler) }
  }

  const onPeerConnect = (handler: (peerId: string) => void) => {
    peerConnectHandlers.add(handler)
    return () => { peerConnectHandlers.delete(handler) }
  }

  onUnmounted(() => disconnect())

  // The old DHT is gone; PeerPigeon storage (public space) is synced across the
  // mesh and kept in IndexedDB. Reads ask the mesh before giving up.
  const dhtPut = async (key: string, value: any, _options: any = {}) => {
    if (!node?.storage) throw new Error('Storage not ready')
    // Plain data only: Vue proxies cannot be stored in IndexedDB.
    await node.storage.put('public', key, JSON.parse(JSON.stringify(value)))
    return true
  }

  // waitMs: keep asking for that long when nobody has answered yet. Right
  // after the page opens (or a reload) the links to the peers that hold the
  // record are still forming, and one 3 s ask came back empty.
  const dhtGet = async (key: string, options: { waitMs?: number } = {}) => {
    if (!node?.storage) throw new Error('Storage not ready')
    const deadline = Date.now() + Math.max(0, Number(options.waitMs) || 0)
    for (;;) {
      const record = await node.storage.retrieve('public', key, { timeoutMs: 3000 })
      if (record) return record.value
      if (Date.now() >= deadline) return null
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }

  // What a player writes is signed by their account once they sign in, so it is theirs on any device
  // they sign in from; before that (and after signing out), by this browser's own key.
  let accountKeys: { pub: string; priv: string; qpub?: string; qpriv?: string } | null = null
  /** This browser's own storage key (what it signs with signed out): remembered, so its games are found while signed in. */
  let browserSigner: string | null = (() => { try { return localStorage.getItem('pigeonchess:browser-signer') } catch { return null } })()
  const noteBrowserSigner = (signer: string | null | undefined) => {
    if (!signer || signer === browserSigner || accountKeys?.pub === signer) return
    browserSigner = signer
    try { localStorage.setItem('pigeonchess:browser-signer', signer) } catch { /* known again next start */ }
  }
  const signStorageAs = (keys: any) => {
    if (!accountKeys) noteBrowserSigner(node?.storage?.signer?.())
    accountKeys = keys?.pub && keys?.priv ? signingOf(keys) : null
    node?.storage?.signAs?.(accountKeys)
  }

  const readyStorage = async () => {
    if (starting) await starting.catch(() => {})
    return node?.storage ?? null
  }

  // Finished games: each one a frozen record (written once, never changed, not even by its player),
  // signed by the player, in a room of the player's own on the storage servers, named after their key:
  // reading a player's history reads only their games, however many games everyone else has played.
  let gamesRoom: { node: any; signer: string; storage: Promise<any> } | null = null
  const playerGames = async () => {
    const storage = await readyStorage()
    const signer = storage?.signer?.()
    if (!node || !storage || !signer) return null
    if (gamesRoom?.node !== node || gamesRoom.signer !== signer) {
      const before = gamesRoom
      gamesRoom = {
        node,
        signer,
        // Owned by the player: the storage servers take nothing in it but what the player signs.
        storage: node.openStorage(`pigeonchess:games:${signer}`, { owner: signer, ...(accountKeys ? { signingKeys: accountKeys } : {}) }),
      }
      if (before?.node === node) before.storage.then((s: any) => s.close()).catch(() => {})
    }
    const room = await gamesRoom.storage
    return { room, signer }
  }

  const saveGame = async (entry: any) => {
    const games = await playerGames()
    if (!games || !entry?.gameId) return false
    try {
      await games.room.put('frozen', `chess-game:${entry.gameId}`, JSON.parse(JSON.stringify(entry)))
      return true
    } catch {
      return false // kept already: frozen records are never written twice
    }
  }

  /**
   * The signed-in player's games (or this browser's, when nobody is signed in), wherever they were played.
   * `also`: other keys of the same person to read games from (in Loft: the account's own, from the site).
   */
  const loadGames = async (also: string[] = []): Promise<any[]> => {
    const games = await playerGames()
    if (!games) return []
    const records = await games.room.list('frozen')
    // Only records this player signed (the servers already take nothing else in this room).
    const mine = records.filter((r: any) => r.key.startsWith('chess-game:') && r.signer === games.signer && r.value).map((r: any) => r.value)
    // Signed in: the games this browser kept signed out too (before signing in), from its own room.
    for (const other of new Set([browserSigner, ...also])) {
      if (!other || other === games.signer || !node) continue
      const room = await node.openStorage(`pigeonchess:games:${other}`, { owner: other }).catch(() => null)
      if (room) {
        try {
          const here = await room.list('frozen')
          mine.push(...here.filter((r: any) => r.key.startsWith('chess-game:') && r.signer === other && r.value).map((r: any) => r.value))
        } catch { /* the account's games, at least */ } finally { room.close?.() }
      }
    }
    // Once each (a game kept under two of the person's keys).
    const seen = new Set<string>()
    return mine.filter((g: any) => !seen.has(g.gameId) && !!seen.add(g.gameId))
  }

  // The tournaments: kept in this mesh's own storage, which every peer in the room syncs with its
  // neighbours (records under the tournament prefix are replicated in full: see connect), and the
  // storage servers keep too. Each record is signed by whoever wrote it (the account once signed in);
  // a record in user space is changed only by its writer.
  const tournamentRoom = async (): Promise<{ room: any; signer: string } | null> => {
    const storage = await readyStorage()
    const signer = storage?.signer?.()
    return storage && signer ? { room: storage, signer } : null
  }

  /** The key this page signs (and keeps) its games with now: the account's once signed in, else this browser's. */
  const storageSigner = async (): Promise<string | null> => (await readyStorage())?.signer?.() ?? null

  /**
   * A game another player (or this one) kept: read from that player's own room on the storage servers,
   * and only if it is a frozen record that player signed. null when it can't be found there.
   */
  const loadSharedGame = async (signer: string, gameId: string): Promise<any | null> => {
    const storage = await readyStorage()
    if (!node || !storage) return null
    const room = await node.openStorage(`pigeonchess:games:${signer}`, { owner: signer, ...(accountKeys ? { signingKeys: accountKeys } : {}) })
    try {
      const rec = await room.get('frozen', `chess-game:${gameId}`)
      return rec?.value && rec.signer === signer && rec.value.gameId === gameId ? rec.value : null
    } catch {
      return null
    } finally {
      // Opened only for this read (the page's own games room is a storage of its own).
      room.close?.()
    }
  }

  /**
   * Short links: a frozen record (written once, never changed or deleted) in a room every player can read,
   * naming a kept game by its player's key and its id. The game itself is still read from that player's
   * own room, signed by them, so a link record can only ever point at a game that player kept.
   */
  const LINKS_ROOM = 'pigeonchess:links'
  const withLinks = async <T>(use: (room: any) => Promise<T>): Promise<T | null> => {
    const storage = await readyStorage()
    if (!node || !storage) return null
    const room = await node.openStorage(LINKS_ROOM, accountKeys ? { signingKeys: accountKeys } : {})
    try { return await use(room) } catch { return null } finally { room.close?.() }
  }
  const SHORT_ABC = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const shortId = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => SHORT_ABC[b % SHORT_ABC.length]).join('')
  /**
   * A short id for one of this player's kept games; null when no storage server took it. The record carries
   * the game packed too (`m`), so the link opens the game even where the player's kept copy never reached
   * the servers. Only an id a server took is given out (requireServers): an id kept in this page alone was a
   * link that opened nothing anywhere else (Dec 18, made while the page had lost its storage server).
   */
  const saveShortLink = async (signer: string, gameId: string, packed?: string): Promise<string | null> =>
    withLinks(async (room) => {
      for (let i = 0; i < 3; i++) {
        const id = shortId()
        try {
          await room.put('frozen', `l/${id}`, { by: signer, game: gameId, ...(packed ? { m: packed } : {}) }, { requireServers: true })
          return id
        } catch (e) {
          if ((e as { code?: string })?.code === 'no-servers') return null
          /* taken: another id */
        }
      }
      return null
    })
  /** What a short id names: the player's key, the game's id, and the game packed (links made since Dec 18). */
  const readShortLink = async (id: string): Promise<{ by: string; game: string; packed: string | null } | null> =>
    withLinks(async (room) => {
      const rec = await room.get('frozen', `l/${id}`)
      const v = rec?.value
      return v && typeof v.by === 'string' && typeof v.game === 'string' ? { by: v.by, game: v.game, packed: typeof v.m === 'string' ? v.m : null } : null
    })
  /** Whether a storage server is linked now (a short link can't be read without one). */
  const storageServerLinked = (): boolean => {
    // The storage link has a node of its own (storageServers.node), as storageLinkState reads it; 'storage'
    // is PeerPigeon's role for a storage server (STORAGE_SERVER_ROLE).
    try {
      const sn = (node as any)?.storageServers?.node
      return !!sn && sn.getConnectedPeers().some((id: string) => sn.getPeerRole(id) === 'storage')
    } catch { return false }
  }

  /**
   * Where the link to the storage servers got to, in words, for when an account can't be kept: on a relay
   * or not, a storage server heard of or not, connected to one or not. Read from the page itself, so a
   * failure on a phone says which step it stopped at (Dec 12: "No storage server could be reached" on an
   * iPhone, while the Mac linked in under 4 s).
   */
  const storageLinkState = (): string => {
    try {
      if (!node) return 'not on the mesh yet'
      const relay = isConnected.value ? 'on a relay' : 'not on a relay'
      const servers = (node as any).storageServers
      if (!servers?.node) return `${relay}; the storage link has not started`
      const sn = servers.node
      const isServer = (id: string) => sn.getPeerRole(id) === 'storage'
      const heard = sn.getDiscoveredPeers().filter(isServer).length
      const linked = sn.getConnectedPeers().filter(isServer).length
      return `${relay}; storage servers heard of: ${heard}, connected: ${linked}`
    } catch { return 'unknown' }
  }

  // A room of its own on the storage servers (PigeonIdP's accounts: pigeonidp/accounts).
  const openAccountRoom = async (room: string, options: { owner?: string; signingKeys?: { pub: string; priv: string; qpub?: string; qpriv?: string } | null } = {}) => {
    if (starting) await starting.catch(() => {})
    if (!node) throw new Error('Not connected')
    return node.openStorage(room, options)
  }

  /** Content (at most 160 KB) onto the storage servers, kept by its hash, as PigeonFS keeps a file's chunks; how many took it. */
  const putBlob = async (bytes: Uint8Array): Promise<number> => {
    if (starting) await starting.catch(() => {})
    return (await node?.storageServers?.putBlob(bytes)) ?? 0
  }

  return {
    putBlob,
    relayPaused,
    pauseRelay,
    /** Whether this PeerPigeon can cut the relays and keep its links (pauseRelay). */
    canPauseRelay: () => typeof node?.pauseRelay === 'function',
    readyStorage,
    storageSigner,
    tournamentRoom,
    loadSharedGame,
    saveShortLink,
    readShortLink,
    storageServerLinked,
    openAccountRoom,
    storageLinkState,
    mesh,
    isConnected,
    isInitialized,
    connectedPeerIds,
    onlinePeerIds,
    error,
    status,
    init,
    connect,
    disconnect,
    sendMessage,
    broadcast,
    onMessage,
    onPeerConnect,
    refreshStatus,
    dhtPut,
    dhtGet,
    signStorageAs,
    saveGame,
    loadGames,
  }
}
