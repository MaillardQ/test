import AVFoundation

/// Maintient l'app active en arrière-plan en jouant un son silencieux.
/// Sans ça, iOS suspend FlipperLink et le plugin des lunettes perd le relais dès que l'écran est verrouillé.
/// Usage personnel uniquement (Apple refuserait cette technique sur l'App Store).
final class KeepAlive {
    private let engine = AVAudioEngine()
    private var player = AVAudioPlayerNode()
    private(set) var running = false

    func start() {
        guard !running else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, options: [.mixWithOthers])
            try session.setActive(true)
            guard let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2) else { return }
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            engine.mainMixerNode.outputVolume = 0
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(format.sampleRate)) else { return }
            buffer.frameLength = buffer.frameCapacity
            if let ch = buffer.floatChannelData { // silence explicite
                for i in 0..<Int(format.channelCount) { ch[i].update(repeating: 0, count: Int(buffer.frameLength)) }
            }
            try engine.start()
            player.scheduleBuffer(buffer, at: nil, options: .loops)
            player.play()
            running = true
        } catch {
            print("KeepAlive : \(error)")
        }
    }

    func stop() {
        guard running else { return }
        player.stop()
        engine.stop()
        engine.detach(player)
        player = AVAudioPlayerNode()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        running = false
    }
}
