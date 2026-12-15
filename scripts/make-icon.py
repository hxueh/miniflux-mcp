# Rasterizes the feed icon (same geometry as the SVG in src/icon.ts) to a PNG,
# using only the standard library: 4x4 supersampling per pixel for smooth edges.
import math, struct, sys, zlib, base64

SIZE = int(sys.argv[1]) if len(sys.argv) > 1 else 192
UNIT = SIZE / 64            # the SVG uses a 64-unit viewBox
ORANGE = (232, 89, 12)
WHITE = (255, 255, 255)
DX, DY = 20, 44              # centre of the dot and of both arcs

def in_round_rect(x, y, r=14):
    cx = min(max(x, r), 64 - r); cy = min(max(y, r), 64 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r and 0 <= x <= 64 and 0 <= y <= 64

def on_arc(x, y, radius, half=3):
    # Quarter ring from straight up to straight right of the centre, with round caps.
    if x >= DX and y <= DY and abs(math.hypot(x - DX, y - DY) - radius) <= half:
        return True
    for ex, ey in ((DX, DY - radius), (DX + radius, DY)):
        if (x - ex) ** 2 + (y - ey) ** 2 <= half * half:
            return True
    return False

def colour(x, y):
    if not in_round_rect(x, y):
        return None
    if (x - DX) ** 2 + (y - DY) ** 2 <= 25 or on_arc(x, y, 14) or on_arc(x, y, 26):
        return WHITE
    return ORANGE

S = 4
rows = []
for py in range(SIZE):
    row = bytearray([0])     # PNG filter type 0 for each scanline
    for px in range(SIZE):
        r = g = b = a = 0
        for sy in range(S):
            for sx in range(S):
                c = colour((px + (sx + 0.5) / S) / UNIT, (py + (sy + 0.5) / S) / UNIT)
                if c:
                    r += c[0]; g += c[1]; b += c[2]; a += 1
        if a:
            row += bytes((r // a, g // a, b // a, round(255 * a / (S * S))))
        else:
            row += b"\0\0\0\0"
    rows.append(bytes(row))

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0)) \
    + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b"")
open(sys.argv[2], "wb").write(png)
print(len(png), "bytes;", len(base64.b64encode(png)), "base64 chars")
