"""Tests for local/burn_subtitles.py.

    python -m unittest discover -s local     (from the repository root)

The end-to-end test needs ffmpeg and is skipped without it.
"""
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import burn_subtitles as B  # noqa: E402

SRT = """1
00:00:01,000 --> 00:00:02,000
Ajá, compadre.

2
00:00:02,500 --> 00:00:03,200
Esa canción tiene otro dueño,
y una historia que duele.
"""

FFMPEG = shutil.which("ffmpeg") or (Path("/opt/homebrew/bin/ffmpeg").exists() and "/opt/homebrew/bin/ffmpeg")


class Parse(unittest.TestCase):
    def test_cues_keep_their_times_and_lines(self):
        cues = B.parse_srt(SRT.replace("\n", "\r\n"))
        self.assertEqual(cues[0], (1.0, 2.0, "Ajá, compadre."))
        self.assertEqual(cues[1][:2], (2.5, 3.2))
        self.assertEqual(cues[1][2].split("\n"), ["Esa canción tiene otro dueño,", "y una historia que duele."])

    def test_a_block_without_timing_or_text_is_skipped(self):
        self.assertEqual(B.parse_srt("1\nnot a time\nhola\n\n2\n00:00:00,000 --> 00:00:01,000\n\n"), [])

    def test_playlist_fills_the_gaps_with_a_blank(self):
        cues = B.parse_srt(SRT)
        text = B.playlist(cues, [Path("a.png"), Path("b.png")], Path("blank.png"))
        self.assertEqual(text.splitlines()[1:9], [
            "file 'blank.png'", "duration 1.000",
            "file 'a.png'", "duration 1.000",
            "file 'blank.png'", "duration 0.500",
            "file 'b.png'", "duration 0.700",
        ])
        self.assertEqual(text.splitlines()[-1], "file 'blank.png'", "the last duration needs an entry after it")


class Picture(unittest.TestCase):
    def test_text_sits_in_a_dark_box_near_the_bottom(self):
        import numpy as np

        im = np.asarray(B.cue_picture("Esa canción tiene otro dueño,\ny una historia que duele.", (1280, 720)))
        alpha = im[:, :, 3]
        rows = np.where(alpha.max(axis=1) > 0)[0]
        self.assertGreater(rows.min(), 720 * 0.6, "in the bottom part of the frame")
        self.assertLess(rows.max(), 720 - 720 * 0.05, "with a margin under it")
        white = (im[:, :, 0] > 240) & (alpha > 240)
        self.assertGreater(white.sum(), 500, "white letters")
        cols = np.where(alpha.max(axis=0) > 0)[0]
        self.assertLess(abs((cols.min() + cols.max()) / 2 - 640), 4, "centred")
        self.assertEqual(alpha[:360].max(), 0, "the top half is untouched")

    def test_a_long_line_is_wrapped_inside_the_frame(self):
        import numpy as np

        im = np.asarray(B.cue_picture("palabra " * 40, (640, 360)))
        cols = np.where(im[:, :, 3].max(axis=0) > 0)[0]
        self.assertGreater(cols.min(), 0)
        self.assertLess(cols.max(), 639)


class Band(unittest.TestCase):
    def test_the_drawing_makes_room_and_the_words_go_there_in_dark_ink(self):
        import numpy as np
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            png, out = Path(tmp, "a.png"), Path(tmp, "b.png")
            Image.new("RGB", (1280, 720), (200, 30, 30)).save(png)  # a drawing that fills the frame
            B.make_room(png, out, 0.16)
            g = np.asarray(Image.open(out).convert("RGB"))
            self.assertEqual(g.shape[:2], (720, 1280), "same size")
            self.assertTrue((g[round(720 * 0.85):] == 255).all(), "the bottom band is white")
            self.assertEqual(tuple(g[300, 640]), (200, 30, 30), "the drawing is still there")
        im = np.asarray(B.cue_picture("Wilfran tomó la anécdota de su amigo, la volvió canción, y se la dio a Omar "
                                      "para que la grabara en Valledupar aquel año.", (1280, 720), band=0.16))
        rows = np.where(im[:, :, 3].max(axis=1) > 0)[0]
        self.assertGreaterEqual(rows.min(), round(720 * 0.84), "only in the band, never over the drawing")
        ink = im[im[:, :, 3] > 240]
        self.assertLess(ink[:, :3].max(), 60, "dark letters, no box")


@unittest.skipUnless(FFMPEG, "needs ffmpeg")
class EndToEnd(unittest.TestCase):
    def test_burns_only_while_a_cue_is_on_and_keeps_the_sound(self):
        import numpy as np

        ff = str(FFMPEG)
        env = B.ENV
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            video = d / "video.mp4"
            subprocess.run([ff, "-v", "error", "-y", "-f", "lavfi", "-i", "color=white:s=640x360:d=4:r=24",
                            "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-shortest",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(video)], check=True, env=env)
            (d / "video.srt").write_text(SRT, encoding="utf-8")
            B.main([str(video)])
            out = d / "video.subs.mp4"
            self.assertTrue(out.exists())

            def frame(t):
                raw = subprocess.run([ff, "-v", "error", "-ss", str(t), "-i", str(out), "-frames:v", "1",
                                      "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True, env=env).stdout
                return np.frombuffer(raw, np.uint8).reshape(360, 640)

            self.assertEqual((frame(0.4)[250:] < 100).sum(), 0, "no box before the first cue")
            self.assertGreater((frame(1.5)[250:] < 100).sum(), 1000, "the box is there during the cue")
            self.assertEqual((frame(1.5)[:150] < 200).sum(), 0, "the drawing above is untouched")
            self.assertEqual((frame(2.25)[250:] < 100).sum(), 0, "gone between cues")
            streams = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", str(out)],
                                     capture_output=True, text=True, env=env).stdout.split()
            self.assertEqual(sorted(streams), ["audio", "video"])

    def test_missing_srt_is_explained(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "v.mp4").write_bytes(b"x")
            with self.assertRaises(SystemExit) as e:
                B.main([str(Path(d) / "v.mp4")])
            self.assertIn("v.srt", str(e.exception))


if __name__ == "__main__":
    unittest.main()
