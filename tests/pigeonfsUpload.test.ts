import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import {
  CHUNK_BYTES, RUN_BYTES, PIGEONFS_ROOM, filesAt, parseHuggingFace, putAddressOnPigeonFS, putFileOnPigeonFS,
  type Place, type PlaceStore, type UploadMesh,
} from '../src/utils/pigeonfsUpload.ts'

const random = (n: number, seed = 1) => {
  const out = new Uint8Array(n)
  let x = seed
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 24 }
  return out
}
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

/** A web server for files, answering byte ranges (or not, with `ranges: false`), counting what it is asked. */
async function fileServer(files: Record<string, Uint8Array>, o: { ranges?: boolean; tag?: () => string } = {}) {
  const asked: string[] = []
  const server: Server = createServer((req, res) => {
    const data = files[decodeURIComponent(req.url ?? '')]
    if (!data) { res.writeHead(404).end(); return }
    const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''))
    asked.push(`${req.url} ${req.headers.range ?? ''}`)
    const tag = o.tag?.() ?? '"one"'
    if (!m || o.ranges === false) { res.writeHead(200, { 'Content-Length': data.length, ETag: tag }).end(data); return }
    const start = Number(m[1]), end = Math.min(data.length - 1, Number(m[2]))
    if (start >= data.length) { res.writeHead(416).end(); return }
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${data.length}`, 'Content-Length': end - start + 1, ETag: tag }).end(data.subarray(start, end + 1))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return { url: (path: string) => `http://127.0.0.1:${port}${path}`, asked, close: () => new Promise<void>((r) => server.close(() => r())) }
}

/** Storage servers and rooms in memory: blobs by their SHA-256, records by room, space and key. */
function fakeMesh(o: { failAfter?: number } = {}) {
  const blobs = new Map<string, Uint8Array>()
  const records = new Map<string, unknown>()
  let puts = 0
  const mesh: UploadMesh = {
    putBlob: async (bytes) => {
      if (bytes.length > 160 * 1024) throw new Error('a blob is at most 163840 bytes')
      if (o.failAfter !== undefined && puts >= o.failAfter) return 0
      puts++
      blobs.set(sha(bytes), bytes.slice())
      return 1
    },
    openRoom: async (name) => ({
      listPage: async (space, { after = '', limit = 200 }) => {
        const keys = [...records.keys()].filter((k) => k.startsWith(`${name}|${space}|`)).map((k) => k.slice(`${name}|${space}|`.length)).filter((k) => k > after).sort()
        const page = keys.slice(0, limit)
        return { records: page.map((key) => ({ key, value: records.get(`${name}|${space}|${key}`) })), next: keys.length > limit ? page[page.length - 1] : null }
      },
      get: async (space, key) => records.get(`${name}|${space}|${key}`) ?? null,
      put: async (space, key, value) => {
        if (space === 'frozen' && records.has(`${name}|${space}|${key}`)) throw new Error('Write denied for frozen space key')
        records.set(`${name}|${space}|${key}`, JSON.parse(JSON.stringify(value)))
      },
    }),
  }
  return { mesh, blobs, records, puts: () => puts, heal: () => { o.failAfter = undefined } }
}

function memoryPlaces(): PlaceStore & { map: Map<string, Place> } {
  const map = new Map<string, Place>()
  return { map, get: async (url) => map.get(url) ?? null, set: async (p) => { map.set(p.url, JSON.parse(JSON.stringify(p))) }, delete: async (url) => { map.delete(url) } }
}

/** The file PigeonFS would rebuild from what the servers and its room hold. */
function rebuilt(m: ReturnType<typeof fakeMesh>, id: string): Uint8Array {
  const manifest = m.records.get(`${PIGEONFS_ROOM}|frozen|pfs/m/${id}`) as { size: number; chunks: string[] }
  const out = new Uint8Array(manifest.size)
  let at = 0
  for (const h of manifest.chunks) { const b = m.blobs.get(h)!; out.set(b, at); at += b.length }
  assert.equal(at, manifest.size)
  return out
}

test('a file at a web address goes onto PigeonFS whole, in PigeonFS’s own form', async () => {
  const data = random(RUN_BYTES + CHUNK_BYTES * 3 + 4321)
  const web = await fileServer({ '/data/evals.parquet': data })
  const m = fakeMesh()
  try {
    const seen: number[] = []
    const put = await putFileOnPigeonFS(m.mesh, { url: web.url('/data/evals.parquet'), name: 'evals.parquet', type: 'application/vnd.apache.parquet' }, { onProgress: (p) => seen.push(p.bytes) })
    assert.equal(put.size, data.length)
    assert.deepEqual(rebuilt(m, put.id), data)
    // PigeonFS's manifest and id: the SHA-256 of the manifest with its keys in PigeonFS's order.
    const manifest = m.records.get(`${PIGEONFS_ROOM}|frozen|pfs/m/${put.id}`) as Record<string, unknown>
    assert.deepEqual(Object.keys(manifest), ['v', 'name', 'size', 'type', 'chunkBytes', 'chunks'])
    assert.equal(manifest.chunkBytes, 131072)
    assert.equal((manifest.chunks as string[]).length, Math.ceil(data.length / CHUNK_BYTES))
    assert.equal(put.id, sha(JSON.stringify(manifest)))
    // Listed where PigeonFS looks for files kept on the servers.
    const listing = m.records.get(`${PIGEONFS_ROOM}|public|pfs/files/${put.id}`) as Record<string, unknown>
    assert.deepEqual({ id: listing.id, name: listing.name, size: listing.size, type: listing.type }, { id: put.id, name: 'evals.parquet', size: data.length, type: 'application/vnd.apache.parquet' })
    assert.equal(seen[seen.length - 1], data.length)
    // Read in runs, not chunk by chunk: one ask for its size, then one per 8 MB.
    assert.equal(web.asked.length, 1 + Math.ceil(data.length / RUN_BYTES))
  } finally { await web.close() }
})

test('with no server taking parts it waits, not gives up; stopped, the same address carries on from the last run the servers took', async () => {
  const data = random(RUN_BYTES * 2 + 1000, 5)
  const web = await fileServer({ '/big.bin': data })
  const places = memoryPlaces()
  // The servers take the first run and three chunks of the second, then nothing.
  const m = fakeMesh({ failAfter: 64 + 3 })
  const file = { url: web.url('/big.bin'), name: 'big.bin' }
  try {
    // It waits (it doesn't give up) until stopped.
    const stop = new AbortController()
    const said: string[] = []
    const going = putFileOnPigeonFS(m.mesh, file, { places, retryMs: 1, signal: stop.signal, onProgress: (p) => said.push(p.doing) })
    while (!said.includes('Waiting for a storage server to take it')) await new Promise((r) => setTimeout(r, 5))
    stop.abort(new Error('Stopped'))
    await assert.rejects(going, /Stopped/)
    assert.equal(places.map.get(file.url)?.hashes.length, 64, 'the first run is kept as done; the half-done second is not')
    const askedBefore = web.asked.length
    m.heal()
    const put = await putFileOnPigeonFS(m.mesh, file, { places, retryMs: 1 })
    assert.deepEqual(rebuilt(m, put.id), data)
    const again = web.asked.slice(askedBefore)
    assert.ok(!again.some((a) => a.endsWith(`bytes=0-${RUN_BYTES - 1}`)), 'the first run is not read again')
    assert.equal(places.map.size, 0, 'its place is forgotten once it is on PigeonFS')
  } finally { await web.close() }
})

test('a file that changed at its address since starts over', async () => {
  const data = random(RUN_BYTES + 10, 9)
  let tag = '"one"'
  const web = await fileServer({ '/f.bin': data }, { tag: () => tag })
  const places = memoryPlaces()
  const m = fakeMesh({ failAfter: 64 })
  const file = { url: web.url('/f.bin'), name: 'f.bin' }
  try {
    const stop = new AbortController()
    const going = putFileOnPigeonFS(m.mesh, file, { places, retryMs: 1, signal: stop.signal, onProgress: (p) => { if (p.doing.startsWith('Waiting')) stop.abort(new Error('Stopped')) } })
    await assert.rejects(going, /Stopped/)
    assert.equal(places.map.get(file.url)?.hashes.length, 64)
    tag = '"two"'
    m.heal()
    const before = web.asked.length
    const put = await putFileOnPigeonFS(m.mesh, file, { places, retryMs: 1 })
    assert.deepEqual(rebuilt(m, put.id), data)
    assert.ok(web.asked.slice(before).some((a) => a.endsWith(`bytes=0-${RUN_BYTES - 1}`)), 'read from the start again')
  } finally { await web.close() }
})

test('an address that answers no byte ranges: a small file still goes; a big one is refused in words', async () => {
  const small = random(CHUNK_BYTES + 5, 2), big = random(RUN_BYTES + 1, 3)
  const web = await fileServer({ '/small.txt': small, '/big.bin': big }, { ranges: false })
  const m = fakeMesh()
  try {
    const put = await putFileOnPigeonFS(m.mesh, { url: web.url('/small.txt'), name: 'small.txt' }, { retryMs: 1 })
    assert.deepEqual(rebuilt(m, put.id), small)
    await assert.rejects(putFileOnPigeonFS(m.mesh, { url: web.url('/big.bin'), name: 'big.bin' }, { retryMs: 1 }), /byte ranges/)
  } finally { await web.close() }
})

test('Hugging Face addresses: a file, its page, a dataset, a folder, a model', () => {
  assert.deepEqual(parseHuggingFace('https://huggingface.co/datasets/Lichess/chess-position-evaluations'), { kind: 'datasets', repo: 'Lichess/chess-position-evaluations', rev: 'main', path: '', file: false })
  assert.deepEqual(parseHuggingFace('https://huggingface.co/datasets/Lichess/chess-position-evaluations/tree/main/data'), { kind: 'datasets', repo: 'Lichess/chess-position-evaluations', rev: 'main', path: 'data', file: false })
  assert.deepEqual(parseHuggingFace('https://huggingface.co/datasets/Lichess/chess-position-evaluations/blob/main/data/data_0000.parquet'), { kind: 'datasets', repo: 'Lichess/chess-position-evaluations', rev: 'main', path: 'data/data_0000.parquet', file: true })
  assert.deepEqual(parseHuggingFace('https://huggingface.co/prism-ml/Bonsai-1.7B-unpacked/resolve/main/model.safetensors'), { kind: 'models', repo: 'prism-ml/Bonsai-1.7B-unpacked', rev: 'main', path: 'model.safetensors', file: true })
  assert.equal(parseHuggingFace('https://example.com/a/b'), null)
})

test('a dataset address: every file in it, by Hugging Face’s list, one after another', async () => {
  const a = random(CHUNK_BYTES * 2, 11), b = random(300, 12)
  const web = await fileServer({ '/a': a, '/b': b })
  const lists: string[] = []
  // Hugging Face's list of files, and its files, served from here.
  const viaHere: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://huggingface.co/api/')) {
      lists.push(url)
      return new Response(JSON.stringify([
        { type: 'directory', path: 'data' },
        { type: 'file', path: '.gitattributes', size: 10 },
        { type: 'file', path: 'data/data_0001.parquet', size: b.length },
        { type: 'file', path: 'data/data_0000.parquet', size: a.length },
      ]), { status: 200 })
    }
    const path = url.endsWith('data_0000.parquet') ? '/a' : '/b'
    return fetch(web.url(path), init)
  }
  const m = fakeMesh()
  try {
    const files = await filesAt('https://huggingface.co/datasets/Lichess/chess-position-evaluations', { fetch: viaHere })
    assert.deepEqual(files.map((f) => f.name), ['Lichess/chess-position-evaluations/data/data_0000.parquet', 'Lichess/chess-position-evaluations/data/data_0001.parquet'])
    assert.equal(files[0].url, 'https://huggingface.co/datasets/Lichess/chess-position-evaluations/resolve/main/data/data_0000.parquet')
    assert.equal(lists[0], 'https://huggingface.co/api/datasets/Lichess/chess-position-evaluations/tree/main?recursive=true&limit=1000')
    const order: string[] = []
    const seen: { all?: number; size?: number }[] = []
    const put = await putAddressOnPigeonFS(m.mesh, 'https://huggingface.co/datasets/Lichess/chess-position-evaluations', { fetch: viaHere, retryMs: 1, onProgress: (p) => seen.push({ all: p.allBytes, size: p.allSize }) }, (f) => order.push(f.name))
    // The whole job is counted across files: its size is both files', and it only ever goes up, to the end.
    assert.ok(seen.every((x) => x.size === a.length + b.length))
    assert.ok(seen.every((x, i) => i === 0 || (x.all ?? 0) >= (seen[i - 1].all ?? 0)))
    assert.equal(seen[seen.length - 1].all, a.length + b.length)
    assert.deepEqual(order, files.map((f) => f.name))
    assert.deepEqual(rebuilt(m, put[0].id), a)
    assert.deepEqual(rebuilt(m, put[1].id), b)
  } finally { await web.close() }
})

test('a dataset put again: files PigeonFS already lists (same name and size) are not read or sent again', async () => {
  const a = random(CHUNK_BYTES * 2, 21), b = random(500, 22)
  const web = await fileServer({ '/a': a, '/b': b })
  const viaHere: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://huggingface.co/api/')) {
      return new Response(JSON.stringify([
        { type: 'file', path: 'data/data_0000.parquet', size: a.length },
        { type: 'file', path: 'data/data_0001.parquet', size: b.length },
      ]), { status: 200 })
    }
    return fetch(web.url(url.endsWith('data_0000.parquet') ? '/a' : '/b'), init)
  }
  const m = fakeMesh()
  try {
    const first = await putAddressOnPigeonFS(m.mesh, 'https://huggingface.co/datasets/x/y', { fetch: viaHere, retryMs: 1 })
    const askedBefore = web.asked.length, putsBefore = m.puts()
    const said: string[] = []
    const again = await putAddressOnPigeonFS(m.mesh, 'https://huggingface.co/datasets/x/y', { fetch: viaHere, retryMs: 1, onProgress: (p) => said.push(p.doing) })
    assert.equal(web.asked.length, askedBefore, 'nothing read from the address again')
    assert.equal(m.puts(), putsBefore, 'nothing sent to the servers again')
    assert.deepEqual(again.map((f) => f.id), first.map((f) => f.id))
    assert.ok(said.includes('Already on PigeonFS'))
  } finally { await web.close() }
})

test('put again before a storage server links: it waits for one, and files done in this browser are not sent again', async () => {
  const a = random(CHUNK_BYTES * 2, 31), b = random(500, 32)
  const web = await fileServer({ '/a': a, '/b': b })
  const viaHere: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('https://huggingface.co/api/')) {
      return new Response(JSON.stringify([
        { type: 'file', path: 'data/data_0000.parquet', size: a.length },
        { type: 'file', path: 'data/data_0001.parquet', size: b.length },
      ]), { status: 200 })
    }
    return fetch(web.url(url.endsWith('data_0000.parquet') ? '/a' : '/b'), init)
  }
  const m = fakeMesh()
  try {
    const first = await putAddressOnPigeonFS(m.mesh, 'https://huggingface.co/datasets/x/y', { fetch: viaHere, retryMs: 1 })
    const askedBefore = web.asked.length, putsBefore = m.puts()
    // A page that has no server yet (linked after a few checks), and whose room lists nothing.
    let checks = 0
    const blind = { ...m.mesh, serversLinked: () => ++checks > 3, openRoom: async () => ({ get: async () => null, put: async () => null }) }
    const said: string[] = []
    const again = await putAddressOnPigeonFS(blind as typeof m.mesh, 'https://huggingface.co/datasets/x/y', { fetch: viaHere, retryMs: 1, onProgress: (p) => said.push(p.doing) }, undefined, first)
    assert.ok(checks > 3, 'it waited for a server')
    assert.ok(said.includes('Waiting for a storage server'))
    assert.equal(web.asked.length, askedBefore, 'nothing read from the address again')
    assert.equal(m.puts(), putsBefore, 'nothing sent again')
    assert.deepEqual(again.map((f) => f.id), first.map((f) => f.id))
  } finally { await web.close() }
})
