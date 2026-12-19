<template>
  <!-- /jev only, the Jev tab under Play → Computer: play against Jev (TypeSafe's model, with your own key, kept in
       this browser), and put a file at a web address (a Hugging Face file, dataset or folder) on PigeonFS. -->
  <div class="jev-tab">
  <section class="jev" aria-labelledby="jev-play-title">
    <h2 id="jev-play-title">Play against Jev</h2>
    <p class="jev-about">Jev is TypeSafe's decision model. It is asked for every move. When it gives no move, the chess engine plays that move and it is marked.</p>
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
    <div class="jev-modes" role="radiogroup" aria-labelledby="jev-mode-title">
      <span id="jev-mode-title" class="jev-label">How Jev is asked</span>
      <label class="jev-mode"><input v-model="mode" type="radio" value="choice" @change="saveMode" /> <span><strong>One question</strong> “Which move is best?”, with every legal move as a choice. Jev's pick is played.</span></label>
      <label class="jev-mode"><input v-model="mode" type="radio" value="steps" @change="saveMode" /> <span><strong>Each move on its own</strong> (TypeSafe's advice): two yes/no questions about every move (does it give material away; is it good). The page plays the move Jev rates best.</span></label>
      <label class="jev-mode"><input v-model="mode" type="radio" value="guarded" @change="saveMode" /> <span><strong>Rules first, then Jev</strong>: the page plays a mate in one and leaves out moves that give material away or allow a mate in one (counting only, one reply ahead, no engine). Jev rates the rest on development, center, king safety and overall, and the best is played.</span></label>
    </div>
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
import { computed, ref } from 'vue'
import type { UploadMesh } from '@/utils/pigeonfsUpload'
import { stopUpload, startUpload, uploadAddress, uploadBad, uploadBusy, uploadDone, uploadDoneBytes, uploadNote, uploadProgress, uploadRate, uploadAverage, uploadTotalBytes } from '@/utils/uploadJob'
import { jevKey, jevMode, setJevKey, setJevMode, type JevMode } from '@/utils/jev'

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
const mode = ref<JevMode>(jevMode())
function saveMode() { setJevMode(mode.value) }

function forgetKey() {
  setJevKey('')
  hasKey.value = false
  keyNote.value = ''
}

// The upload belongs to the page (uploadJob.ts): starting a game hides this panel and it carries on.
const address = uploadAddress
const busy = uploadBusy
const progress = uploadProgress
const note = uploadNote
const bad = uploadBad
const done = uploadDone
const rate = uploadRate
const average = uploadAverage
const doneBytes = uploadDoneBytes
const totalBytes = uploadTotalBytes
const pct = computed(() => (totalBytes.value ? Math.floor((100 * doneBytes.value) / totalBytes.value) : 0))
/**
 * Time left in words ("about 3 hours"), at this run's average speed (Dec 19: the last few seconds' speed,
 * bursty, kept saying "about 2 hours" for hours). Nothing until a minute of sending.
 */
const left = computed(() => {
  if (!average.value || !totalBytes.value) return ''
  const s = (totalBytes.value - doneBytes.value) / average.value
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

function start() { void startUpload(props.mesh) }
function stop() { stopUpload() }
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
.jev-modes { display: grid; gap: 8px; margin: 12px 0; }
.jev-mode { display: flex; gap: 8px; align-items: flex-start; font-size: 0.9em; line-height: 1.4; cursor: pointer; }
.jev-mode input { margin-top: 3px; flex: none; }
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
