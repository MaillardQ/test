"""Découpage du flux RPC Flipper en messages (préfixe de longueur varint)."""


def encode_varint(n: int) -> bytes:
    out = bytearray()
    while n > 0x7F:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def delimit(body: bytes) -> bytes:
    """Ajoute le préfixe de longueur à un PB.Main sérialisé."""
    return encode_varint(len(body)) + body


class FrameSplitter:
    """Accumule des octets et rend des messages complets (préfixe inclus)."""

    def __init__(self):
        self.buf = bytearray()

    def push(self, chunk: bytes) -> list[bytes]:
        self.buf += chunk
        out = []
        while True:
            n, shift, i = 0, 0, 0
            while i < len(self.buf):
                b = self.buf[i]
                n |= (b & 0x7F) << shift
                i += 1
                if not b & 0x80:
                    break
                shift += 7
            else:
                return out  # varint incomplet
            if len(self.buf) < i + n:
                return out
            out.append(bytes(self.buf[: i + n]))
            del self.buf[: i + n]

    def bodies(self, chunk: bytes) -> list[bytes]:
        """Comme push(), mais sans le préfixe de longueur."""
        res = []
        for m in self.push(chunk):
            i = 0
            while m[i] & 0x80:
                i += 1
            res.append(m[i + 1:])
        return res
