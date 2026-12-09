/**
 * Who is an admin of PigeonChess: the app's owner names them in the PeerPigeon Console (Apps → PigeonChess →
 * Admins), which keeps them in a room only the owner writes (the storage servers hold to that):
 *
 *   pigeon-roles/<APP_NETWORK>   owned by APP_OWNER's account
 *     r/<tag>   { v: 1, alias, roles: ['admin'] | [], at }   tag: sha256('pigeon-role-v1:<network>:<alias>'), 40 hex
 *
 * The owner is a PigeonIdP name (write-once, so its key can't change hands); its key is looked up once.
 * Everyone else uses the app as usual; an admin gets more (cutting the relays for a demo).
 */
import { ref } from 'vue'

export const APP_OWNER = 'draeder'
export const APP_NETWORK = 'pigeonchess'
export const rolesRoom = (network: string) => `pigeon-roles/${network}`

export async function roleTag(network: string, alias: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pigeon-role-v1:${network}:${alias.toLowerCase()}`)))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40)
}

type Room = {
  fetch: (space: 'public', key: string) => Promise<{ value?: unknown } | null | undefined>
  serverCount?: () => number
  on?: (event: string, fn: () => void) => unknown
}
type OpenRoom = (room: string, options: { owner?: string }) => Promise<Room>
type OwnerKey = (alias: string) => Promise<string | null>

let open: OpenRoom | null = null
let ownerKey: OwnerKey | null = null
let room: Promise<Room | null> | null = null
/** Each name's answer, kept for a minute (the room's changes clear it at once). */
const known = new Map<string, { admin: boolean; at: number }>()
const KEEP_MS = 60_000
/** Bumped when the admins change, so a page can check itself again. */
export const rolesChanged = ref(0)

/** Set by the page: how a room is opened and an account's key found. */
export function setRoleSources(o: OpenRoom, k: OwnerKey): void {
  open = o
  ownerKey = k
  room = null
  known.clear()
}

function rolesRoomOpen(): Promise<Room | null> {
  if (!room) {
    room = (async () => {
      if (!open || !ownerKey) return null
      const owner = await ownerKey(APP_OWNER)
      if (!owner) { console.info(`[roles] ${APP_OWNER}'s account not found yet`); return null }
      const r = await open(rolesRoom(APP_NETWORK), { owner })
      r.on?.('change', () => { known.clear(); rolesChanged.value++ })
      return r
    })().catch(() => null)
    // Not found yet (the servers were slow): asked again next time.
    void room.then((r) => { if (!r) room = null })
  }
  return room
}

/** Whether a name is an admin of the app. */
export async function isAppAdmin(alias: string): Promise<boolean> {
  return (await appAdmin(alias)) === true
}

/**
 * Whether a name is an admin of the app, or null when it can't be told yet (the mesh not started, the
 * owner's account or the storage servers not reached): ask again later.
 */
export async function appAdmin(alias: string): Promise<boolean | null> {
  const name = String(alias || '').toLowerCase()
  if (!name) return false
  const had = known.get(name)
  if (had && Date.now() - had.at < KEEP_MS) return had.admin
  const r = await rolesRoomOpen()
  if (!r) { console.info('[roles] the owner\'s roles room is not reachable yet'); return null }
  const key = `r/${await roleTag(APP_NETWORK, name)}`
  // A room just opened isn't linked to its storage servers for some seconds: until then a read has nothing.
  const until = Date.now() + 15_000
  while (r.serverCount && r.serverCount() === 0 && Date.now() < until) await new Promise((res) => setTimeout(res, 300))
  if (r.serverCount && r.serverCount() === 0) { console.info('[roles] no storage server linked yet'); return null }
  // The servers can be slow to answer a read (answering nothing at first): asked a few times.
  let value: unknown = null
  let answered = false
  for (let i = 0; i < 5 && value === null; i++) {
    if (i) await new Promise((res) => setTimeout(res, 1500))
    try { value = (await r.fetch('public', key))?.value ?? null; answered = true } catch { /* asked again */ }
  }
  if (!answered) { console.info('[roles] the servers did not answer'); return null }
  const v = value as { alias?: unknown; roles?: unknown } | null
  const admin = !!v && typeof v.alias === 'string' && v.alias.toLowerCase() === name && Array.isArray(v.roles) && v.roles.includes('admin')
  known.set(name, { admin, at: Date.now() })
  console.info(`[roles] ${name}: ${admin ? 'admin' : 'not an admin'}${v ? '' : ' (no record for this name)'}`)
  return admin
}
