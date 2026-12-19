<template>
  <!-- /jev only, the Jev tab under Play → Computer: play against Jev (TypeSafe's model, with your own key, kept in
       this browser), and put a file at a web address (a Hugging Face file, dataset or folder) on PigeonFS. -->
  <div class="jev-tab">
  <section class="jev" aria-labelledby="jev-play-title">
    <h2 id="jev-play-title">Play against Jev</h2>
    <p class="jev-about">Jev is TypeSafe's decision model. It is asked for every move, with every legal move as a choice. When it gives none, the chess engine plays that move and it is marked.</p>
    <form v-if="!hasKey || editing" class="jev-form" @submit.prevent="saveKey">
      <label class="jev-label" for="jev-key">Your TypeSafe API key</label>
      <div class="jev-row">
        <input id="jev-key" v-model="keyText" class="jev-input" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" />
        <button class="jev-btn" type="submit" :disabled="!keyText.trim()">Save key</button>
        <button v-if="hasKey" class="jev-btn" type="button" @click="editing = false; keyText = ''">Cancel</button>
      </div>
      <p class="jev-small jev-kept">Kept in this browser only, and sent only with each question for Jev.</p>
    </form>
    <div v-else class="jev-row jev-has-key">
      <span class="jev-small">A key is saved in this browser.</span>
      <button class="jev-link" type="button" @click="editing = true">Change it</button>
      <button class="jev-link" type="button" @click="forgetKey">Forget it</button>
    </div>
    <p v-if="keyNote" class="jev-note bad" role="alert">{{ keyNote }}</p>
    <button class="jev-btn jev-go jev-wide" type="button" :disabled="!hasKey" @click="emit('start')">Start against Jev</button>
  </section>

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

    <!-- The whole job first (every file the address names), then the file going now. -->
    <div v-if="progress" class="jev-progress" role="status">
      <div class="jev-line">
        <span class="jev-name">{{ size(doneBytes) }} of {{ size(totalBytes) }}<template v-if="progress.files > 1"> in all</template></span>
        <span class="jev-count"><template v-if="rate">{{ size(rate) }}/s</template><template v-if="left"> · {{ left }} left</template></span>
      </div>
      <span class="jev-bar" role="progressbar" :aria-valuenow="pct" aria-valuemin="0" aria-valuemax="100" :aria-label="`All: ${pct}%`">
        <span class="jev-fill" :style="{ width: `${pct}%` }"></span>
      </span>
      <div class="jev-line jev-small">
        <span>{{ progress.doing }}</span>
        <span v-if="progress.files > 1">File {{ progress.file }} of {{ progress.files }}</span>
      </div>
      <div v-if="progress.files > 1" class="jev-line jev-small">
        <span class="jev-file">{{ progress.name }}</span>
        <span>{{ size(progress.bytes) }} of {{ size(progress.size) }}</span>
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
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { browserPlaces, putAddressOnPigeonFS, type PutFile, type UploadMesh, type UploadProgress } from '@/utils/pigeonfsUpload'
import { jevKey, setJevKey } from '@/utils/jev'

const props = defineProps<{ mesh: UploadMesh }>()
const emit = defineEmits<{ start: [] }>()

// The key: never shown, only whether there is one.
const hasKey = ref(Boolean(jevKey()))
const editing = ref(false)
const keyText = ref('')
const keyNote = ref('')
function saveKey() {
  keyNote.value = setJevKey(keyText.value) ? '' : 'This browser keeps nothing (private browsing?), so the key can’t be saved.'
  hasKey.value = Boolean(jevKey())
  keyText.value = ''
  editing.value = false
}
function forgetKey() {
  setJevKey('')
  hasKey.value = false
  keyNote.value = ''
}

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

// The whole job when its size is known (a dataset's list gives every file's), else the file going now.
const doneBytes = computed(() => progress.value?.allBytes ?? progress.value?.bytes ?? 0)
const totalBytes = computed(() => progress.value?.allSize ?? progress.value?.size ?? 0)
const pct = computed(() => (totalBytes.value ? Math.floor((100 * doneBytes.value) / totalBytes.value) : 0))
/** Time left at the speed of the last few seconds, in words ("about 3 hours"). */
const left = computed(() => {
  if (!rate.value || !totalBytes.value) return ''
  const s = (totalBytes.value - doneBytes.value) / rate.value
  if (s < 90) return 'under 2 minutes'
  if (s < 90 * 60) return `about ${Math.round(s / 60)} minutes`
  if (s < 36 * 3600) return `about ${Math.round(s / 3600)} hour${Math.round(s / 3600) === 1 ? '' : 's'}`
  return `about ${Math.round(s / 86400)} days`
})

function size(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  if (n >= 1e3) return `${Math.round(n / 1e3)} kB`
  return `${n} bytes`
}

function onProgress(p: UploadProgress) {
  const was = progress.value
  // Speed from the whole job's bytes, so it carries on across files (a file's own count starts again at 0).
  const at = p.allBytes ?? p.bytes
  if (!was || (p.allBytes === undefined && was.name !== p.name)) marks = []
  progress.value = p
  const now = Date.now()
  marks.push([now, at])
  while (marks.length > 2 && now - marks[0][0] > 8000) marks.shift()
  const span = now - marks[0][0]
  rate.value = span > 1500 ? Math.max(0, ((at - marks[0][1]) * 1000) / span) : 0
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
/* In the Play panel's column, under the Computer's tabs. */
.jev-tab { display: grid; gap: 18px; min-width: 0; }
.jev { min-width: 0; color: var(--ink); }
.jev-about { margin: 0 0 10px; color: var(--ink-2); font-size: 0.9rem; line-height: 1.45; }
.jev-kept { margin: 6px 0 0; }
.jev-has-key { align-items: baseline; }
.jev-link { padding: 0; border: 0; background: none; color: var(--ink); font: inherit; font-size: 0.85rem; text-decoration: underline; cursor: pointer; }
.jev-link:focus-visible { outline: 2px solid var(--sheen); outline-offset: 2px; }
.jev-wide { width: 100%; margin-top: 12px; }
.jev h2 { margin: 0 0 8px; font-size: 1rem; }
.jev-label { display: block; margin-bottom: 6px; font-size: 0.9rem; color: var(--ink-2); }
.jev-row { display: flex; gap: 8px; flex-wrap: wrap; }
.jev-input {
  flex: 1 1 12rem;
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
.jev-name { font-weight: 600; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.jev-file { overflow-wrap: anywhere; }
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
