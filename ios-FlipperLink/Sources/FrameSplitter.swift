import Foundation

/// Découpe le flux RPC du Flipper en messages complets (préfixe de longueur varint inclus),
/// pour que le plugin reçoive toujours un message entier par trame WebSocket.
struct FrameSplitter {
    private var buf = Data()

    mutating func reset() { buf.removeAll() }

    mutating func push(_ chunk: Data) -> [Data] {
        buf.append(chunk)
        var out: [Data] = []
        while true {
            var len = 0
            var shift = 0
            var i = buf.startIndex
            var complete = false
            while i < buf.endIndex {
                let b = buf[i]
                len |= Int(b & 0x7F) << shift
                i = buf.index(after: i)
                if b & 0x80 == 0 { complete = true; break }
                shift += 7
                if shift > 28 { buf.removeAll(); return out } // flux corrompu : on repart à zéro
            }
            guard complete else { return out }
            let header = buf.distance(from: buf.startIndex, to: i)
            guard buf.count >= header + len else { return out }
            let end = buf.index(buf.startIndex, offsetBy: header + len)
            out.append(Data(buf[buf.startIndex..<end]))
            buf = Data(buf[end...])
        }
    }
}
