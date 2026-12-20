// Encodeur / décodeur protobuf minimal pour le RPC du Flipper Zero.
// Couvre uniquement les messages utilisés par l'app (voir flipperzero-protobuf).
// Numéros de champs issus de flipper.proto / gui.proto / storage.proto / application.proto / system.proto.

// ---------- Écriture ----------
class Writer {
  private buf: number[] = []
  varint(v: number) {
    v = Math.max(0, Math.floor(v))
    while (v > 0x7f) { this.buf.push((v & 0x7f) | 0x80); v = Math.floor(v / 128) }
    this.buf.push(v)
    return this
  }
  tag(field: number, wire: number) { return this.varint(field * 8 + wire) }
  u32(field: number, v: number) { if (v) { this.tag(field, 0).varint(v) } return this }
  bool(field: number, v: boolean) { if (v) { this.tag(field, 0).varint(1) } return this }
  bytes(field: number, b: Uint8Array) { this.tag(field, 2).varint(b.length); for (const x of b) this.buf.push(x); return this }
  str(field: number, s: string) { if (s) this.bytes(field, new TextEncoder().encode(s)); return this }
  msg(field: number, inner: Writer) { return this.bytes(field, inner.finish()) }
  finish() { return Uint8Array.from(this.buf) }
}
const w = () => new Writer()

// ---------- Lecture ----------
type Field = { n: number; wire: number; v: number; b?: Uint8Array }
function readVarint(b: Uint8Array, p: { i: number }): number {
  let r = 0, mul = 1
  for (;;) {
    if (p.i >= b.length) throw new Error('varint tronqué')
    const x = b[p.i++]
    r += (x & 0x7f) * mul
    if (!(x & 0x80)) return r
    mul *= 128
  }
}
function fields(b: Uint8Array): Field[] {
  const out: Field[] = [], p = { i: 0 }
  while (p.i < b.length) {
    const key = readVarint(b, p), n = Math.floor(key / 8), wire = key & 7
    if (wire === 0) out.push({ n, wire, v: readVarint(b, p) })
    else if (wire === 2) { const len = readVarint(b, p); out.push({ n, wire, v: len, b: b.subarray(p.i, p.i + len) }); p.i += len }
    else if (wire === 5) { p.i += 4 }
    else if (wire === 1) { p.i += 8 }
    else throw new Error('wire type inconnu ' + wire)
  }
  return out
}
const dec = new TextDecoder()
const s = (f?: Field) => (f?.b ? dec.decode(f.b) : '')

// ---------- Enums ----------
export const InputKey = { UP: 0, DOWN: 1, RIGHT: 2, LEFT: 3, OK: 4, BACK: 5 } as const
export const InputType = { PRESS: 0, RELEASE: 1, SHORT: 2, LONG: 3, REPEAT: 4 } as const
export type Key = keyof typeof InputKey

export const STATUS_NAMES: Record<number, string> = {
  0: 'OK', 1: 'ERROR', 2: 'ERROR_DECODE', 3: 'NOT_IMPLEMENTED', 4: 'BUSY',
  5: 'STORAGE_NOT_READY', 7: 'STORAGE_NOT_EXIST', 9: 'STORAGE_DENIED', 14: 'INTERRUPTED',
  15: 'INVALID_PARAMETERS', 16: 'APP_CANT_START', 17: 'APP_SYSTEM_LOCKED',
  21: 'APP_NOT_RUNNING', 22: 'APP_CMD_ERROR',
}

// ---------- Requêtes (contenu du oneof Main.content) ----------
// Chaque requête = [numéro de champ dans Main, sous-message encodé]
export type Request = [number, Uint8Array]
export const Req = {
  ping: (data = new Uint8Array([1, 2, 3, 4])): Request => [5, w().bytes(1, data).finish()],
  powerInfo: (): Request => [44, w().finish()],
  deviceInfo: (): Request => [32, w().finish()],
  storageList: (path: string): Request => [7, w().str(1, path).finish()],
  storageRead: (path: string): Request => [9, w().str(1, path).finish()],
  appStart: (name: string, args: string): Request => [16, w().str(1, name).str(2, args).finish()],
  appExit: (): Request => [47, w().finish()],
  appLoadFile: (path: string): Request => [48, w().str(1, path).finish()],
  appButtonPress: (args: string, index = 0): Request => [49, w().str(1, args).u32(2, index).finish()],
  appButtonRelease: (): Request => [50, w().finish()],
  appGetError: (): Request => [63, w().finish()],
  startScreenStream: (): Request => [20, w().finish()],
  stopScreenStream: (): Request => [21, w().finish()],
  input: (key: number, type: number): Request => [23, w().u32(1, key).u32(2, type).finish()],
  stopSession: (): Request => [19, w().finish()],
}

/** Encode un PB.Main complet, préfixé par sa longueur (varint), prêt à envoyer. */
export function encodeMain(commandId: number, req: Request, hasNext = false): Uint8Array {
  const body = w().u32(1, commandId).bool(3, hasNext).bytes(req[0], req[1]).finish()
  return concat(w().varint(body.length).finish(), body)
}
function concat(a: Uint8Array, b: Uint8Array) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o }

// ---------- Réponses ----------
export type FileEntry = { name: string; isDir: boolean; size: number; data?: Uint8Array }
export type Decoded = {
  commandId: number
  status: number
  hasNext: boolean
  kind: string
  // contenus possibles
  frame?: { data: Uint8Array; orientation: number }
  kv?: { key: string; value: string }
  files?: FileEntry[]
  appState?: number
  errorText?: string
  errorCode?: number
}

function decodeFile(b: Uint8Array): FileEntry {
  const f = fields(b)
  const get = (n: number) => f.find(x => x.n === n)
  return { isDir: (get(1)?.v ?? 0) === 1, name: s(get(2)), size: get(3)?.v ?? 0, data: get(4)?.b }
}

const KIND: Record<number, string> = {
  4: 'empty', 6: 'ping', 33: 'deviceInfo', 45: 'powerInfo', 8: 'storageList', 10: 'storageRead',
  22: 'screenFrame', 58: 'appState', 64: 'appError', 19: 'stopSession',
}

/** Décode le corps d'un PB.Main (sans le préfixe de longueur). */
export function decodeMain(body: Uint8Array): Decoded {
  const f = fields(body)
  const d: Decoded = { commandId: 0, status: 0, hasNext: false, kind: 'empty' }
  for (const x of f) {
    if (x.n === 1) d.commandId = x.v
    else if (x.n === 2) d.status = x.v
    else if (x.n === 3) d.hasNext = x.v !== 0
    else if (x.wire === 2 && x.b) {
      d.kind = KIND[x.n] ?? `field${x.n}`
      const sub = fields(x.b)
      const g = (n: number) => sub.find(y => y.n === n)
      switch (x.n) {
        case 22: d.frame = { data: g(1)?.b ?? new Uint8Array(), orientation: g(2)?.v ?? 0 }; break
        case 33: case 45: d.kv = { key: s(g(1)), value: s(g(2)) }; break
        case 8: d.files = sub.filter(y => y.n === 1 && y.b).map(y => decodeFile(y.b!)); break
        case 10: d.files = g(1)?.b ? [decodeFile(g(1)!.b!)] : []; break
        case 58: d.appState = g(1)?.v ?? 0; break
        case 64: d.errorCode = g(1)?.v ?? 0; d.errorText = s(g(2)); break
      }
    }
  }
  return d
}

/**
 * Découpe un flux d'octets en messages PB.Main (préfixe varint).
 * Les relais envoient déjà des messages entiers, mais on reste robuste aux fragments.
 */
export class FrameSplitter {
  private buf = new Uint8Array(0)
  push(chunk: Uint8Array): Uint8Array[] {
    this.buf = concat(this.buf, chunk)
    const out: Uint8Array[] = []
    for (;;) {
      const p = { i: 0 }
      let len: number
      try { len = readVarint(this.buf, p) } catch { break }
      if (this.buf.length < p.i + len) break
      out.push(this.buf.slice(p.i, p.i + len))
      this.buf = this.buf.slice(p.i + len)
    }
    return out
  }
  reset() { this.buf = new Uint8Array(0) }
}
