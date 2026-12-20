import CoreBluetooth
import Foundation

/// Connexion Bluetooth LE au service « série » du Flipper Zero (celui qu'utilise l'app officielle pour le RPC).
/// UUID tirés du firmware : targets/f7/ble_glue/services/serial_service_uuid.inc
final class FlipperBLE: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    static let serviceUUID = CBUUID(string: "8FE5B3D5-2E7F-4A98-2A48-7ACC60FE0000")
    /// Flipper → iPhone (indications)
    static let txUUID = CBUUID(string: "19ED82AE-ED21-4C9D-4145-228E61FE0000")
    /// iPhone → Flipper (écriture)
    static let rxUUID = CBUUID(string: "19ED82AE-ED21-4C9D-4145-228E62FE0000")
    /// Place libre dans le tampon du Flipper (UInt32 big-endian, notifications)
    static let flowUUID = CBUUID(string: "19ED82AE-ED21-4C9D-4145-228E63FE0000")
    /// Identifiants 16 bits annoncés par le Flipper (profil série : 0x3080 + couleur du boîtier)
    static let advUUIDs: Set<CBUUID> = [CBUUID(string: "3080"), CBUUID(string: "3081"), CBUUID(string: "3082"), CBUUID(string: "3083")]
    /// Taille max d'un paquet côté Flipper (BLE_SVC_SERIAL_DATA_LEN_MAX)
    static let maxPacket = 486

    enum State: String {
        case off, scanning, connecting, connected, disconnected
    }

    var onState: ((State, String?) -> Void)?
    var onData: ((Data) -> Void)?
    var onLog: ((String) -> Void)?

    private let queue = DispatchQueue(label: "flipperlink.ble")
    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var rx: CBCharacteristic?
    private var tx: CBCharacteristic?
    private var flow: CBCharacteristic?
    private var freeBytes = 0
    private var outQueue = Data()
    private(set) var state: State = .off
    private(set) var name: String?

    private let savedIdKey = "flipperlink.peripheral"
    private var seen = Set<UUID>()

    override init() {
        super.init()
        central = CBCentralManager(
            delegate: self, queue: queue,
            options: [CBCentralManagerOptionRestoreIdentifierKey: "flipperlink.central"])
    }

    // MARK: - API

    /// Envoie des octets au Flipper (mis en file, respect du contrôle de flux).
    func write(_ data: Data) {
        queue.async {
            self.outQueue.append(data)
            self.pump()
        }
    }

    /// Oublie le Flipper mémorisé et relance une recherche.
    func forgetAndRescan() {
        queue.async {
            UserDefaults.standard.removeObject(forKey: self.savedIdKey)
            if let p = self.peripheral { self.central.cancelPeripheralConnection(p) }
            self.peripheral = nil
            self.startConnecting()
        }
    }

    // MARK: - Connexion

    private func set(_ s: State) {
        state = s
        onState?(s, name)
    }

    private func log(_ m: String) { onLog?(m) }

    private func startConnecting() {
        guard central.state == .poweredOn else { return }
        // 1. Flipper déjà mémorisé : connexion directe (fonctionne aussi en arrière-plan)
        if let idString = UserDefaults.standard.string(forKey: savedIdKey),
           let id = UUID(uuidString: idString),
           let p = central.retrievePeripherals(withIdentifiers: [id]).first {
            connect(p)
            return
        }
        // 2. Flipper déjà connecté à l'iPhone (par une autre app)
        if let p = central.retrieveConnectedPeripherals(withServices: [Self.serviceUUID]).first {
            log("Flipper déjà connecté au système : réutilisation")
            connect(p)
            return
        }
        // 3. Recherche : par nom « Flipper … » ou identifiant d'annonce 0x308x
        set(.scanning)
        seen.removeAll()
        central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        log("recherche d'un Flipper…")
        scheduleConnectedCheck()
    }

    /// Pendant la recherche, vérifie toutes les 3 s si un Flipper est déjà connecté à l'iPhone
    /// (par exemple via l'app officielle) : il n'apparaît alors pas dans la recherche.
    private func scheduleConnectedCheck() {
        queue.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self = self, self.state == .scanning, self.central.state == .poweredOn else { return }
            if let p = self.central.retrieveConnectedPeripherals(withServices: [Self.serviceUUID]).first {
                self.log("Flipper déjà connecté au système : réutilisation")
                self.connect(p)
            } else {
                self.scheduleConnectedCheck()
            }
        }
    }

    private func connect(_ p: CBPeripheral) {
        central.stopScan()
        peripheral = p
        p.delegate = self
        name = p.name
        set(.connecting)
        central.connect(p, options: nil)
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            if peripheral == nil { startConnecting() } else if let p = peripheral, p.state != .connected { connect(p) }
        case .unauthorized:
            log("Bluetooth non autorisé : Réglages > FlipperLink > Bluetooth")
            set(.off)
        default:
            set(.off)
        }
    }

    func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        if let p = (dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral])?.first {
            peripheral = p
            p.delegate = self
            name = p.name
            log("connexion restaurée par iOS")
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover p: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let advName = advertisementData[CBAdvertisementDataLocalNameKey] as? String
        let n = advName ?? p.name ?? ""
        let uuids = Set((advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? [])
        let isFlipper = n.localizedCaseInsensitiveContains("flipper") || !uuids.isDisjoint(with: Self.advUUIDs)
        // diagnostic : liste les appareils nommés détectés (20 max)
        if !n.isEmpty && seen.count < 20 && seen.insert(p.identifier).inserted {
            log("vu : \(n) (\(RSSI) dBm)\(isFlipper ? " ← Flipper" : "")")
        }
        guard isFlipper else { return }
        log("trouvé : \(n.isEmpty ? "Flipper" : n)")
        connect(p)
    }

    func centralManager(_ central: CBCentralManager, didConnect p: CBPeripheral) {
        UserDefaults.standard.set(p.identifier.uuidString, forKey: savedIdKey)
        name = p.name
        log("connecté, découverte des services…")
        p.discoverServices([Self.serviceUUID])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        log("échec de connexion : \(error?.localizedDescription ?? "?")")
        set(.disconnected)
        queue.asyncAfter(deadline: .now() + 2) { self.startConnecting() }
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        log("déconnecté\(error.map { " : \($0.localizedDescription)" } ?? "")")
        rx = nil; tx = nil; flow = nil
        freeBytes = 0
        outQueue.removeAll()
        set(.disconnected)
        // Connexion en attente : iOS reconnectera dès que le Flipper sera à portée (même en arrière-plan)
        if peripheral != nil { central.connect(p, options: nil) }
    }

    // MARK: - Services

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        guard let s = p.services?.first(where: { $0.uuid == Self.serviceUUID }) else {
            log("service série introuvable (Bluetooth du Flipper activé ?)")
            return
        }
        p.discoverCharacteristics([Self.txUUID, Self.rxUUID, Self.flowUUID], for: s)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor s: CBService, error: Error?) {
        for c in s.characteristics ?? [] {
            switch c.uuid {
            case Self.rxUUID: rx = c
            case Self.txUUID: tx = c
            case Self.flowUUID: flow = c
            default: break
            }
        }
        guard let tx = tx, let flow = flow, rx != nil else {
            log("caractéristiques manquantes")
            return
        }
        // L'abonnement déclenche l'appairage (code PIN affiché sur le Flipper)
        p.setNotifyValue(true, for: tx)
        p.setNotifyValue(true, for: flow)
        p.readValue(for: flow)
    }

    func peripheral(_ p: CBPeripheral, didUpdateNotificationStateFor c: CBCharacteristic, error: Error?) {
        if let error = error {
            log("abonnement refusé : \(error.localizedDescription) — appairage annulé ?")
            return
        }
        if c.uuid == Self.txUUID && c.isNotifying {
            log("session RPC prête")
            set(.connected)
        }
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor c: CBCharacteristic, error: Error?) {
        guard error == nil, let v = c.value else { return }
        if c.uuid == Self.txUUID {
            onData?(v)
        } else if c.uuid == Self.flowUUID, v.count >= 4 {
            var n = 0
            for b in v.prefix(4) { n = (n << 8) | Int(b) } // UInt32 big-endian
            freeBytes = n
            pump()
        }
    }

    func peripheralIsReady(toSendWriteWithoutResponse p: CBPeripheral) {
        pump()
    }

    // MARK: - Envoi avec contrôle de flux

    private func pump() {
        guard let p = peripheral, let rx = rx, p.state == .connected else { return }
        let maxLen = min(p.maximumWriteValueLength(for: .withoutResponse), Self.maxPacket)
        while !outQueue.isEmpty && freeBytes > 0 && p.canSendWriteWithoutResponse {
            let n = min(outQueue.count, freeBytes, maxLen)
            let chunk = outQueue.prefix(n)
            p.writeValue(Data(chunk), for: rx, type: .withoutResponse)
            outQueue.removeFirst(n)
            freeBytes -= n
        }
    }
}
