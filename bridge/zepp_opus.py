"""Convert the raw Opus container written by the Zepp OS recorder into standard Ogg/Opus.
Zepp format: for each 20 ms frame, 4-byte big-endian length + 4 bytes of flags + Opus packet (mono, 16 kHz)."""
import struct

_T = []
for i in range(256):
    v = i << 24
    for _ in range(8):
        v = ((v << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if v & 0x80000000 else (v << 1) & 0xFFFFFFFF
    _T.append(v)


def _crc(data):
    c = 0
    for b in data:
        c = ((c << 8) ^ _T[((c >> 24) & 0xFF) ^ b]) & 0xFFFFFFFF
    return c


def _page(htype, granule, serial, seq, packets):
    segs = b""
    for p in packets:
        n = len(p)
        segs += b"\xff" * (n // 255) + bytes([n % 255])
    body = b"".join(packets)
    hdr = struct.pack("<4sBBqIIIB", b"OggS", 0, htype, granule, serial, seq, 0, len(segs))
    crc = _crc(hdr + segs + body)
    hdr = struct.pack("<4sBBqIIIB", b"OggS", 0, htype, granule, serial, seq, crc, len(segs))
    return hdr + segs + body


def frames(raw: bytes):
    out, i = [], 0
    while i + 8 <= len(raw):
        n = struct.unpack(">I", raw[i:i + 4])[0]
        if n == 0 or i + 8 + n > len(raw):
            break
        out.append(raw[i + 8:i + 8 + n])
        i += 8 + n
    return out


def to_ogg(raw: bytes) -> bytes:
    if raw[:4] == b"OggS":
        return raw
    fr = frames(raw)
    if not fr:
        raise ValueError("unrecognized audio format")
    serial = 0x5A3E9001
    head = b"OpusHead" + struct.pack("<BBHIhB", 1, 1, 312, 16000, 0, 0)
    tags = b"OpusTags" + struct.pack("<I", 4) + b"zepp" + struct.pack("<I", 0)
    pages = [_page(2, 0, serial, 0, [head]), _page(0, 0, serial, 1, [tags])]
    seq, gran = 2, 0
    for k in range(0, len(fr), 50):
        chunk = fr[k:k + 50]
        gran += 960 * len(chunk)  # 20 ms at 48 kHz
        last = k + 50 >= len(fr)
        pages.append(_page(4 if last else 0, gran, serial, seq, chunk))
        seq += 1
    return b"".join(pages)
