"""Draws the app icons (three equaliser bars). Run: python tools/make_icons.py"""
import pathlib
import struct
import zlib

BACKGROUND, BAR = bytes((0x14, 0x15, 0x1A)), bytes((0xF2, 0xA6, 0x5A))
BARS = [(0.28, 0.36, 0.45), (0.46, 0.54, 0.28), (0.64, 0.72, 0.55)]  # left, right, top


def png(size):
    rows = b""
    for y in range(size):
        row = bytearray(b"\0")
        for x in range(size):
            inside = any(l * size <= x < r * size and t * size <= y < 0.72 * size for l, r, t in BARS)
            row += BAR if inside else BACKGROUND
        rows += bytes(row)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


docs = pathlib.Path(__file__).resolve().parent.parent / "docs"
for size in (192, 512):
    (docs / f"icon-{size}.png").write_bytes(png(size))
