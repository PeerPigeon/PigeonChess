<template>
  <!-- /jev only: put a file at a web address (a Hugging Face file, dataset or folder) on PigeonFS, from this page. -->
  <section class="jev" aria-labelledby="jev-title">
    <h2 id="jev-title">Put a file on PigeonFS</h2>
    <form class="jev-form" @submit.prevent="start">
      <label class="jev-label" for="jev-address">Web address of a file, or of a Hugging Face dataset, model or folder</label>
      <div class="jev-row">
        <input
          id="jev-address"
          v-model.trim="address"
          class="jev-input"
          type="url"
          inputmode="url"
          autocomplete="off"
          spellcheck="false"
          placeholder="https://huggingface.co/datasets/…"
          :disabled="busy"
        />
        <button v-if="!busy" class="jev-btn jev-go" type="submit" :disabled="!address">Put on PigeonFS</button>
        <button v-else class="jev-btn jev-stop" type="button" @click="stop">Stop</button>
      </div>
    </form>

    <div v-if="progress" class="jev-progress" role="status">
      <div class="jev-line">
        <span class="jev-name">{{ progress.name }}</span>
        <span v-if="progress.files > 1" class="jev-count">File {{ progress.file }} of {{ progress.files }}</span>
      </div>
      <span class="jev-bar" role="progressbar" :aria-valuenow="pct" aria-valuemin="0" aria-valuemax="100" :aria-label="`${progress.name}: ${pct}%`">
        <span class="jev-fill" :style="{ width: `${pct}%` }"></span>
      </span>
      <div class="jev-line jev-small">
        <span>{{ progress.doing }}</span>
        <span>{{ size(progress.bytes) }} of {{ size(progress.size) }}<template v-if="rate"> · {{ size(rate) }}/s</template></span>
      </div>
    </div>

    <p v-if="note" class="jev-note" :class="{ bad }" role="alert">{{ note }}</p>

    <ul v-if="done.length" class="jev-done">
      <li v-for="f in done" :key="f.id">
        <span class="jev-name">{{ f.name }}</span>
        <span class="jev-small">{{ size(f.size) }} · <code>{{ f.id }}</code></span>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { browserPlaces, putAddressOnPigeonFS, type PutFile, type UploadMesh, type UploadProgress } from '@/utils/pigeonfsUpload'

const props = defineProps<{ mesh: UploadMesh }>()

const DONE_KEY = 'pigeonchess:jev:done'
const ADDRESS_KEY = 'pigeonchess:jev:address'
const read = <T,>(key: string, or: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? '') as T } catch { return or } }

const address = ref<string>(read(ADDRESS_KEY, ''))
const busy = ref(false)
const progress = ref<UploadProgress | null>(null)
const note = ref('')
const bad = ref(false)
const done = ref<PutFile[]>(read<PutFile[]>(DONE_KEY, []))
const rate = ref(0)
let stopper: AbortController | null = null
// Speed: the bytes the servers took over the last few seconds.
let marks: [number, number][] = []

const pct = computed(() => (progress.value && progress.value.size ? Math.floor((100 * progress.value.bytes) / progress.value.size) : 0))

function size(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  if (n >= 1e3) return `${Math.round(n / 1e3)} kB`
  return `${n} bytes`
}

function onProgress(p: UploadProgress) {
  const was = progress.value
  if (!was || was.name !== p.name) marks = []
  progress.value = p
  const now = Date.now()
  marks.push([now, p.bytes])
  while (marks.length > 2 && now - marks[0][0] > 8000) marks.shift()
  const span = now - marks[0][0]
  rate.value = span > 1500 ? Math.max(0, ((p.bytes - marks[0][1]) * 1000) / span) : 0
}

async function start() {
  if (busy.value || !address.value) return
  busy.value = true
  bad.value = false
  note.value = ''
  stopper = new AbortController()
  try { localStorage.setItem(ADDRESS_KEY, JSON.stringify(address.value)) } catch { /* no storage: not remembered */ }
  try {
    const files = await putAddressOnPigeonFS(props.mesh, address.value, { onProgress, signal: stopper.signal, places: browserPlaces() }, (f) => {
      done.value = [f, ...done.value.filter((d) => d.id !== f.id)]
      try { localStorage.setItem(DONE_KEY, JSON.stringify(done.value.slice(0, 200))) } catch { /* shown, not remembered */ }
    })
    note.value = files.length === 1 ? `${files[0].name} is on PigeonFS.` : `${files.length} files are on PigeonFS.`
    progress.value = null
  } catch (e) {
    if (stopper.signal.aborted) note.value = 'Stopped. Putting the same address on again carries on from where it stopped.'
    else { bad.value = true; note.value = `It stopped: ${(e as Error)?.message ?? e}. Putting the same address on again carries on from where it stopped.` }
  } finally {
    busy.value = false
    rate.value = 0
    stopper = null
  }
}

function stop() { stopper?.abort(new Error('Stopped')) }
onUnmounted(stop)
</script>

<style scoped>
.jev {
  max-width: 46rem;
  margin: 0 0 20px;
  padding: 16px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--ink);
}
.jev h2 { margin: 0 0 12px; font-size: 1.05rem; }
.jev-label { display: block; margin-bottom: 6px; font-size: 0.9rem; color: var(--ink-2); }
.jev-row { display: flex; gap: 8px; flex-wrap: wrap; }
.jev-input {
  flex: 1 1 16rem;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--paper);
  color: var(--ink);
  font: inherit;
}
.jev-btn {
  padding: 0.5rem 0.85rem;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-weight: 600;
  font-size: 0.9rem;
  cursor: pointer;
}
.jev-btn:disabled { opacity: 0.45; cursor: default; }
.jev-btn:focus-visible { outline: 2px solid var(--sheen); outline-offset: 2px; }
.jev-go { background: var(--go); border-color: var(--go); color: var(--on-go); }
.jev-go:hover:not(:disabled) { background: var(--go-deep); border-color: var(--go-deep); }
.jev-stop { color: var(--stop); border-color: var(--stop); }
.jev-input:focus-visible { outline: 2px solid var(--sheen); outline-offset: 1px; }
.jev-progress { margin-top: 14px; }
.jev-line { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.jev-name { font-weight: 600; overflow-wrap: anywhere; }
.jev-count, .jev-small { font-size: 0.85rem; color: var(--ink-2); font-variant-numeric: tabular-nums; }
.jev-bar {
  position: relative;
  display: block;
  height: 0.5rem;
  margin: 6px 0;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}
.jev-fill { position: absolute; inset: 0 auto 0 0; border-radius: inherit; background: var(--sheen); transition: width 0.4s ease; }
.jev-note { margin: 12px 0 0; }
.jev-note.bad { color: var(--stop); }
.jev-done { list-style: none; margin: 14px 0 0; padding: 0; display: grid; gap: 8px; }
.jev-done li { display: grid; gap: 2px; }
.jev-done code { font-size: 0.8rem; overflow-wrap: anywhere; }
</style>
