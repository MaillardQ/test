import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { FlipperGlassesApp } from './glasses'
import type { AppView } from './glasses'
import type { Key } from './proto'
import { drawFrame } from './screen'
import './style.css'

const DEFAULT_URL = 'ws://127.0.0.1:8765'
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const bridge = await waitForEvenAppBridge()
const saved = (await bridge.getLocalStorage('relayUrl').catch(() => '')) || DEFAULT_URL

const app = new FlipperGlassesApp(bridge, saved)

// ---------- Écran téléphone ----------
const urlInput = $<HTMLInputElement>('relay-url')
urlInput.value = saved
$('save-url').addEventListener('click', async () => {
  const url = urlInput.value.trim() || DEFAULT_URL
  await bridge.setLocalStorage('relayUrl', url)
  app.relay.setUrl(url)
  log('relais → ' + url)
})
$('reset-url').addEventListener('click', () => { urlInput.value = DEFAULT_URL })

document.querySelectorAll<HTMLButtonElement>('[data-key]').forEach(b => {
  let timer: ReturnType<typeof setTimeout> | undefined, long = false
  b.addEventListener('pointerdown', () => { long = false; timer = setTimeout(() => { long = true; app.press(b.dataset.key as Key, true) }, 600) })
  b.addEventListener('pointerup', () => { clearTimeout(timer); if (!long) app.press(b.dataset.key as Key) })
  b.addEventListener('pointerleave', () => clearTimeout(timer))
})

const preview = $<HTMLCanvasElement>('preview').getContext('2d')!
const logEl = $('log')
function log(m: string) {
  console.info('[flipper-remote] ' + m)
  const line = document.createElement('div')
  line.textContent = new Date().toLocaleTimeString('fr-FR') + '  ' + m
  logEl.prepend(line)
  while (logEl.childElementCount > 60) logEl.lastElementChild?.remove()
}

const PAGES: Record<string, string> = { home: 'Menu', browse: 'Fichiers', signals: 'Signaux IR', remote: 'Télécommande', info: 'Infos' }
let lastDrawn: Uint8Array | undefined
function render(v: AppView) {
  const r = v.relay
  const relayTxt = r.relay === 'open' ? 'connecté' : r.relay === 'connecting' ? 'connexion…' : 'hors ligne'
  const flipTxt = { connected: 'connecté', disconnected: 'déconnecté', scanning: 'recherche…', connecting: 'connexion…', unknown: '—' }[r.flipper]
  $('st-relay').textContent = relayTxt + (r.via ? ` (${r.via})` : '')
  $('st-relay').className = r.relay === 'open' ? 'ok' : 'ko'
  $('st-flipper').textContent = (r.name ? r.name + ' · ' : '') + flipTxt
  $('st-flipper').className = r.flipper === 'connected' ? 'ok' : 'ko'
  $('st-battery').textContent = v.battery ?? '—'
  $('st-page').textContent = PAGES[v.page] ?? v.page
  if (v.lastFrame && v.lastFrame.data !== lastDrawn) { lastDrawn = v.lastFrame.data; drawFrame(preview, v.lastFrame.data, v.lastFrame.orientation, 2) }
}

app.onView = render
app.onLog = log
render({ relay: app.relay.status, page: 'home', message: '' })
await app.start()
log('plugin démarré')
