/**
 * The /jev page's upload to PigeonFS, kept for the whole page rather than for the Jev panel: starting a game
 * hides the panel, and the upload carries on. The panel shows this state whenever it is open again.
 */
import { computed, ref } from 'vue'
import { browserPlaces, putAddressOnPigeonFS, type PutFile, type UploadMesh, type UploadProgress } from '@/utils/pigeonfsUpload'

const DONE_KEY = 'pigeonchess:jev:done'
const ADDRESS_KEY = 'pigeonchess:jev:address'
const read = <T,>(key: string, or: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? '') as T } catch { return or } }

export const uploadAddress = ref<string>(read(ADDRESS_KEY, ''))
export const uploadBusy = ref(false)
export const uploadProgress = ref<UploadProgress | null>(null)
export const uploadNote = ref('')
export const uploadBad = ref(false)
export const uploadDone = ref<PutFile[]>(read<PutFile[]>(DONE_KEY, []))
export const uploadRate = ref(0)
/** The average speed of this run's sending (files skipped as already there left out), for the time left. */
export const uploadAverage = ref(0)

let stopper: AbortController | null = null
// Speed: the bytes the servers took over the last few seconds.
let marks: [number, number][] = []
// The run's own sending: bytes sent and since when (a skipped file's jump is not sending).
let sent = 0, sendingSince = 0, lastAt = -1

// The whole job when its size is known (a dataset's list gives every file's), else the file going now.
export const uploadDoneBytes = computed(() => uploadProgress.value?.allBytes ?? uploadProgress.value?.bytes ?? 0)
export const uploadTotalBytes = computed(() => uploadProgress.value?.allSize ?? uploadProgress.value?.size ?? 0)

function onProgress(p: UploadProgress) {
  const was = uploadProgress.value
  // Speed from the whole job's bytes, so it carries on across files (a file's own count starts again at 0).
  const at = p.allBytes ?? p.bytes
  if (!was || (p.allBytes === undefined && was.name !== p.name)) marks = []
  uploadProgress.value = p
  const now = Date.now()
  if (lastAt >= 0 && at > lastAt && p.doing !== 'Already on PigeonFS') {
    if (!sendingSince) sendingSince = now
    sent += at - lastAt
  }
  lastAt = at
  // Only after a minute of sending, so a first burst doesn't promise too much.
  uploadAverage.value = sendingSince && now - sendingSince > 60_000 ? (sent * 1000) / (now - sendingSince) : 0
  marks.push([now, at])
  while (marks.length > 2 && now - marks[0][0] > 8000) marks.shift()
  const span = now - marks[0][0]
  uploadRate.value = span > 1500 ? Math.max(0, ((at - marks[0][1]) * 1000) / span) : 0
}

/** Start putting the address on PigeonFS (one job at a time, for the whole page). */
export async function startUpload(mesh: UploadMesh): Promise<void> {
  if (uploadBusy.value || !uploadAddress.value) return
  uploadBusy.value = true
  uploadBad.value = false
  uploadNote.value = ''
  sent = 0; sendingSince = 0; lastAt = -1; uploadAverage.value = 0
  stopper = new AbortController()
  const signal = stopper.signal
  try { localStorage.setItem(ADDRESS_KEY, JSON.stringify(uploadAddress.value)) } catch { /* no storage: not remembered */ }
  try {
    const files = await putAddressOnPigeonFS(mesh, uploadAddress.value, { onProgress, signal, places: browserPlaces() }, (f) => {
      uploadDone.value = [f, ...uploadDone.value.filter((d) => d.id !== f.id)]
      try { localStorage.setItem(DONE_KEY, JSON.stringify(uploadDone.value.slice(0, 200))) } catch { /* shown, not remembered */ }
    }, uploadDone.value)
    uploadNote.value = files.length === 1 ? `${files[0].name} is on PigeonFS.` : `${files.length} files are on PigeonFS.`
    uploadProgress.value = null
  } catch (e) {
    if (signal.aborted) uploadNote.value = 'Stopped. Putting the same address on again carries on from where it stopped.'
    else { uploadBad.value = true; uploadNote.value = `It stopped: ${(e as Error)?.message ?? e}. Putting the same address on again carries on from where it stopped.` }
  } finally {
    uploadBusy.value = false
    uploadRate.value = 0
    stopper = null
  }
}

/** Stop only when asked (the Stop button), never because the panel closed. */
export function stopUpload(): void { stopper?.abort(new Error('Stopped')) }
