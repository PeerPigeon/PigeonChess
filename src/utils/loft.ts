/**
 * PigeonChess as a Loft app (built with `vite build --mode loft`, published to the mesh as "pigeonchess").
 *
 *  - Who you are: Loft's PigeonIdP name. Loft never gives an app the account's keys; it gives Chess a key
 *    of Chess's own for the person (the same on all their devices) and a voucher, signed by their account,
 *    that this key is them in Chess (Loft's lib/appkey.ts). Chess signs with that key (games, tournaments,
 *    the name shown to an opponent) and sends the voucher along, so any page, in Loft or on the site,
 *    checks the name against the person's account record.
 *  - Light and dark: Loft's.
 */
import * as unsea from 'unsea'

export const IN_LOFT = import.meta.env?.MODE === 'loft'

/** Chess's app ID in Loft (its publisher key and the name "pigeonchess"): only a voucher for it counts here. */
export const CHESS_LOFT_APP = 'c77rlgv2u3zjhoc7b2ggknzqgq32wey5'

export interface Voucher { v: 1; app: string; alias: string; account: { pub: string; qpub?: string }; key: { pub: string; qpub?: string }; sig: string }

export interface Loft {
  permissions: string[]
  theme: 'light' | 'dark'
  onTheme(f: (t: 'light' | 'dark') => void): void
  identity(): Promise<{ alias: string; pub: string }>
  appKey(): Promise<{ keys: Record<string, string>; voucher: Voucher }>
}

let connecting: Promise<Loft | null> | null = null
/** Loft, when Chess runs in it (null on the site, or if Loft doesn't answer). */
export function loft(): Promise<Loft | null> {
  if (!IN_LOFT) return Promise.resolve(null)
  connecting ??= (async () => {
    // Given by Loft at run time (its spa/sdk.mjs), so not bundled; the path stays as written.
    // @ts-expect-error: no types for a file that only exists in Loft
    const mod = (await import('/loft-sdk.js').catch(() => null)) as { connectLoft(): Promise<unknown> } | null
    return ((await mod?.connectLoft().catch(() => null)) as Loft | null) ?? null
  })()
  return connecting
}

/** What the account signs to vouch for an app's key (as Loft's lib/appkey.ts writes it). */
const voucherText = (v: Voucher) => `loft-app-key-v1|${v.app}|${v.alias}|${v.key.pub}|${v.key.qpub ?? ''}`

/**
 * Whether a voucher holds: for Chess in Loft, for this key, signed by the account record's keys (the record
 * found by its name, as the storage servers keep it).
 */
export async function checkVoucher(v: unknown, key: string, record: { alias: string; pub: string; qpub?: string } | null): Promise<boolean> {
  const x = v as Voucher | null
  if (!record || !x || x.v !== 1 || x.app !== CHESS_LOFT_APP || typeof x.sig !== 'string' || x.key?.pub !== key) return false
  if (x.account?.pub !== record.pub || typeof x.alias !== 'string' || x.alias.toLowerCase() !== record.alias.toLowerCase()) return false
  const keys = record.qpub ? { pub: record.pub, qpub: record.qpub } : record.pub
  return unsea.verifyMessage(voucherText(x), x.sig, keys as never).catch(() => false)
}

/**
 * A worker from one of Chess's own files. In Loft the page has no address of its own (its frame's scripts
 * come from data: addresses), so the file is read (Loft gives it, as it gives every file of the app) and the
 * worker starts from a blob: address. `hash` goes after that address (Stockfish reads its wasm's from it).
 */
export async function ownFile(path: string, type: string): Promise<string> {
  const r = await fetch(path)
  if (!r.ok) throw new Error(`${path}: ${r.status}`)
  return URL.createObjectURL(new Blob([await r.arrayBuffer()], { type }))
}
export async function ownWorker(path: string, options?: WorkerOptions, hash = ''): Promise<Worker> {
  return new Worker((await ownFile(path, 'text/javascript')) + hash, options)
}
