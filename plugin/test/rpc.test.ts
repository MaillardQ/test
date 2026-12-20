// Test bout en bout du client RPC contre le bridge (lancer d'abord : python bridge/flipper_bridge.py --mock)
import { RelayClient } from '../src/relay'
import { FlipperRpc, parseIrSignals } from '../src/rpc'
import { pixelOn } from '../src/screen'

const url = process.env.RELAY_URL ?? 'ws://127.0.0.1:8765'
let failed = 0
const ok = (cond: unknown, name: string) => { console.log((cond ? '✓ ' : '✗ ') + name); if (!cond) failed++ }

const relay = new RelayClient(url)
const rpc = new FlipperRpc(b => relay.send(b))
relay.onBinary = b => rpc.feed(b)
const ready = new Promise<void>(res => {
  relay.onStatus = (s, changed) => { if (changed) rpc.reset(); if (s.relay === 'open' && s.flipper === 'connected') res() }
})
relay.start()
await ready
ok(true, `relais + Flipper connectés (${relay.status.name}, via ${relay.status.via})`)

await rpc.ping(); ok(true, 'ping')

const p = await rpc.powerInfo()
ok(p.charge_level === '87', 'powerInfo multi-parties (has_next) : ' + JSON.stringify(p))

const root = await rpc.list('/ext/subghz')
ok(root.some(f => f.name === 'Garage.sub' && !f.isDir) && root.some(f => f.name === 'Voiture' && f.isDir), `list /ext/subghz (${root.length} entrées)`)
const many = await rpc.list('/ext/subghz/Tests')
ok(many.length === 25, `list paginé côté Flipper (${many.length} fichiers)`)

const ir = new TextDecoder().decode(await rpc.read('/ext/infrared/TV_Salon.ir'))
const sigs = parseIrSignals(ir)
ok(sigs.join(',') === 'Power,Vol_up,Vol_dn,Mute,Ch_next', 'read + parse .ir : ' + sigs.join(','))

try { await rpc.list('/ext/nope'); ok(false, 'erreur stockage') } catch (e) { ok(/NOT_EXIST/.test((e as Error).message), 'erreur stockage remontée : ' + (e as Error).message) }

await rpc.subghzTransmit('/ext/subghz/Garage.sub', 100); ok(true, 'émission Sub-GHz')
try { await rpc.subghzTransmit('/ext/subghz/Bloque_region.sub', 100); ok(false, 'verrou régional') }
catch (e) { ok(/région/.test((e as Error).message), 'verrou régional remonté : ' + (e as Error).message) }
await rpc.irSend('/ext/infrared/TV_Salon.ir', 'Vol_up'); ok(true, 'émission IR Vol_up')

// miroir d'écran + navigation
let frames = 0, last: Uint8Array | undefined
rpc.onFrame = d => { frames++; last = d }
await rpc.startStream()
await new Promise(r => setTimeout(r, 500))
ok(frames >= 1 && last?.length === 1024, `trame écran reçue (${frames}, ${last?.length} octets)`)
const highlightedRow = (d: Uint8Array) => [2, 17, 32, 47].findIndex(y => pixelOn(d, 1, y + 6))
const before = highlightedRow(last!)
await rpc.key('DOWN'); await new Promise(r => setTimeout(r, 500))
const after = highlightedRow(last!)
ok(after === before + 1, `DOWN déplace la sélection (ligne ${before} → ${after})`)
await rpc.key('OK'); await rpc.key('BACK'); ok(true, 'OK puis BACK')
await rpc.stopStream()

// reconnexion : les requêtes en cours sont rejetées proprement
const pending = rpc.request([5, new Uint8Array()], 2000).catch(e => (e as Error).message)
rpc.reset('test reset')
ok((await pending) === 'test reset', 'reset rejette les requêtes en cours')

relay.stop()
console.log(failed ? `\n${failed} échec(s)` : '\nTous les tests passent')
process.exit(failed ? 1 : 0)
