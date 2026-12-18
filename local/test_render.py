"""Tests for local/render.py. No Ollama, GPU or model download needed:
a fake Ollama server answers, and a fake drawer paints simple shapes.

    python -m unittest discover -s local     (from the repository root)

The end-to-end test also needs whiteboard-animator and ffmpeg; it is skipped
without them.
"""
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import render  # noqa: E402

NARRATION = (
    "Your body is always making heat. Most of it comes from the liver and the muscles. "
    "When you get cold, tiny sensors in your skin notice first! They send a message to the brain. "
    "The brain compares that message with a set point, a bit like a thermostat. "
    "If you are too cold, it tells the muscles to twitch. That twitching is a shiver. "
    "Shivering burns fuel fast, so it cannot last for long. That is why food matters in the cold."
)

SCRIPT_MD = f"""# Why You Shiver

<!-- Job test. -->

## Angle
One shiver, from skin to muscle.

## Description
d

## Tags
cold

## Visual instructions
A stick figure in snow; a thermometer motif.

## Script
{NARRATION}

## Claims to verify
- [x] Shivering raises heat production
"""


class Unit(unittest.TestCase):
    def test_reads_script_md(self):
        s = render.read_script_md(SCRIPT_MD)
        self.assertEqual(s["title"], "Why You Shiver")
        self.assertEqual(s["script"], NARRATION)
        self.assertIn("thermometer", s["visual"])

    def test_scenes_keep_every_word_in_order(self):
        scenes = render.split_scenes(NARRATION, target_words=20)
        self.assertGreater(len(scenes), 2)
        self.assertEqual(" ".join(scenes).split(), NARRATION.split())
        for sc in scenes:
            self.assertRegex(sc, r"[.!?]$", "scenes end on a sentence boundary")

    def test_short_tail_joins_previous_scene(self):
        scenes = render.split_scenes("One two three four five six. Seven eight nine ten eleven twelve. End.", target_words=6)
        self.assertEqual(scenes, ["One two three four five six.", "Seven eight nine ten eleven twelve. End."])

    def test_text_without_final_period(self):
        self.assertEqual(render.split_scenes("no punctuation at all here"), ["no punctuation at all here"])

    def test_wav_has_real_length_and_pause(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.wav"
            secs = render.write_wav(p, b"\x01\x00" * 24_000, pad_seconds=0.5)
            self.assertAlmostEqual(secs, 1.5)
            with wave.open(str(p)) as w:
                self.assertEqual((w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()), (1, 2, 24_000, 36_000))

    def test_pixel_check(self):
        from PIL import Image, ImageDraw

        with tempfile.TemporaryDirectory() as d:
            good, gray, blank = Path(d) / "g.png", Path(d) / "y.png", Path(d) / "b.png"
            im = Image.new("RGB", (640, 360), "white")
            ImageDraw.Draw(im).ellipse((200, 80, 440, 280), outline="black", width=8)
            im.save(good)
            Image.new("RGB", (640, 360), (225, 220, 210)).save(gray)
            Image.new("RGB", (640, 360), "white").save(blank)
            self.assertTrue(render.pixel_check(good)[0])
            self.assertFalse(render.pixel_check(gray)[0])
            self.assertIn("blank", render.pixel_check(blank)[1])


class FakeOllama(BaseHTTPRequestHandler):
    calls: list = []
    reject_first_drawing = True

    def log_message(self, *a):
        pass

    def _send(self, body: bytes, ctype="application/json"):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        FakeOllama.calls.append(("GET", self.path, None))
        self._send(json.dumps({"models": [{"name": "gemma4:31b"}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeOllama.calls.append(("POST", self.path, body))
        if self.path == "/v1/audio/speech":
            n_words = len(body["input"].split())
            return self._send(b"\x00\x10" * int(24_000 * n_words / 2.5), "audio/pcm")
        if self.path == "/api/generate":
            return self._send(b"{}")
        msg = body["messages"][-1]
        if "images" in msg:
            ok = not FakeOllama.reject_first_drawing
            FakeOllama.reject_first_drawing = False
            out = {"white_background": True, "line_art": True, "matches_scene": ok, "has_text": False, "problems": "" if ok else "no thermometer"}
        else:
            n = msg["content"].count("\n") and int(msg["content"].split("split into ")[1].split(" ")[0])
            out = {"scenes": [{"index": i + 1, "drawing": f"a stick figure, scene {i + 1}"} for i in range(n)]}
        self._send(json.dumps({"message": {"content": json.dumps(out)}, "done_reason": "stop"}).encode())


class FakeDrawer:
    seeds: list = []

    def __init__(self, *a, **k):
        pass

    def draw(self, prompt, seed, out):
        from PIL import Image, ImageDraw

        FakeDrawer.seeds.append(seed)
        im = Image.new("RGB", (640, 360), "white")
        d = ImageDraw.Draw(im)
        d.ellipse((260, 60, 380, 180), outline="black", width=6)
        d.line((320, 180, 320, 290), fill="black", width=6)
        im.save(out)


class DrawerSave(unittest.TestCase):
    def test_redraw_replaces_the_file(self):
        """mflux's save() keeps an existing file unless overwrite=True."""

        class Image:
            def __init__(self, seed):
                self.seed = seed

            def save(self, path, export_json_metadata=False, overwrite=False):
                p = Path(path)
                if p.exists() and not overwrite:
                    p = p.with_name(f"{p.stem}_1{p.suffix}")
                p.write_text(str(self.seed))

        class Model:
            def generate_image(self, seed, prompt, **k):
                return Image(seed)

        drawer = object.__new__(render.Drawer)
        drawer.model, drawer.steps, drawer.width, drawer.height = Model(), 9, 64, 64
        with tempfile.TemporaryDirectory() as tmp:
            png = Path(tmp) / "scene_01.png"
            drawer.draw("x", 1000, png)
            drawer.draw("x", 1001, png)
            self.assertEqual(png.read_text(), "1001")
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), ["scene_01.png"])


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs ffmpeg")
class EndToEnd(unittest.TestCase):
    def test_render_then_rerun_skips_finished_work(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}"
        real = render.Drawer
        render.Drawer = FakeDrawer
        try:
            with tempfile.TemporaryDirectory() as d:
                job = Path(d) / "v20261218-abc123"
                job.mkdir()
                (job / "script.md").write_text(SCRIPT_MD)
                args = [str(job), "--ollama", url, "--scene-words", "25", "--quality", "low"]
                render.main(args)
                work = job / "local"
                manifest = json.loads((work / "scenes.json").read_text())
                n = len(manifest["scenes"])
                self.assertGreater(n, 1)
                self.assertEqual(" ".join(s["narration"] for s in manifest["scenes"]).split(), NARRATION.split())
                self.assertEqual(manifest["scenes"][0]["check"]["attempts"], 2, "a rejected drawing is redrawn")
                self.assertEqual(FakeDrawer.seeds[:2], [1000, 1001])
                self.assertTrue(all(s["check"]["passed"] for s in manifest["scenes"]))
                speech = [c for c in FakeOllama.calls if c[1] == "/v1/audio/speech"]
                self.assertEqual(len(speech), n)
                self.assertEqual(speech[0][2]["response_format"], "pcm")

                wav_total = 0.0
                for i in range(n):
                    with wave.open(str(work / f"scene_{i + 1:02d}.wav")) as w:
                        wav_total += w.getnframes() / w.getframerate()
                dur = float(subprocess.check_output(
                    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(work / "video.mp4")]
                ))
                self.assertAlmostEqual(dur, wav_total, delta=1.0)

                FakeOllama.calls.clear()
                drawn = len(FakeDrawer.seeds)
                (work / "scene_02.png").unlink()
                render.main(args)
                self.assertEqual(len(FakeDrawer.seeds), drawn + 1, "only the deleted scene is redrawn")
                self.assertFalse([c for c in FakeOllama.calls if c[1] == "/v1/audio/speech"], "voice is not regenerated")
        finally:
            render.Drawer = real
            server.shutdown()


if __name__ == "__main__":
    unittest.main()
