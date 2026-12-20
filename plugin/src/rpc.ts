// Client RPC Flipper Zero, indépendant du transport (WebSocket vers le relais).
import { decodeMain, encodeMain, FrameSplitter, InputKey, InputType, Req, STATUS_NAMES } from './proto'
import type { Decoded, FileEntry, Key, Request } from './proto'

export class RpcError extends Error {
  constructor(public status: number, msg?: string) { super(msg ?? STATUS_NAMES[status] ?? `status ${status}`) }
}

type Pending = { parts: Decoded[]; resolve: (d: Decoded[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export class FlipperRpc {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private splitter = new FrameSplitter()
  private appStateWaiters: ((s: number) => void)[] = []

  onFrame: (data: Uint8Array, orientation: number) => void = () => {}
  onLog: (msg: string) => void = () => {}

  constructor(private send: (bytes: Uint8Array) => void) {}

  /** À appeler à chaque nouvelle session (reconnexion relais ou Flipper). */
  reset(reason = 'session réinitialisée') {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)) }
    this.pending.clear()
    this.splitter.reset()
    this.nextId = 1
  }

  /** Octets reçus du relais. */
  feed(bytes: Uint8Array) {
    for (const body of this.splitter.push(bytes)) {
      let d: Decoded
      try { d = decodeMain(body) } catch (e) { this.onLog('décodage: ' + (e as Error).message); continue }
      if (d.kind === 'screenFrame' && d.frame) { this.onFrame(d.frame.data, d.frame.orientation); continue }
      if (d.kind === 'appState' && d.appState !== undefined) {
        const w = this.appStateWaiters.splice(0); w.forEach(f => f(d.appState!))
        if (!this.pending.has(d.commandId)) continue
      }
      const p = this.pending.get(d.commandId)
      if (!p) continue
      p.parts.push(d)
      if (d.hasNext) continue
      clearTimeout(p.timer)
      this.pending.delete(d.commandId)
      if (d.status !== 0) p.reject(new RpcError(d.status))
      else p.resolve(p.parts)
    }
  }

  request(req: Request, timeoutMs = 5000): Promise<Decoded[]> {
    const id = this.nextId
    this.nextId = this.nextId >= 60000 ? 1 : this.nextId + 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('délai dépassé')) }, timeoutMs)
      this.pending.set(id, { parts: [], resolve, reject, timer })
      this.send(encodeMain(id, req))
    })
  }

  private waitAppState(timeoutMs: number): Promise<number | null> {
    return new Promise(res => {
      const t = setTimeout(() => { this.appStateWaiters = this.appStateWaiters.filter(f => f !== cb); res(null) }, timeoutMs)
      const cb = (s: number) => { clearTimeout(t); res(s) }
      this.appStateWaiters.push(cb)
    })
  }

  // ---------- Fonctions de haut niveau ----------
  async ping() { await this.request(Req.ping(), 3000) }

  async powerInfo(): Promise<Record<string, string>> {
    const parts = await this.request(Req.powerInfo())
    return Object.fromEntries(parts.filter(p => p.kv).map(p => [p.kv!.key, p.kv!.value]))
  }

  async deviceInfo(): Promise<Record<string, string>> {
    const parts = await this.request(Req.deviceInfo())
    return Object.fromEntries(parts.filter(p => p.kv).map(p => [p.kv!.key, p.kv!.value]))
  }

  async list(path: string): Promise<FileEntry[]> {
    const parts = await this.request(Req.storageList(path), 8000)
    return parts.flatMap(p => p.files ?? [])
  }

  async read(path: string): Promise<Uint8Array> {
    const parts = await this.request(Req.storageRead(path), 20000)
    const chunks = parts.flatMap(p => (p.files ?? []).map(f => f.data ?? new Uint8Array()))
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
    let o = 0; for (const c of chunks) { out.set(c, o); o += c.length }
    return out
  }

  /** Appui bouton, comme un doigt sur le Flipper : PRESS → SHORT/LONG → RELEASE. */
  async key(k: Key, long = false) {
    const key = InputKey[k]
    await this.request(Req.input(key, InputType.PRESS))
    await this.request(Req.input(key, long ? InputType.LONG : InputType.SHORT))
    await this.request(Req.input(key, InputType.RELEASE))
  }

  async startStream() { await this.request(Req.startScreenStream()) }
  async stopStream() { try { await this.request(Req.stopScreenStream()) } catch { /* déjà arrêté */ } }

  private async appExit() { try { await this.request(Req.appExit()) } catch { /* app déjà fermée */ } }

  private async lastAppError(): Promise<string> {
    try {
      const [d] = await this.request(Req.appGetError(), 2000)
      const t = d.errorText || ''
      if (/region/i.test(t)) return 'fréquence interdite (région)'
      if (/not found/i.test(t)) return 'introuvable'
      return t
    } catch { return '' }
  }

  /** Lance une app Flipper en mode RPC et charge un fichier. */
  private async openInRpc(app: string, path: string) {
    const started = this.waitAppState(3000)
    await this.request(Req.appStart(app, 'RPC'), 8000)
    await started // l'app signale qu'elle est prête (timeout toléré sur anciens firmwares)
    await this.request(Req.appLoadFile(path), 8000)
  }

  /** Émet un fichier .sub (Sub-GHz). Le firmware applique le verrou régional. */
  async subghzTransmit(path: string, holdMs = 600) {
    try {
      await this.openInRpc('Sub-GHz', path)
      try { await this.request(Req.appButtonPress('', 0)) }
      catch (e) { const t = await this.lastAppError(); throw new Error(t || (e as Error).message) }
      await sleep(holdMs)
      await this.request(Req.appButtonRelease())
    } finally { await this.appExit() }
  }

  /** Émet un signal nommé d'un fichier .ir (Infrarouge). */
  async irSend(path: string, signal: string, holdMs = 250) {
    try {
      await this.openInRpc('Infrared', path)
      try { await this.request(Req.appButtonPress(signal, 0)) }
      catch (e) { const t = await this.lastAppError(); throw new Error(t || (e as Error).message) }
      await sleep(holdMs)
      await this.request(Req.appButtonRelease())
    } finally { await this.appExit() }
  }
}

/** Extrait les noms de signaux d'un fichier .ir du Flipper. */
export function parseIrSignals(text: string): string[] {
  const names: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^name:\s*(.+?)\s*$/.exec(line)
    if (m && !names.includes(m[1])) names.push(m[1])
  }
  return names
}
