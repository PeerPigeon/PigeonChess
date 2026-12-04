import { createApp } from 'vue'
import App from './App.vue'
import '@fontsource-variable/archivo/wdth.css'
import './style.css'

createApp(App).mount('#app')

// A page left open (or brought back by Safari from memory) keeps running the
// build it loaded with. It asks for version.json, never from a cache, when it
// starts, when it comes back into view and every minute, and reloads itself
// when a newer build is out: at once in the lobby, or as soon as the game in
// progress ends.
declare const __BUILD__: string
let newerBuild: string | null = null
// Load the page at an address no cache has seen (?v=<build>), so neither
// Safari nor any cache between can hand back the old page. A page already
// loaded at that address does not go round again.
const reloadWhenIdle = () => {
  if (!newerBuild) return
  // Any game in progress, against a person or the computer (App marks the page while one is);
  // a running clock too, for a page from before that mark.
  const inGame = document.documentElement.dataset.inGame === '1' || Boolean(document.querySelector('.table .seat.running'))
  if (inGame) return
  const version = newerBuild.split(',')[0]
  // Once per build (the address loses its ?v= once loaded, so this tab remembers instead).
  try { if (sessionStorage.getItem('pigeonchess:reloaded-for') === version) return; sessionStorage.setItem('pigeonchess:reloaded-for', version) } catch { /* no storage: the ?v= check below */ }
  const url = new URL(location.href)
  if (url.searchParams.get('v') === version) return
  url.searchParams.set('v', version)
  location.replace(url.toString())
}
// The ?v= has done its job once the page is loaded: out of the address, so it is never in a link.
{
  const url = new URL(location.href)
  if (url.searchParams.has('v')) { url.searchParams.delete('v'); history.replaceState(history.state, '', url.toString()) }
}
const checkBuild = async () => {
  try {
    const response = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' })
    if (!response.ok) return
    const { build } = await response.json()
    if (build && build !== __BUILD__) newerBuild = build
  } catch { /* offline: next check */ }
  if (newerBuild) reloadWhenIdle()
}
// (In Loft, Loft keeps the app up to date itself.)
if (import.meta.env.PROD && import.meta.env.MODE !== 'loft') {
  void checkBuild()
  setInterval(checkBuild, 60_000)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void checkBuild() })
  window.addEventListener('pageshow', (event) => { if ((event as PageTransitionEvent).persisted) void checkBuild() })
  setInterval(() => { if (newerBuild) reloadWhenIdle() }, 5_000)
}
