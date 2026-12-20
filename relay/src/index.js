// Relais Flipper Remote — Cloudflare Worker + Durable Object (offre gratuite).
//
// GET /                         → page « FlipperLink Web » à ouvrir dans Bluefy (Bluetooth ⇄ relais)
// GET /ws?role=flipper&token=…  → côté Flipper (page Bluefy, plus tard carte ESP32)
// GET /ws?role=glasses&token=…  → côté lunettes (plugin Flipper Remote)
//
// Les deux côtés qui partagent le même jeton se retrouvent dans la même « salle ».
// Protocole identique à FlipperLink et au bridge Python :
//   binaire = un message RPC Flipper complet ; texte = JSON {"t":"status",…}
import { DurableObject } from 'cloudflare:workers'
import page from './page.html'

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(page, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    if (url.pathname === '/ws') {
      const token = url.searchParams.get('token') ?? ''
      const role = url.searchParams.get('role') ?? ''
      if (!TOKEN_RE.test(token)) return new Response('jeton invalide (16 à 128 caractères A-Z a-z 0-9 _ -)', { status: 400 })
      if (role !== 'flipper' && role !== 'glasses') return new Response('role invalide', { status: 400 })
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket attendu', { status: 426 })
      const room = env.ROOMS.get(env.ROOMS.idFromName(token))
      return room.fetch(request)
    }
    if (url.pathname === '/health') return new Response('ok')
    return new Response('introuvable', { status: 404 })
  },
}

const json = o => JSON.stringify(o)
const OFFLINE = { t: 'status', flipper: 'disconnected', name: null, via: 'cloud' }

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    // Répond aux pings sans réveiller l'objet (connexions maintenues pendant l'hibernation)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'))
  }

  peer(role) { return this.ctx.getWebSockets(role)[0] }

  send(ws, data) { try { ws?.send(data) } catch { /* fermé */ } }

  async status() { return (await this.ctx.storage.get('status')) ?? OFFLINE }

  async fetch(request) {
    const role = new URL(request.url).searchParams.get('role')
    // un seul client par rôle : le nouveau remplace l'ancien
    for (const old of this.ctx.getWebSockets(role)) { try { old.close(4000, 'remplacé') } catch { /* */ } }

    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, [role])

    if (role === 'glasses') {
      const flipper = this.peer('flipper')
      this.send(server, json(flipper ? await this.status() : OFFLINE))
      this.send(flipper, json({ t: 'client', on: true }))
    } else {
      await this.ctx.storage.put('status', { ...OFFLINE, flipper: 'connecting' })
      if (this.peer('glasses')) this.send(server, json({ t: 'client', on: true }))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws, message) {
    const role = this.ctx.getTags(ws)[0]
    const other = this.peer(role === 'flipper' ? 'glasses' : 'flipper')

    if (typeof message !== 'string') { this.send(other, message); return } // RPC binaire : transmis tel quel

    let m
    try { m = JSON.parse(message) } catch { return }
    if (role === 'flipper' && m.t === 'status') {
      await this.ctx.storage.put('status', m)
      this.send(other, message)
    } else if (role === 'glasses' && m.t === 'hello') {
      this.send(ws, json(this.peer('flipper') ? await this.status() : OFFLINE))
    } else if (m.t === 'log') {
      this.send(other, message)
    }
  }

  async webSocketClose(ws) { await this.gone(ws) }
  async webSocketError(ws) { await this.gone(ws) }

  async gone(ws) {
    const role = this.ctx.getTags(ws)[0]
    const stillThere = this.ctx.getWebSockets(role).some(s => s !== ws)
    if (stillThere) return // remplacé par un nouveau client du même rôle
    if (role === 'glasses') this.send(this.peer('flipper'), json({ t: 'client', on: false }))
    else {
      await this.ctx.storage.put('status', OFFLINE)
      this.send(this.peer('glasses'), json(OFFLINE))
    }
  }
}
