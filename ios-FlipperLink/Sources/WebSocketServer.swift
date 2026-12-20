import Foundation
import Network

/// Petit serveur WebSocket sur 127.0.0.1 (accessible uniquement depuis l'iPhone lui-même).
/// Un seul client à la fois : une nouvelle connexion remplace l'ancienne.
final class WebSocketServer {
    var onBinary: ((Data) -> Void)?
    var onText: ((String) -> Void)?
    var onClient: ((Bool) -> Void)?
    var onLog: ((String) -> Void)?

    private let queue = DispatchQueue(label: "flipperlink.ws")
    private var listener: NWListener?
    private var client: NWConnection?
    let port: UInt16

    init(port: UInt16 = 8765) { self.port = port }

    var hasClient: Bool { client != nil }

    func start() {
        queue.async { self.startListener() }
    }

    private func startListener() {
        listener?.cancel()
        let params = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = 1 << 20
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        params.allowLocalEndpointReuse = true
        // boucle locale uniquement : personne sur le Wi-Fi ne peut piloter le Flipper
        params.requiredInterfaceType = .loopback
        do {
            let l = try NWListener(using: params, on: NWEndpoint.Port(rawValue: port)!)
            l.newConnectionHandler = { [weak self] c in self?.accept(c) }
            l.stateUpdateHandler = { [weak self] s in
                guard let self = self else { return }
                switch s {
                case .ready: self.onLog?("serveur prêt : ws://127.0.0.1:\(self.port)")
                case .failed(let e):
                    self.onLog?("serveur en échec : \(e) — redémarrage")
                    self.queue.asyncAfter(deadline: .now() + 1) { self.startListener() }
                default: break
                }
            }
            l.start(queue: queue)
            listener = l
        } catch {
            onLog?("impossible de démarrer le serveur : \(error)")
        }
    }

    private func accept(_ c: NWConnection) {
        if let old = client {
            old.cancel()
            onLog?("client remplacé")
        }
        client = c
        c.stateUpdateHandler = { [weak self] s in
            guard let self = self else { return }
            switch s {
            case .ready:
                self.onLog?("plugin connecté")
                self.onClient?(true)
            case .failed, .cancelled:
                if self.client === c {
                    self.client = nil
                    self.onLog?("plugin déconnecté")
                    self.onClient?(false)
                }
            default: break
            }
        }
        c.start(queue: queue)
        receive(on: c)
    }

    private func receive(on c: NWConnection) {
        c.receiveMessage { [weak self] data, context, _, error in
            guard let self = self else { return }
            if let error = error {
                self.onLog?("réception : \(error)")
                c.cancel()
                return
            }
            if let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                as? NWProtocolWebSocket.Metadata {
                switch meta.opcode {
                case .binary:
                    if let d = data, !d.isEmpty { self.onBinary?(d) }
                case .text:
                    if let d = data, let s = String(data: d, encoding: .utf8) { self.onText?(s) }
                case .close:
                    c.cancel()
                    return
                default: break
                }
            }
            self.receive(on: c)
        }
    }

    func sendBinary(_ data: Data) { send(data, opcode: .binary) }

    func sendText(_ text: String) { send(Data(text.utf8), opcode: .text) }

    private func send(_ data: Data, opcode: NWProtocolWebSocket.Opcode) {
        queue.async {
            guard let c = self.client else { return }
            let meta = NWProtocolWebSocket.Metadata(opcode: opcode)
            let ctx = NWConnection.ContentContext(identifier: "msg", metadata: [meta])
            c.send(content: data, contentContext: ctx, isComplete: true, completion: .contentProcessed { _ in })
        }
    }
}
