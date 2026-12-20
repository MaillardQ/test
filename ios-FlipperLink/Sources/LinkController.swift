import Foundation
import SwiftUI

/// Relie le Flipper (Bluetooth) au plugin des lunettes (WebSocket local).
/// Même protocole que le bridge Python : un message RPC complet par trame binaire + statut JSON en texte.
/// Le flux d'octets passe par une file série (ordre garanti) ; l'interface est mise à jour sur le thread principal.
final class LinkController: ObservableObject {
    @Published var bleState: FlipperBLE.State = .off
    @Published var flipperName: String?
    @Published var pluginConnected = false
    @Published var bytesIn = 0
    @Published var bytesOut = 0
    @Published var logLines: [String] = []
    @Published var keepAliveOn = UserDefaults.standard.object(forKey: "keepAlive") as? Bool ?? true {
        didSet {
            UserDefaults.standard.set(keepAliveOn, forKey: "keepAlive")
            keepAliveOn ? keepAlive.start() : keepAlive.stop()
        }
    }

    private let ble = FlipperBLE()
    private let server = WebSocketServer(port: 8765)
    private let keepAlive = KeepAlive()
    private let pipe = DispatchQueue(label: "flipperlink.pipe")

    // État du tuyau : uniquement lu/écrit sur `pipe`
    private var splitter = FrameSplitter()
    private var muted = false // ignore les réponses destinées à un plugin précédent
    private var state: FlipperBLE.State = .off
    private var name: String?
    private var clientOn = false

    /// Main{command_id: 65000, gui_stop_screen_stream_request{}} : coupe le flux d'écran quand le plugin part.
    private static let stopStream = Data([0x07, 0x08, 0xE8, 0xFB, 0x03, 0xAA, 0x01, 0x00])

    init() {
        ble.onLog = { [weak self] m in self?.log("BLE · " + m) }
        server.onLog = { [weak self] m in self?.log("WS · " + m) }

        ble.onState = { [weak self] st, n in
            guard let self = self else { return }
            self.pipe.async {
                self.state = st
                self.name = n
                if st == .connected { self.splitter.reset() }
                self.sendStatus()
            }
            DispatchQueue.main.async { self.bleState = st; self.flipperName = n }
        }
        // Flipper → plugin
        ble.onData = { [weak self] data in
            guard let self = self else { return }
            self.pipe.async {
                for msg in self.splitter.push(data) where !self.muted {
                    self.server.sendBinary(msg)
                }
            }
            DispatchQueue.main.async { self.bytesIn += data.count }
        }
        // plugin → Flipper
        server.onBinary = { [weak self] data in
            guard let self = self else { return }
            self.pipe.async {
                self.muted = false
                self.ble.write(data)
            }
            DispatchQueue.main.async { self.bytesOut += data.count }
        }
        server.onText = { [weak self] text in
            guard let self = self else { return }
            if text.contains("\"hello\"") { self.pipe.async { self.sendStatus() } }
        }
        server.onClient = { [weak self] connected in
            guard let self = self else { return }
            self.pipe.async {
                self.clientOn = connected
                if connected {
                    self.muted = true
                    self.sendStatus()
                } else if self.state == .connected {
                    self.ble.write(Self.stopStream)
                }
            }
            DispatchQueue.main.async { self.pluginConnected = connected }
        }

        server.start()
        if keepAliveOn { keepAlive.start() }
    }

    func rescan() { ble.forgetAndRescan() }

    /// À appeler sur `pipe`.
    private func sendStatus() {
        let s: String
        switch state {
        case .connected: s = "connected"
        case .scanning: s = "scanning"
        case .connecting: s = "connecting"
        default: s = "disconnected"
        }
        let payload: [String: Any] = ["t": "status", "flipper": s, "name": name ?? "Flipper", "via": "ble"]
        if let d = try? JSONSerialization.data(withJSONObject: payload), let txt = String(data: d, encoding: .utf8) {
            server.sendText(txt)
        }
    }

    private func log(_ m: String) {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        let line = "\(f.string(from: Date()))  \(m)"
        DispatchQueue.main.async {
            self.logLines.insert(line, at: 0)
            if self.logLines.count > 80 { self.logLines.removeLast(self.logLines.count - 80) }
        }
    }
}
