"""Fonts out of a MicroType Express (MTX) stream, which is how PowerPoint compresses the fonts it embeds in a deck.

Google Slides embeds them plain; a kit saved again by PowerPoint has them like this. Written from the format's published
description (W3C submission "MicroType Express (MTX) Font Format", 2008). Two layers:

  LZCOMP  three blocks, each LZ77 with adaptive Huffman codes
  CTF     the font in block 1, its glyphs written more tightly; blocks 2 and 3 hold only their hinting

The hinting is left out: the font that comes back has the outlines, widths and characters of the original, not its
instructions. Measuring needs nothing else.
"""

import io
import struct

from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables import ttProgram
from fontTools.ttLib.tables._g_l_y_f import Glyph, GlyphComponent
from fontTools.ttLib.tables.DefaultTable import DefaultTable
from fontTools.ttLib.woff2 import WOFF2GlyfTable

HINTING = ("cvt ", "fpgm", "prep", "hdmx", "VDMX", "LTSH", "DSIG", "gasp")


class _Bits:
    def __init__(self, data):
        self.data, self.at, self.left, self.byte = data, 0, 0, 0

    def bit(self):
        if self.left == 0:
            self.byte = self.data[self.at]
            self.at += 1
            self.left = 8
        self.left -= 1
        return self.byte >> self.left & 1

    def number(self, n):
        value = 0
        for _ in range(n):
            value = value << 1 | self.bit()
        return value


class _Huffman:
    """An adaptive code: the tree is kept in order of weight, and changes with every symbol read."""

    def __init__(self, bits, size):
        self.bits = bits
        n = 2 * size
        self.up = [i // 2 for i in range(n)]
        self.kids = [(2 * i, 2 * i + 1) if 1 <= i < size else None for i in range(n)]
        self.code = [-1] * size + list(range(size))
        self.leaf = list(range(size, n))
        self.weight = [0] + [1] * (n - 1)
        for i in range(size - 1, 0, -1):
            self.weight[i] = self.weight[2 * i] + self.weight[2 * i + 1]
        if 256 < size < 512:
            seen = [256, 257] + [size - 3] * 12 + [size - 2] * 6
        else:
            seen = list(range(size)) * 2
        for s in seen:
            self._count(self.leaf[s])

    def _count(self, a):
        weight, up = self.weight, self.up
        while a != 1:
            w = weight[a]
            b = a
            while weight[b - 1] == w:
                b -= 1
            if b != a and b > 1:
                self._swap(a, b)
                a = b
            weight[a] = w + 1
            a = up[a]
        weight[1] += 1

    def _swap(self, a, b):
        kids, code = self.kids, self.code
        kids[a], kids[b] = kids[b], kids[a]
        code[a], code[b] = code[b], code[a]
        for n in (a, b):
            if kids[n] is None:
                self.leaf[code[n]] = n
            else:
                for k in kids[n]:
                    self.up[k] = n

    def read(self):
        a = 1
        while self.kids[a] is not None:
            a = self.kids[a][self.bits.bit()]
        symbol = self.code[a]
        self._count(a)
        return symbol


def _lzcomp(data):
    bits = _Bits(data)
    runs = bits.bit()
    distances, lengths = _Huffman(bits, 8), _Huffman(bits, 8)
    size = bits.number(24)
    ranges = 1
    while 1 << 3 * ranges < size:
        ranges += 1
    dup2 = 256 + 8 * ranges
    symbols = _Huffman(bits, dup2 + 3)

    # What every stream may copy from before it has written anything.
    out = bytearray(b for k in range(32) for j in range(96) for b in (k, j))
    out += bytes(j for j in range(256) for _ in range(4))
    start = len(out)
    while len(out) < start + size:
        s = symbols.read()
        if s < 256:
            out.append(s)
        elif s >= dup2:
            out.append(out[-2 * (s - dup2 + 1)])
        else:
            count, part = divmod(s - 256, 8)
            length = part & 3
            while part & 4:
                part = lengths.read()
                length = length << 2 | part & 3
            length += 2
            distance = 0
            for _ in range(count + 1):
                distance = distance << 3 | distances.read()
            distance += 1
            if distance >= 512:
                length += 1
            at = len(out) - distance - length + 1
            for i in range(at, at + length):
                out.append(out[i])
    out = bytes(out[start:start + size])
    return _unrun(out) if runs else out


def _unrun(data):
    escape, out, i = data[0], bytearray(), 1
    while i < len(data):
        b = data[i]
        i += 1
        if b != escape:
            out.append(b)
            continue
        count = data[i]
        i += 1
        if count == 0:
            out.append(escape)
        else:
            out += bytes([data[i]]) * count
            i += 1
    return bytes(out)


class _Reader(io.BytesIO):
    def short(self):
        return struct.unpack(">h", self.read(2))[0]

    def small(self):
        """255USHORT: one byte for most numbers."""
        b = self.read(1)[0]
        if b == 253:
            return struct.unpack(">H", self.read(2))[0]
        return b if b < 253 else self.read(1)[0] + (253 if b == 255 else 506)


def _glyph(r, table):
    g = Glyph()
    n = r.short()
    if n == 0x7FFF:  # the box is written out; it is worked out again from the points instead
        n = r.short()
        r.read(8)
    g.numberOfContours = n
    g.program = ttProgram.Program()
    g.program.fromBytecode(b"")
    if n == 0:
        return Glyph()
    if n > 0:
        ends, last = [], 0
        for i in range(n):
            last += r.small()
            ends.append(last)
        points = last + 1
        flags = r.read(points)
        # The triplets are the ones WOFF2 took over, and fontTools reads those.
        g.endPtsOfContours = ends
        w = WOFF2GlyfTable()
        w.flagStream, w.glyphStream = flags, r.read()
        rest = len(w.glyphStream)
        r.seek(-rest, 1)
        w._decodeTriplets(g)
        r.seek(rest - len(w.glyphStream), 1)
        r.small(), r.small()  # the sizes of its instructions, which are in the other blocks
        return g
    r.read(8)
    data, more, g.components = r.read(), True, []
    rest = len(data)
    hinted = False
    while more:
        c = GlyphComponent()
        more, h, data = c.decompile(data, table)
        hinted = hinted or h
        g.components.append(c)
    r.seek(-len(data), 1)
    if hinted:
        r.small(), r.small()
    return g


def _tables(font):
    n = struct.unpack(">H", font[4:6])[0]
    for i in range(n):
        tag, _, at, size = struct.unpack(">4sLLL", font[12 + 16 * i:28 + 16 * i])
        yield tag.decode("latin-1"), font[at:at + size]


def decompress(data):
    """The MTX stream of an embedded font -> a TrueType font, without its hinting."""
    if data[0] != 3:
        raise ValueError(f"MTX version {data[0]}, not 3")
    tables = {t: b for t, b in _tables(_lzcomp(data[10:int.from_bytes(data[4:7], "big")])) if t not in HINTING}
    font = TTFont(sfntVersion="\0\1\0\0")
    names = [f"g{i}" for i in range(struct.unpack(">H", tables["maxp"][4:6])[0])]
    font.setGlyphOrder(names)
    r = _Reader(tables.pop("glyf"))
    tables.pop("loca", None)
    # The ones that saving the outlines counts again are opened; the rest go through as they are.
    for tag in ("head", "maxp", "hhea", "hmtx"):
        font[tag] = newTable(tag)
        font[tag].decompile(tables.pop(tag), font)
    for tag, body in tables.items():
        font[tag] = DefaultTable(tag)
        font[tag].data = body
    font["loca"], font["glyf"] = newTable("loca"), newTable("glyf")
    font["glyf"].glyphOrder = names
    font["glyf"].glyphs = {name: _glyph(r, font["glyf"]) for name in names}
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()
