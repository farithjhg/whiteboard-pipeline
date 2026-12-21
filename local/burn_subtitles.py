#!/usr/bin/env python3
"""Burn subtitles into a copy of a video, for Shorts and social posts.

    python local/burn_subtitles.py output/<id>/local/video.mp4 [video.srt] [-o video.subs.mp4]

On YouTube, upload video.srt as a subtitle track instead (wbp upload does):
viewers can turn it off and YouTube can translate it. Burnt-in subtitles are
for places that play videos muted and have no subtitle track.

Homebrew's ffmpeg has no libass, so its "subtitles" filter is missing. Each
cue is drawn here with Pillow instead: white text on a dark, rounded box,
centred near the bottom. The cue pictures play as one transparent stream
(ffmpeg's concat demuxer, one picture per cue, a blank one in between) laid
over the video with "overlay". The sound is copied untouched.

Runs in the render Python (~/wbp-local): it needs Pillow.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ENV = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}

FONTS = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/Library/Fonts/Arial Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
]

TIME = re.compile(r"(\d+):(\d{2}):(\d{2})[,.](\d{3})")


def seconds(stamp: str) -> float:
    h, m, s, ms = (int(x) for x in TIME.match(stamp.strip()).groups())
    return h * 3600 + m * 60 + s + ms / 1000


def parse_srt(text: str) -> list[tuple[float, float, str]]:
    """[(start, end, text)] in order; text keeps its line breaks."""
    cues = []
    for block in re.split(r"\n\s*\n", text.replace("\r\n", "\n").strip()):
        lines = [l for l in block.split("\n") if l.strip()]
        timing = next((i for i, l in enumerate(lines) if "-->" in l), None)
        if timing is None:
            continue
        a, b = lines[timing].split("-->")
        body = "\n".join(lines[timing + 1:]).strip()
        if body:
            cues.append((seconds(a), seconds(b.split()[0]), body))
    return sorted(cues)


def load_font(size: int):
    from PIL import ImageFont

    for f in FONTS:
        if Path(f).exists():
            try:
                return ImageFont.truetype(f, size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)


def wrap(draw, text: str, font, width: int) -> list[str]:
    """The cue's own lines, each split again where it is wider than width."""
    out = []
    for line in text.split("\n"):
        words, cur = line.split(), ""
        for w in words:
            test = f"{cur} {w}".strip()
            if cur and draw.textlength(test, font=font) > width:
                out.append(cur)
                cur = w
            else:
                cur = test
        if cur:
            out.append(cur)
    return out


def cue_picture(text: str, size: tuple[int, int], font_px: int | None = None, band: float = 0.0):
    """A transparent frame the size of the video with the cue near the bottom.

    band: the bottom part of the frame (0.16 = 16%) that render.py keeps white
    for the subtitles. The cue is then written there in dark ink, like the
    rest of the whiteboard, with no box over the drawing."""
    from PIL import Image, ImageDraw

    w, h = size
    if band:
        return band_picture(text, size, font_px, band)
    font_px = font_px or max(16, round(h * 0.055))
    font = load_font(font_px)
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    lines = wrap(d, text, font, int(w * 0.84))
    gap = round(font_px * 0.25)
    boxes = [d.textbbox((0, 0), l, font=font) for l in lines]
    line_h = max(b[3] - b[1] for b in boxes)
    text_w = max(b[2] - b[0] for b in boxes)
    text_h = line_h * len(lines) + gap * (len(lines) - 1)
    pad_x, pad_y = round(font_px * 0.6), round(font_px * 0.35)
    bottom = h - round(h * 0.06)
    top = bottom - text_h - 2 * pad_y
    left = (w - text_w) // 2 - pad_x
    d.rounded_rectangle((left, top, left + text_w + 2 * pad_x, bottom), radius=round(font_px * 0.3), fill=(0, 0, 0, 170))
    y = top + pad_y
    for line, b in zip(lines, boxes):
        x = (w - (b[2] - b[0])) // 2 - b[0]
        d.text((x, y - b[1]), line, font=font, fill=(255, 255, 255, 255))
        y += line_h + gap
    return im


def band_picture(text: str, size: tuple[int, int], font_px: int | None, band: float):
    from PIL import Image, ImageDraw

    w, h = size
    top, room = round(h * (1 - band)), round(h * band)
    font_px = font_px or max(14, round(room * 0.34))
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    while True:  # two lines at most: a smaller font before a third line
        font = load_font(font_px)
        lines = wrap(d, text, font, int(w * 0.9))
        if len(lines) <= 2 or font_px <= 12:
            break
        font_px -= 2
    gap = round(font_px * 0.2)
    boxes = [d.textbbox((0, 0), l, font=font) for l in lines]
    line_h = max(b[3] - b[1] for b in boxes)
    text_h = line_h * len(lines) + gap * (len(lines) - 1)
    y = top + (room - text_h) // 2
    for line, b in zip(lines, boxes):
        x = (w - (b[2] - b[0])) // 2 - b[0]
        d.text((x, y - b[1]), line, font=font, fill=(22, 27, 34, 255))
        y += line_h + gap
    return im


def make_room(png: Path, out: Path, band: float) -> None:
    """The drawing made smaller, at the top of a white frame of the same size,
    leaving the bottom band empty for the subtitles."""
    from PIL import Image

    with Image.open(png) as im:
        rgba = im.convert("RGBA")
    w, h = rgba.size
    frame = Image.new("RGB", (w, h), "white")
    keep = 1 - band
    small = rgba.resize((max(1, round(w * keep)), max(1, round(h * keep))), Image.LANCZOS)
    frame.paste(small, ((w - small.width) // 2, 0), small)
    frame.save(out)


def video_size(video: Path) -> tuple[int, int]:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                        "-of", "csv=p=0:s=x", str(video)], capture_output=True, text=True, env=ENV, check=True)
    w, h = r.stdout.strip().split("x")[:2]
    return int(w), int(h)


def playlist(cues: list[tuple[float, float, str]], pictures: list[Path], blank: Path) -> str:
    """ffconcat lines: a blank picture between cues, each cue's picture for its time."""
    lines, t = ["ffconcat version 1.0"], 0.0
    for (a, b, _), pic in zip(cues, pictures):
        a = max(a, t)
        if a - t > 0.001:
            lines += [f"file '{blank}'", f"duration {a - t:.3f}"]
        if b - a > 0.001:
            lines += [f"file '{pic}'", f"duration {b - a:.3f}"]
            t = b
    lines += [f"file '{blank}'", "duration 1.000", f"file '{blank}'"]  # the last entry's duration needs one after it
    return "\n".join(lines) + "\n"


def burn(video: Path, srt: Path, out: Path, font_px: int | None = None, crf: int = 18, band: float = 0.0) -> int:
    """Writes out; returns the number of cues."""
    cues = parse_srt(srt.read_text(encoding="utf-8"))
    if not cues:
        raise SystemExit(f"{srt} has no subtitles")
    size = video_size(video)
    from PIL import Image

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        blank = tmp / "blank.png"
        Image.new("RGBA", size, (0, 0, 0, 0)).save(blank)
        pictures = []
        for i, (_, _, text) in enumerate(cues):
            p = tmp / f"cue{i:04d}.png"
            cue_picture(text, size, font_px, band).save(p)
            pictures.append(p)
        (tmp / "cues.ffconcat").write_text(playlist(cues, pictures, blank))
        out.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(video),
             "-f", "concat", "-safe", "0", "-i", str(tmp / "cues.ffconcat"),
             "-filter_complex", "[1:v]format=rgba[s];[0:v][s]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[v]",
             "-map", "[v]", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
             "-c:a", "copy", "-movflags", "+faststart", str(out)],
            capture_output=True, text=True, env=ENV,
        )
        if r.returncode != 0:
            raise SystemExit(f"ffmpeg could not burn the subtitles: {r.stderr.strip()[-600:]}")
    return len(cues)


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("video", type=Path)
    ap.add_argument("srt", type=Path, nargs="?", help="default: the video's name with .srt")
    ap.add_argument("-o", "--out", type=Path, help="default: <video>.subs.mp4")
    ap.add_argument("--band", type=float, default=0.0, help="the video keeps this bottom part white for subtitles (render.py --subtitles-band): write them there in dark ink")
    ap.add_argument("--font-size", type=int, default=None, help="text height in pixels; default about 5.5%% of the video's height")
    a = ap.parse_args(argv)
    if not a.video.exists():
        raise SystemExit(f"No {a.video}")
    srt = a.srt or a.video.with_suffix(".srt")
    if not srt.exists():
        raise SystemExit(f"No {srt}. Render the video again to write it, or pass the .srt to use.")
    out = a.out or a.video.with_name(a.video.stem + ".subs.mp4")
    n = burn(a.video, srt, out, a.font_size, band=a.band)
    print(f"{n} subtitles burnt in -> {out}")


if __name__ == "__main__":
    main(sys.argv[1:])
