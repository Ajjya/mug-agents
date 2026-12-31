"""Against the real kit, which is not in the repository: skipped where it is absent.

  private/deck/venv/bin/python tools/deck/test_deck.py
"""

import io
import tempfile
import unittest
from pathlib import Path

from fontTools.ttLib import TTFont
from PIL import Image, ImageStat
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE

import deck

KIT = Path(__file__).resolve().parents[2] / "private" / "deck" / "kit.pptx"
BOX = 565.2


def words(slide):
    return [s.text_frame.text.strip() for s in deck.text_shapes(slide.shapes)]


@unittest.skipUnless(KIT.is_file(), "the design kit is not here")
class Deck(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.kit = KIT.read_bytes()
        cls.metrics = deck.Metrics(cls.kit)
        cls.tmp = tempfile.TemporaryDirectory()
        cls.photos = []
        for i, colour in enumerate(("red", "green", "blue", "white")):
            p = Path(cls.tmp.name) / f"{i}.png"
            Image.new("RGB", (300, 400), colour).save(p)
            cls.photos.append(str(p))
        opening = {"joint": False, "title": "Sample meetup", "day": "TUESDAY, MARCH 2, 2027",
                   "time": "06:30 PM - 08:30 PM", "venue": "Works", "address": "Rua 1", "venueLogo": cls.photos[1]}
        four = [{"name": f"Name {i}", "role": "Role", "company": "Co", "photo": cls.photos[i]} for i in range(4)]
        cls.plan = {"opening": opening, "talks": [
            {"number": 1, "title": "Change streams at scale", "speakers": four[:1]},
            {"number": 2, "title": "Schema design", "speakers": four},
            {"number": 4, "title": "Sharding", "speakers": four[:2]},
            {"number": 5, "title": "Indexes", "speakers": four[:3]},
        ]}
        cls.prs, cls.report = deck.assemble(cls.kit, cls.plan)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def title(self, text):
        return deck.break_title(self.metrics, text.split(), "Special Gothic Condensed One", True, 144, BOX)

    def test_widths_are_the_fonts_own(self):
        w = lambda s: self.metrics.width(s, "Special Gothic Condensed One", True, 144)
        self.assertAlmostEqual(w("CHANGE STREAMS"), 850.3, 1)
        self.assertAlmostEqual(w("A VERY LONG"), 601.2, 1)
        self.assertAlmostEqual(w("W" * 10), 959.0, 1)

    def test_a_title_breaks_by_width_not_by_count(self):
        self.assertEqual(self.title("CHANGE STREAMS"), ["CHANGE", "STREAMS"])
        self.assertIsNotNone(self.title("I" * 18))  # eighteen narrow letters fit
        self.assertIsNone(self.title("W" * 6))  # six wide ones do not
        self.assertIsNone(self.title("CHANGE STREAMS SEARCH INDEXES"))  # each fits, four lines do not
        self.assertIsNone(self.title("PRODUCTION"))

    def test_no_word_is_ever_lost(self):
        text = "ONE TWO SIX TEN AND ALL"
        lines = self.title(text)
        self.assertEqual(" ".join(lines), text)

    def test_a_title_that_does_not_fit_makes_no_slide(self):
        plan = {**self.plan, "talks": [{"number": 1, "title": "Production", "speakers": [{"name": "A"}]}]}
        prs, report = deck.assemble(self.kit, plan)
        self.assertEqual(len(prs.slides), 3)
        self.assertFalse(report[2]["built"])
        self.assertIn("PRODUCTION (604 pt)", report[2]["problems"][0])

    def test_a_character_the_font_lacks_is_said(self):
        with self.assertRaises(deck.Unfit):
            self.metrics.width("データ", "Special Gothic", False, 20)

    def test_the_same_plan_is_the_same_bytes(self):
        a, b = Path(self.tmp.name) / "a.pptx", Path(self.tmp.name) / "b.pptx"
        deck.save(self.prs, a)
        deck.save(deck.assemble(self.kit, self.plan)[0], b)
        self.assertEqual(a.read_bytes(), b.read_bytes())
        # And it opens again with the slides it should have, none of the kit's own.
        again = list(Presentation(str(a)).slides)
        self.assertEqual(len(again), 7)
        self.assertFalse([w for s in again for w in words(s) if "TALK" in w or "Speaker Name" in w])

    def test_a_logo_is_fitted_whole_in_its_place(self):
        plain = deck.assemble(self.kit, {**self.plan, "opening": {**self.plan["opening"], "joint": True}})[0].slides[1]
        pictures = lambda s: [x for x in s.shapes if x.shape_type == MSO_SHAPE_TYPE.PICTURE]
        place = max((x for x in pictures(plain) if x.top < 2 * 914400), key=lambda x: x.left)
        for size in ((640, 640), (800, 200), (200, 600), (1600, 100)):
            p = Path(self.tmp.name) / "logo.png"
            Image.new("RGB", size, "navy").save(p)
            opening = {**self.plan["opening"], "joint": True, "logo": str(p)}
            slide = deck.assemble(self.kit, {**self.plan, "opening": opening})[0].slides[1]
            pic = max((x for x in pictures(slide) if x.top < 2 * 914400), key=lambda x: x.left)
            self.assertAlmostEqual(pic.width / pic.height, size[0] / size[1], 1)
            self.assertLessEqual(pic.width, place.width)
            self.assertLessEqual(pic.height, place.height)
            self.assertTrue(abs(pic.width - place.width) < 2 or abs(pic.height - place.height) < 2)
            self.assertEqual((pic.crop_left, pic.crop_right, pic.crop_top, pic.crop_bottom), (0, 0, 0, 0))

    def test_the_co_hosts_logo_is_beside_the_mongodb_one_on_every_talk_slide(self):
        inch = 914400
        p = Path(self.tmp.name) / "partner.png"
        for size in ((800, 250), (300, 300), (1600, 100)):
            Image.new("RGBA", size, "navy").save(p)
            for number in (1, 2):
                for count in (1, 2, 3, 4):
                    talk = {"number": number, "title": "Sharding", "speakers": [{"name": "A"}] * count, "logo": str(p)}
                    slide = deck.assemble(self.kit, {**self.plan, "talks": [talk]})[0].slides[2]
                    ours = deck.mongodb_logo(slide)
                    mark = deck.one(slide, "X")
                    pic = slide.shapes[-1]
                    self.assertAlmostEqual(pic.width / pic.height, size[0] / size[1], 1)
                    self.assertLess(ours.left + ours.width, mark.left)
                    self.assertLess(mark.left + mark.width, pic.left)
                    self.assertLess(pic.left + pic.width, 9.6 * inch)  # the halves meet at 10
                    self.assertGreaterEqual(pic.top, ours.top)
                    self.assertLess(pic.top + pic.height, ours.top + ours.height)
                    fill = lambda s: deck.etree.tostring(
                        s.text_frame.paragraphs[0].runs[0]._r.find(f".//{deck.NS_A}solidFill"))
                    self.assertEqual(fill(mark), fill(deck.one(slide, "User Group,")))
                    ids = slide.shapes._spTree.xpath("//p:cNvPr/@id")
                    self.assertEqual(len(ids), len(set(ids)))
        plain = deck.assemble(self.kit, self.plan)[0].slides[2]
        self.assertEqual(deck.anchored(plain, "X"), [])

    def test_only_the_run_that_changes_is_touched(self):
        logo = deck.one(self.prs.slides[1], "User Group,")
        self.assertEqual([r.text for r in logo.text_frame.paragraphs[0].runs], ["User Group,", " ", "Lisbon"])
        source = deck.one(Presentation(io.BytesIO(self.kit)).slides[1], "User Group,")
        fonts = lambda s: [deck.style(r) for r in s.text_frame.paragraphs[0].runs]
        self.assertEqual(fonts(logo), fonts(source))

    def test_no_slide_has_a_registration_link_and_the_date_stays(self):
        # A link in the plan is not put anywhere either.
        talks = [{"number": n, "title": "Schema design", "speakers": [{"name": "A"}]} for n in (1, 2, 3)]
        for joint in (False, True):
            opening = {**self.plan["opening"], "joint": joint, "link": "https://luma.com/sample"}
            prs, report = deck.assemble(self.kit, {"opening": opening, "talks": talks})
            self.assertEqual([r["problems"] for r in report], [[]] * 6)
            for i, slide in enumerate(prs.slides):
                text = "\n".join(words(slide)).lower()
                for w in ("register", "luma", ".link/", "http"):
                    self.assertNotIn(w, text)
                if 1 <= i <= 4:
                    self.assertIn("tuesday, march 2, 2027 | 06:30 pm - 08:30 pm", text)

    def test_every_speaker_has_the_photo_beside_their_name(self):
        """On all eight talk slides: the names in reading order, each with its own photo under, over or left of it."""
        four = self.plan["talks"][1]["speakers"]
        for number in (1, 2):
            for count in (1, 2, 3, 4):
                talk = {"number": number, "title": "Sharding", "speakers": four[:count]}
                prs, report = deck.assemble(self.kit, {**self.plan, "talks": [talk]})
                self.assertEqual(report[2], {"key": f"talk-{number}", "built": True, "problems": []})
                slide = prs.slides[2]
                self.assertFalse([w for w in words(slide) if "Speaker Name" in w])
                names = deck.by_position(deck.anchored(slide, "Name"))
                self.assertEqual([n.text_frame.text.split("\n")[0] for n in names], [f"Name {i}" for i in range(count)])
                pics = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PLACEHOLDER and hasattr(s, "image")]
                self.assertEqual(len(pics), count)
                middle = lambda s: (s.left + s.width / 2, s.top + s.height / 2)
                for i, name in enumerate(names):
                    near = min(pics, key=lambda p: sum((a - b) ** 2 for a, b in zip(middle(p), middle(name))))
                    want = Image.open(self.photos[i]).convert("RGB").getpixel((5, 5))
                    got = Image.open(io.BytesIO(near.image.blob)).convert("RGB").getpixel((5, 5))
                    self.assertTrue(all(abs(a - b) < 6 for a, b in zip(want, got)), (number, count, want, got))

    def test_the_position_picks_the_set_and_the_speakers_the_slide(self):
        kit = list(Presentation(io.BytesIO(self.kit)).slides)
        same = lambda a, b: a.slide_layout.name == b.slide_layout.name and (
            [(s.left, s.top) for s in a.placeholders] == [(s.left, s.top) for s in b.placeholders])
        # Talks 1, 2, 4 and 5, given by 1, 4, 2 and 3: kit slides 4, 11, 9 and 6.
        built = deck.assemble(self.kit, {**self.plan, "talks": [
            {**t, "speakers": [{"name": s["name"]} for s in t["speakers"]]} for t in self.plan["talks"]]})[0]
        for slide, index in zip(list(built.slides)[2:6], (3, 10, 8, 5)):
            self.assertEqual([i for i in range(3, 11) if same(slide, kit[i])], [index])
        self.assertEqual([deck.talk_set(n)["name"] for n in (1, 2, 3, 4)], ["A", "B", "A", "B"])

    def test_the_tones_are_the_kits(self):
        """SETS says which half is dark, and an image is chosen by it: measured on the kit as it is drawn."""
        soffice = "/Applications/LibreOffice.app/Contents/MacOS/soffice"
        if not Path(soffice).is_file():
            self.skipTest("LibreOffice is not here")
        images = list(deck.pages(deck.to_pdf(soffice, KIT, self.tmp.name)))
        for talks in deck.SETS:
            for im in images[talks["first"]:talks["first"] + deck.MAX_SPEAKERS]:
                w, h = im.size
                halves = [ImageStat.Stat(im.convert("L").crop(b)).mean[0] for b in ((0, 0, w // 2, h), (w // 2, 0, w, h))]
                tones = ["dark" if v < 90 else "light" for v in halves]
                self.assertEqual(tones, [talks["title"], talks["speakers"]], halves)

    def test_any_deck_is_drawn_and_says_the_words_on_each_slide(self):
        soffice = "/Applications/LibreOffice.app/Contents/MacOS/soffice"
        if not Path(soffice).is_file():
            self.skipTest("LibreOffice is not here")
        prs = deck.assemble(self.kit, self.plan)[0]
        ids = prs.slides._sldIdLst
        ids.insert(0, ids[2])  # talk 1 moved to the front
        prs.slides[1]._element.set("show", "0")  # the intro hidden
        p, out = Path(self.tmp.name) / "edited.pptx", Path(self.tmp.name) / "out"
        out.mkdir()
        deck.save(prs, p)
        drawn = deck.render(soffice, p, out)
        self.assertEqual([d["file"] for d in drawn], [f"{i:02d}.png" for i in range(1, 7)])
        self.assertEqual(sorted(x.name for x in out.iterdir()), [d["file"] for d in drawn])
        self.assertIn(" change streams at scale ", f" {' '.join(drawn[0]['words'])} ")  # across the line breaks
        self.assertIn(" march 2 2027 06 30 pm 08 30 pm ", f" {' '.join(drawn[0]['words'])} ")
        self.assertIn("hosted", drawn[1]["words"])

    def test_a_deck_saved_without_its_fonts_is_not_drawn_with_others(self):
        prs = deck.assemble(self.kit, self.plan)[0]
        fonts = prs.part._element.find(f"{deck.NS_P}embeddedFontLst")
        fonts.getparent().remove(fonts)
        p = Path(self.tmp.name) / "no-fonts.pptx"
        deck.save(prs, p)
        with self.assertRaisesRegex(deck.DeckError, "without the fonts it uses .*Special Gothic"):
            deck.render("no soffice needed", p, self.tmp.name)

    def test_more_than_four_speakers_is_refused_with_the_count(self):
        talk = {"number": 1, "title": "Sharding", "speakers": [{"name": f"Name {i}"} for i in range(5)]}
        prs, report = deck.assemble(self.kit, {**self.plan, "talks": [talk]})
        self.assertEqual(len(prs.slides), 3)
        self.assertFalse(report[2]["built"])
        self.assertIn("5 speakers", report[2]["problems"][0])

    def test_the_venues_logo_is_on_the_card_and_without_it_there_is_no_opening(self):
        kit_card = deck.hosted_at(Presentation(io.BytesIO(self.kit)).slides[1])[1].image.sha1
        clear, plain = Path(self.tmp.name) / "clear.png", Path(self.tmp.name) / "plain.png"
        mark = Image.new("RGBA", (400, 100), (0, 0, 0, 0))
        mark.paste((255, 255, 255, 255), (100, 20, 300, 80))
        mark.save(clear)
        Image.new("RGB", (400, 400), (200, 30, 30)).save(plain)
        for joint in (False, True):
            for logo, ground in ((clear, deck.KIT_DARK), (plain, (200, 30, 30))):
                slide, problems = self.opening(joint=joint, venueLogo=str(logo))
                self.assertEqual(problems, [])
                card = deck.hosted_at(slide)[1].image
                self.assertNotEqual(card.sha1, kit_card)
                im = Image.open(io.BytesIO(card.blob))
                self.assertEqual(im.getpixel((im.width // 2, 20))[:3], ground)
            _, report = deck.assemble(self.kit, {**self.plan, "opening": {
                **self.plan["opening"], "joint": joint, "venueLogo": None}})
            self.assertEqual(report[1], {"key": "opening", "built": False, "problems": []})
        slide, _ = self.opening(online=True, venueLogo=None)
        self.assertEqual(deck.anchored(slide, "HOSTED AT"), [])

    def test_a_long_event_title_stops_short_of_the_card(self):
        slide, problems = self.opening(title="Vector search in production without any surprises at all")
        self.assertEqual(problems, [])
        shape = deck.one(slide, "Vector search")
        lines = shape.text_frame.paragraphs[0].text.split("\v")
        self.assertGreater(len(lines), 1)
        room = (deck.hosted_at(slide)[1].left - shape.left) / deck.EMU_PT
        for line in lines:
            self.assertLess(self.metrics.width(line, "Special Gothic Condensed One", True, 72), room)

    def test_the_fonts_are_read_out_of_the_kit(self):
        for (family, bold), font in deck.embedded_fonts(self.kit).items():
            f = TTFont(io.BytesIO(font))
            self.assertEqual(len(f.getGlyphOrder()), f["maxp"].numGlyphs)
            self.assertIn(ord("A"), f.getBestCmap(), family)

    def test_a_changed_kit_is_refused(self):
        with self.assertRaisesRegex(deck.DeckError, "CHANGED"):
            deck.open_kit({"kit": str(KIT), "kitSha256": "0" * 64})

    def opening(self, **over):
        prs, report = deck.assemble(self.kit, {**self.plan, "opening": {**self.plan["opening"], **over}})
        return prs.slides[1], report[1]["problems"]

    def test_the_opening_has_the_address_under_the_venue(self):
        for joint in (False, True):
            slide, problems = self.opening(joint=joint)
            self.assertEqual(problems, [])
            self.assertEqual([w for w in words(slide) if "Rua 1" in w], ["Works\nRua 1"])

    def test_a_long_address_takes_two_lines_broken_at_a_space(self):
        slide, problems = self.opening(address="Avenida da Liberdade 245, 4.º andar, 1250-143 Lisboa, Portugal")
        self.assertEqual(problems, [])
        self.assertEqual(deck.one(slide, "Works").text_frame.paragraphs[1].text.split("\v"),
                         ["Avenida da Liberdade 245, 4.º andar,", "1250-143 Lisboa, Portugal"])

    def test_an_address_missing_too_long_or_not_needed(self):
        slide, problems = self.opening(address=None)
        self.assertEqual(problems, [])
        self.assertIn("Works\nAddress", words(slide))
        slide, problems = self.opening(address="Rua " * 60)
        self.assertIn("the venue address", problems[0])
        self.assertIn("Works\nAddress", words(slide))
        slide, problems = self.opening(venue="Online", address="", online=True)
        self.assertEqual(problems, [])
        self.assertIn("Online", words(slide))


if __name__ == "__main__":
    unittest.main()
