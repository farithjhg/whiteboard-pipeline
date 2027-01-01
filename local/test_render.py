"""Tests for local/render.py. No Ollama, GPU or model download needed:
a fake Ollama server answers, and a fake drawer paints simple shapes.

    python -m unittest discover -s local     (from the repository root)

The end-to-end test also needs whiteboard-animator and ffmpeg; it is skipped
without them.
"""
import argparse
import contextlib
import io
import json
import os
import re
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
        elif msg["content"].startswith("You are the art director"):
            out = {"drawing": "a tall breaking ocean wave, drawn simply"}
        elif msg["content"].startswith("CAST LIST"):
            out = {"characters": [{"name": "the composer", "look": "a thin man of about 30, faded yellow shirt with a missing button"}]}
        else:
            n = msg["content"].count("\n") and int(msg["content"].split("split into ")[1].split(" ")[0])
            # scene 1 lists him, scene 2 only names him in the text, the rest have nobody
            out = {"scenes": [{"index": i + 1, "drawing": ("the composer scratches out a line" if i == 1 else f"a stick figure, scene {i + 1}"),
                               "cast": ["The Composer"] if i == 0 else []} for i in range(n)]}
        self._send(json.dumps({"message": {"content": json.dumps(out)}, "done_reason": "stop"}).encode())


class FakeDrawer:
    seeds: list = []

    def __init__(self, *a, **k):
        pass

    prompts: list = []

    def draw(self, prompt, seed, out):
        from PIL import Image, ImageDraw

        FakeDrawer.seeds.append(seed)
        FakeDrawer.prompts.append(prompt)
        im = Image.new("RGB", (640, 360), "white")
        d = ImageDraw.Draw(im)
        d.ellipse((260, 60, 380, 180), outline="black", width=6)
        d.line((320, 180, 320, 290), fill="black", width=6)
        im.save(out)


class VoiceWindow(unittest.TestCase):
    """voice_prep.pick_window: which stretch of a recording becomes the reference."""

    def words(self, text, step=0.5):
        return [{"word": w, "start": i * step, "end": i * step + 0.4} for i, w in enumerate(text.split())]

    def test_ends_at_a_sentence_inside_the_limit(self):
        import voice_prep

        w = self.words("Ajá compadre siéntese que le voy a echar el cuento. Yo me crie oyendo vallenato en la terraza de mi casa con la radio prendida desde temprano y", step=0.7)
        i, j = voice_prep.pick_window(w, max_s=14)
        self.assertEqual((i, j), (0, 10))
        self.assertTrue(w[j - 1]["word"].endswith("."))

    def test_without_punctuation_it_cuts_at_the_longest_pause(self):
        import voice_prep

        w = self.words(" ".join(f"w{k}" for k in range(40)))
        for later in w[16:]:  # a breath after word 15 (6.4 s in)
            later["start"] += 0.6
            later["end"] += 0.6
        self.assertEqual(voice_prep.pick_window(w, max_s=14), (0, 16))

    def test_with_no_pause_it_keeps_what_fits(self):
        import voice_prep

        w = self.words(" ".join(f"w{k}" for k in range(60)))
        i, j = voice_prep.pick_window(w, max_s=14)
        self.assertLessEqual(w[j - 1]["end"] - w[0]["start"], 14)
        self.assertEqual(j, 28)

    def test_a_transcript_that_skipped_the_reading_is_noticed(self):
        import voice_prep

        last_words = [{"word": "Ya", "start": 21.0, "end": 21.2}, {"word": "está.", "start": 21.2, "end": 21.45}]
        self.assertTrue(voice_prep.heard_too_little(last_words, speech_s=17.0))
        self.assertFalse(voice_prep.heard_too_little(self.words(" ".join(f"w{k}" for k in range(40))), speech_s=17.0))
        self.assertFalse(voice_prep.heard_too_little(last_words, speech_s=1.0), "a short recording is short")

    def test_speech_seconds_leaves_out_the_silences(self):
        import voice_prep

        with tempfile.TemporaryDirectory() as d:
            w = Path(d) / "v.wav"
            render.write_wav(w, b"\x00\x00" * 24_000 + b"\x00\x10" * 24_000 * 3, pad_seconds=1.0)
            env = {**__import__("os").environ, "PATH": "/opt/homebrew/bin:" + __import__("os").environ.get("PATH", "")}
            self.assertAlmostEqual(voice_prep.speech_seconds(w, env), 3.0, delta=0.3)

    def test_short_recordings_are_kept_whole(self):
        import voice_prep

        w = self.words("Hola, soy de Pivijay.")
        self.assertEqual(voice_prep.pick_window(w), (0, 4))
        self.assertEqual(voice_prep.pick_window([]), (0, 0))


class Beats(unittest.TestCase):
    MD = (
        "# T\n## Opening\nSong: La canción\nComposer: Alguien\n> primera línea\n\n"
        "## Script\n"
        "### Beat 1 · hook\nFacts: F1\nPicture: a man at a table\nSound: one accordion phrase\n"
        "Una noche. Nadie sabía nada.\n\n"
        "### Beat 2 · setting\nFacts: -\nPicture: a town by a river\nSound: none\n"
        + " ".join(f"Frase número {i}." for i in range(1, 16)) + "\n"
    )

    def test_beats_are_read_and_their_narration_is_the_script(self):
        s = render.read_script_md(self.MD)
        self.assertEqual([b["kind"] for b in s["beats"]], ["hook", "setting"])
        self.assertEqual(s["beats"][0]["picture"], "a man at a table")
        self.assertEqual(s["beats"][1]["sound"], "")
        self.assertTrue(s["script"].startswith("Una noche. Nadie sabía nada.\n\nFrase número 1."))
        self.assertNotIn("Picture", s["script"])
        self.assertIsNone(render.read_script_md("# T\n## Script\nHola.")["beats"])
        with self.assertRaises(SystemExit):
            render.parse_beats("suelto\n### Beat 1 · hook\nTexto")

    def test_scenes_follow_beats_and_the_verse_comes_after_the_hook(self):
        plan = render.plan_scenes(render.read_script_md(self.MD), target_words=12, lang="es")
        self.assertEqual(plan[0]["kind"], "hook")
        self.assertEqual(plan[0]["picture"], "a man at a table")
        self.assertIn("opening", plan[1])
        self.assertTrue(plan[1]["narration"].endswith("La canción, de Alguien."))
        rest = plan[2:]
        self.assertGreater(len(rest), 1, "a long beat is split into several scenes")
        self.assertTrue(all(sc["beat"] == 2 and sc["picture"] == "a town by a river" for sc in rest))
        spoken = " ".join(sc["narration"] for sc in plan if "opening" not in sc)
        self.assertEqual(spoken.split(), render.read_script_md(self.MD)["script"].split(), "every word is spoken once, in order")

    def test_without_a_hook_or_beats_the_verse_comes_first(self):
        md = self.MD.replace("Beat 1 · hook", "Beat 1 · setting")
        self.assertIn("opening", render.plan_scenes(render.read_script_md(md), 12, "es")[0])
        plain = "# T\n## Opening\nSong: S\nComposer: C\n> l\n## Script\nUna frase. Otra frase."
        plan = render.plan_scenes(render.read_script_md(plain), 12, "es")
        self.assertIn("opening", plan[0])
        self.assertNotIn("beat", plan[1])

    def test_beat_pictures_reach_the_drawing_prompt(self):
        class Recorder:
            prompt = None

            def chat_json(self, model, messages, schema, **_):
                Recorder.prompt = messages[0]["content"]
                return {"scenes": [{"index": 1, "drawing": "d1"}, {"index": 2, "drawing": "d2"}]}

        out = render.write_drawings(Recorder(), "m", "T", "", ["uno", "dos"], pictures=["a hat", ""])
        self.assertEqual([d["drawing"] for d in out], ["d1", "d2"])
        self.assertIn("1. uno\n   (the script's picture for this scene: a hat)", Recorder.prompt)
        self.assertIn("2. dos\n", Recorder.prompt)


class Opening(unittest.TestCase):
    """"## Opening": a short quote of the song, recited first and credited on the board."""

    MD = "# T\n\n## Opening\n<!-- help -->\nSong: Una hoja en blanco\nComposer: Wilfran Castillo\n> primera línea\n> segunda línea\n\n## Script\nHola.\n"

    def test_read_with_the_script(self):
        o = render.read_script_md(self.MD)["opening"]
        self.assertEqual(o, {"song": "Una hoja en blanco", "composer": "Wilfran Castillo", "verse": ["primera línea", "segunda línea"]})
        self.assertEqual(render.opening_narration(o, "es"), "primera línea, segunda línea. Una hoja en blanco, de Wilfran Castillo.")
        self.assertEqual(render.opening_narration(o, "en"), "primera línea, segunda línea. Una hoja en blanco, by Wilfran Castillo.")

    def test_empty_template_means_no_opening(self):
        md = self.MD.replace("> primera línea\n> segunda línea\n", "> \n").replace("Wilfran Castillo", "")
        self.assertIsNone(render.read_script_md(md)["opening"])
        self.assertIsNone(render.read_script_md("# T\n## Script\nHola.")["opening"])

    def test_long_or_uncredited_quotes_stop_the_render(self):
        with self.assertRaises(SystemExit):
            render.read_script_md(self.MD.replace("> segunda línea\n", "> segunda línea\n> tercera\n"))
        with self.assertRaises(SystemExit):
            render.read_script_md(self.MD.replace("Composer: Wilfran Castillo", "Composer:"))

    def test_caption_writes_in_the_empty_bottom_third(self):
        import numpy as np
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            png = Path(tmp) / "scene_01.png"
            img = np.full((720, 1280, 3), 255, np.uint8)
            img[100:400, 400:800] = 0  # the accordion
            img[600:640, 100:200] = 0  # a stray mark in the bottom third
            Image.fromarray(img).save(png)
            render.caption(png, "Una hoja en blanco", "Wilfran Castillo")
            out = np.asarray(Image.open(png).convert("L"))
            self.assertTrue((out[100:400, 400:800] == 0).all(), "the drawing above is kept")
            bottom = out[int(720 * 0.70):]
            self.assertTrue(0.005 < (bottom < 128).mean() < 0.3, "letters were written")
            self.assertTrue((out[600:640, 100:200] > 128).mean() > 0.9, "the stray mark is wiped")
            self.assertTrue(render.pixel_check(png)[0])


class CueSheet(unittest.TestCase):
    """sound.json (src/sound.js) -> mix layers, interludes and the ledger."""
    scenes = [{"n": 1, "beat": 1}, {"n": 2, "opening": {"song": "s", "composer": "c"}}, {"n": 3, "beat": 2}, {"n": 4, "beat": 2}, {"n": 5, "beat": 3}]

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.job = self.root / "output" / "v1"
        (self.job / "local").mkdir(parents=True)
        (self.root / "music").mkdir()
        for f in ("bed.m4a", "motif.m4a"):
            (self.root / "music" / f).write_bytes(b"x")
        (self.job / "local" / "music.m4a").write_bytes(b"x")

    def tearDown(self):
        self.tmp.cleanup()

    def sheet(self, **kw):
        return {"bed": {"track": "music/bed.m4a", "volume": 0.2}, "opening": {"bed": False},
                "beats": [{"beat": 1, "bed": True, "cue": None},
                          {"beat": 2, "bed": True, "cue": {"track": "music/motif.m4a", "at": "after", "volume": 0.7}},
                          {"beat": 3, "bed": False, "cue": None}], **kw}

    def test_an_after_cue_pauses_the_beats_last_scene(self):
        pads = render.interludes(self.sheet(), self.scenes, self.job, self.root, length=lambda f: 30.0)
        self.assertEqual(pads, {4: 12.0}, "the last scene of beat 2, capped at interludeMax")
        pads = render.interludes(self.sheet(interludeMax=5), self.scenes, self.job, self.root, length=lambda f: 3.0)
        self.assertEqual(pads, {4: 3.0}, "no longer than the motif")

    def test_the_bed_drops_out_for_the_verse_the_interlude_and_a_silent_beat(self):
        durations = [4.0, 3.0, 4.0, 9.0, 4.0]  # scene 4: 4 s of words + 5 s interlude
        layers, ledger = render.sheet_layers(self.sheet(), self.scenes, durations, {4: 5.0}, self.job, self.root, length=lambda f: 30.0)
        beds = [(ly["at"], ly["length"], ly["offset"]) for ly in layers if ly["file"].name == "bed.m4a"]
        self.assertEqual(beds, [(0.0, 4.0, 0.0), (7.0, 8.0, 7.0)], "beat 1, then beat 2's words; not the verse, the interlude or beat 3")
        motif = [ly for ly in layers if ly["file"].name == "motif.m4a"]
        self.assertEqual([(ly["at"], ly["length"]) for ly in motif], [(15.0, 5.0)], "alone in the pause")
        self.assertEqual(ledger, [{"file": "music/bed.m4a", "where": "library", "use": "bed", "beats": [1, 2]},
                                  {"file": "music/motif.m4a", "where": "library", "use": "beat 2 after"}])

    def test_an_under_cue_plays_from_its_beat_start_and_the_jobs_own_music_is_a_bed(self):
        sheet = {"bed": {"track": "local/music.m4a", "volume": 0.3},
                 "beats": [{"beat": 2, "bed": True, "cue": {"track": "music/motif.m4a", "at": "under", "volume": 0.5}}]}
        layers, ledger = render.sheet_layers(sheet, self.scenes, [4.0, 3.0, 4.0, 4.0, 4.0], {}, self.job, self.root, length=lambda f: 6.0)
        self.assertEqual([(ly["at"], ly["length"]) for ly in layers if ly["file"].name == "motif.m4a"], [(7.0, 6.0)])
        self.assertEqual([(ly["at"], ly["length"]) for ly in layers if ly["file"].name == "music.m4a"], [(0.0, 19.0)], "one unbroken bed")
        self.assertEqual(ledger[0], {"file": "music.m4a", "where": "job", "use": "bed", "beats": [1, "verse", 2, 3]})

    def test_a_missing_track_stops_the_render(self):
        with self.assertRaises(SystemExit) as e:
            render.sheet_layers({"bed": {"track": "music/gone.m4a"}, "beats": []}, self.scenes, [1.0] * 5, {}, self.job, self.root)
        self.assertIn("music/gone.m4a", str(e.exception))

    def test_unlicensed_sounds_are_named_before_the_render(self):
        lib = self.root / "music" / "library.json"
        lib.write_text(json.dumps({"tracks": [{"file": "music/bed.m4a", "licence": "own recording", "source": "me"},
                                              {"file": "music/motif.m4a", "licence": "unknown", "source": "?"}]}))
        sheet = {"bed": {"track": "music/bed.m4a"}, "beats": [{"beat": 2, "cue": {"track": "music/motif.m4a"}},
                                                             {"beat": 3, "cue": {"track": "local/music.m4a"}},
                                                             {"beat": 4, "cue": {"track": "music/gone.m4a"}}]}
        scenes = [{"n": 1, "clip": {"file": "clips/c.m4a", "source": "source-1"}}, {"n": 2, "clip": {"file": "clips/d.m4a", "source": "source-2"}}]
        (self.job / "local" / "rights.json").write_text(json.dumps({"uploads/source-1.m4a": {"licence": "bought", "source": "r"}}))
        warns = render.licence_warnings(sheet, self.job, self.root, lib, scenes)
        self.assertEqual(len(warns), 4, warns)
        self.assertIn("beat 2: music/motif.m4a has no licence (wbp music licence", warns[0])
        self.assertIn("beat 3: local/music.m4a has no licence", warns[1])
        self.assertIn("beat 4: music/gone.m4a is not in the music library", warns[2])
        self.assertIn("scene 2: its clip", warns[3])
        self.assertEqual(render.licence_warnings({"bed": {"track": "music/bed.m4a"}, "beats": []}, self.job, self.root, lib, []), [])
        # without a cue sheet, the job's own music is the bed
        self.assertEqual(len(render.licence_warnings(None, self.job, self.root, lib, [])), 1)

    def test_pad_wav_adds_silence(self):
        src = self.root / "a.wav"
        render.write_wav(src, b"\x10\x00" * 24000, pad_seconds=0)
        render.pad_wav(src, self.root / "b.wav", 2.5)
        self.assertAlmostEqual(render.wav_seconds(self.root / "b.wav"), render.wav_seconds(src) + 2.5, places=2)


@unittest.skipUnless(shutil.which("ffmpeg") or Path("/opt/homebrew/bin/ffmpeg").exists(), "needs ffmpeg")
class MusicMix(unittest.TestCase):
    def test_music_goes_under_the_voice_for_the_whole_video(self):
        ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            run = lambda *a: subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", *a], check=True)
            run("-f", "lavfi", "-i", "color=white:s=320x180:d=6", "-f", "lavfi", "-i", "sine=f=220:d=6", "-shortest",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(t / "voice.mp4"))
            run("-f", "lavfi", "-i", "sine=f=660:d=2", "-c:a", "aac", str(t / "music.m4a"))  # shorter: it loops
            render.mix_music(t / "voice.mp4", t / "music.m4a", t / "out.mp4")
            probe = subprocess.run([ff.replace("ffmpeg", "ffprobe"), "-v", "error", "-show_entries", "stream=codec_type:format=duration",
                                    "-of", "json", str(t / "out.mp4")], capture_output=True, text=True)
            info = json.loads(probe.stdout)
            self.assertAlmostEqual(float(info["format"]["duration"]), 6.0, delta=0.3)
            self.assertEqual(sorted(x["codec_type"] for x in info["streams"]), ["audio", "video"])


@unittest.skipUnless(shutil.which("ffmpeg") or Path("/opt/homebrew/bin/ffmpeg").exists(), "needs ffmpeg")
class SceneClips(unittest.TestCase):
    def test_a_clip_plays_from_its_scene_start_and_stops_at_its_end(self):
        ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            run = lambda *a: subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", *a], check=True)
            # 6 s of silence as the "voice", so only the clip makes sound
            run("-f", "lavfi", "-i", "color=white:s=320x180:d=6", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "6",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(t / "voice.mp4"))
            (t / "clips").mkdir()
            run("-f", "lavfi", "-i", "sine=f=660:d=10", "-c:a", "aac", str(t / "clips" / "a.m4a"))
            scenes = [{"n": 1}, {"n": 2, "clip": {"file": "clips/a.m4a", "volume": 1}}, {"n": 3}]
            clips = render.scene_clips(t, scenes, [2.0, 2.0, 2.0])
            self.assertEqual([(c[1], c[2]) for c in clips], [(2.0, 2.0)])
            render.mix_music(t / "voice.mp4", None, t / "out.mp4", clips=clips)
            def loud(ss):
                r = subprocess.run([ff, "-hide_banner", "-ss", str(ss), "-t", "1", "-i", str(t / "out.mp4"), "-af", "volumedetect", "-f", "null", "-"],
                                   capture_output=True, text=True)
                return float(re.search(r"mean_volume: (-?[\d.]+|-inf)", r.stderr).group(1).replace("-inf", "-200"))
            self.assertLess(loud(0.5), -60, "scene 1 is quiet")
            self.assertGreater(loud(2.5), -40, "scene 2 has the clip")
            self.assertLess(loud(4.8), -60, "scene 3 is quiet again")


@unittest.skipUnless(shutil.which("ffmpeg") or Path("/opt/homebrew/bin/ffmpeg").exists(), "needs ffmpeg")
class LayersMix(unittest.TestCase):
    def test_the_bed_stops_where_a_layer_ends_and_a_cue_plays_in_the_gap(self):
        ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        with tempfile.TemporaryDirectory() as tmp:
            t = Path(tmp)
            run = lambda *a: subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", *a], check=True)
            run("-f", "lavfi", "-i", "color=white:s=320x180:d=9", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono", "-t", "9",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(t / "voice.mp4"))
            run("-f", "lavfi", "-i", "sine=f=330:d=2", "-c:a", "aac", str(t / "bed.m4a"))
            run("-f", "lavfi", "-i", "sine=f=880:d=10", "-c:a", "aac", str(t / "motif.m4a"))
            render.mix_layers(t / "voice.mp4", t / "out.mp4", [
                {"file": t / "bed.m4a", "at": 0.0, "length": 3.0, "offset": 0.0, "loop": True, "volume": 1.0, "fade_in": 0.2, "fade_out": 0.3},
                {"file": t / "motif.m4a", "at": 6.0, "length": 2.0, "volume": 1.0, "fade_out": 0.3},
            ])
            def loud(ss):
                r = subprocess.run([ff, "-hide_banner", "-ss", str(ss), "-t", "0.8", "-i", str(t / "out.mp4"), "-af", "volumedetect", "-f", "null", "-"],
                                   capture_output=True, text=True)
                return float(re.search(r"mean_volume: (-?[\d.]+|-inf)", r.stderr).group(1).replace("-inf", "-200"))
            self.assertGreater(loud(1.0), -40, "the bed, looped past its 2 s")
            self.assertLess(loud(4.0), -60, "the bed has stopped")
            self.assertGreater(loud(6.5), -40, "the cue")
            self.assertLess(loud(8.4), -60, "the cue has ended")


class SpokenSpanish(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(Path(__file__).parent))
        import tts_clone
        self.t = tts_clone

    def test_numbers_and_dates_in_words(self):
        say = self.t.spoken_es
        self.assertEqual(say("en 1997"), "en mil novecientos noventa y siete")
        self.assertEqual(say("el 21 de mayo de 2024"), "el veintiuno de mayo de dos mil veinticuatro")
        self.assertEqual(say("21 años y 1 canción"), "veintiún años y una canción")
        self.assertEqual(say("1 día"), "un día")
        self.assertEqual(say("el 45%"), "el cuarenta y cinco por ciento")
        self.assertEqual(say("1.000.000 de copias"), "un millón de copias")
        self.assertEqual(say("2,5 minutos"), "dos coma cinco minutos")
        self.assertEqual(say("el 1º de mayo"), "el primero de mayo")
        self.assertEqual(say("100 y 101"), "cien y ciento uno")

    def test_names_and_abbreviations(self):
        say = self.t.spoken_es
        self.assertEqual(say("El Dr. Pérez y Wilfran", {"wilfran": "Uílfran"}), "El doctor Pérez y Uílfran")
        self.assertEqual(say("Pues No. Esa canción"), "Pues No. Esa canción", "a plain No. is not an abbreviation")
        self.assertEqual(say("Wilfrancito", {"Wilfran": "Uílfran"}), "Wilfrancito", "whole words only")

    def test_whisper_digits_match_words(self):
        self.assertEqual(self.t.match(self.t.spoken_es("grabada en 1997"), self.t.spoken_es("grabada en mil novecientos noventa y siete")), 1.0)

    def test_names_file_next_to_the_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "pronunciation.json").write_text(json.dumps({"Oñate": "Oñáte"}))
            self.assertEqual(self.t.load_say({"ref_audio": str(Path(tmp) / "v.wav")}), {"Oñate": "Oñáte"})
            self.assertEqual(self.t.load_say({"ref_audio": str(Path(tmp) / "v.wav"), "say": {"a": "b"}}), {"a": "b"})

    @unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
    def test_mastering_chain_runs_and_levels(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, out = Path(tmp) / "in.wav", Path(tmp) / "out.wav"
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=300:d=3,volume=0.05", str(src)], check=True)
            self.t.level(src, out, -23)
            r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(out), "-af", "ebur128", "-f", "null", "-"], capture_output=True, text=True)
            lufs = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", r.stderr)[-1])
            self.assertAlmostEqual(lufs, -23, delta=1.5)
            with wave.open(str(out)) as w:
                self.assertEqual((w.getframerate(), w.getnchannels()), (24000, 1))
            self.t.level(src, out, -23, rate=48000)
            with wave.open(str(out)) as w:
                self.assertEqual((w.getframerate(), w.getnchannels()), (48000, 1), "VoxCPM2's 48 kHz is kept")

    def test_de_esser_stays_at_6_khz_at_any_rate(self):
        """ffmpeg's deesser f is a fraction of half the sample rate."""
        self.assertIn("deesser=i=0.35:m=0.5:f=0.5,", self.t.master_chain(24000))
        self.assertIn("deesser=i=0.35:m=0.5:f=0.25,", self.t.master_chain(48000))


class VoxcpmArgs(unittest.TestCase):
    """tts_clone.voxcpm_args: how the reference is handed to VoxCPM2."""

    def setUp(self):
        import tts_clone
        self.t = tts_clone
        self.job = {"ref_audio": "/v/maria.wav", "ref_text": "Ajá, compadre."}

    def test_hifi_by_default_continues_and_clones_the_same_recording(self):
        kw = self.t.voxcpm_args(self.job)
        self.assertEqual((kw["prompt_audio"], kw["prompt_text"], kw["ref_audio"]), ("/v/maria.wav", "Ajá, compadre.", "/v/maria.wav"))
        self.assertEqual(kw["inference_timesteps"], 16)
        self.assertEqual(kw["cfg_value"], 2.0)
        self.assertNotIn("instruct", kw)

    def test_continue_mode_steps_and_style(self):
        kw = self.t.voxcpm_args({**self.job, "mode": "continue", "steps": 99, "cfg": 1.6}, "pausado")
        self.assertNotIn("ref_audio", kw)
        self.assertEqual(kw["inference_timesteps"], 30, "kept within 4-30")
        self.assertEqual(kw["cfg_value"], 1.6)
        self.assertEqual(kw["instruct"], "pausado")

    def test_bf16_models_by_default(self):
        self.assertTrue(all(m.endswith("-bf16") for m in self.t.MODELS.values()))


class VoiceClean(unittest.TestCase):
    """voice_prep.clean: the reference with the room noise taken out."""

    def test_same_length_as_the_recording(self):
        import numpy as np
        import voice_prep

        class Cleaner:
            def __init__(self, n):
                self.n = n

            def enhance(self, audio):
                return np.ones(len(audio) + self.n) * 0.5  # MossFormer2 can return a little more, or less

        audio = np.zeros(48000, dtype=np.float32)
        for n in (7, -7):
            out = voice_prep.clean(audio, Cleaner(n))
            self.assertEqual((len(out), out.dtype), (48000, np.float32))


class VoiceAB(unittest.TestCase):
    """voice_ab: the settings tried, one change at a time."""

    def test_every_setting_has_a_reference_and_a_number(self):
        import voice_ab
        self.assertEqual([int(v[0].split("-")[0]) for v in voice_ab.VARIANTS], list(range(1, 9)))
        self.assertTrue(all(v[2] in voice_ab.REFS for v in voice_ab.VARIANTS))
        before = [v for v in voice_ab.VARIANTS if v[0].startswith(("1-", "2-"))]
        self.assertTrue(all(v[3]["model"].endswith("-8bit") for v in before), "the 'before' clips use the old models")

    def test_page_escapes_and_lists_every_clip(self):
        import voice_ab
        page = voice_ab.page([{"file": "1-a.wav", "what": "<b>", "note": "1 s"}], "Ajá & compadre")
        self.assertIn('src="1-a.wav"', page)
        self.assertIn("&lt;b&gt;", page)
        self.assertIn("Ajá &amp; compadre", page)


class ScenePrompt(unittest.TestCase):
    def test_only_the_characters_in_the_scene_are_described(self):
        cast = [{"name": "the composer", "look": "thin, yellow shirt"}, {"name": "the singer", "look": "red dress"}]
        p = render.scene_prompt({"drawing": "The composer writes while the singer watches", "cast": ["the composer", "the singer"]}, cast, "STYLE")
        self.assertEqual(p, f"{render.FULL_LENGTH}\nThe composer (thin, yellow shirt) writes while the singer (red dress) watches\n\nSTYLE")
        p = render.scene_prompt({"drawing": "a man writes", "cast": ["the composer"]}, cast, "STYLE")
        self.assertEqual(p, f"{render.FULL_LENGTH}\na man writes\nThe composer: thin, yellow shirt\n\nSTYLE", "not named in the text: added after")
        self.assertEqual(render.scene_prompt({"drawing": "a river"}, cast, "STYLE"), "a river\n\nSTYLE")

    def test_motif_names_match_plurals(self):
        p = render.motif_pattern("sombrero vueltiao")
        for t in ("a sombrero vueltiao", "people in sombreros vueltiaos", "Sombreros Vueltiaos"):
            self.assertTrue(re.search(p, t, re.IGNORECASE), t)
        self.assertFalse(re.search(p, "a sombrero", re.IGNORECASE))
        self.assertTrue(re.search(render.motif_pattern("vallenato accordion"), render.OPENING_DRAWING, re.IGNORECASE),
                        "the opening drawing gets the accordion motif")

    def test_a_look_written_by_the_model_is_replaced_not_doubled(self):
        cast = [{"name": "the young man", "look": "grey t-shirt"}]
        p = render.scene_prompt({"drawing": "The young man (brown skin, orange shirt) packs a suitcase.", "cast": ["the young man"]}, cast, "S")
        self.assertEqual(p, f"{render.FULL_LENGTH}\nThe young man (grey t-shirt) packs a suitcase.\n\nS")

    def test_motifs_are_spelled_out_when_mentioned(self):
        motifs = ["vallenato accordion: a diatonic button accordion with round pearl buttons; never piano keys", "caja vallenata: a small drum"]
        p = render.scene_prompt({"drawing": "He holds a red vallenato accordion."}, [], "STYLE", motifs)
        self.assertEqual(p, f"{render.FULL_LENGTH}\nHe holds a red diatonic button accordion with round pearl buttons.\n\nSTYLE",
                         "the image model never reads \"never piano keys\": it would draw them")


@unittest.skipUnless(shutil.which("ffmpeg") or Path("/opt/homebrew/bin/ffmpeg").exists(), "needs ffmpeg")
class Subtitles(unittest.TestCase):
    def test_long_sentences_are_cut_at_a_comma_and_wrapped_in_two_lines(self):
        long = "Most people imagine a tsunami as one giant curling wave, but it often looks like a tide that keeps rising."
        chunks = render.cue_chunks(long)
        self.assertEqual(chunks, ["Most people imagine a tsunami as one giant curling wave,",
                                  "but it often looks like a tide that keeps rising."])
        self.assertEqual(" ".join(chunks), long)
        lines = render.wrap_cue(chunks[0]).split("\n")
        self.assertEqual(len(lines), 2)
        self.assertTrue(all(len(x) <= render.SUB_LINE for x in lines))
        self.assertEqual(render.wrap_cue("Short line."), "Short line.")

    def test_srt_time(self):
        self.assertEqual(render.srt_time(3723.4567), "01:02:03,457")

    def test_a_cut_between_sentences_moves_to_the_real_pause(self):
        # Two sentences of equal length: by text the cut is at 5.0 s; the voice pauses at 5.6 s.
        cues = render.scene_cues("Aaaa bbbb cccc dddd. Eeee ffff gggg hhhh.", 0.2, 9.8, [(5.4, 5.8)])
        self.assertEqual([c[2] for c in cues], ["Aaaa bbbb cccc dddd.", "Eeee ffff gggg hhhh."])
        self.assertAlmostEqual(cues[0][1], 5.6)
        self.assertEqual((cues[0][0], cues[-1][1]), (0.2, 9.8))

    def test_written_from_each_scenes_recording_and_offset_by_the_scenes_before(self):
        with tempfile.TemporaryDirectory() as d:
            wavs = []
            for i, (speech, words) in enumerate([(4.0, "One two three. Four five six."), (2.0, "Seven eight.")]):
                w = Path(d) / f"s{i}.wav"
                render.write_wav(w, b"\x00\x10" * int(24_000 * speech))
                wavs.append((w, words))
            scenes = [{"narration": n} for _, n in wavs]
            durs = [render.wav_seconds(w) for w, _ in wavs]
            srt = Path(d) / "video.srt"
            self.assertEqual(render.write_srt(srt, scenes, [w for w, _ in wavs], durs), 3)
            blocks = srt.read_text().strip().split("\n\n")
            self.assertEqual(blocks[0].splitlines()[0], "1")
            self.assertEqual([b.splitlines()[2] for b in blocks], ["One two three.", "Four five six.", "Seven eight."])
            last = blocks[2].splitlines()[1]
            self.assertTrue(last.startswith(render.srt_time(durs[0])), "scene 2 starts where scene 1 ends")
            self.assertTrue(last.endswith(render.srt_time(durs[0] + 2.0)), "and ends with its speech, not its pause")


class FittedSchedule(unittest.TestCase):
    def test_hundreds_of_specks_still_finish_in_the_draw_time(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        comps = [{"area": 4, "is_fill": False} for _ in range(400)] + [{"area": 40_000, "is_fill": False}]
        s = render.fitted_animator()._schedule_components(comps, 4.0)
        self.assertEqual(len(s), len(comps))
        self.assertAlmostEqual(max(t + d for _, t, d in s), 4.0, places=6)
        self.assertTrue(all(b[1] >= a[1] for a, b in zip(s, s[1:])), "order is kept")
        few = render.fitted_animator()._schedule_components(comps[-3:], 4.0)
        self.assertLessEqual(max(t + d for _, t, d in few), 4.0 + 1e-9, "a schedule that fits is left alone")


class SplitVoices(unittest.TestCase):
    def test_a_long_scene_is_cut_at_the_pause_between_its_sentences(self):
        ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            # 3 s of "speech", 0.5 s pause, 2 s of speech: the pause is at 3.0-3.5 s
            subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=200:d=3", "-f", "lavfi", "-i",
                            "anullsrc=r=24000:cl=mono", "-f", "lavfi", "-i", "sine=f=200:d=2", "-filter_complex",
                            "[1]atrim=0:0.5[p];[0][p][2]concat=n=3:v=0:a=1,aresample=24000", "-ac", "1", "-c:a", "pcm_s16le",
                            str(work / "scene_03.wav")], check=True)
            old = {"Una dos tres cuatro cinco seis. Siete ocho nueve diez.": {"n": 3, "narration": "Una dos tres cuatro cinco seis. Siete ocho nueve diez."}}
            new = [{"n": 4, "narration": "Una dos tres cuatro cinco seis.", "was": None},
                   {"n": 5, "narration": "Siete ocho nueve diez.", "was": None}]
            got = render.split_old_voices(work, old, new)
            self.assertEqual(sorted(got), [4, 5])
            first, second = render.wav_seconds(got[4]), render.wav_seconds(got[5])
            self.assertAlmostEqual(first, 3.25, delta=0.15, msg="cut in the middle of the pause, not at 3.0 by word count")
            self.assertAlmostEqual(first + second, 5.5, delta=0.1)


@unittest.skipUnless(shutil.which("ffmpeg") or Path("/opt/homebrew/bin/ffmpeg").exists(), "needs ffmpeg")
class Loudness(unittest.TestCase):
    def test_a_quiet_video_is_brought_to_youtube_level(self):
        ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        with tempfile.TemporaryDirectory() as tmp:
            v = Path(tmp) / "v.mp4"
            subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=white:s=64x64:d=4",
                            "-f", "lavfi", "-i", "sine=f=300:d=4", "-af", "volume=0.02", "-shortest", "-c:v", "libx264",
                            "-c:a", "aac", str(v)], check=True)
            render.normalize_loudness(v, -14)
            r = subprocess.run([ff, "-hide_banner", "-nostats", "-i", str(v), "-af", "ebur128", "-f", "null", "-"],
                               capture_output=True, text=True)
            lufs = float(re.findall(r"I:\s+(-?[\d.]+) LUFS", r.stderr)[-1])
            self.assertAlmostEqual(lufs, -14, delta=1.5)


class ReuseScenes(unittest.TestCase):
    def test_kept_scenes_move_to_their_new_numbers(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for n in (1, 2, 3):
                (work / f"scene_{n:02d}.png").write_text(f"png{n}")
                (work / f"scene_{n:02d}.wav").write_text(f"wav{n}")
            # an opening is added first; old scene 2 was edited, 1 and 3 are kept
            scenes = [{"n": 1, "was": None}, {"n": 2, "was": 1}, {"n": 3, "was": None}, {"n": 4, "was": 3}]
            render.reuse_scene_files(work, scenes)
            self.assertEqual(sorted(f.name for f in work.iterdir()), ["scene_02.png", "scene_02.wav", "scene_04.png", "scene_04.wav"])
            self.assertEqual((work / "scene_02.png").read_text(), "png1")
            self.assertEqual((work / "scene_04.wav").read_text(), "wav3")
            self.assertTrue(all("was" not in sc for sc in scenes))


class CloneText(unittest.TestCase):
    """tts_clone: what the voice is given to read, and how a take is scored."""

    def test_exclamations_are_spoken_plainly(self):
        import tts_clone

        self.assertEqual(tts_clone.calm("¡Ajá, compadre, póngale cuidado a esta! Pues no."), "Ajá, compadre, póngale cuidado a esta. Pues no.")
        self.assertEqual(tts_clone.calm("¡Qué vaina!!"), "Qué vaina.")

    def test_the_right_name_scores_higher(self):
        import tts_clone

        text = "Casi todo el mundo cree que la compuso Omar Geles."
        good = tts_clone.match("casi todo el mundo cree que la compuso Omar Geles", text)
        bad = tts_clone.match("casi todo el mundo cree que la compuso Omar Rielles", text)
        self.assertGreater(good, 0.97)
        self.assertLess(bad, good)


class CloneTrim(unittest.TestCase):
    """tts_clone.find_start: where the new text begins after a repeated reference tail."""

    def words(self, text, t0=0.0):
        return [{"word": w, "start": t0 + i * 0.4, "end": t0 + i * 0.4 + 0.3} for i, w in enumerate(text.split())]

    def test_cuts_repeated_reference_tail(self):
        import tts_clone

        heard = self.words("Un amigo que se fue. Bienvenidos a Vallenatos de mi Tierra.")
        self.assertAlmostEqual(tts_clone.find_start(heard, "Bienvenidos a Vallenatos de mi Tierra."), 2.0)

    def test_nothing_to_cut_when_it_starts_right(self):
        import tts_clone

        heard = self.words("La gota fría nació de una piqueria")
        self.assertIsNone(tts_clone.find_start(heard, "La Gota Fría nació de una piqueria"))

    def test_accents_and_case_do_not_matter(self):
        import tts_clone

        heard = self.words("compadres. Pero antes de contar quien gano")
        self.assertAlmostEqual(tts_clone.find_start(heard, "Pero antes de contar quién ganó"), 0.4)

    def test_no_cut_when_the_text_is_not_found(self):
        import tts_clone

        self.assertIsNone(tts_clone.find_start(self.words("algo totalmente distinto aquí"), "Bienvenidos a la parranda"))


class CloneVoices(unittest.TestCase):
    """render.clone_voices hands every scene to the helper in one call."""

    def test_one_call_for_all_scenes(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            fake = tmp / "fake_helper.py"
            fake.write_text(
                "import json, sys, wave\n"
                "job = json.load(sys.stdin)\n"
                "open(sys.argv[0] + '.job', 'w').write(json.dumps(job))\n"
                "print('mlx-audio chatter')\n"
                "for it in job['items']:\n"
                "    with wave.open(it['out'], 'wb') as w:\n"
                "        w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(b'\\0\\0' * 24000)\n"
                "    print(json.dumps({'out': it['out'], 'seconds': 1.0, 'cut': 0.5, 'note': ', cut 0.5 s'}))\n"
            )
            ref = tmp / "ref.wav"
            ref.write_bytes(b"RIFF")
            (tmp / "ref.txt").write_text("Soy de Pivijay.\n")
            a = render.argparse.Namespace(tts_python=sys.executable, tts_model="m", tts_engine="voxcpm2", tts_takes=2, ref_audio=str(ref), ref_text=str(tmp / "ref.txt"), lang="es",
                                          tts_mode="hifi", tts_steps=None, tts_master=False)
            real = render.CLONE_HELPER
            render.CLONE_HELPER = fake
            try:
                render.clone_voices(a, [(1, "Hola.", tmp / "scene_01.wav"), (2, "Adiós.", tmp / "scene_02.wav")])
            finally:
                render.CLONE_HELPER = real
            job = json.loads(Path(str(fake) + ".job").read_text())
            self.assertEqual([i["text"] for i in job["items"]], ["Hola.", "Adiós."])
            self.assertEqual(job["ref_text"], "Soy de Pivijay.")
            self.assertEqual(job["lang"], "es")
            self.assertEqual(job["engine"], "voxcpm2")
            self.assertEqual(job["takes"], 2)
            self.assertEqual((job["mode"], job["steps"], job["master"]), ("hifi", None, False))
            self.assertTrue((tmp / "scene_02.wav").exists())

    def test_render_defaults_to_voxcpm2_hifi(self):
        """The options render.main parses when none are given."""
        ap_defaults = {}
        real = render.argparse.ArgumentParser.parse_args

        def grab(parser, argv=None, namespace=None):
            ns = real(parser, argv, namespace)
            ap_defaults.update(vars(ns))
            raise SystemExit(0)

        render.argparse.ArgumentParser.parse_args = grab
        try:
            with self.assertRaises(SystemExit):
                render.main(["output/x"])
        finally:
            render.argparse.ArgumentParser.parse_args = real
        self.assertEqual((ap_defaults["tts_engine"], ap_defaults["tts_mode"], ap_defaults["tts_master"]), ("voxcpm2", "hifi", True))

    def test_missing_reference_is_explained(self):
        a = render.argparse.Namespace(tts_python=sys.executable, tts_model="m", ref_audio="/no/such.wav", ref_text="x", lang="es")
        with self.assertRaises(SystemExit) as e:
            render.clone_voices(a, [(1, "Hola.", Path("/tmp/x.wav"))])
        self.assertIn("--ref-audio", str(e.exception))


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
    def setUp(self):
        FakeDrawer.seeds.clear()
        FakeDrawer.prompts.clear()
        FakeOllama.calls.clear()
        FakeOllama.reject_first_drawing = True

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
                srt = (work / "video.srt").read_text()
                spoken = [l for l in srt.splitlines() if l and "-->" not in l and not l.isdigit()]
                self.assertEqual(" ".join(spoken).split(), NARRATION.split(), "every approved word, in order")

                FakeOllama.calls.clear()
                drawn = len(FakeDrawer.seeds)
                (work / "scene_02.png").unlink()
                render.main(args)
                self.assertEqual(len(FakeDrawer.seeds), drawn + 1, "only the deleted scene is redrawn")
                self.assertFalse([c for c in FakeOllama.calls if c[1] == "/v1/audio/speech"], "voice is not regenerated")

                # An explainer (no beats) gets no invented cast.
                self.assertEqual(manifest["cast"], [])
                self.assertFalse(any("missing button" in p for p in FakeDrawer.prompts))

                # --redraw-prompts: new cast and drawings for every scene, same voice
                FakeOllama.calls.clear()
                FakeOllama.reject_first_drawing = False
                drawn = len(FakeDrawer.seeds)
                wav1 = (work / "scene_01.wav").read_bytes()
                render.main(args + ["--redraw-prompts", "--setting", "the Colombian Caribbean coast"])
                self.assertEqual(len(FakeDrawer.seeds), drawn + n, "every scene is drawn again")
                self.assertEqual((work / "scene_01.wav").read_bytes(), wav1)
                self.assertFalse([c for c in FakeOllama.calls if c[1] == "/v1/audio/speech"], "voice is not regenerated")
                chats = [c[2]["messages"][-1]["content"] for c in FakeOllama.calls if c[1] == "/api/chat" and "images" not in c[2]["messages"][-1]]
                self.assertFalse(any(c.startswith("CAST LIST") for c in chats), "still no cast for an explainer")
                self.assertIn("belong to the Colombian Caribbean coast", chats[0])
                self.assertIn("Catch people in the middle of an action", chats[0])
                self.assertIn("Nobody draws, writes or points", chats[0])
                self.assertNotIn("- the composer", chats[0])
                self.assertIn("Do not draw maps", chats[0])
        finally:
            render.Drawer = real
            server.shutdown()

    def test_a_story_in_beats_renders_and_a_changed_picture_redraws_only_its_beat(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}"
        real = render.Drawer
        render.Drawer = FakeDrawer
        md = (
            "# A story\n## Opening\nSong: The Song\nComposer: Someone\n> first line\n\n## Script\n"
            "### Beat 1 · hook\nFacts: F1\nPicture: a man at a table\nSound: none\nOne night he could not sleep. He sat down to write.\n\n"
            "### Beat 2 · setting\nFacts: -\nPicture: a town by a river\nSound: none\nThe town was small. The river was wide. Everyone knew everyone.\n"
        )
        try:
            with tempfile.TemporaryDirectory() as d:
                job = Path(d) / "v20261220-beats1"
                job.mkdir()
                (job / "script.md").write_text(md)
                args = [str(job), "--ollama", url, "--scene-words", "25", "--quality", "low", "--no-vision-check"]
                render.main(args)
                work = job / "local"
                scenes = json.loads((work / "scenes.json").read_text())["scenes"]
                self.assertEqual([sc.get("beat") for sc in scenes], [1, None, 2])
                self.assertIn("opening", scenes[1])
                self.assertEqual(scenes[2]["picture"], "a town by a river")
                # The first chat is the cast list; then the drawing descriptions.
                prompts = [c for c in FakeOllama.calls if c[1] == "/api/chat" and "For every scene" in json.dumps(c[2])]
                self.assertIn("the script's picture for this scene: a man at a table", json.dumps(prompts[0][2]))
                self.assertTrue((work / "video.mp4").exists())
                # A story has a cast: described once, attached to the scenes it is in.
                manifest = json.loads((work / "scenes.json").read_text())
                self.assertEqual(manifest["cast"][0]["name"], "the composer")
                self.assertEqual(scenes[0]["cast"], ["the composer"])
                self.assertEqual(scenes[2]["cast"], ["the composer"], "named in the text counts")
                self.assertIn("- the composer", json.dumps(prompts[0][2]))
                self.assertIn("never describe their clothes", json.dumps(prompts[0][2]))
                with_look = [p for p in FakeDrawer.prompts if "missing button" in p]
                self.assertTrue(with_look and all("composer (a thin man" in p or "The composer: a thin man" in p for p in with_look))

                FakeOllama.calls.clear()
                drawn = len(FakeDrawer.seeds)
                (job / "script.md").write_text(md.replace("a town by a river", "a river with a canoe"))
                render.main(args)
                self.assertEqual(len(FakeDrawer.seeds), drawn + 1, "only the changed beat's scene is redrawn")
                self.assertFalse([c for c in FakeOllama.calls if c[1] == "/v1/audio/speech"], "its words did not change, so no new voice")
        finally:
            render.Drawer = real
            server.shutdown()


    def _render_with(self, drawer, extra=()):
        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        real = render.Drawer
        render.Drawer = drawer
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.addCleanup(server.shutdown)
        self.addCleanup(setattr, render, "Drawer", real)
        job = Path(d.name) / "v20261220-fail01"
        job.mkdir()
        (job / "script.md").write_text(SCRIPT_MD)
        return job, [str(job), "--ollama", f"http://127.0.0.1:{server.server_address[1]}", "--scene-words", "25",
                     "--quality", "low", *extra]

    # Stopping a render (the App's Stop button sends SIGINT) at any moment.

    def _stop_at(self, name, real=None):
        """render.<name> stops the render the way Ctrl-C does, after doing `real`."""
        original = getattr(render, name)

        def stopped(*a, **k):
            if real:
                real(*a, **k)
            raise KeyboardInterrupt

        setattr(render, name, stopped)
        self.addCleanup(setattr, render, name, original)
        return lambda: setattr(render, name, original)

    def test_a_render_stopped_while_a_drawing_is_checked_draws_it_again(self):
        job, args = self._render_with(FakeDrawer)
        self._stop_at("vision_check")
        with self.assertRaises(KeyboardInterrupt):
            render.main(args)
        work = job / "local"
        self.assertTrue((work / "scene_01.wav").exists(), "the voices are kept")
        self.assertFalse((work / "scene_01.png").exists(), "an unchecked try is not the scene's drawing")

    def test_a_render_stopped_after_a_rejected_try_draws_the_scene_again(self):
        class StopsAtTheSecondTry(FakeDrawer):
            def draw(self, prompt, seed, out):
                if seed == 1001:
                    raise KeyboardInterrupt
                super().draw(prompt, seed, out)

        FakeOllama.reject_first_drawing = True
        job, args = self._render_with(StopsAtTheSecondTry)
        with self.assertRaises(KeyboardInterrupt):
            render.main(args)
        work = job / "local"
        self.assertFalse(json.loads((work / "scenes.json").read_text())["scenes"][0]["check"]["passed"])
        self.assertFalse((work / "scene_01.png").exists())

    def test_a_video_stopped_before_its_last_step_is_not_there_and_the_one_from_before_stays(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        job, args = self._render_with(FakeDrawer)
        go_on = self._stop_at("normalize_loudness")
        with self.assertRaises(KeyboardInterrupt):
            render.main(args)
        work = job / "local"
        made = ("video.mp4", "video.srt", "sounds.json")
        self.assertEqual([f for f in made if (work / f).exists()], [], "nothing of an unfinished video")
        go_on()
        render.main(args)
        before = {f: (work / f).read_bytes() for f in made}
        self.assertFalse(list(work.glob("*.part.*")) + list(work.glob("*.drawing.png")), "no leftovers")
        self._stop_at("normalize_loudness")
        with self.assertRaises(KeyboardInterrupt):
            render.main(args + ["--improve", "2", "--note", "a bus", "--draw-max", "2"])
        self.assertEqual({f: (work / f).read_bytes() for f in made}, before, "the finished video is untouched")

    def test_a_scene_said_again_stays_in_the_take_of_its_video(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        FakeOllama.reject_first_drawing = False
        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        real = render.Drawer
        render.Drawer = FakeDrawer
        self.addCleanup(setattr, render, "Drawer", real)
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "mine.wav").write_bytes(b"x")
            fake = d / "helper.py"
            fake.write_text("import json, pathlib, sys, wave\n"
                            "job = json.load(sys.stdin)\n"
                            f"log = pathlib.Path({str(d / 'seeds')!r})\n"
                            "log.write_text((log.read_text() if log.exists() else '') + f\"{job['seed']}:{len(job['items'])} \")\n"
                            "for it in job['items']:\n"
                            "    w = wave.open(it['out'], 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000)\n"
                            "    w.writeframes(b'\\x00\\x10' * 48000); w.close()\n"
                            "    print(json.dumps({'out': it['out'], 'seconds': 2.0}), flush=True)\n")
            helper = render.CLONE_HELPER
            render.CLONE_HELPER = fake
            self.addCleanup(setattr, render, "CLONE_HELPER", helper)
            job = d / "v20261218-abc123"
            job.mkdir()
            (job / "script.md").write_text(SCRIPT_MD)
            args = [str(job), "--ollama", f"http://127.0.0.1:{server.server_address[1]}", "--scene-words", "25", "--quality", "low", "--draw-max", "2",
                    "--tts", "clone", "--tts-python", sys.executable, "--ref-audio", str(d / "mine.wav"), "--ref-text", "hola"]
            render.main(args + ["--tts-seed", "7"])
            n = len(json.loads((job / "local" / "scenes.json").read_text())["scenes"])
            (job / "local" / "scene_02.wav").unlink()
            render.main(args + ["--tts-seed", "8"])
            self.assertEqual((d / "seeds").read_text().split(), [f"7:{n}", "7:1"])

    def test_a_voice_stopped_halfway_is_not_kept(self):
        with tempfile.TemporaryDirectory() as d:
            wav = Path(d) / "scene_01.wav"
            real = wave.Wave_write.writeframes

            def half(w, data):
                real(w, data[: len(data) // 2])
                raise KeyboardInterrupt

            wave.Wave_write.writeframes = half
            try:
                with self.assertRaises(KeyboardInterrupt):
                    render.write_wav(wav, b"\x00\x10" * 24_000)
            finally:
                wave.Wave_write.writeframes = real
            self.assertFalse(wav.exists())

    def test_a_cloned_voice_stopped_halfway_is_not_kept(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "ref.wav").write_bytes(b"x")
            fake = d / "helper.py"
            # Finishes the first voice, dies while writing the second.
            fake.write_text("import json, sys\n"
                            "one, two = json.load(sys.stdin)['items']\n"
                            "open(one['out'], 'wb').write(b'a' * 5000)\n"
                            "print(json.dumps({'out': one['out'], 'seconds': 1.0}), flush=True)\n"
                            "open(two['out'], 'wb').write(b'b' * 5000)\n"
                            "sys.exit(1)\n")
            real = render.CLONE_HELPER
            render.CLONE_HELPER = fake
            self.addCleanup(setattr, render, "CLONE_HELPER", real)
            a = argparse.Namespace(tts_python=sys.executable, ref_audio=str(d / "ref.wav"), ref_text="hola", tts_model=None, lang="es")
            with self.assertRaises(SystemExit):
                render.clone_voices(a, [(1, "uno", d / "scene_01.wav"), (2, "dos", d / "scene_02.wav")])
            self.assertEqual((d / "scene_01.wav").stat().st_size, 5000, "the finished voice is kept")
            self.assertFalse((d / "scene_02.wav").exists())

    def test_scenes_json_is_never_left_half_written(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "scenes.json"
            render.write_json(f, {"scenes": [1]})
            with self.assertRaises(TypeError):
                render.write_json(f, {"scenes": [object()]})
            real = Path.write_text

            def half(path, text, *a, **k):
                real(path, text[:3], *a, **k)
                raise KeyboardInterrupt

            Path.write_text = half
            try:
                with self.assertRaises(KeyboardInterrupt):
                    render.write_json(f, {"scenes": [2]})
            finally:
                Path.write_text = real
            self.assertEqual(json.loads(f.read_text()), {"scenes": [1]})

    def test_a_scene_that_never_passes_the_pixel_test_stops_before_animating(self):
        class GrayFirstScene(FakeDrawer):
            def draw(self, prompt, seed, out):
                super().draw(prompt, seed, out)
                if seed < 1100:  # every try of scene 1: a gray photo-like frame
                    from PIL import Image
                    Image.new("RGB", (640, 360), (150, 150, 150)).save(out)

        job, args = self._render_with(GrayFirstScene, ["--no-vision-check"])
        with self.assertRaises(SystemExit) as stop:
            render.main(args)
        self.assertIn("[1]", str(stop.exception))
        work = job / "local"
        self.assertTrue((work / "scene_01.rejected.png").exists())
        self.assertFalse((work / "scene_01.png").exists(), "the next run draws it again")
        self.assertTrue((work / "scene_02.png").exists() and (work / "scene_02.wav").exists(), "the rest is kept")
        self.assertFalse((work / "video.mp4").exists())
        self.assertFalse(list(work.glob("*.usable.png")))

    def test_when_no_try_passes_every_check_the_one_that_passed_the_pixels_is_kept(self):
        class GoodThenGray(FakeDrawer):
            def draw(self, prompt, seed, out):
                super().draw(prompt, seed, out)
                if seed in (1001, 1002):  # scene 1: tries 2 and 3 are gray
                    from PIL import Image
                    Image.new("RGB", (640, 360), (150, 150, 150)).save(out)

        FakeOllama.reject_first_drawing = True  # the vision check turns down try 1
        job, args = self._render_with(GoodThenGray, ["--rewrites", "0"])
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        render.main(args)
        work = job / "local"
        ok, _ = render.pixel_check(work / "scene_01.png")
        self.assertTrue(ok, "try 1 is kept, not the gray try 3")
        self.assertFalse(json.loads((work / "scenes.json").read_text())["scenes"][0]["check"]["passed"])
        self.assertTrue((work / "video.mp4").exists())
        self.assertFalse(list(work.glob("*.usable.png")))

    def test_a_scene_that_fails_every_try_is_rewritten_by_the_art_director(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        job, args = self._render_with(FakeDrawer, ["--tries", "1"])
        render.main(args)
        scenes = json.loads((job / "local" / "scenes.json").read_text())["scenes"]
        self.assertEqual(scenes[0]["drawing"], "a tall breaking ocean wave, drawn simply")
        self.assertEqual(len(scenes[0]["rewrites"]), 1)
        self.assertIn("no thermometer", scenes[0]["rewrites"][0]["why"][0], "the director is told what the check saw")
        self.assertTrue(scenes[0]["check"]["passed"])
        self.assertEqual(scenes[0]["check"]["round"], 1)
        self.assertIn(1010, FakeDrawer.seeds, "a new round draws with new seeds")
        self.assertNotIn("rewrites", scenes[1])

    def test_improve_rewrites_one_scene_with_the_persons_note(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        job, args = self._render_with(FakeDrawer)
        render.main(args)
        work = job / "local"
        drawn = len(FakeDrawer.seeds)
        FakeOllama.calls.clear()
        render.main(args + ["--improve", "2", "--note", "the arrow points up the hill"])
        scenes = json.loads((work / "scenes.json").read_text())["scenes"]
        self.assertEqual(scenes[1]["drawing"], "a tall breaking ocean wave, drawn simply")
        self.assertEqual(scenes[1]["rewrites"][-1]["note"], "the arrow points up the hill")
        self.assertTrue((work / "scene_02.before.png").exists(), "the old drawing is kept to compare")
        self.assertEqual(len(FakeDrawer.seeds), drawn + 1, "only that scene is drawn again")
        asked = [c[2]["messages"][-1]["content"] for c in FakeOllama.calls if c[1] == "/api/chat"]
        self.assertTrue(any("the arrow points up the hill" in q for q in asked))
        self.assertFalse([c for c in FakeOllama.calls if c[1] == "/v1/audio/speech"], "the voice is kept")

    def test_an_improvement_that_is_never_usable_keeps_the_old_drawing_and_the_render_goes_on(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")

        class GrayAfterwards(FakeDrawer):
            gray = False

            def draw(self, prompt, seed, out):
                super().draw(prompt, seed, out)
                if GrayAfterwards.gray:
                    from PIL import Image
                    Image.new("RGB", (640, 360), (150, 150, 150)).save(out)

        job, args = self._render_with(GrayAfterwards, ["--no-vision-check"])
        render.main(args)
        work = job / "local"
        old_png = (work / "scene_02.png").read_bytes()
        old_drawing = json.loads((work / "scenes.json").read_text())["scenes"][1]["drawing"]
        GrayAfterwards.gray = True
        self.addCleanup(setattr, GrayAfterwards, "gray", False)
        render.main(args + ["--improve", "2", "--note", "a bus"])
        self.assertEqual((work / "scene_02.png").read_bytes(), old_png)
        self.assertTrue((work / "scene_02.rejected.png").exists())
        sc = json.loads((work / "scenes.json").read_text())["scenes"][1]
        self.assertEqual(sc["drawing"], old_drawing, "the description matches the drawing kept")
        self.assertFalse(sc["check"]["passed"])
        self.assertIn("kept the one from before", sc["check"]["pixels"])
        self.assertTrue((work / "video.mp4").exists())

    def test_an_improved_scene_is_drawn_from_new_seeds(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        job, args = self._render_with(FakeDrawer, ["--no-vision-check"])
        render.main(args)
        sc = json.loads((job / "local" / "scenes.json").read_text())["scenes"][1]
        FakeDrawer.seeds.clear()
        render.main(args + ["--improve", "2"])
        self.assertTrue(FakeDrawer.seeds)
        self.assertNotIn(sc["seed"], FakeDrawer.seeds, "the same words and seeds would draw the same picture")

    def _stopped_improve(self):
        """A finished render, then an Improve of scene 2 stopped at its first
        try; from there every try is gray unless `mode` says otherwise."""
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")

        class Moody(FakeDrawer):
            mode = "good"

            def draw(self, prompt, seed, out):
                if Moody.mode == "stop":
                    raise KeyboardInterrupt
                super().draw(prompt, seed, out)
                if Moody.mode == "gray":
                    from PIL import Image
                    Image.new("RGB", (640, 360), (150, 150, 150)).save(out)

        job, args = self._render_with(Moody, ["--no-vision-check"])
        render.main(args)
        work = job / "local"
        scene = lambda: json.loads((work / "scenes.json").read_text())["scenes"][1]
        first = ((work / "scene_02.png").read_bytes(), scene()["drawing"])
        Moody.mode = "stop"
        with self.assertRaises(KeyboardInterrupt):
            render.main(args + ["--improve", "2", "--note", "a bus"])
        self.assertFalse((work / "scene_02.png").exists())
        return Moody, args, work, scene, first

    def test_a_stopped_improve_goes_back_to_the_old_drawing_when_nothing_new_is_usable(self):
        moody, args, work, scene, (picture, words) = self._stopped_improve()
        moody.mode = "gray"
        render.main(args)
        self.assertEqual((work / "scene_02.png").read_bytes(), picture)
        self.assertEqual(scene()["drawing"], words, "the description of the drawing kept")
        self.assertFalse(scene()["check"]["passed"])
        self.assertTrue((work / "video.mp4").exists(), "the render goes on")

    def test_a_stopped_improve_asked_again_still_goes_back_to_the_first_drawing(self):
        moody, args, work, scene, (picture, words) = self._stopped_improve()
        with self.assertRaises(KeyboardInterrupt):
            render.main(args + ["--improve", "2", "--note", "a bigger bus"])
        moody.mode = "gray"
        render.main(args + ["--improve", "2", "--note", "a red bus"])
        self.assertEqual((work / "scene_02.png").read_bytes(), picture)
        self.assertEqual(scene()["drawing"], words)

    def test_an_improve_that_was_finished_does_not_bring_an_old_drawing_back_later(self):
        moody, args, work, scene, _ = self._stopped_improve()
        moody.mode = "good"
        render.main(args)
        self.assertTrue(scene()["check"]["passed"])
        self.assertTrue((work / "scene_02.before.png").exists())
        (work / "scene_02.png").unlink()  # a new look for its character, say
        moody.mode = "gray"
        with self.assertRaises(SystemExit):
            render.main(args)
        self.assertFalse((work / "scene_02.png").exists())

    def test_a_prompt_written_by_the_person_is_drawn_as_written_or_the_old_picture_stays(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")

        class GrayAfterwards(FakeDrawer):
            gray = False

            def draw(self, prompt, seed, out):
                super().draw(prompt, seed, out)
                if GrayAfterwards.gray:
                    from PIL import Image
                    Image.new("RGB", (640, 360), (150, 150, 150)).save(out)

        job, args = self._render_with(GrayAfterwards, ["--no-vision-check", "--subtitles-band", "0.16"])
        render.main(args)
        work = job / "local"
        self.assertTrue((work / "frame_01.png").exists(), "the drawing made room for the subtitles")
        old_png = (work / "scene_02.png").read_bytes()

        def write(words):  # what PUT /api/jobs/:id/scenes/2/drawing does
            m = json.loads((work / "scenes.json").read_text())
            sc = m["scenes"][1]
            sc.setdefault("rewrites", []).append({"from": sc["drawing"], "note": "written by the person"})
            sc.update(drawing=words, hand=True, check=None)
            (work / "scene_02.png").rename(work / "scene_02.before.png")
            (work / "scenes.json").write_text(json.dumps(m))

        write("a red bus seen from the side")
        FakeOllama.calls.clear()
        render.main(args)
        sc = json.loads((work / "scenes.json").read_text())["scenes"][1]
        self.assertEqual(sc["drawing"], "a red bus seen from the side", "drawn as written")
        self.assertTrue(sc["check"]["passed"])

        GrayAfterwards.gray = True
        self.addCleanup(setattr, GrayAfterwards, "gray", False)
        kept = (work / "scene_02.png").read_bytes()
        write("a blue bus")
        render.main(args)
        sc = json.loads((work / "scenes.json").read_text())["scenes"][1]
        self.assertEqual((work / "scene_02.png").read_bytes(), kept, "no try usable: the picture from before stays")
        self.assertEqual(sc["drawing"], "a red bus seen from the side")
        self.assertEqual([r.get("note") for r in sc["rewrites"]].count(None), 0, "never sent to the art director")
        self.assertNotEqual(old_png, b"")

    def test_the_director_sends_scenes_back_each_with_its_own_note_and_the_panel_sees_every_step(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        job, args = self._render_with(FakeDrawer)
        render.main(args)
        FakeOllama.calls.clear()
        out = io.StringIO()
        notes = {"1": "Ana seems drawn 2 times", "2": "the drawing never passed its check: a photo"}
        os.environ["WBP_ACTIVITY"] = "1"
        self.addCleanup(os.environ.pop, "WBP_ACTIVITY", None)
        with contextlib.redirect_stdout(out):
            render.main(args + ["--improve-notes", json.dumps(notes)])
        scenes = json.loads((job / "local" / "scenes.json").read_text())["scenes"]
        self.assertEqual([sc["rewrites"][-1]["note"] for sc in scenes[:2]], list(notes.values()))
        asked = [c[2]["messages"][-1]["content"] for c in FakeOllama.calls if c[1] == "/api/chat"]
        for note in notes.values():
            self.assertTrue(any(note in q for q in asked), note)
        steps = [json.loads(l[len(render.AGENT_PREFIX):]) for l in out.getvalue().splitlines() if l.startswith(render.AGENT_PREFIX)]
        started = {(s["agent"], s["model"]) for s in steps if s["status"] == "start"}
        self.assertIn(("art director", "gemma4:31b"), started)
        self.assertIn(("illustrator", "Z-Image Turbo"), started)
        self.assertIn(("drawing checker", "gemma4:31b"), started)
        ids = [s["id"] for s in steps]
        self.assertTrue(all(ids.count(i) == 2 for i in ids), "every step that starts also ends")

    def test_a_cue_sheet_adds_an_interlude_and_writes_the_ledger(self):
        try:
            import whiteboard_animator  # noqa: F401
        except ImportError:
            self.skipTest("needs whiteboard-animator")
        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}"
        real = render.Drawer
        render.Drawer = FakeDrawer
        md = (
            "# A story\n## Script\n"
            "### Beat 1 · hook\nPicture: a man at a table\nSound: soft accordion\nOne night he could not sleep. He sat down to write.\n\n"
            "### Beat 2 · close\nPicture: a town by a river\nSound: silence\nThe town was small. The river was wide.\n"
        )
        try:
            with tempfile.TemporaryDirectory() as d:
                root = Path(d)
                job = root / "output" / "v20261220-sound1"
                job.mkdir(parents=True)
                (root / "music").mkdir()
                run = lambda *a: subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *a], check=True)
                run("-f", "lavfi", "-i", "sine=f=330:d=3", "-c:a", "aac", str(root / "music" / "bed.m4a"))
                run("-f", "lavfi", "-i", "sine=f=880:d=2", "-c:a", "aac", str(root / "music" / "motif.m4a"))
                (job / "script.md").write_text(md)
                (job / "sound.json").write_text(json.dumps({
                    "bed": {"track": "music/bed.m4a", "volume": 0.25},
                    "beats": [{"beat": 1, "bed": True, "cue": {"track": "music/motif.m4a", "at": "after", "volume": 0.6}},
                              {"beat": 2, "bed": False, "cue": None}]}))
                args = [str(job), "--ollama", url, "--scene-words", "25", "--quality", "low", "--no-vision-check"]
                render.main(args)
                work = job / "local"
                wavs = sum(render.wav_seconds(p) for p in sorted(work.glob("scene_*.wav")))
                dur = render.audio_seconds(work / "video.mp4")
                self.assertAlmostEqual(dur, wavs + 2.0, delta=1.0, msg="the motif's 2 s pause after beat 1")
                ledger = json.loads((work / "sounds.json").read_text())
                self.assertEqual([(s["file"], s["use"]) for s in ledger["sounds"]], [("music/bed.m4a", "bed"), ("music/motif.m4a", "beat 1 after")])
                self.assertEqual(ledger["sounds"][0]["beats"], [1])
        finally:
            render.Drawer = real
            server.shutdown()


if __name__ == "__main__":
    unittest.main()


class DirectorVoice(unittest.TestCase):
    """A scene the director sent back is spoken again from new seeds, with more takes."""

    def test_retry_settings_go_to_the_voice_helper_for_that_scene_only(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            fake = d / "python"
            fake.write_text(
                f"#!{sys.executable}\n"
                "import json, sys\n"
                "job = json.load(sys.stdin)\n"
                "open(sys.argv[0] + '.job', 'w').write(json.dumps(job))\n"
                "print('@@agent ' + json.dumps({'id': '1', 'agent': 'narrator', 'model': 'VoxCPM2', 'status': 'start'}), flush=True)\n"
                "for it in job['items']:\n"
                "    open(it['out'], 'wb').write(b'0' * 2000)\n"
                "    print(json.dumps({'out': it['out'], 'seconds': 1.0}), flush=True)\n"
            )
            fake.chmod(0o755)
            ref = d / "ref.wav"
            ref.write_bytes(b"x")
            a = argparse.Namespace(tts_python=str(fake), ref_audio=str(ref), ref_text="hola", tts_engine="voxcpm2",
                                   tts_model=None, tts_takes=2, tts_seed=7, tts_style=None, lang="es")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                render.clone_voices(a, [(1, "uno", d / "scene_01.wav"), (2, "dos", d / "scene_02.wav")],
                                    {2: {"seed_offset": 100, "takes": 4}})
            job = json.loads(Path(str(fake) + ".job").read_text())
            self.assertNotIn("seed_offset", job["items"][0])
            self.assertEqual((job["items"][1]["seed_offset"], job["items"][1]["takes"]), (100, 4))
            self.assertIn(render.AGENT_PREFIX, out.getvalue(), "the helper's steps are passed on to the panel")
            self.assertIn("voice 02: 1.0 s", out.getvalue())


class VoiceTake(unittest.TestCase):
    """One scene said again came back in another take of the voice."""

    def test_a_video_goes_on_in_its_own_take(self):
        m = {}
        self.assertEqual(render.voice_take(m, "voice/mine.wav", 7, started=False), 7)
        self.assertEqual(m["voice_take"], {"voice": "mine.wav", "seed": 7})
        self.assertEqual(render.voice_take(m, "voice/mine.wav", 8, started=True), 7, "another test since")
        self.assertEqual(render.voice_take(m, "voice/mine.wav", None, started=True), 7)
        self.assertEqual(render.voice_take(m, "voice/mine.wav", 8, started=False), 8, "the whole narration again")
        self.assertEqual(render.voice_take(m, "voice/other.wav", 9, started=True), 9, "another voice")

    def test_without_a_seed_one_is_drawn_and_kept(self):
        m = {}
        drawn = render.voice_take(m, "voice/mine.wav", None, started=False)
        self.assertIsInstance(drawn, int)
        self.assertEqual(render.voice_take(m, "voice/mine.wav", None, started=True), drawn)


class AgentLog(unittest.TestCase):
    def test_lines_only_for_wbp_ui_and_every_start_has_an_end(self):
        import agentlog
        out = io.StringIO()
        os.environ.pop("WBP_ACTIVITY", None)
        with contextlib.redirect_stdout(out):
            with agentlog.step("listener", "Whisper", "scene 1"):
                pass
        self.assertEqual(out.getvalue(), "", "a terminal sees nothing")
        os.environ["WBP_ACTIVITY"] = "1"
        self.addCleanup(os.environ.pop, "WBP_ACTIVITY", None)
        with contextlib.redirect_stdout(out):
            with agentlog.step("listener", "Whisper", "scene 1"):
                pass
            with self.assertRaises(ValueError):
                with agentlog.step("art director", "gemma4:31b", "scene 2"):
                    raise ValueError("Ollama answered 500")
        steps = [json.loads(l[len(agentlog.PREFIX):]) for l in out.getvalue().splitlines()]
        self.assertEqual([s["status"] for s in steps], ["start", "done", "start", "error"])
        self.assertEqual(steps[0]["agent"], "listener")
        self.assertIn("500", steps[3]["detail"])
        self.assertEqual(steps[2]["id"], steps[3]["id"])


class Storyboard(unittest.TestCase):
    def ask(self, **kw):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **_):
                asked.append(messages[0]["content"])
                return {"scenes": [{"index": 1, "idea": " It is a duel. ", "drawing": "The singer shouts."}]}

        return render.write_drawings(Ol(), "m", "T", "", ["uno"], **kw)[0], asked[0]

    def test_each_scene_keeps_the_idea_behind_its_drawing(self):
        self.assertEqual(self.ask()[0]["idea"], "It is a duel.")

    def test_people_go_by_what_is_seen_or_by_their_cast_name(self):
        _, p = self.ask()
        self.assertIn("never write a person's name", p)
        self.assertIn("a blue shirt", p)
        self.assertIn('First list in "people"', p)
        _, p = self.ask(cast=[{"name": "the singer", "look": "blue shirt"}])
        self.assertNotIn("never write a person's name", p)
        self.assertNotIn("a blue shirt", p, "a cast member's clothes are added later")


class ArtDirector(unittest.TestCase):
    def test_a_failed_pixel_test_says_what_to_do(self):
        self.assertIn("white space all around", render.check_note(None, "edges are not white (85% white)"))
        self.assertIn("fewer objects", render.check_note(None, "too little white background (40%)"))
        self.assertEqual(render.check_note({"problems": "a photo", "looks_like": "a car"}, "x"), "a photo; it looks like a car")

    def test_it_is_told_the_cast_and_what_was_tried(self):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **_):
                asked.append(messages[0]["content"])
                return {"drawing": "The young man holds a suitcase."}

        cast = [{"name": "the young woman", "look": "a red floral dress"}, {"name": "the singer", "look": "blue shirt"}]
        sc = {"n": 13, "narration": "Ella se casó.", "drawing": "The young woman wears a white wedding dress.",
              "cast": ["the young woman"], "rewrites": [{"from": "A bride and a groom."},
                                                        {"from": "The young woman wears a white wedding dress."}]}
        out = render.rewrite_drawing(Ol(), "m", sc, ["edges are not white"], "red dress", cast=cast)
        self.assertEqual(out, "The young man holds a suitcase.")
        p = asked[0]
        self.assertIn("- the young woman: a red floral dress", p)
        self.assertNotIn("blue shirt", p, "only the characters in the scene")
        self.assertIn("no wedding dress", p)
        self.assertIn("set out to show: A bride and a groom.", p)
        self.assertEqual(p.count("white wedding dress."), 1, "the current description is not listed as tried")

    def test_it_keeps_what_the_scene_set_out_to_show(self):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **_):
                asked.append(messages[0]["content"])
                return {"drawing": "new"}

        sc = {"n": 4, "narration": "n", "idea": "A duel in front of the town.", "drawing": "Two people face each other.",
              "rewrites": [{"from": "Two rivals duel, chins up.", "note": "both play accordions"}, {"from": "Two people play."}]}
        render.rewrite_drawing(Ol(), "m", sc, ["crowded"], "add the town")
        p = asked[0]
        self.assertIn("must understand or feel: A duel in front of the town.", p)
        self.assertIn("set out to show: Two rivals duel, chins up.", p)
        self.assertEqual(p.count("Two rivals duel"), 1, "the first description is not also listed as tried")
        self.assertIn("- Two people play.", p)
        self.assertIn("- both play accordions", p, "what was asked for before is not forgotten")
        self.assertIn("comes before any rule below: add the town", p)

    def test_a_stalled_art_director_keeps_the_description(self):
        asked = {}

        class Stalled:
            def chat_json(self, *a, **k):
                asked.update(k)
                raise TimeoutError("timed out")

        sc = {"n": 3, "narration": "x", "drawing": "a bus"}
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(render.rewrite_drawing(Stalled(), "m", sc, []), "a bus")
        self.assertIn("did not answer", out.getvalue())
        self.assertLess(asked["timeout"], 180, "it is not waited for more than 3 minutes")
        self.assertNotIn("max_tokens", asked, "a cap leaves gemma4's answer empty after it thinks")
        self.assertEqual(out.getvalue().count("did not answer"), 2, "asked twice")

    def test_a_slow_thinker_is_asked_again_for_a_quick_answer(self):
        thinks = []

        class Slow:
            def chat_json(self, *a, **k):
                thinks.append(k.get("think"))
                if k.get("think") is not False:
                    raise TimeoutError("timed out")
                return {"drawing": "two small figures look at a sheet of paper"}

        with contextlib.redirect_stdout(io.StringIO()) as out:
            got = render.rewrite_drawing(Slow(), "m", {"n": 12, "narration": "x", "drawing": "a pencil"}, [])
        self.assertEqual(got, "two small figures look at a sheet of paper")
        self.assertEqual(thinks, [None, False], "first as it likes, then without thinking")
        self.assertIn("asking again for a quick answer", out.getvalue())

    def test_an_empty_answer_is_asked_again(self):
        answers = [{"drawing": ""}, {"drawing": "a bus"}]

        class Ol:
            def chat_json(self, *a, **k):
                return answers.pop(0)

        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(render.rewrite_drawing(Ol(), "m", {"n": 1, "narration": "x", "drawing": "old"}, []), "a bus")


class Motifs(unittest.TestCase):
    ACC = "vallenato accordion: a small red diatonic button accordion; never piano keys"

    def test_a_motif_is_found_by_its_main_noun_too(self):
        p = render.scene_prompt({"drawing": "A man plays a red accordion."}, [], "STYLE", [self.ACC])
        self.assertIn("The vallenato accordion is a small red diatonic button accordion", p)
        self.assertTrue(render.motif_in(self.ACC, "two accordions"))
        self.assertFalse(render.motif_in("sombrero vueltiao: cream hat", "a straw hat"),
                         "only the names, not words of its looks")
        self.assertFalse(render.motif_in("caja vallenata: a drum", "the vallenato band"), "nor a word like one of them")

    def test_names_written_in_the_key(self):
        m = "sombrero vueltiao|sombrero|hat: cream woven hat"
        self.assertTrue(render.motif_in(m, "he wears a straw hat"))
        self.assertEqual(render.motif_name(m), "sombrero vueltiao")
        p = render.scene_prompt({"drawing": "a man in a hat"}, [], "S", [m])
        self.assertIn("a 40-year-old man in a cream woven hat", p)

    def test_the_art_director_is_told_the_names(self):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **_):
                asked.append(messages[0]["content"])
                return {"drawing": "A red `vallenato accordion` on a **chair**."}

        self.assertEqual(render.rewrite_drawing(Ol(), "m", {"n": 1, "narration": "n", "drawing": "d"}, [],
                                                motifs=[self.ACC]), "A red vallenato accordion on a chair.", "no marks")
        render.rewrite_drawing(Ol(), "m", {"n": 1, "narration": "n", "drawing": "d"}, [],
                               motifs=[self.ACC, "sombrero vueltiao|hat: cream"])
        self.assertIn("call it by exactly this name and do not describe it: vallenato accordion; sombrero vueltiao", asked[-1])
        self.assertNotIn("never piano keys", asked[-1], "only the names: the looks go to the image model")


class ByName(unittest.TestCase):
    """An elderly neighbour in a blue shirt was also "a man of 50 in a green vest"."""

    CAST = [{"name": "the neighbour", "look": "Elderly man in a light blue shirt"}, {"name": "the baker", "look": "Woman in a yellow apron"},
            {"name": "Luis the brother", "look": "Young man in a white t-shirt"}]

    def same(self, *texts):
        for t in texts:
            self.assertEqual(render.by_name(t, self.CAST), t)

    def test_a_second_description_goes(self):
        for said, kept in (
            ("On the left, the neighbour, a man of about 50 in a green vest, shouts.", "On the left, the neighbour shouts."),
            ("The baker stares at the neighbour, a man of 50 in a green vest.", "The baker stares at the neighbour."),
            ("A man of about 70 (the neighbour) hugs a woman of 30 (the baker).", "The neighbour hugs the baker."),
            ("The baker in a white apron and the neighbour wearing a green vest laugh.", "The baker and the neighbour laugh."),
            ("The neighbour sits. He wears a grey sweater. He coughs.", "The neighbour sits. He coughs."),
            ("The neighbour sits. He leans to a radio. He wears a grey sweater.", "The neighbour sits. He leans to a radio."),
            ("The baker sits. The baker wears a red dress and a hat.", "The baker sits."),
        ):
            self.assertEqual(render.by_name(said, self.CAST), kept)

    def test_everybody_else_keeps_theirs(self):
        self.same("A man of about 50 (the captain) hugs the baker.",
                  "The captain, a man of 50 in a black coat, hugs the baker.",
                  "The baker hugs a man of 50 in a black coat. He wears a hat.",
                  "The captain wears a wet black coat.")

    def test_what_they_do_and_who_is_with_them_stays(self):
        self.same("The baker, a man of 50 and a girl of 6 dance.",
                  "The baker, a man of 50 in a hat, and a girl of 6 dance.",
                  "The baker holds a white apron.",
                  "The neighbour sits. He wears a hat and plays a drum.",
                  "The neighbour, a loaf in his hand, runs.")

    def test_half_a_name_is_still_that_person(self):
        self.assertEqual(render.by_name("On the right, Luis, a man of 25, sleeps.", self.CAST), "On the right, Luis the brother sleeps.")
        self.assertEqual(render.by_name("The brother sleeps.", self.CAST), "Luis the brother sleeps.")
        two = [{"name": "Luis the brother", "look": "x"}, {"name": "Pedro the brother", "look": "y"}]
        self.assertEqual(render.by_name("The brother sleeps.", two), "The brother sleeps.")

    def test_the_image_model_gets_one_description(self):
        sc = {"drawing": "The neighbour, a man of 50 in a green vest, shouts.", "narration": "n", "cast": ["the neighbour"]}
        p = render.scene_prompt(sc, self.CAST, render.COLOR_STYLE, [])
        self.assertIn("The neighbour (Elderly man in a light blue shirt", p)
        self.assertNotIn("green vest", p)
        self.assertIn("green vest", render.scene_prompt({**sc, "hand": True}, self.CAST, render.COLOR_STYLE, []))


class ToTheFeet(unittest.TestCase):
    """"A man in a blue shirt" was drawn down to the waist."""

    def test_clothes_named_only_above_go_on_to_the_shoes(self):
        for said, drawn in (
            ("A man in a blue shirt sings.", "A man in a blue shirt, long trousers and shoes sings."),
            ("A man in a red shirt and a straw hat sings.", "A man in a red shirt, long trousers, shoes and a straw hat sings."),
            ("A woman in a white blouse reads.", "A woman in a white blouse, a long skirt and shoes reads."),
            ("Two women in green and yellow dresses clap.", "Two women in green and yellow dresses and shoes clap."),
        ):
            self.assertEqual(render.to_the_feet(said), drawn)

    def test_what_is_already_said_stays(self):
        for same in ("A man in a blue shirt and jeans runs.", "A barefoot man in a white shirt digs.", "A woman washes a shirt.",
                     "A shirt hangs on a line.", "A man pushes a stone."):
            self.assertEqual(render.to_the_feet(same), same)

    def test_each_sentence_is_looked_at_alone(self):
        self.assertEqual(render.to_the_feet("A man in a blue shirt and brown pants waves. A boy in a red shirt runs."),
                         "A man in a blue shirt and brown pants waves. A boy in a red shirt, long trousers and shoes runs.")

    def test_the_image_prompt_has_it(self):
        p = render.scene_prompt({"drawing": "A man in a blue shirt sings.", "narration": "n"}, [], render.COLOR_STYLE, [])
        self.assertIn("in a blue shirt, long trousers and shoes sings", p)


class Ages(unittest.TestCase):
    """Two rival men came out as a man and a boy."""

    FOLK = "people: Caribbean people with tan skin"

    def prompt(self, drawing, motifs=(), narration="n", **sc):
        return render.scene_prompt({"drawing": drawing, "narration": narration, **sc}, [], render.COLOR_STYLE, list(motifs))

    def test_every_adult_without_an_age_gets_one(self):
        self.assertEqual(render.with_ages("Two tan-skinned men shout. An old woman and a man of about 60 watch."),
                         "Two tan-skinned 40-year-old men shout. An old woman and a 60-year-old man watch.")
        for same in ("A woman in her fifties waves.", "The other man laughs.", "A 25-year-old woman runs.", "A red bus."):
            self.assertEqual(render.with_ages(same), same)
        p = self.prompt("A person jumps back.")
        self.assertIn("A 40-year-old person jumps back.", p)
        self.assertIn("natural adult body proportions", p)

    def test_a_scene_about_somebody_young_is_left_alone(self):
        for drawing, narration in (("A woman reads to a boy.", "n"), ("A person kicks a ball.", "Cuando era niño, jugaba en la calle.")):
            p = self.prompt(drawing, narration=narration)
            self.assertIn(drawing, p)
            self.assertNotIn("adult", p)

    def test_the_words_a_person_wrote_are_not_changed(self):
        self.assertIn("A man waves.", self.prompt("A man waves.", hand=True))

    def test_how_people_look_is_not_an_object_to_call_by_its_name(self):
        self.assertTrue(render.motif_in(self.FOLK, "a man waves"))
        self.assertIn("How they look: Caribbean people with tan skin.", self.prompt("A man waves.", [self.FOLK]))
        self.assertNotIn("How they look", self.prompt("A red bus.", [self.FOLK]))
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **k):
                asked.append(messages[0]["content"])
                return {"drawing": "a man of about 40 waves"}

        scenes = [{"n": 1, "narration": "n", "drawing": "A man of about 50 in a red shirt sits."}, {"n": 2, "narration": "n", "drawing": "d"}]
        render.rewrite_drawing(Ol(), "m", scenes[1], [], motifs=[self.FOLK, "drum: a small drum"], others=render.nearby(scenes, 2))
        self.assertIn("by exactly this name and do not describe it: drum\n", asked[0])
        self.assertIn("- A man of about 50 in a red shirt sits.", asked[0], "it knows how the other scenes show them")
        render.rewrite_drawing(Ol(), "m", scenes[1], [], people=[{"who": "Ana", "seen_as": "woman of 30, green dress"}], others=["x"])
        self.assertIn("- Ana: woman of 30, green dress", asked[1])

    def test_the_storyboards_people_are_kept_for_later_scenes(self):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **k):
                asked.append(messages[0]["content"])
                return {"people": [{"who": "Ana", "seen_as": "woman of 30, green dress"}],
                        "scenes": [{"index": 1, "idea": "i", "drawing": "d"}]}

        people = []
        render.write_drawings(Ol(), "m", "T", "", ["uno"], people=people)
        render.write_drawings(Ol(), "m", "T", "", ["dos"], people=people)
        self.assertEqual(people, [{"who": "Ana", "seen_as": "woman of 30, green dress"}])
        self.assertIn("- Ana: woman of 30, green dress", asked[1])

    def test_the_checker_fails_an_adult_drawn_as_a_child(self):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **k):
                asked.append(messages[0]["content"])
                return {"white_background": True, "line_art": True, "matches_scene": True, "has_text": False,
                        "ages": "a man, a child", "wrong_age": "wrong_age:" in messages[0]["content"], "problems": ""}

        with tempfile.TemporaryDirectory() as d:
            png = Path(d) / "scene_01.png"
            png.write_bytes(b"x")
            v = render.vision_check(Ol(), "m", png, "n", "Two men argue.")
            self.assertIn("(a man, a child)", v["problems"])
            self.assertIn(render.OLDER, render.prompt_fixes({}, {"vision": v}, []))
            self.assertFalse(render.vision_check(Ol(), "m", png, "n", "A man and a boy wave.")["wrong_age"], "not asked")


class SpelledOut(unittest.TestCase):
    HAT = "sombrero vueltiao: the woven hat, cream colored, with a narrow brim; never a Mexican sombrero"

    def test_the_image_model_never_reads_a_name_that_misleads_it(self):
        sc = {"drawing": "A man in a yellow shirt and sombrero vueltiao, and two men in sombreros vueltiaos.",
              "fixes": [render.motif_fix(self.HAT)]}
        p = render.scene_prompt(sc, [{"name": "the composer", "look": "a sombrero vueltiao"}], "S", [self.HAT])
        self.assertNotIn("sombrero", p.lower(), "not in the text, nor in what failed tries added")
        self.assertIn("a yellow shirt, long trousers, shoes and a woven hat, cream colored", p)
        self.assertIn("Important, exactly like this: the woven hat", p)
        p = render.scene_prompt({"drawing": "The composer sings.", "cast": ["the composer"]},
                                [{"name": "the composer", "look": "a sombrero vueltiao"}], "S", [self.HAT])
        self.assertNotIn("sombrero", p.lower(), "nor in a character's looks")

    def test_a_look_that_uses_its_own_name_gets_its_own_line(self):
        p = render.scene_prompt({"drawing": "Three people clap."}, [], "S", ["people: Caribbean people with tan skin"])
        self.assertIn("Three adult people clap.\nHow they look: Caribbean people with tan skin.", p)

    def test_people_are_asked_for_whole_but_not_where_it_would_be_wrong(self):
        whole = lambda **sc: render.FULL_LENGTH in render.scene_prompt(sc, [], "S")
        self.assertTrue(whole(drawing="A man waves."))
        self.assertFalse(whole(drawing="A river and a boat."))
        self.assertFalse(whole(drawing="A close-up of a woman's face."))
        self.assertFalse(whole(drawing="A man waves.", hand=True), "the person's words are drawn as written")


class Tidy(unittest.TestCase):
    """Placing problems are put right by code, not by drawing again."""

    def draw(self, boxes, paper=255):
        from PIL import Image, ImageDraw
        im = Image.new("RGB", (640, 360), (paper,) * 3)
        d = ImageDraw.Draw(im)
        for b in boxes:
            d.rectangle(b, fill=(200, 40, 40))
        f = Path(self.dir.name) / "x.png"
        im.save(f)
        return f

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)

    def test_a_drawing_too_big_for_the_page_is_made_smaller(self):
        f = self.draw([(60, 30, 560, 330)])
        self.assertFalse(render.pixel_check(f)[0])
        self.assertIn("smaller", render.tidy_drawing(f))
        self.assertTrue(render.pixel_check(f)[0])

    def test_people_cut_off_by_the_bottom_end_above_it(self):
        f = self.draw([(100, 150, 520, 360)])
        self.assertFalse(render.pixel_check(f)[0])
        self.assertIn("loose edge", render.tidy_drawing(f))
        self.assertTrue(render.pixel_check(f)[0])

    def test_an_off_white_page_is_whitened(self):
        f = self.draw([(250, 120, 390, 240)], paper=236)
        self.assertIn("whitened", render.tidy_drawing(f))
        self.assertTrue(render.pixel_check(f)[0])

    def test_scenery_and_filled_or_gray_pages_still_fail(self):
        for boxes, paper in (([(0, 0, 640, 200)], 255), ([(10, 10, 630, 350)], 255), ([], 150), ([(0, 60, 300, 300)], 255)):
            f = self.draw(boxes, paper)
            before = f.read_bytes()
            render.tidy_drawing(f)
            if boxes != [(0, 60, 300, 300)]:
                self.assertFalse(render.pixel_check(f)[0], (boxes, paper))
            else:
                self.assertEqual(f.read_bytes(), before, "cut by a side: not touched")

    def test_a_good_drawing_is_not_touched(self):
        f = self.draw([(250, 120, 390, 240)])
        before = f.read_bytes()
        self.assertEqual(render.tidy_drawing(f), "")
        self.assertEqual(f.read_bytes(), before)

    def test_the_right_subject_beats_a_small_flaw(self):
        right = {"vision": {"matches_scene": True, "subject_wrong": False, "wrong_motif": True, "problems": "hat"}}
        wrong = {"vision": {"matches_scene": False, "subject_wrong": True, "wrong_motif": False, "problems": "a rock"}}
        self.assertGreater(render.try_score(right), render.try_score(wrong))

    def test_only_the_latest_tries_are_kept(self):
        f = self.draw([(250, 120, 390, 240)])
        work, sc = Path(self.dir.name), {"n": 3, "drawing": "a"}
        for seed in range(render.TRIES_KEPT + 3):
            render.keep_try(work, sc, f, {"seed": seed}, "why", False)
        self.assertEqual(len(sc["tries"]), render.TRIES_KEPT)
        self.assertEqual({p.name for p in work.glob("scene_03.try*.png")}, {t["file"] for t in sc["tries"]})


class LearningFromFailedTries(unittest.TestCase):
    HAT = "sombrero vueltiao|hat: the Colombian woven hat, cream colored, with a fairly narrow flat brim; never a Mexican sombrero"
    ACC = "vallenato accordion: a small red diatonic button accordion, never piano keys"

    def test_the_opening_only_says_what_is_in_the_picture(self):
        p = render.scene_prompt({"drawing": render.OPENING_DRAWING, "opening": {}}, [], render.LOOKS["color"], [self.ACC])
        self.assertNotIn("piano", p, "the image model reads \"no piano keys\" as \"piano keys\"")

    def test_a_look_is_split_in_what_it_is_and_what_it_never_is(self):
        self.assertEqual(render.look_parts(self.HAT.partition(":")[2]),
                         ("the Colombian woven hat, cream colored, with a fairly narrow flat brim", ["never a Mexican sombrero"]))
        self.assertEqual(render.look_parts(" a small red diatonic button accordion, never piano keys"),
                         ("a small red diatonic button accordion", ["never piano keys"]))

    def test_the_checker_judges_each_object_on_its_own(self):
        asked = []

        class Ol:
            def chat_json(self, model, messages, schema, **_):
                asked.append(messages[0]["content"])
                return {"white_background": True, "line_art": True, "matches_scene": True, "has_text": False, "problems": "",
                        "motifs": [{"name": "sombrero vueltiao", "in_image": True, "seen": "wide-brimmed Mexican sombreros", "right": False},
                                   {"name": "vallenato accordion", "in_image": False, "seen": "", "right": False}]}

        with tempfile.TemporaryDirectory() as d:
            png = Path(d) / "scene_03.png"
            png.write_bytes(b"x")
            v = render.vision_check(Ol(), "m", png, "n", "two men in sombreros vueltiaos", motifs=[self.HAT, self.ACC])
        self.assertIn("must never be: never a Mexican sombrero", asked[0])
        self.assertTrue(v["wrong_motif"])
        self.assertEqual(v["wrong_motifs"], ["sombrero vueltiao"], "an object not in the image is not wrong")
        self.assertIn("the sombrero vueltiao is drawn as wide-brimmed Mexican sombreros", v["problems"])

    def test_a_failed_try_changes_the_next_prompt(self):
        sc = {"drawing": "Two men play accordions on a bench."}
        sc["fixes"] = render.prompt_fixes(sc, {"pixels": "too little white background (54%)"}, [])
        self.assertEqual(sc["fixes"], [render.SMALLER])
        sc["fixes"] = render.prompt_fixes(sc, {"pixels": "too little white background (55%)"}, [])
        self.assertEqual(sc["fixes"], [render.SMALLER, render.FEWER], "smaller, then fewer things")
        sc["fixes"] = render.prompt_fixes(sc, {"pixels": "ok", "vision": {"wrong_motifs": ["vallenato accordion"], "has_text": True}}, [self.ACC])
        p = render.scene_prompt(sc, [], "STYLE", [self.ACC])
        self.assertIn(render.SMALLER, p)
        self.assertIn(render.NO_TEXT, p)
        self.assertIn("Important: the vallenato accordion must look exactly like this: a small red diatonic button accordion.", p)
        self.assertNotIn("piano", p)
        self.assertNotIn("Important", render.scene_prompt({**sc, "drawing": "A river."}, [], "S", [self.ACC]),
                         "a motif's fix only where the motif is")


class Recording(unittest.TestCase):
    WORDS = [{"word": w, "start": i * 0.5, "end": i * 0.5 + 0.4} for i, w in enumerate(
        "Welcome back to the show. Today we dive into Kiro Crew. It keeps work moving.".split())]

    def test_each_scene_gets_its_own_piece_cut_in_the_pauses(self):
        scenes = ["Welcome back to the show.", "Today we dive into Kiro Crew.", "It keeps work moving."]
        cuts = render.narration_cuts(scenes, self.WORDS, 7.5)
        self.assertEqual(cuts[0][0], 0.0)
        self.assertEqual(cuts[-1][1], 7.5, "the whole recording is used")
        self.assertEqual([c[1] for c in cuts[:-1]], [c[0] for c in cuts[1:]], "no gap, no overlap")
        self.assertAlmostEqual(cuts[0][1], 2.45, places=3, msg="halfway between show (ends 2.4) and Today (starts 2.5)")

    def test_a_word_fixed_by_hand_still_finds_its_place(self):
        scenes = ["Welcome back to the show.", "Today we dive into Kiro Krew!", "It keeps work moving."]
        exact = render.narration_cuts(["Welcome back to the show.", "Today we dive into Kiro Crew.", "It keeps work moving."], self.WORDS, 7.5)
        self.assertEqual(render.narration_cuts(scenes, self.WORDS, 7.5), exact)

    def test_render_cuts_the_recording_instead_of_speaking(self):
        if not shutil.which("ffmpeg", path=f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"):
            self.skipTest("needs ffmpeg")
        import wave
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp)
            with wave.open(str(job / "narration.wav"), "wb") as w:
                w.setnchannels(1); w.setsampwidth(2); w.setframerate(24000); w.writeframes(b"\0\0" * 24000 * 8)
            (job / "narration.json").write_text(json.dumps({"duration": 7.5, "words": self.WORDS}))
            self.assertEqual(render.recording_of(job), job / "narration.wav")
            work = job / "local"; work.mkdir()
            scenes = [{"n": i + 1, "narration": t} for i, t in enumerate(
                ["Welcome back to the show.", "Today we dive into Kiro Crew.", "It keeps work moving."])]
            self.assertEqual(render.cut_narration(job / "narration.wav", json.loads((job / "narration.json").read_text()), scenes, work), 3)
            lens = [render.wav_seconds(work / f"scene_0{i}.wav") for i in (1, 2, 3)]
            self.assertAlmostEqual(sum(lens), 7.5, delta=0.1)
            self.assertEqual(render.cut_narration(job / "narration.wav", {"duration": 7.5, "words": self.WORDS}, scenes, work), 0, "kept")


class VoiceAgents(unittest.TestCase):
    """voice_check: the pieces a scene is said in, and hearing a take turn rough."""

    def setUp(self):
        import numpy as np
        import voice_check
        self.np, self.vc = np, voice_check

    def voice(self, seconds, sr=24000, seed=0):
        """Something like a voice: a few harmonics of a wavering pitch, in syllables."""
        np = self.np
        t = np.arange(int(seconds * sr)) / sr
        f0 = 120 + 15 * np.sin(2 * np.pi * 0.7 * t)
        phase = 2 * np.pi * np.cumsum(f0) / sr
        a = sum(np.sin(k * phase) / k for k in range(1, 8))
        syllables = 0.55 + 0.45 * np.sin(2 * np.pi * 4 * t)
        return (0.2 * a * syllables).astype(np.float32)

    def test_a_scene_is_said_in_sentences(self):
        s = self.vc.sentences("¿Se han preguntado qué hay detrás? Esta canción no nació en una fiesta tranquila. Sí.")
        self.assertEqual(s, ["¿Se han preguntado qué hay detrás?", "Esta canción no nació en una fiesta tranquila. Sí."], "a lone 'Sí.' joins the one before")
        long = "Uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce, quince dieciséis diecisiete dieciocho diecinueve veinte veintiuno veintidós veintitrés veinticuatro veinticinco veintiséis veintisiete."
        parts = self.vc.sentences(long, max_words=26)
        self.assertEqual(len(parts), 2)
        self.assertTrue(parts[0].endswith("catorce,"), "a long sentence is cut at its comma")
        self.assertEqual(" ".join(parts), long)

    def test_scratching_is_heard_from_where_it_starts_and_a_hissy_s_is_not(self):
        np, vc = self.np, self.vc
        sr = 24000
        ref = vc.profile(self.voice(8), sr)
        clean = self.voice(6, seed=1)
        self.assertEqual(vc.inspect(clean, sr, ref)["from"], None)
        self.assertTrue(vc.verdict(1.0, vc.inspect(clean, sr, ref), None)[0])

        rng = np.random.default_rng(0)
        rough = clean.copy()
        rough[3 * sr:] = rough[3 * sr:] * 0.6 + rng.normal(0, 1, 3 * sr).astype(np.float32) * np.abs(rough[3 * sr:]) * 0.4
        r = vc.inspect(rough, sr, ref)
        self.assertIsNotNone(r["from"])
        self.assertAlmostEqual(r["from"], 3.0, delta=0.7)
        good, why = vc.verdict(1.0, r, None)
        self.assertFalse(good, "every word can be right and the take still rough")
        self.assertIn("scratching", why)

        hiss = clean.copy()
        hiss[2 * sr:2 * sr + 7200] += rng.normal(0, 0.08, 7200).astype(np.float32)
        self.assertIsNone(vc.inspect(hiss, sr, ref)["from"], "a short 's' is not scratching")

    def test_whisper_unsure_and_the_best_of_bad_takes(self):
        vc = self.vc
        self.assertEqual(vc.garbled([{"start": 0, "avg_logprob": -0.3}, {"start": 2.5, "avg_logprob": -1.4}]), 2.5)
        self.assertEqual(vc.garbled([{"start": 1, "avg_logprob": -0.2, "compression_ratio": 3.1}]), 1.0, "the same words over and over")
        self.assertIsNone(vc.garbled([{"start": 0, "avg_logprob": -0.4, "compression_ratio": 1.3}]))
        clean, rough = {"rough": 0.0, "from": None}, {"rough": 0.5, "from": 2.0}
        self.assertFalse(vc.verdict(0.8, clean, None)[0])
        self.assertGreater(vc.take_score(0.92, clean, None), vc.take_score(1.0, rough, None), "clean beats rough")
