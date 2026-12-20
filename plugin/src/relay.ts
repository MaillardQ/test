// Connexion WebSocket au relais (app iOS FlipperLink ou bridge USB).
// Protocole :
//  - messages binaires : un message RPC Flipper complet (préfixe varint inclus), dans les deux sens
//  - messages texte JSON du relais : {"t":"status","flipper":"connected|disconnected|scanning|connecting","name":"…","via":"ble|usb|mock"}
//  - message texte du plugin : {"t":"hello"} (le relais répond par son statut)

export type FlipperState = 'connected' | 'disconnected' | 'scanning' | 'connecting' | 'unknown'
export type RelayStatus = { relay: 'connecting' | 'open' | 'closed'; flipper: FlipperState; name?: string; via?: string }

export class RelayClient {
  private ws?: WebSocket
  private retry = 0
  private stopped = false
  private timer?: ReturnType<typeof setTimeout>
  private pinger?: ReturnType<typeof setInterval>
  status: RelayStatus = { relay: 'closed', flipper: 'unknown' }

  onBinary: (b: Uint8Array) => void = () => {}
  onStatus: (s: RelayStatus, sessionChanged: boolean) => void = () => {}
  onLog: (m: string) => void = () => {}

  constructor(public url: string) {}

  start() { this.stopped = false; this.connect() }
  stop() { this.stopped = true; clearTimeout(this.timer); this.ws?.close() }
  setUrl(url: string) { this.url = url; this.ws?.close(); if (!this.stopped) { clearTimeout(this.timer); this.connect() } }

  send(b: Uint8Array) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(b)
    else throw new Error('relais non connecté')
  }

  /** Vérifie la connexion (au retour au premier plan) et reconnecte si besoin. */
  ensure() {
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      clearTimeout(this.timer); this.connect()
    }
  }

  private set(p: Partial<RelayStatus>, sessionChanged = false) {
    this.status = { ...this.status, ...p }
    this.onStatus(this.status, sessionChanged)
  }

  private connect() {
    this.set({ relay: 'connecting' })
    let ws: WebSocket
    try { ws = new WebSocket(this.url) } catch (e) { this.onLog('URL invalide : ' + this.url); this.schedule(); return }
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
      this.onLog('relais connecté')
      this.set({ relay: 'open' }, true)
      ws.send(JSON.stringify({ t: 'hello' }))
      // maintient la connexion ouverte à travers le relais cloud
      clearInterval(this.pinger)
      this.pinger = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"t":"ping"}') }, 25000)
    }
    ws.onmessage = ev => {
      if (typeof ev.data === 'string') {
        try {
          const m = JSON.parse(ev.data)
          if (m.t === 'status') {
            const changed = m.flipper !== this.status.flipper
            this.set({ flipper: m.flipper, name: m.name, via: m.via }, changed)
          } else if (m.t === 'log') this.onLog('relais : ' + m.msg)
        } catch { /* ignore */ }
      } else this.onBinary(new Uint8Array(ev.data as ArrayBuffer))
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      clearInterval(this.pinger)
      this.set({ relay: 'closed', flipper: 'unknown' }, true)
      this.schedule()
    }
    ws.onerror = () => this.onLog('erreur WebSocket (' + this.url + ')')
  }

  private schedule() {
    if (this.stopped) return
    const delay = Math.min(10000, 500 * 2 ** this.retry++)
    this.timer = setTimeout(() => this.connect(), delay)
  }
}
