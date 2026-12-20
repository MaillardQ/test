// Exécute le script de page.html dans Node avec un faux DOM et un faux Bluetooth « Flipper ».
// Le faux Flipper BLE relaie vers le bridge Python --mock (ws://127.0.0.1:8765) en découpant
// les indications en petits paquets et en appliquant un contrôle de flux strict.
// Usage : node page-harness.mjs http://127.0.0.1:8787 <jeton>
import { readFileSync } from 'node:fs'

const [origin, token] = process.argv.slice(2)
const html = readFileSync(new URL('../src/page.html', import.meta.url), 'utf8')
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1]

// ---------- faux DOM ----------
const els = {}
const el = id => (els[id] ??= { id, textContent: '', className: '', children: [], onclick: null,
  get childElementCount() { return this.children.length }, get lastElementChild() { const c = this.children; return c[c.length - 1] && { remove: () => c.pop() } },
  prepend(c) { this.children.unshift(c) } })
globalThis.document = {
  getElementById: el, createElement: () => ({ textContent: '' }),
  addEventListener() {}, visibilityState: 'visible',
}
const store = { 'flipperlink.token': token }
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v } }
const u = new URL(origin)
globalThis.location = { protocol: u.protocol, host: u.host }
globalThis.alert = m => console.log('[alert]', m)
globalThis.confirm = () => true

// ---------- faux Flipper BLE → bridge --mock ----------
const bridge = new WebSocket('ws://127.0.0.1:8765')
bridge.binaryType = 'arraybuffer'
await new Promise(r => (bridge.onopen = r))
let maxWrite = 0, writes = 0, freeViolations = 0, freeNow = 300
class Char {
  constructor(uuid) { this.uuid = uuid; this.ls = [] }
  addEventListener(_, f) { this.ls.push(f) }
  emit(bytes) { const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.ls.forEach(f => f({ target: { value } })) }
  async startNotifications() { return this }
  async readValue() { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, freeNow, false); return new DataView(b.buffer) }
  async writeValueWithoutResponse(part) {
    writes++; maxWrite = Math.max(maxWrite, part.length)
    if (part.length > freeNow) freeViolations++
    freeNow -= part.length
    bridge.send(part)
    // le Flipper libère son tampon un peu plus tard
    setTimeout(() => { freeNow = 300; const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, 300, false); chars.flow.emit(b) }, 5)
  }
}
const chars = {
  tx: new Char('19ed82ae-ed21-4c9d-4145-228e61fe0000'),
  rx: new Char('19ed82ae-ed21-4c9d-4145-228e62fe0000'),
  flow: new Char('19ed82ae-ed21-4c9d-4145-228e63fe0000'),
}
bridge.onmessage = ev => {
  if (typeof ev.data === 'string') return
  const all = new Uint8Array(ev.data)
  for (let i = 0; i < all.length; i += 20) chars.tx.emit(all.slice(i, i + 20)) // paquets BLE de 20 octets
}
const device = {
  name: 'Flipper Harness', addEventListener() {},
  gatt: { connected: true, async connect() { return { async getPrimaryService() {
    return { async getCharacteristic(uuid) { return Object.values(chars).find(c => c.uuid === uuid) } }
  } } } },
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { bluetooth: { async requestDevice() { return device } }, clipboard: { writeText: async () => {} } } })

// ---------- lancement du script de la page ----------
new Function(script)()
await new Promise(r => setTimeout(r, 300))
await els.connect.onclick()
console.log('[harness] page connectée au faux Flipper BLE')
setInterval(() => {
  console.log(`[harness] écritures BLE=${writes} max=${maxWrite} o, dépassements du contrôle de flux=${freeViolations}, état=${el('st-ble').textContent} / relais=${el('st-ws').textContent} / lunettes=${el('st-glasses').textContent}`)
}, 2000)
