// Interface sur les lunettes G2 : menus, navigateur Sub-GHz / Infrarouge, télécommande avec miroir d'écran.
import {
  CreateStartUpPageContainer, ImageContainerProperty, ImageRawDataUpdate, ImageRawDataUpdateResult, ListContainerProperty,
  ListItemContainerProperty, MenuContainerProperty, MenuItemProperty, OsEventTypeList, RebuildPageContainer,
  StartUpPageCreateResult, TextContainerProperty, TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk'
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk'
import { FlipperRpc, parseIrSignals } from './rpc'
import type { Key, FileEntry } from './proto'
import { RelayClient } from './relay'
import type { RelayStatus } from './relay'
import { frameKey, frameToPng } from './screen'

const W = 576, H = 288
const TITLE_H = 44
const IMG_W = 256, IMG_H = 128 // écran Flipper ×2 (limite conteneur image : 288×144)
const MAX_ITEMS = 20
const PAGE_SIZE = 18 // + « Retour » + « Suite »
const ITEM_MAX = 60

type Browse = { kind: 'subghz' | 'ir'; path: string; entries: FileEntry[]; page: number }
type Signals = { file: string; signals: string[]; page: number }
type Page =
  | { id: 'home' }
  | { id: 'browse'; b: Browse }
  | { id: 'signals'; s: Signals }
  | { id: 'remote' }
  | { id: 'info'; text: string }

const ROOTS = { subghz: { path: '/ext/subghz', ext: '.sub', label: 'Sub-GHz' }, ir: { path: '/ext/infrared', ext: '.ir', label: 'Infrarouge' } }
const HOME_ITEMS = ['Télécommande (écran Flipper)', 'Sub-GHz', 'Infrarouge', 'Infos Flipper']
const MENU = { HOME: 1, AXIS: 2, OK_LONG: 3, BACK_LONG: 4 }

const trunc = (s: string, n = ITEM_MAX) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p
const stripExt = (n: string) => n.replace(/\.(sub|ir)$/i, '')

export type AppView = {
  relay: RelayStatus
  battery?: string
  page: string
  message: string
  lastFrame?: { data: Uint8Array; orientation: number }
}

export class FlipperGlassesApp {
  readonly relay: RelayClient
  readonly rpc: FlipperRpc
  private page: Page = { id: 'home' }
  private started = false
  private axis: 'v' | 'h' = 'v'
  private keyQueue: Promise<void> = Promise.resolve()
  private queued = 0
  private armed: { index: number; at: number } | null = null
  private busy = false
  private battery?: string
  private message = ''
  // miroir d'écran
  private latest?: { data: Uint8Array; orientation: number; key: string }
  private shownKey = ''
  private pushing = false

  onView: (v: AppView) => void = () => {}
  onLog: (m: string) => void = () => {}

  constructor(private bridge: EvenAppBridge, relayUrl: string) {
    this.relay = new RelayClient(relayUrl)
    this.rpc = new FlipperRpc(b => this.relay.send(b))
    this.rpc.onLog = m => this.log(m)
    this.relay.onLog = m => this.log(m)
    this.relay.onBinary = b => this.rpc.feed(b)
    this.relay.onStatus = (s, changed) => {
      if (changed) this.rpc.reset()
      if (s.flipper === 'connected' && changed) this.afterConnect()
      this.refreshTitle()
      this.emit()
    }
    this.rpc.onFrame = (data, orientation) => {
      this.latest = { data, orientation, key: frameKey(data, orientation) }
      this.emit()
      void this.pumpImage()
    }
  }

  private log(m: string) { this.onLog(m) }
  private emit() {
    this.onView({ relay: this.relay.status, battery: this.battery, page: this.page.id, message: this.message, lastFrame: this.latest })
  }
  private get flipperOk() { return this.relay.status.relay === 'open' && this.relay.status.flipper === 'connected' }

  async start() {
    this.bridge.onEvenHubEvent(e => { void this.onEvent(e) })
    this.relay.start()
    await this.showHome(true)
  }

  private async afterConnect() {
    try { await this.rpc.ping(); await this.refreshBattery() } catch (e) { this.log('ping : ' + (e as Error).message) }
    if (this.page.id === 'remote') { try { await this.rpc.startStream() } catch { /* */ } }
  }

  private async refreshBattery() {
    try {
      const p = await this.rpc.powerInfo()
      const k = Object.keys(p).find(k => /charge[._]level/.test(k))
      this.battery = k ? p[k] + '%' : undefined
    } catch { /* firmware ancien */ }
    this.refreshTitle(); this.emit()
  }

  // ---------- Construction des pages ----------
  private statusLine(): string {
    const s = this.relay.status
    if (s.relay !== 'open') return '○ relais hors ligne'
    if (s.flipper !== 'connected') return s.flipper === 'scanning' || s.flipper === 'connecting' ? '◁ recherche du Flipper…' : '○ Flipper déconnecté'
    return `● ${s.name ?? 'Flipper'}${this.battery ? '  batt. ' + this.battery : ''}`
  }

  private titleText(): string {
    switch (this.page.id) {
      case 'home': return `FLIPPER ZERO   ${this.statusLine()}`
      case 'browse': {
        const b = this.page.b, rel = b.path.slice(ROOTS[b.kind].path.length) || '/'
        return trunc(`${ROOTS[b.kind].label} ${rel}${this.message ? '  ' + this.message : ''}`, 56)
      }
      case 'signals': return trunc(`${stripExt(base(this.page.s.file))}${this.message ? '  ' + this.message : ''}`, 56)
      case 'remote': return `${this.axis === 'v' ? '▲▼' : '◀▶'}  ${this.statusLine()}${this.message ? '  ' + this.message : ''}`
      case 'info': return 'INFOS  (tap ou 2× tap : retour)'
    }
  }

  private title(capture: boolean) {
    return new TextContainerProperty({
      xPosition: 0, yPosition: 0, width: W, height: TITLE_H, borderWidth: 0, paddingLength: 6,
      containerID: 1, containerName: 'title', content: this.titleText(), isEventCapture: capture ? 1 : 0,
    })
  }

  private list(items: string[]) {
    const names = items.slice(0, MAX_ITEMS).map(i => trunc(i))
    return new ListContainerProperty({
      xPosition: 0, yPosition: TITLE_H + 4, width: W, height: H - TITLE_H - 4, borderWidth: 0, paddingLength: 4,
      containerID: 2, containerName: 'list', isEventCapture: 1,
      itemContainer: new ListItemContainerProperty({ itemCount: names.length, itemWidth: W - 8, isItemSelectBorderEn: 1, itemName: names }),
    })
  }

  private async render(first = false) {
    let textObject: TextContainerProperty[] = []
    let listObject: ListContainerProperty[] = []
    let imageObject: ImageContainerProperty[] = []
    let menuObject: MenuContainerProperty | undefined

    switch (this.page.id) {
      case 'home': textObject = [this.title(false)]; listObject = [this.list(HOME_ITEMS)]; break
      case 'browse': textObject = [this.title(false)]; listObject = [this.list(this.browseItems(this.page.b))]; break
      case 'signals': textObject = [this.title(false)]; listObject = [this.list(this.signalItems(this.page.s))]; break
      case 'info':
        textObject = [this.title(false), new TextContainerProperty({
          xPosition: 0, yPosition: TITLE_H + 4, width: W, height: H - TITLE_H - 4, paddingLength: 6,
          containerID: 4, containerName: 'body', content: trunc(this.page.text, 990), isEventCapture: 1,
        })]
        break
      case 'remote':
        textObject = [this.title(true), new TextContainerProperty({
          xPosition: 0, yPosition: TITLE_H + IMG_H + 32, width: W, height: H - (TITLE_H + IMG_H + 32), paddingLength: 6,
          containerID: 4, containerName: 'hint', textColor: 2,
          content: 'glisser : flèches · tap : OK · 2× tap : Retour · appui long : ▲▼/◀▶',
        })]
        imageObject = [new ImageContainerProperty({
          xPosition: (W - IMG_W) / 2, yPosition: TITLE_H + 16, width: IMG_W, height: IMG_H, containerID: 3, containerName: 'screen',
        })]
        menuObject = new MenuContainerProperty({ menuItems: [
          new MenuItemProperty({ itemID: MENU.HOME, itemName: 'Menu principal' }),
          new MenuItemProperty({ itemID: MENU.AXIS, itemName: 'Basculer ▲▼ / ◀▶' }),
          new MenuItemProperty({ itemID: MENU.OK_LONG, itemName: 'OK (appui long)' }),
          new MenuItemProperty({ itemID: MENU.BACK_LONG, itemName: 'Retour (appui long)' }),
        ] })
        break
    }

    const containerTotalNum = textObject.length + listObject.length + imageObject.length
    const payload = { containerTotalNum, textObject, listObject, imageObject, ...(menuObject ? { menuObject } : {}) }

    if (first || !this.started) {
      const r = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(payload))
      if (r !== StartUpPageCreateResult.success) this.log('création de page refusée : ' + r)
      else this.started = true
    } else {
      const ok = await this.bridge.rebuildPageContainer(new RebuildPageContainer(payload))
      if (!ok) this.log('reconstruction de page refusée')
    }
    if (this.page.id === 'remote') { this.shownKey = ''; void this.pumpImage() }
    this.emit()
  }

  private refreshTitle() {
    if (!this.started) return
    void this.bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: 1, containerName: 'title', content: this.titleText() }))
  }

  private flash(msg: string, ms = 2500) {
    this.message = msg; this.refreshTitle(); this.emit()
    setTimeout(() => { if (this.message === msg) { this.message = ''; this.refreshTitle(); this.emit() } }, ms)
  }

  // ---------- Navigation ----------
  private async go(p: Page) {
    const wasRemote = this.page.id === 'remote'
    this.page = p; this.message = ''; this.armed = null
    if (wasRemote && p.id !== 'remote') void this.rpc.stopStream()
    await this.render()
  }

  async showHome(first = false) { this.page = { id: 'home' }; await this.render(first) }

  private browseItems(b: Browse): string[] {
    const start = b.page * PAGE_SIZE
    const slice = b.entries.slice(start, start + PAGE_SIZE)
    const items = ['◀ Retour', ...slice.map(e => (e.isDir ? '▷ ' + e.name : stripExt(e.name)))]
    if (b.entries.length === 0) items.push('(dossier vide)')
    if (start + PAGE_SIZE < b.entries.length) items.push(`▶ Suite (${b.page + 2}/${Math.ceil(b.entries.length / PAGE_SIZE)})`)
    return items
  }

  private signalItems(s: Signals): string[] {
    const start = s.page * PAGE_SIZE
    const items = ['◀ Retour', ...s.signals.slice(start, start + PAGE_SIZE)]
    if (start + PAGE_SIZE < s.signals.length) items.push(`▶ Suite (${s.page + 2}/${Math.ceil(s.signals.length / PAGE_SIZE)})`)
    return items
  }

  private async openDir(kind: 'subghz' | 'ir', path: string) {
    if (!this.flipperOk) return this.flash('× Flipper non connecté')
    try {
      const all = await this.rpc.list(path)
      const ext = ROOTS[kind].ext
      const entries = all
        .filter(e => !e.name.startsWith('.') && (e.isDir ? e.name !== 'assets' : e.name.toLowerCase().endsWith(ext)))
        .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      await this.go({ id: 'browse', b: { kind, path, entries, page: 0 } })
    } catch (e) { this.flash('× ' + (e as Error).message) }
  }

  private async openSignals(file: string) {
    try {
      const text = new TextDecoder().decode(await this.rpc.read(file))
      const signals = parseIrSignals(text)
      if (!signals.length) return this.flash('× aucun signal')
      await this.go({ id: 'signals', s: { file, signals, page: 0 } })
    } catch (e) { this.flash('× ' + (e as Error).message) }
  }

  private async showInfo() {
    if (!this.flipperOk) return this.flash('× Flipper non connecté')
    const lines: string[] = []
    try {
      const d = await this.rpc.deviceInfo()
      const pick = (re: RegExp) => Object.entries(d).find(([k]) => re.test(k))?.[1]
      lines.push(`Nom : ${pick(/hardware[._]name$/) ?? this.relay.status.name ?? '?'}`)
      lines.push(`Firmware : ${pick(/firmware[._]version$/) ?? '?'} (${pick(/firmware[._]branch$/) ?? ''})`)
      lines.push(`Région : ${pick(/hardware[._]region[._]provisioned$/) ?? pick(/region/) ?? '?'}`)
    } catch (e) { lines.push('Infos appareil : ' + (e as Error).message) }
    try {
      const p = await this.rpc.powerInfo()
      const pick = (re: RegExp) => Object.entries(p).find(([k]) => re.test(k))?.[1]
      lines.push(`Batterie : ${pick(/charge[._]level/) ?? '?'}%  ${pick(/charge[._]state/) ?? ''}`)
      const v = pick(/battery[._]voltage/); if (v) lines.push(`Tension : ${v} V`)
    } catch { /* */ }
    lines.push(`Relais : ${this.relay.status.via ?? '?'}  (${this.relay.url})`)
    await this.go({ id: 'info', text: lines.join('\n') })
  }

  // ---------- Événements lunettes ----------
  private async onEvent(e: EvenHubEvent) {
    if (e.menuItemClickEvent) return this.onMenu(e.menuItemClickEvent.itemID ?? 0)

    if (e.sysEvent) {
      const t = e.sysEvent.eventType ?? OsEventTypeList.CLICK_EVENT
      if (t === OsEventTypeList.FOREGROUND_ENTER_EVENT) { this.relay.ensure(); if (this.page.id === 'remote') void this.rpc.startStream().catch(() => {}); return }
      if (t === OsEventTypeList.FOREGROUND_EXIT_EVENT) return // émis aussi autour du menu contextuel : on garde le flux
      if (t === OsEventTypeList.SYSTEM_EXIT_EVENT || t === OsEventTypeList.ABNORMAL_EXIT_EVENT) { void this.rpc.stopStream(); return }
      if (t === OsEventTypeList.IMU_DATA_REPORT) return
      if (t === OsEventTypeList.DOUBLE_CLICK_EVENT) return this.onDouble()
      if (t === OsEventTypeList.LONG_PRESS_EVENT) return this.onLong()
      if (t === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) return
      if (t === OsEventTypeList.CLICK_EVENT) return this.onTextClick()
      return
    }
    if (e.listEvent) {
      const t = e.listEvent.eventType ?? OsEventTypeList.CLICK_EVENT
      if (t === OsEventTypeList.CLICK_EVENT) return this.onSelect(e.listEvent.currentSelectItemIndex ?? 0)
      if (t === OsEventTypeList.DOUBLE_CLICK_EVENT) return this.onDouble()
      return
    }
    if (e.textEvent && this.page.id === 'remote') {
      const t = e.textEvent.eventType
      const v = this.axis === 'v'
      if (t === OsEventTypeList.SCROLL_TOP_EVENT) this.press(v ? 'UP' : 'LEFT')
      else if (t === OsEventTypeList.SCROLL_BOTTOM_EVENT) this.press(v ? 'DOWN' : 'RIGHT')
    }
  }

  private onTextClick() {
    if (this.page.id === 'remote') this.press('OK')
    else if (this.page.id === 'info') void this.showHome()
  }

  private onLong() {
    if (this.page.id !== 'remote') return
    this.axis = this.axis === 'v' ? 'h' : 'v'
    this.flash(this.axis === 'v' ? 'mode ▲▼' : 'mode ◀▶', 1500)
  }

  private async onDouble() {
    switch (this.page.id) {
      case 'home': await this.bridge.shutDownPageContainer(1); break // dialogue système de sortie
      case 'remote': this.press('BACK'); break
      case 'info': await this.showHome(); break
      case 'browse': await this.browseUp(this.page.b); break
      case 'signals': await this.signalsBack(this.page.s); break
    }
  }

  private async onMenu(id: number) {
    if (id === MENU.HOME) return this.go({ id: 'home' })
    if (id === MENU.AXIS) return this.onLong()
    if (id === MENU.OK_LONG) return this.press('OK', true)
    if (id === MENU.BACK_LONG) return this.press('BACK', true)
  }

  private async browseUp(b: Browse) {
    if (b.path === ROOTS[b.kind].path) return this.go({ id: 'home' })
    await this.openDir(b.kind, b.path.slice(0, b.path.lastIndexOf('/')))
  }

  private async signalsBack(s: Signals) {
    const dir = s.file.slice(0, s.file.lastIndexOf('/'))
    await this.openDir('ir', dir)
  }

  private async onSelect(index: number) {
    if (this.busy) return
    this.busy = true
    try {
      switch (this.page.id) {
        case 'home':
          if (index === 0) {
            if (!this.flipperOk) { this.flash('× Flipper non connecté'); break }
            await this.go({ id: 'remote' })
            try { await this.rpc.startStream() } catch (e) { this.flash('× ' + (e as Error).message) }
          } else if (index === 1) await this.openDir('subghz', ROOTS.subghz.path)
          else if (index === 2) await this.openDir('ir', ROOTS.ir.path)
          else if (index === 3) await this.showInfo()
          break
        case 'browse': await this.selectBrowse(this.page.b, index); break
        case 'signals': await this.selectSignal(this.page.s, index); break
      }
    } finally { this.busy = false }
  }

  private async selectBrowse(b: Browse, index: number) {
    if (index === 0) return this.browseUp(b)
    const start = b.page * PAGE_SIZE
    const slice = b.entries.slice(start, start + PAGE_SIZE)
    if (index === slice.length + 1 && start + PAGE_SIZE < b.entries.length) {
      return this.go({ id: 'browse', b: { ...b, page: b.page + 1 } })
    }
    const entry = slice[index - 1]
    if (!entry) return
    const path = `${b.path}/${entry.name}`
    if (entry.isDir) return this.openDir(b.kind, path)
    if (b.kind === 'ir') return this.openSignals(path)

    // Sub-GHz : double confirmation pour éviter une émission accidentelle
    const now = Date.now()
    if (!this.armed || this.armed.index !== index || now - this.armed.at > 4000) {
      this.armed = { index, at: now }
      return this.flash('tap à nouveau pour émettre', 4000)
    }
    this.armed = null
    this.message = '○ émission…'; this.refreshTitle()
    try { await this.rpc.subghzTransmit(path); this.flash('● émis') }
    catch (e) { this.flash('× ' + (e as Error).message, 4000) }
  }

  private async selectSignal(s: Signals, index: number) {
    if (index === 0) return this.signalsBack(s)
    const start = s.page * PAGE_SIZE
    const slice = s.signals.slice(start, start + PAGE_SIZE)
    if (index === slice.length + 1 && start + PAGE_SIZE < s.signals.length) {
      return this.go({ id: 'signals', s: { ...s, page: s.page + 1 } })
    }
    const sig = slice[index - 1]
    if (!sig) return
    this.message = '○ ' + sig; this.refreshTitle()
    try { await this.rpc.irSend(s.file, sig); this.flash('● ' + sig, 1500) }
    catch (e) { this.flash('× ' + (e as Error).message, 4000) }
  }

  // ---------- Télécommande ----------
  /** Envoie une touche ; les appuis sont sérialisés (3 au maximum en attente). */
  press(k: Key, long = false) {
    if (!this.flipperOk) { this.flash('× Flipper non connecté'); return }
    if (this.queued >= 3) return
    this.queued++
    this.keyQueue = this.keyQueue
      .then(() => this.rpc.key(k, long))
      .catch(e => this.log(`touche ${k} : ${(e as Error).message}`))
      .finally(() => { this.queued-- })
  }

  /** Pousse la dernière trame reçue vers le conteneur image (une seule à la fois, la plus récente gagne). */
  private async pumpImage() {
    if (this.pushing || this.page.id !== 'remote' || !this.started) return
    this.pushing = true
    try {
      while (this.page.id === 'remote' && this.latest && this.latest.key !== this.shownKey) {
        const f = this.latest
        this.shownKey = f.key
        try {
          const png = await frameToPng(f.data, f.orientation, 2)
          const r = await this.bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: 3, containerName: 'screen', imageData: png }))
          if (r !== ImageRawDataUpdateResult.success) { this.log('image : ' + r); await new Promise(r => setTimeout(r, 300)) }
        } catch (e) { this.log('image : ' + (e as Error).message); await new Promise(r => setTimeout(r, 500)) }
        await new Promise(r => setTimeout(r, 120))
      }
    } finally { this.pushing = false }
  }
}
