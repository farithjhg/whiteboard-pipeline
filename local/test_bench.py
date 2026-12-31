"""python -m unittest discover -s local"""
import contextlib
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import bench  # noqa: E402
import render  # noqa: E402

BENCH = json.loads(bench.SCENES.read_text())


def seen(n, looks="adult", feet=True, things=(), writing=False):
    return {"people": [{"where": "left", "looks": looks, "feet_drawn": feet}] * n,
            "things": [{"name": t, "in_image": True} for t in things], "writing": writing}


class Scenes(unittest.TestCase):
    def test_every_scene_is_complete_and_makes_a_prompt(self):
        ids = [s["id"] for s in BENCH["scenes"]]
        self.assertEqual(len(ids), len(set(ids)))
        for s in BENCH["scenes"]:
            ch = BENCH["channels"][s["channel"]]
            self.assertLessEqual(s["children"], s["people"])
            self.assertTrue(s["things"])
            self.assertTrue(render.scene_prompt(s, [], render.LOOKS[ch["look"]], ch["motifs"]))

    def test_the_judge_is_not_told_what_was_asked_for(self):
        for s in BENCH["scenes"]:
            q = bench.question(s)
            self.assertNotIn(s["drawing"], q)
            self.assertNotRegex(q, r"\d")


class Score(unittest.TestCase):
    S = {"people": 2, "children": 0, "things": ["guitar"]}

    def bad(self, answer, page=True, **scene):
        return [k for k, ok in bench.score({**self.S, **scene}, page, answer).items() if not ok]

    def test_each_fault_is_told_apart(self):
        good = seen(2, things=["Guitar"])
        self.assertEqual(self.bad(good), [])
        self.assertEqual(self.bad(good, page=False), ["page"])
        self.assertEqual(self.bad(seen(3, things=["guitar"])), ["count"])
        self.assertEqual(self.bad(seen(2, "child", things=["guitar"])), ["ages"])
        self.assertEqual(self.bad(seen(2, feet=False, things=["guitar"])), ["whole"])
        self.assertEqual(self.bad(seen(2)), ["things"])
        self.assertEqual(self.bad(seen(2, things=["guitar"], writing=True)), ["no_text"])
        self.assertEqual(self.bad(seen(1, "child", things=["guitar"]), people=1, children=1), [])


class Run(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.store = Path(d.name)
        self.drawn, self.judged = [], []
        test = self

        class Drawer:
            stop_at = None

            def draw(self, prompt, seed, out):
                from PIL import Image, ImageDraw
                if len(test.drawn) == self.stop_at:
                    out.write_bytes(b"half")
                    raise KeyboardInterrupt
                test.drawn.append((prompt, seed))
                im = Image.new("RGB", (640, 360), "white")
                ImageDraw.Draw(im).ellipse((200, 60, 440, 300), outline="black", width=6 + len(test.drawn))
                im.save(out)

        class Ol:
            def unload(self, model):
                pass

            def chat_json(self, model, messages, schema, **k):
                test.judged.append(k["what"])
                return seen(2, things=["guitar", "hat"])

        self.drawer, self.ol = Drawer(), Ol()

    def go(self, name="a", busy=lambda: False, **kw):
        with contextlib.redirect_stdout(io.StringIO()):
            return bench.run(kw.pop("render", render), name, BENCH, [21, 22], self.store, "", "m", ["startled"],
                             self.drawer, self.ol, busy, **kw)

    def test_nothing_is_drawn_or_judged_twice(self):
        first = self.go()
        self.assertEqual([r["good"] for r in first["results"]], [True, True])
        again = self.go("b")
        self.assertEqual((len(self.drawn), len(self.judged)), (2, 2))
        self.assertEqual(again["results"], first["results"])
        self.assertEqual(bench.load_run(self.store, "b"), again)

    def test_a_changed_prompt_is_drawn_again(self):
        self.go()

        class Other:
            LOOKS, pixel_check, tidy_drawing = render.LOOKS, staticmethod(render.pixel_check), staticmethod(render.tidy_drawing)
            scene_prompt = staticmethod(lambda *a: "something else")

        self.go("b", render=Other)
        self.assertEqual(len(self.drawn), 4)

    def test_a_stopped_run_goes_on_where_it_was(self):
        self.drawer.stop_at = 1
        with self.assertRaises(KeyboardInterrupt):
            self.go()
        self.drawer.stop_at = None
        self.go()
        self.assertEqual([s for _, s in self.drawn], [21, 22])

    def test_it_can_wait_for_a_render_to_end(self):
        turns = iter([True, True, False])
        self.go(busy=lambda: next(turns, False), wait=0.001)
        self.assertEqual(len(self.drawn), 2)

    def test_it_gives_way_to_a_render(self):
        with self.assertRaises(SystemExit) as stop:
            self.go(busy=lambda: True)
        self.assertIn("A video is rendering", str(stop.exception))
        self.assertEqual(self.drawn, [])


class Compare(unittest.TestCase):
    def run_of(self, name, good):
        return {"name": name, "results": [{"scene": s, "seed": 1, "good": g, "checks": {k: g for k in bench.CHECKS}}
                                          for s, g in good.items()]}

    def test_only_the_pictures_both_have_are_compared(self):
        t = bench.table(self.run_of("old", {"a": False, "b": True, "c": True}), self.run_of("new", {"a": True, "b": False}))
        self.assertTrue(re.search(r"GOOD.*1/2\s+1/2", t), t)
        self.assertIn("Better: a 1", t)
        self.assertIn("Worse: b 1", t)

    def test_a_small_difference_is_called_chance(self):
        a, b = self.run_of("old", {"a": False, "b": True}), self.run_of("new", {"a": True, "b": True})
        self.assertIn("can be chance", bench.table(a, b))
        self.assertNotIn("can be chance", bench.table(a, a))

    def test_a_run_that_does_not_exist_names_the_ones_that_do(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "runs").mkdir()
            (Path(d) / "runs" / "now.json").write_text("{}")
            with self.assertRaises(SystemExit) as stop:
                bench.load_run(Path(d), "before")
            self.assertIn("there are: now", str(stop.exception))


if __name__ == "__main__":
    unittest.main()
