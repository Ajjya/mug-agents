"""The event deck, built from the MongoDB design kit (specs/M12-deck.md).

Called by src/deck/deck-tool.ts; it knows nothing of the record or the database. One command per run, a JSON request on
stdin, a JSON answer on stdout:

  fonts   write the kit's own font files (extracted from ppt/fonts) into a folder, for installation
  check   what each slide of a plan would lack or not fit. Writes nothing
  build   the .pptx
  prove   render known strings and compare their width with the font metrics
  render  one PNG per slide of any deck, one edited by hand too, and the words on each

Every measurement is made with the fonts embedded in the kit, so check and build need no installed font. Only prove and
render need the fonts installed, because LibreOffice draws with them.
"""

import copy
import hashlib
import io
import json
import re
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from fontTools.ttLib import TTFont
from lxml import etree
from PIL import Image, ImageDraw, ImageOps
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE, PP_PLACEHOLDER
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.util import Emu

import mtx

NS_A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
NS_P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
NS_R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
EMU_PT = 12700
EOT_COMPRESSED, EOT_ENCRYPTED = 0x4, 0x10000000
KIT_SLIDES = 12
INTRO, SOLO, JOINT, CLOSING = 0, 1, 2, 11
MAX_SPEAKERS = 4
# The talk slides, twice: a set has one slide for each number of speakers, 1 to 4. Set A has the title on the dark half
# and the speakers on the light one; set B is its mirror. Talks alternate, by their place in the running order.
#
# THE RULE FOR AN IMAGE THAT HAS A LIGHT AND A DARK VERSION: the tone of the half it LANDS ON decides, and that is
# `title` or `speakers` here. Not the slide's number, not a setting of the event: the same speaker or company is on the light half
# as talk 1 and on the dark half as talk 2. "light" asks for the version drawn for a light background, "dark" for the one
# drawn for a dark background. The co-host's logo has both, and stands beside MongoDB's on the TITLE half, so `title` is the
# tone for it: talkLogoPurpose in src/deck/deck-plan.ts asks for the file by the same table. A photo is opaque.
SETS = (
    {"name": "A", "first": 3, "title": "dark", "speakers": "light"},
    {"name": "B", "first": 7, "title": "light", "speakers": "dark"},
)
KIT_DARK = (0x00, 0x1E, 0x2B)
# How much of the HOSTED AT card a logo may take, each way (LOGO_PURPOSES.venue in src/domain/organisation-logo.ts).
CARD_SHARE = 0.8
# The co-host's logo at the foot of a talk slide, in inches: the kit has no place for one, so the joint opening's row (MongoDB,
# X, the logo) is repeated at the size of the talk slide's MongoDB logo. (LOGO_PURPOSES.talkDark and talkLight.)
PARTNER_PLACE = {"left": 6.3, "width": 3.2, "height": 0.96}
PARTNER_X = 5.4
LOCATION = "Lisbon"
TITLE_LINES = 3
ADDRESS_LINES = 2
PNG_WIDTH = 1920
# Rendered against computed ink width. Kerning, which the advance widths leave out, is under 1% on the proof's strings.
PROOF_TOLERANCE = 0.01


class DeckError(Exception):
    """Refused, in words for the organiser. Nothing was written."""


# ---- the kit and its fonts -------------------------------------------------------------------------------------


def open_kit(request):
    path, want = Path(request["kit"]), request["kitSha256"]
    if not path.is_file():
        raise DeckError(f"The design kit is not at {path}.")
    data = path.read_bytes()
    got = hashlib.sha256(data).hexdigest()
    if got != want:
        raise DeckError(
            f"The design kit at {path} has CHANGED: its SHA-256 is {got}, not {want}. Shapes may have moved. "
            "Check the new kit, then set DECK_KIT_SHA256 to accept it."
        )
    return data


def embedded_parts(kit):
    """(family, bold) -> (the part's name, the font in it, whether it is compressed). Each .fntdata is an EOT: a header,
    then the font, plain as Google Slides embeds it or compressed as PowerPoint does (mtx.py)."""
    z = zipfile.ZipFile(io.BytesIO(kit))
    rels = {r.get("Id"): r.get("Target") for r in etree.fromstring(z.read("ppt/_rels/presentation.xml.rels"))}
    out = {}
    for entry in etree.fromstring(z.read("ppt/presentation.xml")).iter(f"{NS_P}embeddedFont"):
        family = entry.find(f"{NS_P}font").get("typeface")
        for style, bold in (("regular", False), ("bold", True)):
            node = entry.find(f"{NS_P}{style}")
            if node is None:
                continue
            part = "ppt/" + rels[node.get(f"{NS_R}id")]
            eot = z.read(part)
            whole, size, _, flags = struct.unpack("<IIII", eot[:16])
            font, compressed = eot[-size:], bool(flags & EOT_COMPRESSED)
            if whole != len(eot) or flags & EOT_ENCRYPTED or not compressed and font[:4] != b"\0\1\0\0":
                raise DeckError(f"The kit's {family} ({style}) is not an EOT this can read: cannot measure with it.")
            out[(family, bold)] = (part, font, compressed)
    return out


def embedded_fonts(kit):
    """(family, bold) -> the font, as TrueType."""
    return EmbeddedFonts({k: (font, compressed) for k, (_, font, compressed) in embedded_parts(kit).items()})


class EmbeddedFonts(dict):
    """Decompressed when one is asked for: most of a kit's fonts never are."""

    def __getitem__(self, key):
        font, compressed = super().__getitem__(key)
        if compressed:
            font = mtx.decompress(font)
            self[key] = (font, False)
        return font

    def items(self):
        return [(key, self[key]) for key in self]


class Metrics:
    """Advance widths, from hmtx and cmap."""

    def __init__(self, kit):
        self._raw = embedded_fonts(kit)
        self._open = {}

    def font(self, family, bold):
        # A family with no bold file (Condensed One) is drawn from its regular one.
        key = (family, bold) if (family, bold) in self._raw else (family, False)
        if key not in self._raw:
            raise DeckError(f"The kit has no embedded font {family}: text in it cannot be measured.")
        if key not in self._open:
            f = TTFont(io.BytesIO(self._raw[key]))
            self._open[key] = (f, f.getBestCmap(), f["hmtx"], f["head"].unitsPerEm)
        return self._open[key]

    def width(self, text, family, bold, size):
        _, cmap, hmtx, upm = self.font(family, bold)
        missing = sorted({c for c in text if ord(c) not in cmap})
        if missing:
            raise Unfit(f"{family} has no {' '.join(missing)}, in \"{text}\"")
        return sum(hmtx[cmap[ord(c)]][0] for c in text) * size / upm

    def ink(self, text, family, bold, size):
        """The width of the drawn letters: the advances less the outer side bearings."""
        f, cmap, hmtx, upm = self.font(family, bold)
        first, last = cmap[ord(text[0])], cmap[ord(text[-1])]
        g = f["glyf"][last]
        right = hmtx[last][0] - hmtx[last][1] - (g.xMax - g.xMin)
        return self.width(text, family, bold, size) - (hmtx[first][1] + right) * size / upm


class Unfit(Exception):
    """A value that cannot be set in its place, and why."""


# ---- text ------------------------------------------------------------------------------------------------------


def talk_set(number):
    return SETS[(number - 1) % len(SETS)]


def text_shapes(shapes):
    for s in shapes:
        if s.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from text_shapes(s.shapes)
        elif s.has_text_frame and s.text_frame.text.strip():
            yield s


def anchored(slide, start):
    """The shapes whose text starts with the kit's placeholder, case ignored. Names change on every re-export."""
    return [s for s in text_shapes(slide.shapes) if s.text_frame.text.strip().lower().startswith(start.lower())]


def one(slide, start):
    found = anchored(slide, start)
    if len(found) != 1:
        raise DeckError(f'The kit slide has {len(found)} shapes starting "{start}", not one: the kit is not as measured.')
    return found[0]


def inner_width(shape):
    body = shape.text_frame._txBody.find(f"{NS_A}bodyPr")
    inset = sum(int(body.get(k, 91440)) for k in ("lIns", "rIns"))
    return (shape.width - inset) / EMU_PT


def style(run):
    r = run._r.find(f"{NS_A}rPr")
    latin = r.find(f"{NS_A}latin") if r is not None else None
    if latin is None or r.get("sz") is None:
        raise DeckError(f'The kit\'s "{run.text}" has no font or size of its own: the kit is not as measured.')
    return latin.get("typeface"), r.get("b") == "1", int(r.get("sz")) / 100


def lines_of(text, width_of, box):
    """How a renderer wraps `text` in `box`, word by word. A word wider than the box does not fit at all."""
    out = []
    for word in text.split():
        if width_of(word) > box:
            raise Unfit(f'"{word}" alone is {width_of(word):.0f} pt wide and the line is {box:.0f} pt')
        if out and width_of(f"{out[-1]} {word}") <= box:
            out[-1] = f"{out[-1]} {word}"
        else:
            out.append(word)
    return out


def only_run(paragraph):
    """The paragraph as one run, its first: the kit cuts one line into several where someone edited it."""
    first, *rest = paragraph.runs
    text = paragraph.text
    for run in rest:
        run.text = ""
    first.text = text
    return first


def set_fitting(metrics, run, text, box, max_lines):
    """Replaces one run's text, if it fits. `box` is what the paragraph has; the run is all that is on its line."""
    family, bold, size = style(run)
    n = len(lines_of(text, lambda s: metrics.width(s, family, bold, size), box))
    if n > max_lines:
        w = metrics.width(text, family, bold, size)
        raise Unfit(
            f'"{text}" is {w:.0f} pt wide: {n} lines of {box:.0f} pt, and there is room for {max_lines}'
        )
    run.text = text


def set_lines(metrics, run, text, box, max_lines):
    """As set_fitting, with the breaks written in: a renderer would also break at a hyphen, inside a postcode."""
    family, bold, size = style(run)
    set_fitting(metrics, run, text, box, max_lines)
    first, *rest = lines_of(text, lambda s: metrics.width(s, family, bold, size), box)
    run.text = first
    at = run._r
    for line in rest:
        br = etree.SubElement(at.getparent(), f"{NS_A}br")
        br.append(copy.deepcopy(run._r.find(f"{NS_A}rPr")))
        more = copy.deepcopy(run._r)
        more.find(f"{NS_A}t").text = line
        at.addnext(br)
        br.addnext(more)
        at = more


def break_title(metrics, words, family, bold, size, box):
    """At most three lines, every one inside the box: the fewest lines, then the most even. None if there is no such break."""
    def w(ws):
        return metrics.width(" ".join(ws), family, bold, size)

    best = None
    n = len(words)
    for count in range(1, min(TITLE_LINES, n) + 1):
        cuts = [()] if count == 1 else [(i,) for i in range(1, n)] if count == 2 else [
            (i, j) for i in range(1, n - 1) for j in range(i + 1, n)
        ]
        for cut in cuts:
            edges = (0, *cut, n)
            lines = [words[a:b] for a, b in zip(edges, edges[1:])]
            widest = max(w(line) for line in lines)
            if widest <= box and (best is None or widest < best[0]):
                best = (widest, lines)
        if best:
            return [" ".join(line) for line in best[1]]
    return None


def fill_title(metrics, slide, title):
    shape = one(slide, "TALK")
    paragraphs = shape.text_frame.paragraphs
    if len(paragraphs) != TITLE_LINES or any(len(p.runs) != 1 for p in paragraphs):
        raise DeckError("The kit's talk title is not three lines of one run each: the kit is not as measured.")
    family, bold, size = style(paragraphs[0].runs[0])
    box = inner_width(shape)
    words = title.upper().split()  # the kit sets talk titles in capitals
    lines = break_title(metrics, words, family, bold, size, box)
    if lines is None:
        wide = [f"{x} ({metrics.width(x, family, bold, size):.0f} pt)" for x in words
                if metrics.width(x, family, bold, size) > box]
        why = f"too wide for a line by itself: {', '.join(wide)}" if wide else "no break over three lines fits"
        raise Unfit(f'the title "{title}" does not fit three lines of {box:.0f} pt at {size:.0f} pt ({why})')
    for i, p in enumerate(paragraphs):
        p.runs[0].text = lines[i] if i < len(lines) else ""


# ---- slides ----------------------------------------------------------------------------------------------------


def duplicate(prs, source):
    """A new slide at the end, the same as `source`. python-pptx has no call for this."""
    new = prs.slides.add_slide(source.slide_layout)
    tree = new.shapes._spTree
    for el in list(tree):
        if el.tag not in (f"{NS_P}nvGrpSpPr", f"{NS_P}grpSpPr"):
            tree.remove(el)
    ids = {}
    for rid, rel in source.part.rels.items():
        # The layout is the new slide's already; speaker notes belong to the kit's own slide and would drag it along.
        if rel.reltype in (RT.SLIDE_LAYOUT, RT.NOTES_SLIDE):
            continue
        ids[rid] = (
            new.part.relate_to(rel.target_ref, rel.reltype, is_external=True)
            if rel.is_external
            else new.part.relate_to(rel.target_part, rel.reltype)
        )

    def carried(el):
        el = copy.deepcopy(el)
        for node in el.iter():
            for name, value in node.attrib.items():
                if name.startswith(NS_R) and value:
                    node.set(name, ids[value])
        return el

    for el in source.shapes._spTree:
        if el.tag not in (f"{NS_P}nvGrpSpPr", f"{NS_P}grpSpPr"):
            tree.append(carried(el))
    bg = source._element.cSld.find(f"{NS_P}bg")
    if bg is not None:
        new._element.cSld.insert(0, carried(bg))
    for el in source._element:
        if el.tag != f"{NS_P}cSld":
            for old in new._element.findall(el.tag):
                new._element.remove(old)
            new._element.append(carried(el))
    return new


def drop(shape):
    shape._element.getparent().remove(shape._element)


def by_position(shapes):
    """Top row first, then left to right. The file's own order is neither, and differs between names and photos."""
    return sorted(shapes, key=lambda s: (round(s.top / 91440), s.left))


def picture_bytes(path, png=False):
    """Upright (a phone stores a turned photo with a note to turn it) and in a format PowerPoint reads."""
    try:
        im = ImageOps.exif_transpose(Image.open(path))
        im.load()
    except OSError as e:
        raise Unfit(f"the image {path} cannot be read ({e})") from e
    im.thumbnail((1600, 1600))
    out = io.BytesIO()
    if png:
        im.convert("RGBA").save(out, "PNG")
    else:
        im.convert("RGB").save(out, "JPEG", quality=92)
    out.seek(0)
    return out


def put_photo(placeholder, path):
    data = picture_bytes(path)
    # insert_picture keeps no position of its own and takes the LAYOUT's, by index; the kit's indexes repeat, so two
    # photos would land on one spot. The placeholder's own position, circle and outline are put back.
    own = copy.deepcopy(placeholder._element.spPr)
    pic = placeholder.insert_picture(data)
    pic._element.replace(pic._element.spPr, own)


def put_logo(slide, path):
    x = one(slide, "X")
    old = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE and s.left > x.left and s.top < Emu(2 * 914400)]
    if len(old) != 1:
        raise DeckError("The kit's joint opening has no single second logo: the kit is not as measured.")
    old = old[0]
    data = picture_bytes(path, png=True)
    w, h = Image.open(data).size
    data.seek(0)
    scale = min(old.width / w, old.height / h)
    width, height = int(w * scale), int(h * scale)
    pic = slide.shapes.add_picture(data, old.left, old.top + (old.height - height) // 2, width, height)
    old._element.addprevious(pic._element)
    drop(old)


def mongodb_logo(slide):
    found = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.GROUP and anchored(s, "User Group,")]
    if len(found) != 1:
        raise DeckError(f"The kit's slide has {len(found)} MongoDB logos, not one: the kit is not as measured.")
    return found[0]


def put_partner(slide, joint, path):
    """The joint opening's " X <logo>" beside the talk slide's MongoDB logo, scaled as that one is."""
    here, there, x = mongodb_logo(slide), mongodb_logo(joint), one(joint, "X")
    scale, inch = here.height / there.height, 914400
    data = picture_bytes(path, png=True)  # unreadable: nothing is put, and it is said
    w, h = Image.open(data).size
    data.seek(0)
    el = copy.deepcopy(x._element)
    slide.shapes._spTree.append(el)
    mark = slide.shapes[-1]
    el.nvSpPr.cNvPr.set("id", str(max(int(i) for i in slide.shapes._spTree.xpath("//p:cNvPr/@id")) + 1))
    mark.left, mark.width = int(PARTNER_X * inch), int(x.width * scale)
    mark.top, mark.height = int(here.top + (x.top - there.top) * scale), int(x.height * scale)
    body = el.txBody.find(f"{NS_A}bodyPr")
    for side in ("tIns", "bIns", "rIns"):
        body.set(side, str(int(int(body.get(side)) * scale)))
    # In the colour of the MongoDB logo's own words: the kit's, for this tone.
    ink = one(slide, "User Group,").text_frame.paragraphs[0].runs[0]._r.find(f"{NS_A}rPr/{NS_A}solidFill")
    for r in el.iter(f"{NS_A}rPr", f"{NS_A}endParaRPr"):
        r.set("sz", str(round(int(r.get("sz")) * scale / 100) * 100))
        old = r.find(f"{NS_A}solidFill")
        r.replace(old, copy.deepcopy(ink))
    logo_there = [s for s in joint.shapes if s.shape_type == MSO_SHAPE_TYPE.PICTURE and s.left > x.left and s.top < 2 * inch][0]
    box_w, box_h = PARTNER_PLACE["width"] * inch, PARTNER_PLACE["height"] * inch
    fit = min(box_w / w, box_h / h)
    width, height = int(w * fit), int(h * fit)
    top = here.top + (logo_there.top - there.top) * scale
    slide.shapes.add_picture(data, int(PARTNER_PLACE["left"] * inch), int(top + (box_h - height) / 2), width, height)


def hosted_at(slide):
    """The HOSTED AT block, on the dark side of both openings: (its label, the card's picture, every shape of it)."""
    found = anchored(slide, "HOSTED AT")
    if not found:
        raise DeckError("The kit's opening has no HOSTED AT block: the kit is not as measured.")
    label, inch = found[0], 914400
    block = [s for s in slide.shapes
             if -0.1 * inch < s.left - label.left < 0.3 * inch and -0.1 * inch < s.top - label.top < 1.5 * inch]
    cards = [s for s in block if s.shape_type == MSO_SHAPE_TYPE.PICTURE]
    if len(cards) != 1:
        raise DeckError(f"The kit's HOSTED AT block has {len(cards)} pictures, not one: the kit is not as measured.")
    return label, cards[0], block


def venue_card(path, width, height):
    """The whole card as a picture: the logo, whole and centred, on the kit's dark, or on the logo's own background when
    it has a plain one, so that no box shows around it. The corners follow the kit's frame."""
    logo = Image.open(picture_bytes(path, png=True))
    w = 1600
    h = round(w * height / width)
    edge = [logo.getpixel((x, y)) for x in (0, logo.width - 1) for y in (0, logo.height // 2, logo.height - 1)]
    plain = all(p[3] == 255 and max(abs(a - b) for a, b in zip(p, edge[0])) < 12 for p in edge)
    card = Image.new("RGBA", (w, h), (*(edge[0][:3] if plain else KIT_DARK), 255))
    scale = min(w * CARD_SHARE / logo.width, h * CARD_SHARE / logo.height)
    logo = logo.resize((max(1, round(logo.width * scale)), max(1, round(logo.height * scale))), Image.LANCZOS)
    card.alpha_composite(logo, ((w - logo.width) // 2, (h - logo.height) // 2))
    corners = Image.new("L", (w * 2, h * 2), 0)
    ImageDraw.Draw(corners).rounded_rectangle((0, 0, w * 2 - 1, h * 2 - 1), round(h * 2 * 0.046), fill=255)
    card.putalpha(corners.resize((w, h), Image.LANCZOS))
    out = io.BytesIO()
    card.save(out, "PNG")
    out.seek(0)
    return out


def put_venue_logo(slide, path):
    _, old, _ = hosted_at(slide)
    pic = slide.shapes.add_picture(venue_card(path, old.width, old.height), old.left, old.top, old.width, old.height)
    old._element.addprevious(pic._element)
    drop(old)


class Slide:
    """One slide being filled: what could not be set keeps the kit's own text, and is reported."""

    def __init__(self, metrics, slide):
        self.metrics, self.slide, self.unfit = metrics, slide, []

    def attempt(self, label, fn):
        try:
            fn()
        except Unfit as e:
            self.unfit.append(f"{label}: {e}")

    def common(self, fields):
        m, slide = self.metrics, self.slide
        logo = one(slide, "User Group,")
        place = [r for p in logo.text_frame.paragraphs for r in p.runs if r.text.strip()]
        if len(place) != 2:  # "Location" on the talk slides, "Lisboa" and "Lisbon" on the openings
            raise DeckError('The kit\'s logo is not "User Group," and a place: the kit is not as measured.')
        place[1].text = LOCATION

        when = one(slide, "TUESDAY")
        run = only_run(when.text_frame.paragraphs[0])
        day, time = (" ".join(x.split()) for x in run.text.split("|"))
        line = f"{fields.get('day') or day} | {fields.get('time') or time}"
        self.attempt("the date line", lambda: set_fitting(m, run, line, inner_width(when), 1))


def fill_opening(metrics, slide, o):
    s = Slide(metrics, slide)
    s.common(o)
    shape = one(slide, "Building Smarter Applications")
    paragraphs = shape.text_frame.paragraphs
    _, card, block = hosted_at(slide)
    # The title's own box runs under the HOSTED AT card on the solo opening: a line stops short of the card.
    box = min(inner_width(shape), (card.left - shape.left) / EMU_PT - 18)

    def title():
        set_lines(metrics, paragraphs[0].runs[0], o["title"], box, TITLE_LINES)
        for p in paragraphs[1:]:
            for r in p.runs:
                r.text = ""

    s.attempt("the event title", title)
    venue = one(slide, "VENUE")
    name, address = (only_run(p) for p in venue.text_frame.paragraphs)
    if o.get("venue"):
        s.attempt("the venue", lambda: set_fitting(metrics, name, o["venue"], inner_width(venue), 1))
    if o.get("address") == "":
        address.text = ""
    elif o.get("address"):
        s.attempt("the venue address",
                  lambda: set_lines(metrics, address, o["address"], inner_width(venue), ADDRESS_LINES))
    if o.get("logo"):
        s.attempt("the co-host logo", lambda: put_logo(slide, o["logo"]))
    if o.get("online"):  # nobody hosts it
        for part in block:
            drop(part)
    elif o.get("venueLogo"):
        s.attempt("the venue's logo", lambda: put_venue_logo(slide, o["venueLogo"]))
    return s.unfit


def fill_talk(metrics, slide, fields, talk, joint):
    s = Slide(metrics, slide)
    fill_title(metrics, slide, talk["title"])  # does not fit: no slide at all
    s.common(fields)
    if talk.get("logo"):
        s.attempt("the co-host logo", lambda: put_partner(slide, joint, talk["logo"]))
    names = by_position(anchored(slide, "Speaker Name"))
    photos = by_position([
        p for p in slide.placeholders if p.placeholder_format.type == PP_PLACEHOLDER.PICTURE
    ])
    speakers = talk["speakers"]
    if len(names) != len(speakers) or len(photos) != len(speakers):
        raise DeckError(f"The kit's talk slide for {len(speakers)} has {len(names)} names and {len(photos)} photos: "
                        "the kit is not as measured.")
    for who, block, photo in zip(speakers, names, photos):
        box = inner_width(block)
        for p, key in zip(block.text_frame.paragraphs, ("name", "role", "company")):
            value = who.get(key)
            if value is None:
                continue
            if value == "":  # nothing to say there, as opposed to not known yet
                p.runs[0].text = ""
                continue
            s.attempt(f"{who['name']}: {key}",
                      lambda run=p.runs[0], v=value: set_fitting(metrics, run, v, box, 1))
        if who.get("photo"):
            s.attempt(f"{who['name']}: photo", lambda ph=photo, f=who["photo"]: put_photo(ph, f))
    return s.unfit


def assemble(kit, plan):
    """The whole deck from the pristine kit, every time. -> (presentation, a report per slide)"""
    metrics = Metrics(kit)
    prs = Presentation(io.BytesIO(kit))
    source = list(prs.slides)
    if len(source) != KIT_SLIDES:
        raise DeckError(f"The kit has {len(source)} slides, not {KIT_SLIDES}.")
    report = []

    def add(key, kit_index, fill=None, held=False):
        """`held`: something it cannot be made without is missing. It is still measured, and then taken out."""
        slide = duplicate(prs, source[kit_index])
        try:
            built, problems = not held, fill(slide) if fill else []
        except Unfit as e:
            built, problems = False, [str(e)]
        if not built:
            last = prs.slides._sldIdLst[-1]
            prs.part.drop_rel(last.rId)
            prs.slides._sldIdLst.remove(last)
        report.append({"key": key, "built": built, "problems": problems})

    add("intro", INTRO)
    o = plan["opening"]
    add("opening", JOINT if o["joint"] else SOLO, lambda s: fill_opening(metrics, s, o),
        # The kit's card holds a real company's logo: without the venue's own, no opening is made.
        held=not o.get("online") and not o.get("venueLogo"))
    for t in plan["talks"]:
        key, count = f"talk-{t['number']}", len(t["speakers"])
        if not 1 <= count <= MAX_SPEAKERS:
            problem = f"{count} speakers, and the kit has a talk slide for 1 to {MAX_SPEAKERS}"
            report.append({"key": key, "built": False, "problems": [problem]})
            continue
        add(key, talk_set(t["number"])["first"] + count - 1, lambda s, t=t: fill_talk(metrics, s, o, t, source[JOINT]))
    add("closing", CLOSING)

    ids = prs.slides._sldIdLst
    for el in list(ids)[:KIT_SLIDES]:
        prs.part.drop_rel(el.rId)
        ids.remove(el)
    return prs, report


def save(prs, path):
    """The same deck is the same bytes: python-pptx stamps each part with the time of day."""
    raw = io.BytesIO()
    prs.save(raw)
    src = zipfile.ZipFile(raw)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as out:
        for name in src.namelist():
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            out.writestr(info, src.read(name))


# ---- rendering -------------------------------------------------------------------------------------------------


def named_as_used(font, family, bold):
    """The font under the name and weight the deck asks for it by."""
    f = TTFont(io.BytesIO(font))
    f["name"].names = [n for n in f["name"].names if n.nameID not in (1, 2, 4, 6, 16, 17, 21, 22)]
    look = "Bold" if bold else "Regular"
    for i, text in ((1, family), (2, look), (4, f"{family} {look}"), (6, f"{family.replace(' ', '')}-{look}")):
        f["name"].setName(text, i, 3, 1, 0x409)
    f["OS/2"].usWeightClass = 700 if bold else 400
    f["OS/2"].fsSelection = f["OS/2"].fsSelection & ~0x61 | (0x20 if bold else 0x40)
    f["head"].macStyle = 1 if bold else 0
    out = io.BytesIO()
    f.save(out)
    return out.getvalue()


def for_drawing(deck, folder):
    """A copy of the deck for LibreOffice alone. PowerPoint embeds a file under the name the slides use, whatever name is
    inside it: in one save of the kit "Special Gothic" was a file that calls itself "Special Gothic SemiBold". PowerPoint
    goes by the first name, LibreOffice by the second, does not find it, and draws Bold. In the copy the two agree."""
    data = Path(deck).read_bytes()
    fonts = {}
    for (family, bold), (part, _, _) in embedded_parts(data).items():
        if family in {name for name, _, _ in PROOF_FONTS}:
            fonts[part] = (family, bold)
    raw = embedded_fonts(data)
    out = Path(folder) / Path(deck).name.replace(".pptx", "-drawn.pptx")
    src = zipfile.ZipFile(io.BytesIO(data))
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as z:
        for name in src.namelist():
            body = src.read(name)
            if name in fonts:
                family, bold = fonts[name]
                font = named_as_used(raw[(family, bold)], family, bold)
                old = struct.unpack("<I", body[4:8])[0]
                head = bytearray(body[:-old])
                flags = struct.unpack("<I", head[12:16])[0] & ~EOT_COMPRESSED
                struct.pack_into("<II", head, 0, len(head) + len(font), len(font))
                struct.pack_into("<I", head, 12, flags)
                struct.pack_into("<I", head, 28, 700 if bold else 400)
                body = bytes(head) + font
            z.writestr(name, body)
    return out


def to_pdf(soffice, deck, folder):
    deck = for_drawing(deck, folder)
    profile = Path(folder) / "profile"
    r = subprocess.run(
        [soffice, f"-env:UserInstallation={profile.as_uri()}", "--headless", "--convert-to", "pdf",
         "--outdir", str(folder), str(deck)],
        capture_output=True, text=True, timeout=180,
    )
    pdf = Path(folder) / (Path(deck).stem + ".pdf")
    if not pdf.is_file():
        raise DeckError(f"LibreOffice made no PDF of the deck: {(r.stderr or r.stdout).strip()[:300]}")
    return pdf


def pages(pdf):
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf))
    for page in doc:
        yield page.render(scale=PNG_WIDTH / page.get_width()).to_pil().convert("RGB")


def ink_rows(im):
    """(left, right) of each line of text on a plain background, top to bottom."""
    bg = im.getpixel((0, 0))
    diff = Image.eval(
        Image.merge("RGB", [c.point(lambda v, b=b: abs(v - b)) for c, b in zip(im.split(), bg)]).convert("L"),
        lambda v: 255 if v > 40 else 0,
    )
    rows, start = [], None
    w, h = diff.size
    flat = [diff.crop((0, y, w, y + 1)).getbbox() is not None for y in range(h)] + [False]
    for y, on in enumerate(flat):
        if on and start is None:
            start = y
        elif not on and start is not None:
            box = diff.crop((0, start, w, y)).getbbox()
            rows.append((box[0], box[2]))
            start = None
    return rows


# No kerning pairs matter much in these, and none has an ascender or accent that would join two lines.
PROOF_TEXT = ("CHANGE", "SEARCH", "HOUSE")
PROOF_FONTS = (
    ("Special Gothic Condensed One", True, 14400),
    ("Special Gothic Expanded One", False, 6000),
    ("Special Gothic Medium", False, 6000),
    ("Special Gothic", False, 6000),
    ("Special Gothic", True, 6000),
)
# Lexend Deca Light is left out on purpose: LibreOffice draws it a weight heavier (its "bold" file in the kit is Lexend
# Deca Regular, and that one wins), and the kit sets it on one thing only, the space in "User Group, Lisbon".


def drawn_bold(metrics, family, bold, size):
    """Condensed One is set bold but has no bold file: LibreOffice thickens the outline by 1/25 of the size. The
    advances, which decide where a line breaks, stay the same."""
    return size / 25 if bold and (family, True) not in metrics._raw else 0


def prove(kit, soffice, keep=None, fonts=PROOF_FONTS):
    """Renders known strings on a talk slide and compares each line's width with the metrics."""
    metrics = Metrics(kit)
    prs = Presentation(io.BytesIO(kit))
    source = list(prs.slides)[SETS[0]["first"]]
    for family, bold, size in fonts:
        slide = duplicate(prs, source)
        title = one(slide, "TALK")
        for s in list(slide.shapes):
            if s._element is not title._element:
                drop(s)
        # Clear of the panel edge, on the plain left half; lines apart, so each can be measured.
        for p, text in zip(title.text_frame.paragraphs, PROOF_TEXT):
            p.runs[0].text = text
            p.line_spacing = 1.0
            r = p.runs[0]._r.find(f"{NS_A}rPr")
            r.set("sz", str(size))
            r.set("b", "1" if bold else "0")
            for t in ("latin", "ea", "cs", "sym"):
                el = r.find(f"{NS_A}{t}")
                if el is not None:
                    el.set("typeface", family)
    ids = prs.slides._sldIdLst
    for el in list(ids)[:KIT_SLIDES]:
        prs.part.drop_rel(el.rId)
        ids.remove(el)
    out = []
    with tempfile.TemporaryDirectory() as tmp:
        deck = Path(tmp) / "proof.pptx"
        save(prs, deck)
        for (family, bold, size), im in zip(fonts, pages(to_pdf(soffice, deck, tmp))):
            if keep:
                im.save(Path(keep) / f"proof-{family.replace(' ', '')}{'-Bold' if bold else ''}.png")
            # The left half, above the layout's own footer logo.
            half = im.crop((0, 0, im.width // 2 - 4, im.height * 85 // 100))
            rows = ink_rows(half)
            pt = 1440 / im.width
            for i, text in enumerate(PROOF_TEXT):
                known = family if (family, False) in metrics._raw else PROOF_FONTS[0][0]  # the negative control
                want = metrics.ink(text, known, bold, size / 100) + drawn_bold(metrics, known, bold, size / 100)
                got = (rows[i][1] - rows[i][0]) * pt if len(rows) == len(PROOF_TEXT) else None
                ok = got is not None and abs(got - want) <= max(want * PROOF_TOLERANCE, 1.5)
                out.append({"font": f"{family}{' bold' if bold else ''}", "text": text, "computed": round(want, 1),
                            "rendered": None if got is None else round(got, 1), "ok": ok})
    return out


def words(slide):
    """The words on a slide, in order. They tell a slide from another after an editor has saved the deck (its ids do not:
    LibreOffice numbers them again), and whether a time or a title is on it."""
    lines = ("".join(e.text or "" if e.tag == f"{NS_A}t" else " " for e in p.iter(f"{NS_A}t", f"{NS_A}br"))
             for p in slide._element.iter(f"{NS_A}p"))
    return [w for line in lines for w in re.findall(r"[^\W_]+", line.lower())]


def lost_fonts(deck):
    """The kit's families that a slide uses and the deck no longer has inside: LibreOffice would draw another font."""
    data = Path(deck).read_bytes()
    inside = {family for family, _ in embedded_parts(data)}
    z = zipfile.ZipFile(io.BytesIO(data))
    text = "".join(z.read(n).decode("utf8") for n in z.namelist() if re.fullmatch(r"ppt/slides/slide\d+\.xml", n))
    return sorted({f for f, _, _ in PROOF_FONTS if f'typeface="{f}"' in text} - inside)


def render(soffice, deck, out):
    lost = lost_fonts(deck)
    if lost:
        raise DeckError(f"The deck was saved without the fonts it uses ({', '.join(lost)}): its images would be drawn with "
                        "others, so none was made. Save it again with the fonts embedded.")
    # A hidden slide is not drawn.
    slides = [s for s in Presentation(str(deck)).slides if s._element.get("show") not in ("0", "false")]
    with tempfile.TemporaryDirectory() as tmp:
        images = list(pages(to_pdf(soffice, deck, tmp)))
    if len(images) != len(slides):
        raise DeckError(f"LibreOffice drew {len(images)} slides of {len(slides)}: no image was written.")
    drawn = []
    for i, (im, slide) in enumerate(zip(images, slides), 1):
        name = f"{i:02d}.png"
        im.save(Path(out) / name)
        drawn.append({"file": name, "words": words(slide)})
    return drawn


# ---- commands --------------------------------------------------------------------------------------------------


def main(command, q):
    if command == "render":
        return {"pages": render(q["soffice"], q["deck"], q["out"])}
    kit = open_kit(q)
    if command == "fonts":
        used = set(q["families"])
        out, seen = [], set()
        for (family, bold), data in embedded_fonts(kit).items():
            name = TTFont(io.BytesIO(data))["name"].getDebugName(6)
            if family not in used or name in seen:
                continue
            seen.add(name)
            path = Path(q["out"]) / f"{name}.ttf"
            path.write_bytes(data)
            out.append(str(path))
        return {"files": out}
    if command == "prove":
        return {"lines": prove(kit, q["soffice"], q.get("keep"))}
    prs, report = assemble(kit, q["plan"])
    if command == "build":
        save(prs, q["out"])
        for r, slide in zip([r for r in report if r["built"]], prs.slides):
            r["words"] = words(slide)
    elif command != "check":
        raise DeckError(f"unknown command {command}")
    return {"slides": report}


if __name__ == "__main__":
    try:
        answer = main(sys.argv[1], json.load(sys.stdin))
    except DeckError as e:
        answer = {"error": str(e)}
    json.dump(answer, sys.stdout)
