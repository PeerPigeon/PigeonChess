/**
 * Puts a file at a web address on PigeonFS, from this page, with nothing of it kept here.
 *
 * The file is read in byte ranges (8 MB at a time), cut into PigeonFS's chunks (128 KB), and each chunk is
 * kept on the storage servers by its SHA-256, sealed, as PigeonFS keeps a file's chunks there. Its manifest
 * (frozen `pfs/m/<id>`) and its listing (public `pfs/files/<id>`) are then written in PigeonFS's room, in
 * PigeonFS's own form (PigeonFS src/core/manifest.ts and pigeonfs.ts), so any PigeonFS peer finds it and
 * fetches it from the servers. Any bytes do: a file's format is nothing to PigeonFS.
 *
 * A file's place is kept on this device as it goes (IndexedDB), so a reload, a dropped link or a closed tab
 * carries on from the last run the servers took, not from the start.
 *
 * A Hugging Face address can be a file (…/resolve/<rev>/<path>, or its /blob/ page) or a whole dataset,
 * model or folder (every file in it, one after another).
 */

/** PigeonFS's chunk size (PigeonFS src/core/manifest.ts CHUNK_BYTES). */
export const CHUNK_BYTES = 128 * 1024
/** Read from the web this much at a time: 64 chunks. */
export const RUN_BYTES = 64 * CHUNK_BYTES
/** PigeonFS's room on the storage servers: its network and room (`pigeonfs` / `main`). */
export const PIGEONFS_ROOM = 'pigeonfs:main'
const MANIFEST_PREFIX = 'pfs/m/'
const SERVER_FILES_PREFIX = 'pfs/files/'
/**
 * Chunks on their way to the servers at once. Two: measured Dec 18 from the Air to the one storage server,
 * the link took about 150 kB/s whether one, two or three went at once, and twelve at once made most of them
 * time out (16 s), which only sent them again.
 */
const LANES = 2
const TRIES = 6

export interface Manifest { v: 1; name: string; size: number; type: string; chunkBytes: number; chunks: string[] }
export interface RemoteFile { url: string; name: string; size?: number; type?: string }
export interface PutFile { id: string; name: string; size: number; url: string }
export interface UploadProgress {
  /** Which file of how many (from 1). */
  file: number
  files: number
  name: string
  /** Bytes of this file the servers have, and its size. */
  bytes: number
  size: number
  /** What it is doing now, in words. */
  doing: string
  /** The whole job (every file the address names): bytes the servers have, and its size, when known. */
  allBytes?: number
  allSize?: number
}

/** What the upload needs from the mesh: the storage servers' blobs, and a storage room by name. */
export interface UploadMesh {
  /** Keeps content (at most 160 KB) on the storage servers; how many took it. */
  putBlob(bytes: Uint8Array): Promise<number>
  /** Whether a storage server is linked now (the list of what PigeonFS has is only known then). */
  serversLinked?(): boolean
  openRoom(name: string): Promise<{
    get(space: 'frozen' | 'public', key: string): Promise<unknown | null>
    put(space: 'frozen' | 'public', key: string, value: unknown, options?: { silent?: boolean; requireServers?: boolean }): Promise<unknown>
    /** A space's records a page at a time, in key order (through the room's pages store). */
    listPage?(space: 'public', options: { after?: string; limit?: number }): Promise<{ records: { key: string; value: unknown }[]; next: string | null }>
    close?(): Promise<void>
  }>
}

/** Where an upload's place is kept between runs (by the file's address). */
export interface PlaceStore {
  get(url: string): Promise<Place | null>
  set(place: Place): Promise<void>
  delete(url: string): Promise<void>
}
export interface Place { url: string; size: number; tag: string; hashes: string[] }

export interface UploadOptions {
  onProgress?: (p: UploadProgress) => void
  signal?: AbortSignal
  fetch?: typeof fetch
  places?: PlaceStore
  /** Wait between tries (ms); tests shorten it. */
  retryMs?: number
}

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('')
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
}
/** The manifest in PigeonFS's fixed form (keys in order), and the file's id: its SHA-256. */
export function canonical(m: Manifest): string {
  return JSON.stringify({ v: 1, name: m.name, size: m.size, type: m.type, chunkBytes: m.chunkBytes, chunks: m.chunks })
}
export async function fileId(m: Manifest): Promise<string> {
  return sha256Hex(new TextEncoder().encode(canonical(m)))
}

const TYPES: Record<string, string> = {
  parquet: 'application/vnd.apache.parquet', json: 'application/json', jsonl: 'application/x-ndjson', csv: 'text/csv',
  txt: 'text/plain', md: 'text/markdown', zst: 'application/zstd', gz: 'application/gzip', zip: 'application/zip',
  safetensors: 'application/octet-stream', gguf: 'application/octet-stream', bin: 'application/octet-stream',
}
const typeOf = (name: string) => TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? ''

/** A Hugging Face address, taken apart; null when it isn't one. */
export function parseHuggingFace(address: string): { kind: 'datasets' | 'models' | 'spaces'; repo: string; rev: string; path: string; file: boolean } | null {
  let u: URL
  try { u = new URL(address.trim()) } catch { return null }
  if (u.hostname !== 'huggingface.co' && u.hostname !== 'hf.co') return null
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  let kind: 'datasets' | 'models' | 'spaces' = 'models'
  if (parts[0] === 'datasets' || parts[0] === 'spaces') kind = parts.shift() as 'datasets' | 'spaces'
  if (parts.length < 2) return null
  const repo = `${parts[0]}/${parts[1]}`
  const how = parts[2]
  if (!how) return { kind, repo, rev: 'main', path: '', file: false }
  if (!['tree', 'blob', 'resolve'].includes(how) || !parts[3]) return null
  return { kind, repo, rev: parts[3], path: parts.slice(4).join('/'), file: how !== 'tree' && parts.length > 4 }
}

const enc = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/**
 * The files an address names: one file, or every file of a Hugging Face dataset, model or folder (asked of
 * Hugging Face's list of the repository's files; names starting with a dot are left out).
 */
export async function filesAt(address: string, o: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<RemoteFile[]> {
  const doFetch = o.fetch ?? fetch
  const hf = parseHuggingFace(address)
  if (!hf) {
    let u: URL
    try { u = new URL(address.trim()) } catch { throw new Error('That isn’t a web address') }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('The address must start with https://')
    const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? u.hostname)
    return [{ url: u.toString(), name, type: typeOf(name) }]
  }
  const prefix = hf.kind === 'models' ? '' : `${hf.kind}/`
  const resolve = (path: string) => `https://huggingface.co/${prefix}${hf.repo}/resolve/${encodeURIComponent(hf.rev)}/${enc(path)}`
  if (hf.file) return [{ url: resolve(hf.path), name: `${hf.repo}/${hf.path}`, type: typeOf(hf.path) }]
  const out: RemoteFile[] = []
  let next: string | null = `https://huggingface.co/api/${hf.kind}/${hf.repo}/tree/${encodeURIComponent(hf.rev)}${hf.path ? `/${enc(hf.path)}` : ''}?recursive=true&limit=1000`
  while (next) {
    const res: Response = await doFetch(next, { signal: o.signal })
    if (!res.ok) throw new Error(`Hugging Face has no list of files there (${res.status})`)
    for (const e of (await res.json()) as { type?: string; path?: string; size?: number }[]) {
      if (e.type !== 'file' || typeof e.path !== 'string' || e.path.split('/').some((p) => p.startsWith('.'))) continue
      out.push({ url: resolve(e.path), name: `${hf.repo}/${e.path}`, ...(Number.isSafeInteger(e.size) ? { size: e.size } : {}), type: typeOf(e.path) })
    }
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('Link') ?? '')?.[1] ?? null
  }
  if (!out.length) throw new Error('No files there')
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? new Error('Stopped'))
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, ms)
  const stop = () => { clearTimeout(t); reject(signal!.reason ?? new Error('Stopped')) }
  signal?.addEventListener('abort', stop, { once: true })
})

/** Bytes start..end (end not included) of a web address, and the whole file's size and tag as the answer gives them. */
async function readRange(url: string, start: number, end: number, o: UploadOptions): Promise<{ bytes: Uint8Array; size: number | null; tag: string }> {
  const doFetch = o.fetch ?? fetch
  for (let attempt = 1; ; attempt++) {
    o.signal?.throwIfAborted()
    try {
      const res = await doFetch(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal: o.signal })
      if (res.status === 429 || res.status >= 500) {
        const after = Number(res.headers.get('Retry-After'))
        throw Object.assign(new Error(`the address answered ${res.status}`), { waitMs: Number.isFinite(after) && after > 0 ? after * 1000 : undefined })
      }
      if (res.status === 416) throw Object.assign(new Error('the file is shorter than it was'), { final: true })
      if (res.status !== 206 && res.status !== 200) throw Object.assign(new Error(`the address answered ${res.status}`), { final: true })
      const total = /\/(\d+)\s*$/.exec(res.headers.get('Content-Range') ?? '')?.[1]
      const tag = res.headers.get('ETag') ?? ''
      // 200: the server ignores ranges and sends the whole file. Only a file that fits in one run is read that way.
      if (res.status === 200) {
        const length = Number(res.headers.get('Content-Length'))
        if (start !== 0 || !Number.isFinite(length) || length > RUN_BYTES) throw Object.assign(new Error('the address doesn’t answer byte ranges, which a file this size needs'), { final: true })
        const all = new Uint8Array(await res.arrayBuffer())
        return { bytes: all.subarray(0, end), size: all.length, tag }
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      return { bytes, size: total ? Number(total) : null, tag }
    } catch (e) {
      const err = e as { final?: boolean; waitMs?: number; name?: string }
      if (o.signal?.aborted || err.final || attempt >= TRIES) throw e
      await wait(err.waitMs ?? (o.retryMs ?? 1500) * 2 ** (attempt - 1), o.signal)
    }
  }
}

/**
 * One chunk onto the servers. It keeps trying until a server takes it or the upload is stopped: a server
 * busy, a link dropped and made again, or a server restarting are all passing, and giving up there threw
 * away a long upload's run (Dec 18). After a few tries it says it is waiting.
 */
async function putChunk(mesh: UploadMesh, bytes: Uint8Array, o: UploadOptions, waiting: (on: boolean) => void): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    o.signal?.throwIfAborted()
    const took = await mesh.putBlob(bytes).catch(() => 0)
    if (took >= 1) { if (attempt > 3) waiting(false); return }
    if (attempt === 3) waiting(true)
    await wait(Math.min(15_000, (o.retryMs ?? 1500) * 2 ** (attempt - 1)), o.signal)
  }
}

/** One file from its address onto PigeonFS; resolves with its PigeonFS id. */
export async function putFileOnPigeonFS(mesh: UploadMesh, file: RemoteFile, o: UploadOptions = {}, at: { file: number; files: number } = { file: 1, files: 1 }): Promise<PutFile> {
  const report = (bytes: number, size: number, doing: string) => o.onProgress?.({ ...at, name: file.name, bytes, size, doing })
  report(0, file.size ?? 0, 'Asking for the file')
  // Its size and tag now (a first byte is enough to learn them).
  const first = await readRange(file.url, 0, 1, o)
  const size = first.size ?? file.size
  if (size === undefined || !Number.isSafeInteger(size)) throw new Error(`${file.name}: the address doesn’t say how big the file is`)
  let place = await o.places?.get(file.url) ?? null
  // Carried on only when it is the same file: same size, same tag.
  if (place && (place.size !== size || place.tag !== first.tag || place.hashes.length > Math.ceil(size / CHUNK_BYTES))) place = null
  const hashes = place?.hashes ?? []
  let done = Math.min(size, hashes.length * CHUNK_BYTES)
  report(done, size, done ? 'Carrying on where it stopped' : 'Reading it in')
  while (hashes.length < Math.ceil(size / CHUNK_BYTES)) {
    const start = hashes.length * CHUNK_BYTES, end = Math.min(size, start + RUN_BYTES)
    const run = await readRange(file.url, start, end, o)
    if (run.bytes.length !== end - start || (run.size !== null && run.size !== size) || run.tag !== first.tag) throw new Error(`${file.name} changed at its address while it was being read`)
    const parts: Uint8Array[] = []
    for (let p = 0; p < run.bytes.length; p += CHUNK_BYTES) parts.push(run.bytes.subarray(p, Math.min(run.bytes.length, p + CHUNK_BYTES)))
    const runHashes = await Promise.all(parts.map((p) => sha256Hex(p)))
    let next = 0
    await Promise.all(Array.from({ length: Math.min(LANES, parts.length) }, async () => {
      while (next < parts.length) {
        const i = next++
        await putChunk(mesh, parts[i], o, (on) => report(done, size, on ? 'Waiting for a storage server to take it' : 'Putting it on the storage servers'))
        done += parts[i].length
        report(done, size, 'Putting it on the storage servers')
      }
    }))
    // Only now is the run counted: every chunk of it is on the servers.
    hashes.push(...runHashes)
    await o.places?.set({ url: file.url, size, tag: first.tag, hashes })
  }
  const manifest: Manifest = { v: 1, name: file.name, size, type: file.type ?? '', chunkBytes: CHUNK_BYTES, chunks: hashes }
  const id = await fileId(manifest)
  report(size, size, 'Listing it on PigeonFS')
  const room = await mesh.openRoom(PIGEONFS_ROOM)
  try {
    // The manifest is written once (its key is its hash): there already means it is the same.
    if (!(await room.get('frozen', MANIFEST_PREFIX + id).catch(() => null))) {
      await room.put('frozen', MANIFEST_PREFIX + id, manifest, { silent: true, requireServers: true })
    }
    await room.put('public', SERVER_FILES_PREFIX + id, { id, name: file.name, size, type: manifest.type, at: Date.now() }, { requireServers: true })
  } finally { await room.close?.().catch(() => {}) }
  await o.places?.delete(file.url)
  report(size, size, 'On PigeonFS')
  return { id, name: file.name, size, url: file.url }
}

/**
 * The files PigeonFS lists on its servers (pfs/files/<id>: id, name, size), by name, read a page at a time
 * from PigeonFS's room through its pages store (Dan's rule: lookups use pages). Empty if they can't be read.
 */
export async function filesOnPigeonFS(mesh: UploadMesh): Promise<Map<string, { id: string; size: number }>> {
  const out = new Map<string, { id: string; size: number }>()
  const room = await mesh.openRoom(PIGEONFS_ROOM).catch(() => null)
  if (!room?.listPage) return out
  try {
    let after: string | undefined = SERVER_FILES_PREFIX
    for (let pages = 0; pages < 200; pages++) {
      const { records, next } = await room.listPage('public', { after, limit: 200 })
      let past = false
      for (const r of records) {
        if (!r.key.startsWith(SERVER_FILES_PREFIX)) { past = r.key > SERVER_FILES_PREFIX; if (past) break; continue }
        const v = r.value as { id?: unknown; name?: unknown; size?: unknown } | null
        if (v && typeof v.id === 'string' && typeof v.name === 'string' && typeof v.size === 'number') out.set(v.name, { id: v.id, size: v.size })
      }
      if (past || !next) break
      after = next
    }
  } catch { /* not readable now: nothing is taken as there */ } finally { await room.close?.().catch(() => {}) }
  return out
}

/**
 * Every file an address names, onto PigeonFS, one after another. A file PigeonFS already lists under the
 * same name and size is not read or sent again (Dec 18: putting the whole dataset again started over with
 * the file already there).
 */
export async function putAddressOnPigeonFS(mesh: UploadMesh, address: string, o: UploadOptions = {}, onFile?: (f: PutFile) => void, doneHere: PutFile[] = []): Promise<PutFile[]> {
  const files = await filesAt(address, o)
  // What PigeonFS lists is only known with a storage server linked: wait for one (Dec 19: with none yet,
  // nothing looked done and the whole dataset showed as starting over). Until Stop, as a put waits.
  if (mesh.serversLinked) {
    for (let tries = 0; !mesh.serversLinked(); tries++) {
      if (o.signal?.aborted) throw o.signal.reason ?? new Error('Stopped')
      if (tries === 2) o.onProgress?.({ file: 1, files: files.length, name: files[0]?.name ?? '', bytes: 0, size: files[0]?.size ?? 0, doing: 'Waiting for a storage server' })
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  const there = await filesOnPigeonFS(mesh)
  // And what this browser put there itself (by name and size), should the list not have it yet.
  for (const f of doneHere) if (!there.has(f.name) && f.size > 0) there.set(f.name, { id: f.id, size: f.size })
  // The whole job's size, from the sizes the address's list gave (a single file's is learned as it starts).
  const sizes = files.map((f) => f.size ?? 0)
  const allSize = sizes.every((n) => n > 0) ? sizes.reduce((a, b) => a + b, 0) : undefined
  const out: PutFile[] = []
  for (let i = 0; i < files.length; i++) {
    const before = sizes.slice(0, i).reduce((a, b) => a + b, 0)
    const each: UploadOptions = { ...o, onProgress: (p) => o.onProgress?.({ ...p, ...(allSize ? { allBytes: before + p.bytes, allSize } : {}) }) }
    const listed = there.get(files[i].name)
    if (listed && files[i].size !== undefined && listed.size === files[i].size) {
      const done: PutFile = { id: listed.id, name: files[i].name, size: listed.size, url: files[i].url }
      each.onProgress?.({ file: i + 1, files: files.length, name: files[i].name, bytes: listed.size, size: listed.size, doing: 'Already on PigeonFS' })
      out.push(done)
      onFile?.(done)
      continue
    }
    const put = await putFileOnPigeonFS(mesh, files[i], each, { file: i + 1, files: files.length })
    out.push(put)
    onFile?.(put)
  }
  return out
}

/** Uploads' places in this browser (IndexedDB `pigeonchess-uploads`). */
export function browserPlaces(): PlaceStore {
  const open = () => new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('pigeonchess-uploads', 1)
    req.onupgradeneeded = () => { req.result.createObjectStore('places', { keyPath: 'url' }) }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>) => {
    const db = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const req = f(db.transaction('places', mode).objectStore('places'))
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    } finally { db.close() }
  }
  return {
    get: async (url) => (await run<Place | undefined>('readonly', (s) => s.get(url))) ?? null,
    set: async (place) => { await run('readwrite', (s) => s.put(JSON.parse(JSON.stringify(place)))) },
    delete: async (url) => { await run('readwrite', (s) => s.delete(url)) },
  }
}
