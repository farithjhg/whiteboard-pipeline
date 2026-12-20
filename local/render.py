#!/usr/bin/env python3
"""Render an approved wbp script into a whiteboard video, entirely on this Mac.

    python local/render.py output/<id>

Steps, each saved under output/<id>/local/ so a re-run skips finished work:
  1. Split the "## Script" narration of script.md into scenes of a few sentences.
     The narration is used word for word; the model never rewrites it. An
     optional "## Opening" quote of the song comes first, credited on the board.
  2. Ollama writes one drawing description per scene.
  3. Ollama's Phonon voice reads each scene (scene_NN.wav), or with --tts clone,
     a cloned voice (VoxCPM2 or Qwen3-TTS) reads it in the voice of a short
     recording (local/tts_clone.py).
  4. Z-Image Turbo (mflux, MLX) draws each scene (scene_NN.png).
  5. Each drawing is checked: a pixel test for a white background, then the
     Ollama vision model for "line art, main subject recognizable, no stray text". Failures are
     redrawn with a new seed, up to --tries times.
  6. whiteboard-animator draws each picture in time with its narration and
     joins the scenes into video.mp4.

Delete a scene_NN.png (or edit its prompt in scenes.json and delete the png)
and run again to redo just that scene. Then: wbp attach <id> <video.mp4>.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

STYLE = (
    "Hand-drawn whiteboard sketch. Black marker line art on a pure white background, "
    "thick clean outlines, a few flat accent colors at most, generous empty white space. "
    "No shading, no gradients, no shadows, no paper texture, no frame or border, "
    "no photo realism. No text, letters, numbers or labels."
)

# --look color: an expressive editorial-marker look, ink outlines filled with
# flat marker colour (the animator traces the lines, then brushes the colour in).
COLOR_STYLE = (
    "Expressive editorial marker illustration on a pure white background. Confident black ink outlines with "
    "varied line weight, shapes filled with flat marker colors from a warm Caribbean palette: sunflower yellow, "
    "coral red, turquoise, leaf green, warm tan and brown skin tones. Flat color fills with slight marker streaks, "
    "a little cross-hatching for shadow, small accent strokes for motion and emphasis. Expressive characters with "
    "big readable faces. One centered composition with generous empty white space around it: every person and object fits whole inside the picture with a clear white margin on all four sides, nothing cut off by the edges. No background "
    "scenery, no paper texture, no frame or border, no gradients, no photo realism. No text, letters or numbers."
)
LOOKS = {"sketch": STYLE, "color": COLOR_STYLE}

DRAWINGS_SCHEMA = {
    "type": "object",
    "required": ["scenes"],
    "properties": {
        "scenes": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["index", "drawing"],
                "properties": {"index": {"type": "integer"}, "drawing": {"type": "string"},
                               "cast": {"type": "array", "items": {"type": "string"}}},
            },
        }
    },
}

CHECK_SCHEMA = {
    "type": "object",
    "required": ["white_background", "line_art", "matches_scene", "has_text", "problems"],
    "properties": {
        "white_background": {"type": "boolean"},
        "line_art": {"type": "boolean"},
        "matches_scene": {"type": "boolean"},
        "has_text": {"type": "boolean"},
        "wrong_motif": {"type": "boolean"},
        "problems": {"type": "string"},
    },
}

SAMPLE_RATE = 24_000  # Phonon: 16-bit mono PCM at 24 kHz
CLONE_HELPER = Path(__file__).with_name("tts_clone.py")


# ---------- script.md ----------

def read_script_md(text: str) -> dict:
    """Pull the title, narration and visual notes out of a wbp script.md."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    title = next((l[2:].strip() for l in text.splitlines() if l.startswith("# ")), "")
    sections: dict[str, list[str]] = {}
    current = None
    for line in text.splitlines():
        m = re.match(r"^## (.+?)\s*$", line)
        if m:
            current = m.group(1)
            sections[current] = []
        elif current:
            sections[current].append(line)
    if "Script" not in sections:
        raise SystemExit('script.md has no "## Script" section')
    get = lambda k: "\n".join(sections.get(k, [])).strip()
    return {"title": title, "script": get("Script"), "visual": get("Visual instructions"), "opening": parse_opening(get("Opening"))}


# ---------- "## Opening": the song's first lines, recited ----------

OPENING_MAX_LINES, OPENING_MAX_WORDS = 2, 30  # a quote, not a performance (src/review.js)
OPENING_DRAWING = (
    "A vallenato accordion, a diatonic button accordion (round buttons on both ends, folded bellows, no piano keys), resting beside "
    "an open songbook, with a few musical notes floating up. Keep everything in the upper two thirds of the "
    "picture; the bottom third is completely empty white."
)
HAND_FONTS = [
    "/System/Library/Fonts/Supplemental/Bradley Hand Bold.ttf",
    "/System/Library/Fonts/MarkerFelt.ttc",
    "/System/Library/Fonts/Noteworthy.ttc",
]


def parse_opening(text: str) -> dict | None:
    """{"song", "composer", "verse": [lines]} from the Opening section; None without verse lines."""
    field = lambda k: (re.search(rf"^[ \t]*{k}:[ \t]*(.*)$", text, re.M | re.I) or [None, ""])[1].strip()
    verse = [m.group(1).strip() for m in re.finditer(r"^\s*>\s?(.*)$", text, re.M) if m.group(1).strip()]
    if not verse:
        return None
    o = {"song": field("Song"), "composer": field("Composer"), "verse": verse}
    if len(verse) > OPENING_MAX_LINES or len(" ".join(verse).split()) > OPENING_MAX_WORDS:
        raise SystemExit(f"## Opening quotes too much of the song: keep it to {OPENING_MAX_LINES} lines and {OPENING_MAX_WORDS} words")
    if not o["song"] or not o["composer"]:
        raise SystemExit('## Opening needs "Song:" and "Composer:" so the quote is credited')
    return o


def wav_seconds(path: Path) -> float:
    with wave.open(str(path)) as w:
        return w.getnframes() / w.getframerate()


def mix_music(video: Path, music: Path | None, out: Path, volume: float = 0.25, clips: list | None = None) -> None:
    """Lay music under the video's voice and write `out`.

    `music` loops under the whole video, faded in and out. `clips` are
    (file, start_seconds, length_seconds, volume): each plays from its scene's
    start and is cut, with a short fade, when the scene ends. Everything is
    pushed down (sidechain compression) while the voice speaks.
    """
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(video)],
                           capture_output=True, text=True, env=env)
    length = float(probe.stdout.strip() or 0)
    inputs, beds, parts = ["-i", str(video)], [], []
    if music:
        inputs += ["-stream_loop", "-1", "-i", str(music)]
        parts.append(f"[1:a]volume={volume},afade=t=in:d=2,afade=t=out:st={max(0.0, length - 3):.2f}:d=3[m]")
        beds.append("[m]")
    for i, (f, at, dur, vol) in enumerate(clips or []):
        k = len(inputs) // 2
        inputs += ["-i", str(f)]
        ms = int(at * 1000)
        parts.append(f"[{k}:a]atrim=0:{dur:.2f},afade=t=out:st={max(0.0, dur - 0.6):.2f}:d=0.6,volume={vol},"
                     f"aformat=channel_layouts=stereo,adelay={ms}|{ms}[c{i}]")
        beds.append(f"[c{i}]")
    if not beds:
        shutil.copyfile(video, out)
        return
    bed = beds[0] if len(beds) == 1 else "[bed]"
    if len(beds) > 1:
        parts.append(f"{''.join(beds)}amix=inputs={len(beds)}:duration=longest:dropout_transition=0:normalize=0[bed]")
    parts += [
        "[0:a]asplit=2[v][key]",
        f"{bed}[key]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=350[duck]",
        "[v][duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]",
    ]
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *inputs,
                        "-filter_complex", ";".join(parts), "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                        "-t", f"{length:.2f}", str(out)], capture_output=True, text=True, env=env)
    if r.returncode != 0:
        raise SystemExit(f"Mixing the music failed: {r.stderr.strip()[-400:]}")


def scene_clips(work: Path, scenes: list[dict], durations: list[float]) -> list:
    """(file, start, length, volume) for every scene with a music clip."""
    out, at = [], 0.0
    for sc, d in zip(scenes, durations):
        c = sc.get("clip")
        if c and (work / c["file"]).exists():
            out.append((work / c["file"], at, d, float(c.get("volume", 0.5))))
        at += d
    return out


def paced_render_video(scenes: list[tuple[Path, Path]], out: Path, quality: str = "medium",
                       draw_fraction: float = 0.55, draw_max: float = 4.0) -> list[float]:
    """Animate (png, wav) scenes and join them. Each drawing is traced over
    draw_fraction of its scene, at most draw_max seconds, then stays on screen
    while the narration goes on (whiteboard-animator's own default traces
    over 70% of the scene, which feels slow on 10-second scenes)."""
    import numpy as np
    from PIL import Image
    from whiteboard_animator.animator import WhiteboardAnimator
    from whiteboard_animator.render import QUALITY, concatenate, probe_duration

    settings = QUALITY.get(quality, QUALITY["medium"])
    animator = WhiteboardAnimator(fade_duration=0.12)
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    durations = []
    with tempfile.TemporaryDirectory() as tmp:
        segments = []
        for i, (png, wav) in enumerate(scenes):
            dur = probe_duration(wav)
            draw = max(0.8, min(dur * draw_fraction, draw_max, dur * 0.9))
            with Image.open(png) as im:
                rgba = im.convert("RGBA")
                bg = Image.new("RGBA", im.size, "white")
                arr = np.array(Image.alpha_composite(bg, rgba).convert("RGB"))
            silent = os.path.join(tmp, f"v{i:03d}.mp4")
            animator.render_to_file(arr, draw, dur, silent, **settings)
            seg = os.path.join(tmp, f"s{i:03d}.mp4")
            subprocess.run(["ffmpeg", "-y", "-i", silent, "-i", str(wav), "-c:v", "copy", "-c:a", "aac", seg],
                           check=True, capture_output=True, env=env)
            segments.append(seg)
            durations.append(dur)
        concatenate(segments, out)
    return durations


def pauses(wav: Path, noise_db: int = -35, min_len: float = 0.12) -> list[float]:
    """Middles of the quiet gaps in a recording (where sentences end)."""
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(wav), "-af", f"silencedetect=noise={noise_db}dB:d={min_len}",
                        "-f", "null", "-"], capture_output=True, text=True, env=env)
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", r.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
    return [(a + b) / 2 for a, b in zip(starts, ends)]


def split_old_voices(work: Path, old: dict, scenes: list[dict]) -> dict[int, Path]:
    """New, shorter scenes cut out of an old scene's recording instead of
    being narrated again: the cut goes at the pause nearest to where the
    sentence boundary falls (by word count). Returns {new scene n: wav}."""
    out = {}
    for o in old.values():
        wav = work / f"scene_{o['n']:02d}.wav"
        if not wav.exists():
            continue
        parts = []
        for sc in scenes:
            if sc.get("was") or sc.get("opening") or sc["narration"] == o["narration"]:
                continue
            at = o["narration"].find(sc["narration"])
            if at >= 0:
                parts.append((at, sc))
        if not parts:
            continue
        total = len(o["narration"].split())
        dur = wav_seconds(wav)
        quiet = pauses(wav)

        def when(word: int) -> float:
            if word <= 0:
                return 0.0
            if word >= total:
                return dur
            guess = dur * word / total
            near = [p for p in quiet if abs(p - guess) <= 1.5]
            return min(near, key=lambda p: abs(p - guess)) if near else guess

        for at, sc in parts:
            w0 = len(o["narration"][:at].split())
            w1 = w0 + len(sc["narration"].split())
            t0, t1 = when(w0), when(w1)
            if t1 - t0 < 0.5:
                continue
            dest = work / f"_split_{sc['n']:02d}.wav"
            env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav), "-ss", f"{t0:.3f}",
                            "-to", f"{t1:.3f}", "-af", "afade=t=in:d=0.02", "-c:a", "pcm_s16le", str(dest)],
                           check=True, env=env)
            out[sc["n"]] = dest
    return out


def reuse_scene_files(work: Path, scenes: list[dict]) -> None:
    """Renumber kept scenes' files ("was" -> "n") and delete everything else.

    Each scene's "was" is its old number, or None for a new scene.
    """
    staged = {}
    for f in work.glob("scene_*.*"):
        m = re.match(r"scene_(\d+)\.(png|wav)$", f.name)
        tmp = f.with_name(f"_old_{f.name}")
        f.rename(tmp)
        if m:
            staged[(int(m.group(1)), m.group(2))] = tmp
    for sc in scenes:
        was = sc.pop("was", None)
        for ext in ("png", "wav"):
            src = staged.pop((was, ext), None) if was else None
            if src:
                src.rename(work / f"scene_{sc['n']:02d}.{ext}")
    for tmp in work.glob("_old_scene_*"):
        tmp.unlink()


def opening_narration(o: dict, lang: str) -> str:
    """The lines as one recited passage, then the credit."""
    lines = [l if l[-1] in ".,;:?!…" else l + ("," if i < len(o["verse"]) - 1 else ".") for i, l in enumerate(o["verse"])]
    credit = f"{o['song']}, by {o['composer']}." if lang == "en" else f"{o['song']}, de {o['composer']}."
    return " ".join(lines) + " " + credit


def caption(png: Path, song: str, composer: str) -> None:
    """Write the song and composer by hand in the bottom third of the drawing.

    Done after the vision check, which rejects text in generated drawings.
    whiteboard-animator then draws these letters like the rest.
    """
    from PIL import Image, ImageDraw, ImageFont

    img = Image.open(png).convert("RGB")
    w, h = img.size
    d = ImageDraw.Draw(img)
    font_path = next((f for f in HAND_FONTS if Path(f).exists()), None)

    def fit(text: str, size: int):
        while True:
            f = ImageFont.truetype(font_path, size) if font_path else ImageFont.load_default(size)
            if d.textlength(text, font=f) <= w * 0.88 or size <= 12:
                return f
            size -= 2

    top = int(h * 0.70)
    d.rectangle([0, top, w, h], fill="white")  # the drawing was asked to leave this empty
    title = fit(f"“{song}”", int(h * 0.085))
    by = fit(composer, int(h * 0.05))
    d.text((w / 2, top + h * 0.035), f"“{song}”", font=title, fill=(22, 27, 34), anchor="mt")
    d.text((w / 2, top + h * 0.035 + title.size * 1.25), composer, font=by, fill=(31, 75, 184), anchor="mt")
    img.save(png)


def split_scenes(narration: str, target_words: int = 30, max_chars: int = 1500) -> list[str]:
    """Group whole sentences into scenes of about target_words words.

    Joining the scenes with spaces gives back the narration (whitespace aside),
    so what is spoken is exactly what was approved.
    """
    flat = re.sub(r"\s+", " ", narration).strip()
    if not flat:
        raise SystemExit("The ## Script section is empty")
    sentences = re.findall(r"[^.!?]+(?:[.!?]+[\"'\u201d\u2019)]*|$)", flat)
    sentences = [s.strip() for s in sentences if s.strip()]
    scenes: list[str] = []
    cur: list[str] = []
    for s in sentences:
        words = sum(len(x.split()) for x in cur)
        if cur and (words + len(s.split()) > target_words * 1.4 or len(" ".join(cur + [s])) > max_chars):
            scenes.append(" ".join(cur))
            cur = []
        cur.append(s)
        if sum(len(x.split()) for x in cur) >= target_words:
            scenes.append(" ".join(cur))
            cur = []
    if cur:
        # A short tail joins the previous scene rather than flashing by.
        if scenes and sum(len(x.split()) for x in cur) < target_words / 3:
            scenes[-1] = scenes[-1] + " " + " ".join(cur)
        else:
            scenes.append(" ".join(cur))
    return scenes


# ---------- audio ----------

def write_wav(path: Path, pcm: bytes, pad_seconds: float = 0.35) -> float:
    """Write 16-bit mono PCM as a proper WAV (with real lengths), plus a short pause."""
    pcm = pcm + b"\x00\x00" * int(SAMPLE_RATE * pad_seconds)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm)
    return len(pcm) / 2 / SAMPLE_RATE


# ---------- drawings ----------

def pixel_check(png: Path) -> tuple[bool, str]:
    """whiteboard-animator treats pixels lighter than 240 as background."""
    import numpy as np
    from PIL import Image

    g = np.asarray(Image.open(png).convert("L"), dtype=np.uint8)
    white = float((g >= 240).mean())
    ink = float((g < 128).mean())
    h, w = g.shape
    b = max(4, min(h, w) // 40)
    border = np.concatenate([g[:b].ravel(), g[-b:].ravel(), g[:, :b].ravel(), g[:, -b:].ravel()])
    border_white = float((border >= 240).mean())
    if border_white < 0.9:
        return False, f"edges are not white ({border_white:.0%} white)"
    if white < 0.55:
        return False, f"too little white background ({white:.0%})"
    if ink < 0.004:
        return False, "almost blank"
    return True, f"{white:.0%} white, {ink:.1%} ink"


# ---------- Ollama ----------

class Ollama:
    def __init__(self, url: str):
        self.url = url.rstrip("/")

    def _post(self, path: str, body: dict, timeout: float = 600) -> bytes:
        req = urllib.request.Request(
            self.url + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            hint = f" (try: ollama pull {body.get('model')})" if e.code == 404 else ""
            raise SystemExit(f"Ollama {path} answered {e.code}: {detail}{hint}")
        except urllib.error.URLError as e:
            raise SystemExit(f"Could not reach Ollama at {self.url} ({e.reason}). Open the Ollama app first.")

    def chat_json(self, model: str, messages: list[dict], schema: dict, num_ctx: int = 16384) -> dict:
        out = json.loads(
            self._post(
                "/api/chat",
                {"model": model, "stream": False, "format": schema, "messages": messages,
                 "options": {"num_ctx": num_ctx, "temperature": 0.4}},
            )
        )
        return json.loads(out["message"]["content"])

    def speak(self, model: str, voice: str | None, text: str) -> bytes:
        body = {"model": model, "input": text, "response_format": "pcm"}
        if voice:
            body["voice"] = voice
        return self._post("/v1/audio/speech", body)

    def loaded(self) -> set[str]:
        try:
            with urllib.request.urlopen(self.url + "/api/ps", timeout=30) as r:
                return {m.get("name") for m in json.loads(r.read()).get("models", [])}
        except (urllib.error.URLError, ValueError):
            return set()

    def unload(self, model: str) -> None:
        """Free a loaded model's memory before the image model loads."""
        names = self.loaded()
        if model not in names and f"{model}:latest" not in names:
            return
        try:
            self._post("/api/generate", {"model": model, "keep_alive": 0}, timeout=60)
        except SystemExit:
            pass


CAST_SCHEMA = {
    "type": "object",
    "required": ["characters"],
    "properties": {
        "characters": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["name", "look"],
                "properties": {"name": {"type": "string"}, "look": {"type": "string"}},
            },
        }
    },
}


def write_cast(ol: Ollama, model: str, title: str, scenes: list[str], look: str = "sketch",
               setting: str | None = None) -> list[dict]:
    """The people who come back in several scenes, each described once, the
    same way every time, so the image model draws the same person."""
    numbered = "\n".join(f"{i + 1}. {s}" for i, s in enumerate(scenes))
    color = ("Name the colors of skin, hair and each piece of clothing. " if look == "color"
             else "Do not mention colors. ")
    prompt = (
        f'CAST LIST for a hand-drawn explainer video titled "{title}"'
        f"{f', set in {setting}' if setting else ''}.\n\nNarration, split into {len(scenes)} scenes:\n{numbered}\n\n"
        "List the people who appear in more than one scene (at most 5), men and women, named or not (the "
        "young woman he leaves behind counts). Give each a short English name "
        "for reference (\"the composer\", \"the young singer\") and describe how to draw them in one or two "
        "sentences, the same way every time: age, build, skin, hair, one or two specific marks (a thin "
        "moustache, a gap in the teeth, glasses), and one ordinary, slightly worn outfit (a faded shirt "
        f"with a missing button, a frayed hat). {color}Describe them like ordinary people you would sit "
        "next to on a bus, never as beautiful, handsome or model-like. Real people from the story are drawn "
        "as simple cartoon characters, not as likenesses. Return an empty list if nobody recurs."
    )
    out = ol.chat_json(model, [{"role": "user", "content": prompt}], CAST_SCHEMA)
    cast = [{"name": c["name"].strip(), "look": c["look"].strip()} for c in out.get("characters", [])
            if c.get("name", "").strip() and c.get("look", "").strip()]
    return cast[:5]


def write_drawings(ol: Ollama, model: str, title: str, visual: str, scenes: list[str],
                   look: str = "sketch", motifs: list[str] | None = None,
                   cast: list[dict] | None = None, setting: str | None = None) -> list[dict]:
    """One drawing per scene: {"drawing": str, "cast": [names of cast members in it]}."""
    numbered = "\n".join(f"{i + 1}. {s}" for i, s in enumerate(scenes))
    if look == "color":
        how = ("Name the main color of each important object or piece of clothing (for example a red dress, "
               "a yellow shirt), so the scene reads at a glance. People are expressive cartoon characters with "
               "clear emotions. ")
    else:
        how = "Do not describe colors. "
    if motifs:
        how += ("Whenever one of these appears, draw it exactly as described here:\n"
                + "\n".join(f"- {m}" for m in motifs) + "\n")
    if cast:
        how += ("These characters recur. Refer to them by these names only and never describe their clothes, "
                "colors or looks (that is added for you; a different shirt color would make them look like "
                "someone else). List in \"cast\" the names of the ones in each scene. A real person named in the "
                "narration who is not on this list is a different, separate figure, never one of these:\n"
                + "\n".join(f"- {c['name']}" for c in cast) + "\n")
    place = setting or "the place and culture of the story"
    prompt = (
        f'Video title: "{title}"\n\nVisual guidance from the script writer: {visual or "none"}\n\n'
        f"Narration, split into {len(scenes)} scenes:\n{numbered}\n\n"
        "For every scene, describe ONE simple whiteboard drawing that shows what the narration says "
        "while it is spoken. Describe concrete objects, people (as simple figures), arrows and their "
        "arrangement, in one to three sentences. Show a moment that is happening, caught in the middle of an "
        "action (he scratches out a line and stares at the page), never people posing or presenting to the "
        "viewer. Where it fits, add one or two small, specific, lived-in details of "
        f"{place} (a worn object, something left on a table), never a full background, and never the same "
        "detail in scene after scene. Do not draw maps, flags or diagrams: show places and journeys through "
        "people and objects (a suitcase, a bus, a small airplane). Keep recurring "
        f"characters and motifs the same across scenes. Write every description in English, whatever the "
        f"narration's language. {how}"
        "No words, labels or numbers in the drawing. Do not describe the drawing style, the background "
        f"or the medium. Return exactly {len(scenes)} items with index 1 to {len(scenes)}."
    )
    names = {c["name"].lower(): c["name"] for c in cast or []}
    for _ in range(2):
        out = ol.chat_json(model, [{"role": "user", "content": prompt}], DRAWINGS_SCHEMA)
        items = {}
        for x in out.get("scenes", []):
            d = x.get("drawing", "").strip()
            if not d:
                continue
            listed = [names[n.strip().lower()] for n in x.get("cast") or [] if n.strip().lower() in names]
            # Also catch a name used in the text but left off the list.
            listed += [n for k, n in names.items() if k in d.lower() and n not in listed]
            items[int(x["index"])] = {"drawing": d, "cast": listed}
        if all(i + 1 in items for i in range(len(scenes))):
            return [items[i + 1] for i in range(len(scenes))]
    raise SystemExit(f"{model} did not return a drawing for every scene; run again, or edit scenes.json by hand")


def motif_pattern(key: str) -> str:
    """Match a motif's name in singular or plural, word by word:
    "sombrero vueltiao" also finds "sombreros vueltiaos"."""
    words = [re.escape(w) + r"(?:s|es)?" for w in key.split()]
    return r"\b" + r"\s+".join(words) + r"\b"


def scene_prompt(sc: dict, cast: list[dict], style: str, motifs: list[str] | None = None) -> str:
    """What the image model gets: the drawing, with each character's looks
    right after their name (so they stay tied to what that person does), how
    any listed motif looks, and the style."""
    text = sc["drawing"]
    extra = []
    for c in cast:
        if c["name"] not in (sc.get("cast") or []):
            continue
        # gemma4 sometimes adds its own "(brown skin, orange shirt)": that
        # second description makes the image model draw a second person.
        text = re.sub(rf"({re.escape(c['name'])})\s*\([^)]*\)", r"\1", text, flags=re.IGNORECASE)
        hit = re.search(re.escape(c["name"]), text, re.IGNORECASE)
        if hit:
            text = f"{text[:hit.end()]} ({c['look'].rstrip('.')}){text[hit.end():]}"
        else:
            extra.append(f"{c['name'][0].upper() + c['name'][1:]}: {c['look']}")
    for m in motifs or []:
        key, _, look = m.partition(":")
        if look.strip() and key.strip() and re.search(motif_pattern(key.strip()), text, re.IGNORECASE):
            extra.append(f"The {key.strip()} is {look.strip().rstrip('.')}.")
    return text + "".join(f"\n{e}" for e in extra) + f"\n\n{style}"


def vision_check(ol: Ollama, model: str, png: Path, narration: str, drawing: str, look: str = "sketch",
                 motifs: list[str] | None = None) -> dict:
    img = base64.b64encode(png.read_bytes()).decode()
    q = (
        "This image is meant to be one scene of a whiteboard explainer video.\n"
        f"Narration during the scene: {narration}\nIntended drawing: {drawing}\n\n"
        "white_background: is the background plain pure white (no paper texture, gray, color or frame)?\n"
        + ("line_art: is everything drawn as a flat illustration, ink outlines with flat marker color fills, with no "
           "photographic, metallic or 3D-rendered object? Color fills are fine.\n" if look == "color" else
           "line_art: is everything drawn as flat marker line art, with no photographic, metallic or 3D-rendered object?\n") +
        "matches_scene: would a viewer recognize the main subject of the intended drawing while hearing the "
        "narration? Judge the overall idea only. A missing small detail, an arrow pointing another way, extra "
        "or missing decoration, or a different arrangement is fine and still counts as true.\n"
        "has_text: does it contain any letters, words or numbers?\n"
        + ("wrong_motif: is any of these objects in the image drawn differently from its description (for "
           "example piano keys on a button accordion, a Mexican sombrero instead of the woven one)? False if "
           "they are drawn right or not in the image.\n" + "\n".join(f"- {m}" for m in motifs) + "\n"
           if motifs else "") +
        "problems: one short sentence on what is wrong, or empty. Leave it empty when all is fine."
    )
    return ol.chat_json(model, [{"role": "user", "content": q, "images": [img]}], CHECK_SCHEMA)


class Drawer:
    """Z-Image Turbo through mflux, loaded once and kept for every scene."""

    def __init__(self, quantize: int, model_path: str | None, steps: int, width: int, height: int):
        self.steps, self.width, self.height = steps, width, height
        try:
            from mflux.models.z_image import ZImage, ZImageTurbo
            from mflux.models.common.config import ModelConfig
        except ImportError:
            raise SystemExit("mflux is not installed in this Python. See docs/mac-mini-local.md, step 6.")
        if model_path:
            self.model = ZImage(model_config=ModelConfig.z_image_turbo(), model_path=model_path)
        else:
            self.model = ZImageTurbo(quantize=quantize)

    def draw(self, prompt: str, seed: int, out: Path) -> None:
        image = self.model.generate_image(
            prompt=prompt, seed=seed, num_inference_steps=self.steps, width=self.width, height=self.height
        )
        # mflux's save() defaults to overwrite=False and writes scene_NN_1.png
        # instead, which would leave every retry checking the first drawing.
        image.save(str(out), overwrite=True)


# ---------- cloned voice (mlx-audio, in its own Python) ----------

def clone_voices(a, items: list[tuple[int, str, Path]]) -> None:
    """Narrate (n, text, wav) items in the --ref-audio voice with local/tts_clone.py."""
    python = Path(os.path.expanduser(a.tts_python))
    if not python.exists():
        raise SystemExit(f"No Python at {python}. Create it (docs/mac-mini-local.md, \"A voice in another language\") or pass --tts-python.")
    if not a.ref_audio or not Path(a.ref_audio).exists():
        raise SystemExit("--tts clone needs --ref-audio: a WAV of the voice to use")
    if not a.ref_text:
        raise SystemExit("--tts clone needs --ref-text: what --ref-audio says, word for word")
    ref_text = Path(a.ref_text).read_text().strip() if a.ref_text.endswith(".txt") and Path(a.ref_text).exists() else a.ref_text
    job = {
        "engine": getattr(a, "tts_engine", "qwen3"), "model": a.tts_model, "takes": getattr(a, "tts_takes", 1),
        "seed": getattr(a, "tts_seed", None), "style": getattr(a, "tts_style", None),
        "ref_audio": str(Path(a.ref_audio).resolve()), "ref_text": ref_text, "lang": a.lang,
        "items": [{"text": text, "out": str(wav.resolve())} for _, text, wav in items],
    }
    names = {str(wav.resolve()): n for n, _, wav in items}
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}  # Whisper needs ffmpeg
    print(f"Narrating {len(items)} scenes in the cloned voice ({getattr(a, 'tts_engine', 'qwen3')}, {a.tts_model or 'default model'})...")
    proc = subprocess.Popen([str(python), str(CLONE_HELPER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    proc.stdin.write(json.dumps(job))
    proc.stdin.close()
    for line in proc.stdout:
        if not line.startswith("{"):
            continue  # mlx-audio's own progress output
        r = json.loads(line)
        print(f"  voice {names.get(r['out'], 0):02d}: {r['seconds']:.1f} s{r.get('note', '')}")
    err = proc.stderr.read()
    if proc.wait() != 0:
        for _, _, wav in items:  # a half-written clip would be reused next run
            if wav.exists() and wav.stat().st_size < 1000:
                wav.unlink()
        raise SystemExit(f"tts_clone.py failed:\n{err[-1500:]}")


# ---------- main ----------

def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Render an approved wbp script locally (Ollama + mflux + whiteboard-animator).")
    ap.add_argument("job_dir", type=Path, help="output/<id>, the folder that holds script.md")
    ap.add_argument("--ollama", default="http://localhost:11434")
    ap.add_argument("--model", default="gemma4:31b", help="Ollama model for drawing prompts and checks (needs image input)")
    ap.add_argument("--voice-model", default="phonon")
    ap.add_argument("--voice", default=None, help="a voice from `ollama show phonon`, e.g. Hugh; default: the model's own")
    ap.add_argument("--tts", default="phonon", choices=["phonon", "clone"], help="clone: speak in the voice of --ref-audio (Qwen3-TTS, any language)")
    ap.add_argument("--tts-python", default="~/wbp-tts/bin/python", help="--tts clone: the Python that has mlx-audio")
    ap.add_argument("--tts-engine", default="qwen3", choices=["qwen3", "voxcpm2"], help="--tts clone: voxcpm2 keeps more of the speaker's accent")
    ap.add_argument("--tts-model", default=None, help="--tts clone: model repo; default depends on --tts-engine")
    ap.add_argument("--tts-takes", type=int, default=1, help="--tts clone: takes per scene; the one Whisper understands best is kept")
    ap.add_argument("--tts-seed", type=int, default=None, help="--tts clone: the same seed for every scene keeps the voice steady (wbp ui, Voice page)")
    ap.add_argument("--tts-style", default=None, help="--tts clone, voxcpm2: a delivery hint, such as \"con energía, contando una historia\"")
    ap.add_argument("--ref-audio", default=None, help="--tts clone: 5-20 s of clean speech in the voice to use")
    ap.add_argument("--ref-text", default=None, help="--tts clone: what --ref-audio says, or a .txt file with it")
    ap.add_argument("--lang", default="en", help="--tts clone: narration language code, e.g. es")
    ap.add_argument("--scene-words", type=int, default=30, help="narration words per scene (30 is about 12 s)")
    ap.add_argument("--quantize", type=int, default=8, choices=[4, 8])
    ap.add_argument("--image-model-path", default=None, help="a pre-quantized Z-Image Turbo repo or folder, e.g. filipstrand/Z-Image-Turbo-mflux-4bit")
    ap.add_argument("--steps", type=int, default=9)
    ap.add_argument("--look", default="sketch", choices=sorted(LOOKS), help="sketch: black marker line art; color: ink outlines with flat marker colour")
    ap.add_argument("--redraw-prompts", action="store_true", help="write a new cast and drawing descriptions for every scene (their drawings are redone; voices are kept)")
    ap.add_argument("--setting", default=None, help="where the stories happen, for lived-in details, e.g. \"the Colombian Caribbean coast\"")
    ap.add_argument("--motif", action="append", default=[], help="how to draw a recurring object, e.g. \"button accordion: round buttons, no piano keys\"; repeatable")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--tries", type=int, default=3, help="drawings per scene before keeping the last one")
    ap.add_argument("--no-vision-check", action="store_true")
    ap.add_argument("--quality", default="high", choices=["low", "medium", "high"])
    ap.add_argument("--seed", type=int, default=1000)
    ap.add_argument("--draw-fraction", type=float, default=0.55, help="part of each scene spent drawing; the finished drawing stays for the rest")
    ap.add_argument("--draw-max", type=float, default=4.0, help="longest a drawing takes to appear, in seconds")
    ap.add_argument("--music-volume", type=float, default=0.25, help="background music level (local/music.m4a), 0-1; it dips further while someone speaks")
    a = ap.parse_args(argv)

    md = a.job_dir / "script.md"
    if not md.exists():
        raise SystemExit(f"No {md}. Pass the folder wbp wrote, e.g. output/v20261218-abc123")
    job_id = a.job_dir.resolve().name
    work = a.job_dir / "local"
    work.mkdir(exist_ok=True)
    manifest_path = work / "scenes.json"
    script = read_script_md(md.read_text())
    ol = Ollama(a.ollama)
    t0 = time.time()

    # 1-2. Scenes and drawing prompts (kept if the narration has not changed).
    scenes = split_scenes(script["script"], a.scene_words)
    opening = script["opening"]
    if opening:
        scenes = [opening_narration(opening, a.lang)] + scenes
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else None
    if manifest and a.redraw_prompts:
        # New cast and drawing descriptions for every scene; voices are kept.
        print("Rewriting the cast and every drawing description (--redraw-prompts)...")
        body_idx = [i for i, sc in enumerate(manifest["scenes"]) if not sc.get("opening")]
        body = [manifest["scenes"][i]["narration"] for i in body_idx]
        cast = write_cast(ol, a.model, script["title"], body, a.look, a.setting)
        for c in cast:
            print(f"  {c['name']}: {c['look']}")
        new = write_drawings(ol, a.model, script["title"], script["visual"], body, a.look, a.motif, cast, a.setting)
        manifest["cast"] = cast
        for i, d in zip(body_idx, new):
            sc = manifest["scenes"][i]
            sc.update(drawing=d["drawing"], cast=d["cast"], check=None)
            (work / f"scene_{sc['n']:02d}.png").unlink(missing_ok=True)
        (work / "scenes.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    if not manifest or [s["narration"] for s in manifest["scenes"]] != scenes:
        old = {sc["narration"]: sc for sc in (manifest or {}).get("scenes", [])}
        # An existing cast is kept (and may have been edited by hand).
        cast = manifest.get("cast") if manifest and "cast" in manifest else None
        new_body = [s for i, s in enumerate(scenes) if s not in old and not (opening and i == 0)]
        fresh = {}
        if new_body:
            print(f"Writing drawing prompts for {len(new_body)} new scenes with {a.model}...")
            if cast is None:
                print("Writing the cast: who recurs and how they look...")
                cast = write_cast(ol, a.model, script["title"], [s for i, s in enumerate(scenes) if not (opening and i == 0)], a.look, a.setting)
                for c in cast:
                    print(f"  {c['name']}: {c['look']}")
            fresh = dict(zip(new_body, write_drawings(ol, a.model, script["title"], script["visual"], new_body, a.look, a.motif, cast, a.setting)))
        manifest = {"title": script["title"], "cast": cast or [], "scenes": []}
        for i, s in enumerate(scenes):
            if s in old:  # unchanged narration: keep its drawing, voice and check
                sc = {k: v for k, v in old[s].items() if k != "opening"}
            elif opening and i == 0:
                sc = {"narration": s, "drawing": OPENING_DRAWING, "seed": a.seed - 100, "check": None}
            else:
                sc = {"narration": s, "drawing": fresh[s]["drawing"], "cast": fresh[s]["cast"], "seed": a.seed + i * 100, "check": None}
            sc["was"] = sc.get("n")
            sc["n"] = i + 1
            if opening and i == 0:
                sc["opening"] = {"song": opening["song"], "composer": opening["composer"]}
            manifest["scenes"].append(sc)
        split = split_old_voices(work, old, manifest["scenes"])
        reuse_scene_files(work, manifest["scenes"])
        for n, f in split.items():
            f.rename(work / f"scene_{n:02d}.wav")
        if split:
            print(f"Cut {len(split)} shorter scenes out of the existing narration (no new voice needed)")
        kept = sum(1 for sc in manifest["scenes"] if sc.get("was"))
        if kept:
            print(f"Kept {kept} unchanged scenes; making {len(scenes) - kept} new ones")
    save = lambda: manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    save()

    # 3. Narration. A recording of your own for the opening (wbp ui, Opening
    # box) is used as it is.
    own = work / "opening_voice.wav"
    for sc in manifest["scenes"]:
        wav = work / f"scene_{sc['n']:02d}.wav"
        if sc.get("opening") and own.exists() and not wav.exists():
            shutil.copyfile(own, wav)
            print(f"  voice {sc['n']:02d}: your recording ({wav_seconds(wav):.1f} s)")
    missing = [sc for sc in manifest["scenes"] if not (work / f"scene_{sc['n']:02d}.wav").exists()]
    if a.tts == "clone":
        if missing:
            clone_voices(a, [(sc["n"], sc["narration"], work / f"scene_{sc['n']:02d}.wav") for sc in missing])
    else:
        for sc in missing:
            secs = write_wav(work / f"scene_{sc['n']:02d}.wav", ol.speak(a.voice_model, a.voice, sc["narration"]))
            print(f"  voice {sc['n']:02d}: {secs:.1f} s")
        ol.unload(a.voice_model)

    # 4-5. Drawings, checked and redrawn.
    todo = [sc for sc in manifest["scenes"] if not (work / f"scene_{sc['n']:02d}.png").exists()]
    if todo:
        ol.unload(a.model)
        print(f"Loading Z-Image Turbo (first run downloads the weights)...")
        drawer = Drawer(a.quantize, a.image_model_path, a.steps, a.width, a.height)
        for sc in todo:
            png = work / f"scene_{sc['n']:02d}.png"
            for attempt in range(1, a.tries + 1):
                seed = sc["seed"] + attempt - 1
                drawer.draw(scene_prompt(sc, manifest.get("cast") or [], LOOKS[a.look], a.motif), seed, png)
                ok, why = pixel_check(png)
                verdict = {"seed": seed, "pixels": why}
                if ok and not a.no_vision_check:
                    v = vision_check(ol, a.model, png, sc["narration"], sc["drawing"], a.look,
                                     [m for m in a.motif if re.search(motif_pattern(m.partition(":")[0].strip()), sc["drawing"], re.IGNORECASE)])
                    verdict["vision"] = v
                    # The opening's drawing illustrates the song, not the verse's words.
                    fits = v["matches_scene"] or bool(sc.get("opening"))
                    ok = v["white_background"] and v.get("line_art", True) and fits and not v["has_text"] and not v.get("wrong_motif")
                    why = v.get("problems") or why
                sc["check"] = {**verdict, "passed": ok, "attempts": attempt}
                save()
                print(f"  draw {sc['n']:02d} try {attempt}: {'ok' if ok else 'redo'} ({why})")
                if ok:
                    break
            else:
                print(f"  scene {sc['n']:02d}: kept the last try; look at {png} before uploading")
            if sc.get("opening"):
                caption(png, sc["opening"]["song"], sc["opening"]["composer"])
                print(f"  scene {sc['n']:02d}: wrote \"{sc['opening']['song']}\" and {sc['opening']['composer']} on the board")

    # 6. Animate and join.
    try:
        import whiteboard_animator  # noqa: F401
    except ImportError:
        raise SystemExit("whiteboard-animator is not installed in this Python. See docs/mac-mini-local.md, step 6.")
    out = work / "video.mp4"
    music = work / "music.m4a"
    extras = music.exists() or any(sc.get("clip") for sc in manifest["scenes"])
    voice_only = work / "video_voice.mp4" if extras else out
    print(f"Animating (each drawing takes {a.draw_fraction:.0%} of its scene, at most {a.draw_max:g} s)...")
    durations = paced_render_video(
        [(work / f"scene_{sc['n']:02d}.png", work / f"scene_{sc['n']:02d}.wav") for sc in manifest["scenes"]],
        voice_only, a.quality, a.draw_fraction, a.draw_max,
    )
    if extras:
        clips = scene_clips(work, manifest["scenes"], durations or [])
        print(f"Mixing in the music{f' and {len(clips)} scene clip(s)' if clips else ''}...")
        mix_music(voice_only, music if music.exists() else None, out, a.music_volume, clips)
    flagged = [sc["n"] for sc in manifest["scenes"] if sc.get("check") and not sc["check"]["passed"]]
    print(f"\nDone in {(time.time() - t0) / 60:.1f} min: {out}")
    if flagged:
        print(f"Scenes that never passed the check: {flagged}. Watch them, or delete their png and run again.")
    print(f"Watch it, then: wbp attach {job_id} {out}")


if __name__ == "__main__":
    main(sys.argv[1:])
