"""Against the real kit, which is not in the repository: skipped where it is absent.

  private/deck/venv/bin/python tools/deck/test_deck.py
"""

import io
import tempfile
import unittest
from pathlib import Path

from PIL import Image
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
                   "time": "0630 PM - 0830 PM", "link": "https://luma.com/sample", "venue": "Works", "address": "Rua 1"}
        four = [{"name": f"Name {i}", "role": "Role", "company": "Co", "photo": cls.photos[i]} for i in range(4)]
        cls.plan = {"opening": opening, "talks": [
            {"number": 1, "title": "Change streams at scale", "speakers": four[:1]},
            {"number": 2, "title": "Schema design", "speakers": four},
            {"number": 4, "title": "No link", "speakers": four[:2]},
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
        self.assertEqual(len(again), 6)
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

    def test_only_the_run_that_changes_is_touched(self):
        logo = deck.one(self.prs.slides[1], "User Group,")
        self.assertEqual([r.text for r in logo.text_frame.paragraphs[0].runs], ["User Group,", " ", "Lisbon"])
        source = deck.one(Presentation(io.BytesIO(self.kit)).slides[1], "User Group,")
        fonts = lambda s: [deck.style(r) for r in s.text_frame.paragraphs[0].runs]
        self.assertEqual(fonts(logo), fonts(source))
        # Talk 2 is the slide whose "Register at" shares a paragraph with the link.
        self.assertEqual(deck.one(self.prs.slides[3], "Register at").text_frame.text.split(),
                         ["Register", "at", "luma.com/sample"])

    def test_no_link_keeps_the_kits_own_spelled_right(self):
        plan = {**self.plan, "opening": {k: v for k, v in self.plan["opening"].items() if k != "link"}}
        prs, _ = deck.assemble(self.kit, plan)
        text = "\n".join(w for s in prs.slides for w in words(s))
        self.assertIn("mdb.link/mug-location", text)
        self.assertNotIn("mbd.link", text)

    def test_speakers_and_their_photos_go_top_first_then_left(self):
        for index, count in ((2, 1), (3, 4), (4, 2)):
            slide = self.prs.slides[index]
            names = sorted(deck.anchored(slide, "Name"), key=lambda s: s.text_frame.text)
            self.assertEqual(len(names), count)
            at = [(round(s.top / 914400, 1), round(s.left / 914400, 1)) for s in names]
            self.assertEqual(at, [(3.9, 10.8), (3.9, 15.2), (7.9, 10.8), (7.9, 15.2)][:count])
            pics = [s for s in slide.shapes if s.shape_type == MSO_SHAPE_TYPE.PLACEHOLDER and hasattr(s, "image")]
            self.assertEqual(len(pics), count)
            for name in names:
                i = int(name.text_frame.text.split()[1])
                over = [p for p in pics if p.top < name.top < p.top + 3 * 914400
                        and abs(p.left + p.width / 2 - name.left - name.width / 2) < 914400 / 10]
                self.assertEqual(len(over), 1)
                want = Image.open(self.photos[i]).convert("RGB").getpixel((5, 5))
                got = Image.open(io.BytesIO(over[0].image.blob)).convert("RGB").getpixel((5, 5))
                self.assertTrue(all(abs(a - b) < 6 for a, b in zip(want, got)), (want, got))

    def test_the_position_picks_the_colour(self):
        layouts = [s.slide_layout.name for s in self.prs.slides]
        kit = [s.slide_layout.name for s in Presentation(io.BytesIO(self.kit)).slides]
        self.assertEqual(layouts[2:5], [kit[3], kit[4], kit[3]])  # talks 1, 2 and 4

    def test_a_changed_kit_is_refused(self):
        with self.assertRaisesRegex(deck.DeckError, "CHANGED"):
            deck.open_kit({"kit": str(KIT), "kitSha256": "0" * 64})

    def test_a_long_link_is_reported_and_the_kits_stays(self):
        plan = {**self.plan, "opening": {**self.plan["opening"], "link": "https://example.com/" + "w" * 60}}
        prs, report = deck.assemble(self.kit, plan)
        self.assertEqual(report[1]["problems"], [])  # the opening has no link
        self.assertIn("the registration link", report[2]["problems"][0])
        self.assertIn("mdb.link/mug-location", "\n".join(words(prs.slides[2])))

    def opening(self, **over):
        prs, report = deck.assemble(self.kit, {**self.plan, "opening": {**self.plan["opening"], **over}})
        return prs.slides[1], report[1]["problems"]

    def test_the_opening_has_the_address_under_the_venue_and_no_link(self):
        for joint in (False, True):
            slide, problems = self.opening(joint=joint)
            self.assertEqual(problems, [])
            self.assertFalse([w for w in words(slide) if "register" in w.lower() or "luma" in w or "mdb.link" in w])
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
        slide, problems = self.opening(venue="Online", address="")  # virtual
        self.assertEqual(problems, [])
        self.assertIn("Online", words(slide))


if __name__ == "__main__":
    unittest.main()
