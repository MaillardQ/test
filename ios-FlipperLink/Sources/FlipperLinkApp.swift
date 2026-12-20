import SwiftUI

@main
struct FlipperLinkApp: App {
    @StateObject private var link = LinkController()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(link)
                .preferredColorScheme(.dark)
        }
    }
}

struct ContentView: View {
    @EnvironmentObject var link: LinkController
    private let orange = Color(red: 1, green: 0.51, blue: 0)

    var body: some View {
        NavigationStack {
            List {
                Section("Flipper Zero") {
                    row("Bluetooth", value: bleText, ok: link.bleState == .connected)
                    if let n = link.flipperName { row("Appareil", value: n, ok: nil) }
                    Button("Rechercher un autre Flipper") { link.rescan() }
                        .foregroundStyle(orange)
                }
                Section("Lunettes (plugin Flipper Remote)") {
                    row("Plugin", value: link.pluginConnected ? "connecté" : "en attente", ok: link.pluginConnected)
                    row("Adresse", value: "ws://127.0.0.1:8765", ok: nil)
                    row("Trafic", value: "↓ \(fmt(link.bytesIn))  ↑ \(fmt(link.bytesOut))", ok: nil)
                }
                Section {
                    Toggle("Rester actif en arrière-plan", isOn: $link.keepAliveOn)
                        .tint(orange)
                } footer: {
                    Text("Joue un son silencieux pour qu'iOS ne suspende pas FlipperLink quand l'écran est verrouillé. Nécessaire pour utiliser les lunettes téléphone en poche.")
                }
                Section("À savoir") {
                    Text("Ferme l'app officielle Flipper avant : le Flipper n'accepte qu'une session à la fois.")
                    Text("1re connexion : un code PIN s'affiche sur le Flipper, saisis-le dans la fenêtre d'appairage iOS.")
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                Section("Journal") {
                    ForEach(Array(link.logLines.prefix(40).enumerated()), id: \.offset) { _, line in
                        Text(line).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle("FlipperLink")
        }
    }

    private var bleText: String {
        switch link.bleState {
        case .off: return "Bluetooth éteint"
        case .scanning: return "recherche…"
        case .connecting: return "connexion…"
        case .connected: return "connecté"
        case .disconnected: return "déconnecté"
        }
    }

    private func row(_ label: String, value: String, ok: Bool?) -> some View {
        HStack {
            Text(label)
            Spacer()
            if let ok = ok {
                Circle().fill(ok ? Color.green : Color.red).frame(width: 8, height: 8)
            }
            Text(value).foregroundStyle(.secondary)
        }
    }

    private func fmt(_ n: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .binary)
    }
}
