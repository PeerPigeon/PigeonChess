import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const panel = readFileSync(new URL('../src/components/JevPanel.vue', import.meta.url), 'utf8')
const job = readFileSync(new URL('../src/utils/uploadJob.ts', import.meta.url), 'utf8')

test('the upload belongs to the page: closing the Jev panel (starting a game) does not stop it', () => {
  assert.doesNotMatch(panel, /onUnmounted/)
  assert.doesNotMatch(panel, /putAddressOnPigeonFS/)
  assert.match(panel, /startUpload\(props\.mesh\)/)
  assert.match(job, /export function stopUpload\(\)/)
  assert.match(job, /^export const uploadBusy = ref\(false\)/m)
})
