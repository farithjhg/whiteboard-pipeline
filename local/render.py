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
     joins the scenes into video.mp4. Music comes from output/<id>/sound.json
     (wbp sound: a bed that drops out per beat, motifs under or after a beat),
     or else local/music.m4a; local/sounds.json lists what was mixed in, for
     the licence check at upload.

Delete a scene_NN.png (or edit its prompt in scenes.json and delete the png)
and run again to redo just that scene. Then: wbp attach <id> <video.mp4>.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import random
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

sys.path.insert(0, str(Path(__file__).parent))
from agentlog import PREFIX as AGENT_PREFIX, step  # noqa: E402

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
    "a little cross-hatching for shadow, small accent strokes for motion and emphasis. Expressive faces and "
    "natural body proportions. One centered composition with generous empty white space around it: every person and object fits whole inside the picture with a clear white margin on all four sides, nothing cut off by the edges. No background "
    "scenery, no paper texture, no frame or border, no gradients, no photo realism. No text, letters or numbers."
)
LOOKS = {"sketch": STYLE, "color": COLOR_STYLE}

DRAWINGS_SCHEMA = {
    "type": "object",
    "required": ["people", "scenes"],
    "properties": {
        # Settled before the scenes, so the same person wears the same clothes in all of them.
        "people": {"type": "array", "items": {"type": "object", "required": ["who", "seen_as"], "properties": {
            "who": {"type": "string"}, "seen_as": {"type": "string"}}}},
        "scenes": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["index", "idea", "drawing"],
                # idea comes first: the model settles what the scene must
                # say before it writes the picture.
                "properties": {"index": {"type": "integer"}, "idea": {"type": "string"}, "drawing": {"type": "string"},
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
        "looks_like": {"type": "string"},
        "subject_wrong": {"type": "boolean"},
        # One answer per recurring object, looked at on its own: one yes/no
        # for all of them together let wide Mexican brims through.
        "motifs": {"type": "array", "items": {"type": "object", "required": ["name", "in_image", "seen", "right"], "properties": {
            "name": {"type": "string"}, "in_image": {"type": "boolean"}, "seen": {"type": "string"}, "right": {"type": "boolean"}}}},
        # What age everyone looks: "a man and a boy" passed as two rival men.
        "ages": {"type": "string"},
        "wrong_age": {"type": "boolean"},
        "problems": {"type": "string"},
    },
}

REWRITE_SCHEMA = {"type": "object", "required": ["drawing"], "properties": {"drawing": {"type": "string"}}}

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
    beats = parse_beats(get("Script"))
    narration = "\n\n".join(bt["narration"] for bt in beats) if beats else get("Script")
    return {"title": title, "script": narration, "beats": beats, "visual": get("Visual instructions"), "opening": parse_opening(get("Opening"))}


# ---------- beats: "### Beat N · kind" blocks in "## Script" (src/review.js) ----------

BEAT_RE = re.compile(r"^###\s+Beat\s+\d+\s*(?:[·:.\-–—]\s*(.*?))?\s*$", re.I)
FIELD_RE = re.compile(r"^(Facts|Picture|Sound):\s*(.*)$", re.I)


def parse_beats(text: str) -> list[dict] | None:
    """[{"kind", "picture", "sound", "narration"}], or None for a script without beats."""
    if not any(BEAT_RE.match(l) for l in text.splitlines()):
        return None
    beats, cur = [], None
    for line in text.splitlines():
        m = BEAT_RE.match(line)
        if m:
            cur = {"kind": (m.group(1) or "").strip(), "picture": "", "sound": "", "lines": []}
            beats.append(cur)
            continue
        if cur is None:
            if line.strip():
                raise SystemExit('Text before the first "### Beat" heading in "## Script"; move it into a beat')
            continue
        f = FIELD_RE.match(line)
        if f and not any(l.strip() for l in cur["lines"]):
            key, val = f.group(1).lower(), f.group(2).strip()
            if key != "facts":
                cur[key] = "" if val.lower() in ("none", "-") else val
        else:
            cur["lines"].append(line)
    out = []
    for bt in beats:
        narration = "\n".join(bt.pop("lines")).strip()
        if narration:
            out.append({**bt, "narration": narration})
    return out


def plan_scenes(script: dict, target_words: int, lang: str) -> list[dict]:
    """Every scene to make, in order: {"narration"} plus, from a beat, "beat",
    "kind", "picture" and "sound", or "opening" for the recited verse.

    A beat is split into scenes on its own, so a scene never spans two beats.
    The verse comes right after the hook when the story starts with one,
    otherwise first.
    """
    if script["beats"]:
        scenes = [{"narration": chunk, "beat": i + 1, "kind": bt["kind"], "picture": bt["picture"], "sound": bt["sound"]}
                  for i, bt in enumerate(script["beats"]) for chunk in split_scenes(bt["narration"], target_words)]
    else:
        scenes = [{"narration": chunk} for chunk in split_scenes(script["script"], target_words)]
    o = script["opening"]
    if o:
        at = 0
        if script["beats"] and script["beats"][0]["kind"].lower().startswith("hook"):
            at = sum(1 for sc in scenes if sc.get("beat") == 1)
        scenes.insert(at, {"narration": opening_narration(o, lang), "opening": {"song": o["song"], "composer": o["composer"]}})
    return scenes


# ---------- "## Opening": the song's first lines, recited ----------

OPENING_MAX_LINES, OPENING_MAX_WORDS = 2, 30  # a quote, not a performance (src/review.js)
OPENING_DRAWING = (
    "A vallenato accordion, a diatonic button accordion (small round pearl buttons on both ends, folded bellows), resting beside "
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


FFENV = lambda: {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}


def audio_seconds(path: Path) -> float:
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                           capture_output=True, text=True, env=FFENV())
    try:
        return float(probe.stdout.strip())
    except ValueError:
        raise SystemExit(f"Could not read the length of {path}: {probe.stderr.strip()[-200:]}")


def mix_layers(video: Path, out: Path, layers: list[dict]) -> None:
    """Lay sound layers under the video's voice and write `out`.

    Each layer: {"file", "at" (seconds into the video), "length" (None: to the
    end), "volume", "offset" (seconds into the file), "loop", "fade_in",
    "fade_out"}. Everything is pushed down (sidechain compression) while the
    voice speaks.
    """
    length = audio_seconds(video)
    if not layers:
        shutil.copyfile(video, out)
        return
    inputs, parts, beds = ["-i", str(video)], [], []
    for i, ly in enumerate(layers):
        if ly.get("loop"):
            inputs += ["-stream_loop", "-1"]
        inputs += ["-i", str(ly["file"])]
        at = float(ly.get("at", 0.0))
        dur = max(0.05, (ly["length"] if ly.get("length") is not None else length - at))
        fin, fout = float(ly.get("fade_in", 0.0)), min(float(ly.get("fade_out", 0.6)), dur)
        ms = int(at * 1000)
        chain = [f"atrim=start={float(ly.get('offset', 0.0)):.3f}:duration={dur:.3f}", "asetpts=PTS-STARTPTS"]
        if fin:
            chain.append(f"afade=t=in:d={min(fin, dur):.2f}")
        chain += [f"afade=t=out:st={max(0.0, dur - fout):.2f}:d={fout:.2f}", f"volume={ly['volume']}",
                  "aresample=44100", "aformat=channel_layouts=stereo", f"adelay={ms}|{ms}"]
        parts.append(f"[{i + 1}:a]{','.join(chain)}[c{i}]")
        beds.append(f"[c{i}]")
    bed = beds[0] if len(beds) == 1 else "[bed]"
    if len(beds) > 1:
        parts.append(f"{''.join(beds)}amix=inputs={len(beds)}:duration=longest:dropout_transition=0:normalize=0[bed]")
    parts += [
        "[0:a]aresample=44100,aformat=channel_layouts=stereo,asplit=2[v][key]",
        f"{bed}[key]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=350[duck]",
        "[v][duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]",
    ]
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *inputs,
                        "-filter_complex", ";".join(parts), "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                        "-t", f"{length:.2f}", str(out)], capture_output=True, text=True, env=FFENV())
    if r.returncode != 0:
        raise SystemExit(f"Mixing the music failed: {r.stderr.strip()[-400:]}")


def mix_music(video: Path, music: Path | None, out: Path, volume: float = 0.25, clips: list | None = None) -> None:
    """Music looped under the whole video, faded in and out, plus `clips`:
    (file, start_seconds, length_seconds, volume), each cut with a short fade
    when its scene ends. The mix used without a cue sheet."""
    layers = [{"file": music, "at": 0.0, "length": None, "volume": volume, "loop": True, "fade_in": 2.0, "fade_out": 3.0}] if music else []
    layers += [{"file": f, "at": at, "length": dur, "volume": vol, "fade_out": 0.6} for f, at, dur, vol in clips or []]
    mix_layers(video, out, layers)


# ---------- the cue sheet: output/<id>/sound.json (src/sound.js) ----------

def load_cue_sheet(job_dir: Path) -> dict | None:
    f = job_dir / "sound.json"
    return json.loads(f.read_text()) if f.exists() else None


def resolve_track(job_dir: Path, root: Path, track: str) -> tuple[Path, dict]:
    """The file a cue names, and how the ledger lists it. "local/..." is the
    job's own upload; anything else is in the channel's music library."""
    if track.startswith("local/"):
        f, entry = job_dir / track, {"file": track[len("local/"):], "where": "job"}
    else:
        f, entry = root / track, {"file": track, "where": "library"}
    if not f.exists():
        raise SystemExit(f"sound.json names {track}, but {f} is missing. Fix the cue sheet (wbp ui) or the library.")
    return f, entry


def interludes(sheet: dict, scenes: list[dict], job_dir: Path, root: Path, length=audio_seconds) -> dict[int, float]:
    """{scene n: seconds of silence after it} for each beat whose cue plays
    "after": the last scene of the beat holds while the melody plays alone."""
    most = float(sheet.get("interludeMax", 12))
    last = {}
    for sc in scenes:
        if sc.get("beat"):
            last[sc["beat"]] = sc["n"]
    out = {}
    for b in sheet.get("beats", []):
        cue = b.get("cue")
        if cue and cue.get("at") == "after" and b.get("beat") in last:
            f, _ = resolve_track(job_dir, root, cue["track"])
            out[last[b["beat"]]] = round(min(length(f), float(cue.get("length", most)), most), 2)
    return out


NO_LICENCE = re.compile(r"^\s*(|unknown|none|\?+|tbd|todo)\s*$", re.I)  # src/music.js


def licence_warnings(sheet: dict | None, job_dir: Path, root: Path, library: Path, scenes: list[dict]) -> list[str]:
    """Sounds this render will mix in that have no licence. wbp upload holds
    such a video back, so say it before the render rather than after."""
    work = job_dir / "local"
    try:
        lib = {t.get("file"): t for t in json.loads(library.read_text()).get("tracks", [])} if library.exists() else {}
    except (ValueError, AttributeError):
        return [f"{library} is not valid JSON"]
    try:
        own = json.loads((work / "rights.json").read_text()) if (work / "rights.json").exists() else {}
    except ValueError:
        own = {}
    ok = lambda r: bool(r) and not NO_LICENCE.match(str(r.get("licence") or r.get("license") or ""))
    used = []
    if sheet:
        if (sheet.get("bed") or {}).get("track"):
            used.append(("bed", sheet["bed"]["track"]))
        used += [(f"beat {b.get('beat')}", b["cue"]["track"]) for b in sheet.get("beats", []) if (b.get("cue") or {}).get("track")]
    elif (work / "music.m4a").exists():
        used.append(("bed", "local/music.m4a"))
    out = []
    for where, track in used:
        if track.startswith("local/"):
            if not ok(own.get(track[len("local/"):])):
                out.append(f"{where}: {track} has no licence (give it one on the job page, or: wbp rights {job_dir.name} {track[len('local/'):]} --licence ...)")
        elif track not in lib:
            out.append(f"{where}: {track} is not in the music library")
        elif not ok(lib[track]):
            out.append(f"{where}: {track} has no licence (wbp music licence {track} --licence ... --source ...)")
    for sc in scenes:
        c = sc.get("clip")
        if c and not ok(own.get(c["file"]) or own.get(f"uploads/{c.get('source', '')}.m4a")):
            out.append(f"scene {sc['n']}: its clip ({c['file']}) has no licence")
    return out


def pad_wav(src: Path, dest: Path, seconds: float) -> None:
    with wave.open(str(src)) as w:
        params, frames = w.getparams(), w.readframes(w.getnframes())
    with wave.open(str(dest), "wb") as o:
        o.setparams(params)
        o.writeframes(frames + b"\0" * int(seconds * params.framerate) * params.sampwidth * params.nchannels)


def sheet_layers(sheet: dict, scenes: list[dict], durations: list[float], pads: dict[int, float],
                 job_dir: Path, root: Path, length=audio_seconds) -> tuple[list[dict], list[dict]]:
    """The mix layers the cue sheet asks for, and the ledger of what they are.

    The bed plays through every run of scenes whose beat keeps it, and drops
    out (with a fade) where a beat says no bed and during interludes. It is
    offset to where it would be had it never stopped, so it doesn't restart.
    """
    beats = {b["beat"]: b for b in sheet.get("beats", []) if isinstance(b.get("beat"), int)}
    times, at = [], 0.0
    for sc, d in zip(scenes, durations):
        times.append((at, at + d - pads.get(sc["n"], 0.0)))
        at += d
    total = at
    layers, ledger = [], []
    bed = sheet.get("bed")
    if bed and bed.get("track"):
        f, entry = resolve_track(job_dir, root, bed["track"])
        on = lambda sc: sheet.get("opening", {}).get("bed", True) if sc.get("opening") else beats.get(sc.get("beat"), {}).get("bed", True)
        runs, used = [], []
        for sc, (s, e) in zip(scenes, times):
            if not on(sc):
                continue
            if (sc.get("beat") or "verse") not in used:
                used.append(sc.get("beat") or "verse")
            if runs and abs(runs[-1][1] - s) < 0.01:
                runs[-1][1] = e
            else:
                runs.append([s, e])
        for s, e in runs:
            layers.append({"file": f, "at": s, "length": e - s, "offset": s, "loop": True, "volume": float(bed.get("volume", 0.25)),
                           "fade_in": 2.0 if s < 0.01 else 1.5, "fade_out": 3.0 if e > total - 0.01 else 1.5})
        if runs:
            ledger.append({**entry, "use": "bed", "beats": used})
    for n, b in sorted(beats.items()):
        cue = b.get("cue")
        idx = [i for i, sc in enumerate(scenes) if sc.get("beat") == n]
        if not cue or not idx:
            continue
        f, entry = resolve_track(job_dir, root, cue["track"])
        start, end = times[idx[0]][0], times[idx[-1]][1]
        if cue.get("at") == "after":
            span_at, span = end, pads.get(scenes[idx[-1]]["n"], 0.0)
        else:
            span_at, span = start, min(length(f), end - start)
        if span <= 0:
            continue
        layers.append({"file": f, "at": span_at, "length": span, "volume": float(cue.get("volume", 0.6)), "fade_in": 0.3, "fade_out": min(1.5, span / 3)})
        ledger.append({**entry, "use": f"beat {n} {'after' if cue.get('at') == 'after' else 'under'}"})
    return layers, ledger


def scene_clips(work: Path, scenes: list[dict], durations: list[float]) -> list:
    """(file, start, length, volume) for every scene with a music clip."""
    out, at = [], 0.0
    for sc, d in zip(scenes, durations):
        c = sc.get("clip")
        if c and (work / c["file"]).exists():
            out.append((work / c["file"], at, d, float(c.get("volume", 0.5))))
        at += d
    return out


def fitted_animator(**kw):
    """whiteboard-animator, with each drawing's schedule squeezed into the
    time asked for. It traces pieces one after another and gives every piece
    at least 0.05 s, so a Z-Image drawing with 400 specks of texture took 20 s
    instead of 4: the screen stayed blank while the specks went first, and the
    picture was finished only as its scene ended (or never)."""
    from whiteboard_animator.animator import WhiteboardAnimator

    class Fitted(WhiteboardAnimator):
        def _schedule_components(self, components, draw_duration, start=0.0):
            s = super()._schedule_components(components, draw_duration, start)
            span = max((t + d for _, t, d in s), default=start) - start
            if span <= draw_duration:
                return s
            k = draw_duration / span
            return [(c, start + (t - start) * k, d * k) for c, t, d in s]

    return Fitted(**kw)


def paced_render_video(scenes: list[tuple[Path, Path]], out: Path, quality: str = "medium",
                       draw_fraction: float = 0.55, draw_max: float = 4.0) -> list[float]:
    """Animate (png, wav) scenes and join them. Each drawing is traced over
    draw_fraction of its scene, at most draw_max seconds, then stays on screen
    while the narration goes on (whiteboard-animator's own default traces
    over 70% of the scene, which feels slow on 10-second scenes)."""
    import numpy as np
    from PIL import Image
    from whiteboard_animator.render import QUALITY, concatenate, probe_duration

    settings = QUALITY.get(quality, QUALITY["medium"])
    animator = fitted_animator(fade_duration=0.12)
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
            # One rate for every segment: the joins copy the audio as it is, and
            # a cloned voice (48 kHz) can sit next to Phonon or a recording.
            subprocess.run(["ffmpeg", "-y", "-i", silent, "-i", str(wav), "-c:v", "copy", "-c:a", "aac", "-ar", "48000", "-ac", "1", seg],
                           check=True, capture_output=True, env=env)
            segments.append(seg)
            durations.append(dur)
        concatenate(segments, out)
    return durations


def normalize_loudness(video: Path, lufs: float = -14.0) -> None:
    """Bring the finished video's sound to the level YouTube plays at, in
    place. Two passes of loudnorm: measure, then apply linearly, so the voice
    is turned up rather than squashed. The pictures are copied as they are."""
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    target = f"I={lufs}:TP=-1.5:LRA=11"
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(video), "-vn", "-af",
                        f"loudnorm={target}:print_format=json", "-f", "null", "-"], capture_output=True, text=True, env=env)
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", r.stderr)
    if not m:
        print("  could not measure the loudness; left as is")
        return
    j = json.loads(m.group())
    if j["input_i"] in ("-inf", "inf"):
        return
    measured = (f":measured_I={j['input_i']}:measured_TP={j['input_tp']}:measured_LRA={j['input_lra']}"
                f":measured_thresh={j['input_thresh']}:offset={j['target_offset']}:linear=true")
    tmp = video.with_name(video.stem + ".level" + video.suffix)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(video), "-c:v", "copy",
                    "-af", f"loudnorm={target}{measured}", "-ar", "48000", "-c:a", "aac", "-b:a", "192k", str(tmp)],
                   check=True, env=env)
    tmp.replace(video)
    print(f"  sound levelled from {float(j['input_i']):.1f} to about {lufs:g} LUFS")


def pauses(wav: Path, noise_db: int = -35, min_len: float = 0.12) -> list[float]:
    """Middles of the quiet gaps in a recording (where sentences end)."""
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(wav), "-af", f"silencedetect=noise={noise_db}dB:d={min_len}",
                        "-f", "null", "-"], capture_output=True, text=True, env=env)
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", r.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
    return [(a + b) / 2 for a, b in zip(starts, ends)]


def silences(wav: Path, noise_db: int = -35, min_len: float = 0.12) -> list[tuple[float, float]]:
    """(start, end) of each quiet gap; a gap running to the end ends at the file's end."""
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(wav), "-af", f"silencedetect=noise={noise_db}dB:d={min_len}",
                        "-f", "null", "-"], capture_output=True, text=True, env=env)
    starts = [max(0.0, float(x)) for x in re.findall(r"silence_start: (-?[\d.]+)", r.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
    total = wav_seconds(wav)
    return [(a, ends[i] if i < len(ends) else total) for i, a in enumerate(starts)]


# ---------- subtitles ----------

SUB_LINE = 42  # characters per line, two lines per cue at most


def cue_chunks(sentence: str, limit: int = 2 * SUB_LINE) -> list[str]:
    """A sentence as one cue, or cut at a comma (else a space) near its middle until each fits."""
    if len(sentence) <= limit:
        return [sentence]
    mid = len(sentence) // 2
    cuts = [m.end() for m in re.finditer(r"[,;:\u2014]\s", sentence)] or [m.start() for m in re.finditer(r" ", sentence)]
    cut = min(cuts, key=lambda c: abs(c - mid))
    return cue_chunks(sentence[:cut].strip(), limit) + cue_chunks(sentence[cut:].strip(), limit)


def wrap_cue(text: str) -> str:
    """Two balanced lines when the cue is longer than one line."""
    if len(text) <= SUB_LINE:
        return text
    spaces = [i for i, ch in enumerate(text) if ch == " "]
    cut = min(spaces, key=lambda i: abs(i - len(text) / 2))
    return text[:cut] + "\n" + text[cut + 1:]


def srt_time(t: float) -> str:
    ms = int(round(t * 1000))
    return f"{ms // 3_600_000:02d}:{ms // 60_000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


def scene_cues(narration: str, start: float, end: float, gaps: list[tuple[float, float]]) -> list[tuple[float, float, str]]:
    """Cues for one scene's speech, from start to end (seconds in its wav).
    Time is shared by length of text; a cut between sentences moves to the
    middle of the nearest real pause."""
    sentences = [x.strip() for x in re.findall(r"[^.!?]+(?:[.!?]+[\"'\u201d\u2019)]*|$)", re.sub(r"\s+", " ", narration)) if x.strip()]
    pieces = [(c, k == len(cue_chunks(sn)) - 1) for sn in sentences for k, c in enumerate(cue_chunks(sn))]
    total = sum(len(c) for c, _ in pieces) or 1
    mids = [(a + b) / 2 for a, b in gaps if start < (a + b) / 2 < end]
    cues, t, done = [], start, 0
    for i, (text, sentence_end) in enumerate(pieces):
        done += len(text)
        nxt = end if i == len(pieces) - 1 else start + (end - start) * done / total
        if sentence_end and i < len(pieces) - 1:
            near = [m for m in mids if abs(m - nxt) <= 0.8 and m > t + 0.3]
            if near:
                nxt = min(near, key=lambda m: abs(m - nxt))
        cues.append((t, nxt, text))
        t = nxt
    return cues


def write_srt(path: Path, scenes: list[dict], wavs: list[Path], durations: list[float]) -> int:
    """Subtitles from the approved words, timed by each scene's recording.
    Returns the number of cues."""
    out, at = [], 0.0
    for sc, wav, dur in zip(scenes, wavs, durations):
        gaps = silences(wav)
        length = wav_seconds(wav)
        start = next((b for a, b in gaps if a <= 0.05), 0.0)
        end = next((a for a, b in gaps if b >= length - 0.05 and a > start), length)
        for a, b, text in scene_cues(sc["narration"], start, end, gaps):
            out.append((at + a, at + b, text))
        at += dur
    path.write_text("".join(f"{i}\n{srt_time(a)} --> {srt_time(b)}\n{wrap_cue(t)}\n\n" for i, (a, b, t) in enumerate(out, 1)),
                    encoding="utf-8")
    return len(out)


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
            if sc.get("was") or sc.get("was_voice") or sc.get("opening") or sc["narration"] == o["narration"]:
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

    Each scene's "was" is its old number, or None for a new scene. A new
    scene with "was_voice" (its words are unchanged, only its picture is new)
    keeps that old scene's voice.
    """
    staged = {}
    for f in work.glob("scene_*.*"):
        m = re.match(r"scene_(\d+)\.(png|wav)$", f.name)
        tmp = f.with_name(f"_old_{f.name}")
        f.rename(tmp)
        if m:
            staged[(int(m.group(1)), m.group(2))] = tmp
    for sc in scenes:
        sc.pop("tries", None)  # their files are numbered by the old scenes
        sc.pop("improving", None)  # so is the drawing from before
        was = sc.pop("was", None)
        voice = sc.pop("was_voice", None)  # same words, new picture: keep the voice
        for ext in ("png", "wav"):
            old = was or (voice if ext == "wav" else None)
            src = staged.pop((old, ext), None) if old else None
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

# ---------- a recording as the narration (wbp from-audio) ----------

def _norm(w: str) -> str:
    import unicodedata
    w = unicodedata.normalize("NFD", w.lower())
    return re.sub(r"[^a-z0-9]", "", "".join(c for c in w if unicodedata.category(c) != "Mn"))


def narration_cuts(scenes: list[str], words: list[dict], duration: float) -> list[tuple[float, float]]:
    """Where each scene's words are in the recording: [(start, end)] that
    together cover it end to end, cut halfway through the pause between two
    scenes. The scene text may differ a little from what Whisper wrote (a
    word fixed by hand): the words that match place the cuts."""
    from difflib import SequenceMatcher

    toks, owner = [], []
    for i, text in enumerate(scenes):
        for w in text.split():
            if _norm(w):
                toks.append(_norm(w))
                owner.append(i)
    heard = [_norm(w["word"]) for w in words]
    at = {}  # scene token -> word index
    for blk in SequenceMatcher(None, toks, heard, autojunk=False).get_matching_blocks():
        for k in range(blk.size):
            at[blk.a + k] = blk.b + k
    first, last = [None] * len(scenes), [None] * len(scenes)
    for t, i in enumerate(owner):
        if t in at:
            j = at[t]
            first[i] = j if first[i] is None else first[i]
            last[i] = j
    # A scene none of whose words were found: placed by its share of the words.
    n_tok = max(1, len(toks))
    for i in range(len(scenes)):
        if first[i] is None:
            pos = [t for t, o in enumerate(owner) if o == i]
            lo, hi = (pos[0], pos[-1]) if pos else (0, 0)
            first[i] = min(len(words) - 1, round(lo / n_tok * len(words)))
            last[i] = min(len(words) - 1, max(first[i], round(hi / n_tok * len(words))))
    # The cut goes before the next scene's first word when that word was
    # found, else after this scene's last word when that one was.
    edge_first = {i: owner.index(i) in at for i in set(owner)}
    edge_last = {i: (len(owner) - 1 - owner[::-1].index(i)) in at for i in set(owner)}
    cuts = [0.0]
    for i in range(len(scenes) - 1):
        nxt = first[i + 1] if edge_first.get(i + 1) or not edge_last.get(i) else last[i] + 1
        nxt = min(max(nxt, 1), len(words) - 1)
        end, start = words[nxt - 1]["end"], words[nxt]["start"]
        cuts.append(round((end + start) / 2 if start >= end else start, 3))
    cuts.append(duration)
    return [(cuts[i], max(cuts[i + 1], cuts[i] + 0.3)) for i in range(len(scenes))]


def recording_of(job_dir: Path) -> Path | None:
    """The recording wbp from-audio keeps as the narration (narration.mp3, .m4a, .wav...), if any."""
    if not (job_dir / "narration.json").exists():
        return None
    return next((f for f in sorted(job_dir.glob("narration.*")) if f.suffix.lower() != ".json"), None)


def cut_narration(audio: Path, narration: dict, scenes: list[dict], work: Path) -> int:
    """scene_NN.wav for every scene that has none, cut out of the recording."""
    spans = narration_cuts([sc["narration"] for sc in scenes], narration["words"],
                           narration.get("duration") or narration["words"][-1]["end"])
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
    made = 0
    for sc, (a, b) in zip(scenes, spans):
        wav = work / f"scene_{sc['n']:02d}.wav"
        if wav.exists():
            continue
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{a:.3f}", "-to", f"{b:.3f}",
                        "-i", str(audio), "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(part_of(wav))],
                       check=True, env=env)
        part_of(wav).replace(wav)
        made += 1
    return made


# A render can be stopped at any moment, and the next one keeps every file it
# finds. So a file is made under another name and takes its own only once it
# is finished: what carries the real name is always whole.

def part_of(path: Path) -> Path:
    """Where `path` is made until it is finished (scene_01.part.wav)."""
    return path.with_name(f"{path.stem}.part{path.suffix}")


def write_json(path: Path, data: dict) -> None:
    text = json.dumps(data, indent=2, ensure_ascii=False)
    part_of(path).write_text(text)
    part_of(path).replace(path)


def copy_whole(src: Path, out: Path) -> None:
    shutil.copyfile(src, part_of(out))
    part_of(out).replace(out)


def write_wav(path: Path, pcm: bytes, pad_seconds: float = 0.35) -> float:
    """Write 16-bit mono PCM as a proper WAV (with real lengths), plus a short pause."""
    pcm = pcm + b"\x00\x00" * int(SAMPLE_RATE * pad_seconds)
    with wave.open(str(part_of(path)), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm)
    part_of(path).replace(path)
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


def tidy_drawing(png: Path) -> str:
    """Put right, without drawing again, what is only a matter of placing:
    a drawing too big for the page is made smaller on white, an off-white
    page is made white, and people cut off by the bottom edge end in a loose
    brush edge above it, as the image model itself often draws them. Most
    tries used to be thrown away for this. Says what it did, "" for nothing.
    A drawing that runs off the top or the sides (scenery, a filled page) is
    left as it is and fails the pixel test."""
    import numpy as np
    from PIL import Image

    if pixel_check(png)[0]:
        return ""
    with Image.open(png) as im:
        rgb = np.asarray(im.convert("RGB")).astype(np.float32)
    did = []
    gray = lambda a: a @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    h, w = rgb.shape[:2]
    b = max(4, min(h, w) // 40)
    paper = float(np.median(np.concatenate([gray(rgb)[:b, :b].ravel(), gray(rgb)[:b, -b:].ravel()])))
    if 225 <= paper < 250:
        rgb = np.clip(rgb * (254 / paper), 0, 255)
        did.append("whitened the page")
    ink = gray(rgb) < 240
    if max(ink[:b].mean(), ink[:, :b].mean(), ink[:, -b:].mean()) > 0.15:
        return ""
    if ink[-b:].mean() > 0.02:
        x = np.arange(w)
        depth = h * (0.035 + 0.012 * np.sin(x / w * 41) + 0.008 * np.sin(x / w * 97 + 1))
        rgb[np.arange(h)[:, None] >= (h - depth)[None, :]] = 255
        ink = gray(rgb) < 240
        did.append("ended the cut-off bottom in a loose edge")
    ys, xs = np.where(ink)
    if not len(ys):
        return ""
    y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    margin = 0.05
    k = min(1.0, w * (1 - 2 * margin) / (x1 - x0), h * (1 - 2 * margin) / (y1 - y0),
            (0.40 / max(float(ink.mean()), 1e-6)) ** 0.5)
    if k < 0.75:
        return ""  # a page filled with color, not a big drawing
    art = Image.fromarray(rgb.astype(np.uint8)).crop((x0, y0, x1, y1))
    art = art.resize((max(1, round(art.width * k)), max(1, round(art.height * k))), Image.LANCZOS)
    page = Image.new("RGB", (w, h), "white")
    page.paste(art, ((w - art.width) // 2, (h - art.height) // 2))
    page.save(png)
    did.append(f"made it smaller ({k:.0%})" if k < 0.995 else "centred it")
    return ", ".join(did)


def try_score(verdict: dict) -> int:
    """How good a try that passed the pixel test is, to keep the best one
    when none passes every check: the right subject first, then what the
    person would have to fix."""
    v = verdict.get("vision")
    if not v:
        return 0
    return (8 * bool(v.get("matches_scene")) + 4 * (not v.get("subject_wrong")) + 3 * (not v.get("has_text"))
            + 2 * (not v.get("wrong_motif")) + 2 * bool(v.get("line_art", True)) + 2 * bool(v.get("white_background"))
            + (not (v.get("problems") or "").strip()))


TRIES_KEPT = 8


def keep_try(work: Path, sc: dict, png: Path, verdict: dict, why: str, ok: bool) -> None:
    """Keep a try next to the scene, so the person can choose another one
    (wbp ui, Other tries) instead of drawing again."""
    name = f"scene_{sc['n']:02d}.try{verdict['seed']}.png"
    shutil.copyfile(png, work / name)
    tries = [t for t in sc.get("tries") or [] if t["file"] != name]
    tries.append({"file": name, "seed": verdict["seed"], "drawing": sc["drawing"], "why": "" if ok else why, "passed": ok})
    for t in tries[:-TRIES_KEPT]:
        (work / t["file"]).unlink(missing_ok=True)
    sc["tries"] = tries[-TRIES_KEPT:]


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

    def chat_json(self, model: str, messages: list[dict], schema: dict, num_ctx: int = 16384,
                  agent: str = "model", what: str = "", timeout: float = 600, max_tokens: int | None = None,
                  think: bool | None = None) -> dict:
        options = {"num_ctx": num_ctx, "temperature": 0.4, **({"num_predict": max_tokens} if max_tokens else {})}
        with step(agent, model, what):
            out = json.loads(
                self._post(
                    "/api/chat",
                    {"model": model, "stream": False, "format": schema, "messages": messages, "options": options,
                     **({"think": think} if think is not None else {})},
                    timeout=timeout,
                )
            )
        return json.loads(out["message"]["content"])

    def speak(self, model: str, voice: str | None, text: str) -> bytes:
        body = {"model": model, "input": text, "response_format": "pcm"}
        if voice:
            body["voice"] = voice
        with step("narrator", model, text[:80]):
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
        "for reference that says who they are, never their own name (\"the composer\", \"the young singer\", not \"Pedro\") and describe how to draw them in one or two "
        "sentences, the same way every time: age, build, skin, hair, one or two specific marks (a thin "
        "moustache, a gap in the teeth, glasses), and one ordinary, slightly worn outfit down to the shoes (a faded shirt "
        f"with a missing button, brown trousers, old sandals). {color}Describe them like ordinary people you would sit "
        "next to on a bus, never as beautiful, handsome or model-like. Real people from the story are drawn "
        "as simple cartoon characters, not as likenesses. Return an empty list if nobody recurs."
    )
    out = ol.chat_json(model, [{"role": "user", "content": prompt}], CAST_SCHEMA, agent="cast writer", what=title)
    cast = [{"name": c["name"].strip(), "look": c["look"].strip()} for c in out.get("characters", [])
            if c.get("name", "").strip() and c.get("look", "").strip()]
    return cast[:5]


# How to describe a picture so the image model draws it: shared by the
# storyboard writer and the art director. Each line answers a way real scenes
# failed (busts that filled the page, two men who came out as the same man, a
# loose instrument that ended up in someone's hands).
def picture_rules(cast: bool) -> str:
    """With a cast, people go by name and their clothes are added later."""
    know = ("by name" if cast else "one thing to know them by (a blue shirt, grey hair)")
    colors = "" if cast else " Two people in a scene never wear the same color."
    return (
        ("- A character on the list is called by exactly the name on the list and nothing else: \"the baker opens the "
           "door\", never \"the baker, a woman of 30 in an apron\", \"a woman of 30 (the baker)\", \"she wears an apron\" or "
           "her own name from the narration. Their age, hair and clothes are on the list already, and a second "
           "description draws somebody else.\n- Anybody who is not on the list: say what they are" if cast else
           "- Say what each person is") + ", with their age: \"a man of about 40\", \"an old woman\", \"a boy of 8\". Never \"a "
        "person\", \"someone\" or \"people\": the image model then picks for itself and draws adults as children. "
        "Everyone is an adult unless the story says they are young.\n"
        + ("" if cast else "- Where you name a shirt, blouse or jacket, name the trousers or skirt and the shoes too: the image model only "
           "draws people whole when it is told what is on their legs and feet.\n") +
        "- One moment, with one clear action that a viewer understands with the sound off. Feelings show in the face "
        "and the body (leaning in, chin up, mouth open, arms thrown wide).\n"
        "- One to three people, each seen whole from head to feet, small on the page. A crowd or a whole town is three "
        "or four small people close together, reacting.\n"
        f"- Describe the people one at a time: where each one is (on the left, on the right), {know}, and what they "
        f"are doing.{colors}\n"
        "- At most one object besides what the people hold or wear, and only if the story needs it. An instrument is "
        "always in the hands of the person playing it, one instrument each.\n"
        "- Plain everyday words for things that can be seen. Turn an abstract idea into something people do. Avoid "
        "words an image model can take for something else (\"a curling wave\" became a curling stone; say \"a tall "
        "breaking ocean wave\").\n"
        "- Say only what is in the picture, never what is missing from it.\n"
    )


WHO = r"(?:man|woman|person|boy|girl|lady|gentleman|guy)"
GARMENT = (r"(?:shirt|t-shirt|sweater|jacket|coat|blouse|dress|vest|apron|suit|uniform|robe|gown|skirt|trousers|pants|jeans|shorts|"
           r"overalls|cap|hat|scarf|shawl|cardigan|poncho|boots|shoes|sandals)")


def by_name(text: str, cast: list[dict]) -> str:
    """The cast by their names alone. Their looks are added from the cast, and
    gemma4 described them again in its own way, whatever it was told: an
    elderly man in a light blue shirt was also "a man of 50 in a green vest".
    It also shortened "Marta the baker" to "Marta", who was then drawn
    without her looks."""
    names = [c["name"] for c in cast]
    for name in names:
        # "Marta" and "the baker", where the cast has "Marta the baker".
        two = re.fullmatch(r"([A-Z][\w'-]+),? (the .+)", name)
        if two and not re.search(re.escape(name), text, re.IGNORECASE):
            for short in two.groups():
                if sum(bool(re.search(rf"\b{re.escape(short)}\b", n, re.IGNORECASE)) for n in names) == 1:
                    text, n = re.subn(rf"\b{re.escape(short)}\b(?!'s\b)", lambda _: name, text, flags=re.IGNORECASE if short.startswith("the") else 0)
                    if n:
                        break
    for name in sorted(names, key=len, reverse=True):
        called = re.escape(name)

        def put(hit: re.Match) -> str:
            first = hit.start() == 0 or re.search(r"[.!?]\s*$", text[:hit.start()])
            return name[0].upper() + name[1:] if first else name

        # "a man of about 70 (the old keeper)"
        text = re.sub(rf"\b(?:an?|the)\s+(?:(?!(?:an?|and|the)\b)[\w-]+\s+){{0,3}}{WHO}\b[^.,;()]*\({called}\)", put, text, flags=re.IGNORECASE)
        # "the neighbour, a man of 50 in a green vest, shouts". Not "the neighbour, a man of 50 and a girl of 6".
        said = rf",\s+an?\s+(?:(?!(?:an?|and|the)\b)[\w-]+\s+){{0,3}}{WHO}\s+(?:of|aged|in|with|wearing)\b(?:(?!\band\s+an?\s+(?:[\w-]+\s+){{0,3}}{WHO}\b)[^.,;()])*"
        text = re.sub(rf"({called}){said}(?:,(?!\s+and\b)|(?=[.;]))", r"\1", text, flags=re.IGNORECASE)
        # "the neighbour in a green vest"
        text = re.sub(rf"({called})\s+(?:in|wearing)\s+(?:an?|his|her)\s+(?:[\w-]+\s+){{0,3}}{GARMENT}\b", r"\1", text, flags=re.IGNORECASE)
    # "The old keeper sits. He wears a grey sweater."
    kept: list[str] = []
    for s in re.split(r"(?<=[.!?])\s+", text):
        worn = re.fullmatch(rf"(.+?) (?:wears?|(?:is|are) (?:wearing|dressed in)) ([^.]*\b{GARMENT}\b[^.]*)\.", s, re.IGNORECASE)
        if worn and not re.search(r"\b(?:and|while|as)\s+[\w-]+s\s+\w", worn.group(2)):
            about = worn.group(1).lower()
            # Whoever "he" is was named in the last sentence that names anybody.
            before = next((k for k in reversed(kept) if not re.match(r"(?:he|she|they)\b", k, re.IGNORECASE)), "")
            if about in (n.lower() for n in names) or (
                    about in ("he", "she", "they") and any(n.lower() in before.lower() for n in names)
                    and not re.search(rf"\b(?:an?|another|two|three)\s+(?:[\w-]+\s+){{0,3}}(?:{WHO}|men|women)\b", before, re.IGNORECASE)):
                continue
        kept.append(s)
    return " ".join(kept)


def people_lines(people: list[dict]) -> str:
    return "\n".join(f"- {x['who']}: {x['seen_as']}" for x in people)


def write_drawings(ol: Ollama, model: str, title: str, visual: str, scenes: list[str],
                   look: str = "sketch", motifs: list[str] | None = None,
                   cast: list[dict] | None = None, setting: str | None = None,
                   pictures: list[str] | None = None, people: list[dict] | None = None) -> list[dict]:
    """One drawing per scene: {"idea": what it must say, "drawing": str, "cast": [names of cast members in it]}.
    `people` ({"who", "seen_as"}) are the ones settled before, and gets the new ones.
    `pictures` are the story beats' "Picture:" lines, the writer's own idea
    for each scene, where there is one."""
    hint = lambda i: f"\n   (the script's picture for this scene: {pictures[i]})" if pictures and pictures[i] else ""
    numbered = "\n".join(f"{i + 1}. {s}{hint(i)}" for i, s in enumerate(scenes))
    if look == "color":
        how = (("Name the main color of each important object (for example a red suitcase), " if cast else
                "Name the main color of each important object or piece of clothing (for example a red dress, a yellow shirt), ")
               + "so the scene reads at a glance. People are expressive drawn with "
               "clear emotions. ")
    else:
        how = "Do not describe colors. "
    folk = [m for m in motifs or [] if people_motif(m)]
    motifs = [m for m in motifs or [] if not people_motif(m)]
    if folk:
        how += f"How people look here is added for you: {look_parts(folk[0].partition(':')[2])[0]}. "
    if motifs:
        how += ("These recurring objects are drawn the same way every time. Call each one by exactly its name (the "
                "words before the colon) and never describe it: its look is added for you.\n"
                + "\n".join(f"- {m}" for m in motifs) + "\n")
    if cast:
        how += ("These characters recur. Refer to them by these names only and never describe their clothes, "
                "colors or looks (that is added for you; a different shirt color would make them look like "
                "someone else). List in \"cast\" the names of the ones in each scene. A real person named in the "
                "narration who is not on this list is a different, separate figure, never one of these:\n"
                + "\n".join(f"- {c['name']}" for c in cast) + "\n")
    else:
        how += ("The image model does not know who anybody is: never write a person's name in a drawing, say what "
                "is seen (\"a man of about 40 in a blue shirt\"). First list in \"people\" everyone who appears in more than one "
                "scene: who they are in the story, and seen_as, the few words they are drawn by (man or woman, age, hair, one shirt and the trousers or skirt and shoes that go with it, each "
                "person a different one, and a hat if they have one). Use those same words in every scene they are in, "
                "also in scenes that speak of them without a name (\"two rivals\"). ")
        if people:
            how += "Already drawn in this video, always with these words:\n" + people_lines(people) + "\n"
    place = setting or "the place and culture of the story"
    prompt = (
        f'Video title: "{title}"\n\nLoose ideas from the script writer (written before the scenes were split, so they '
        f'do not match them one by one; use one only where it fits): {visual or "none"}\n\n'
        f"Narration, split into {len(scenes)} scenes:\n{numbered}\n\n"
        + ("Leave \"people\" empty. " if cast else "") +
        "You are the storyboard artist. Read the whole narration first: the drawings, one after another, tell "
        "one story. For every scene write:\n"
        "idea: in one short sentence, what the viewer must understand or feel in this scene, and what makes it "
        "different from the scene before.\n"
        "drawing: ONE simple whiteboard drawing that shows that idea, in two to four short sentences. Where the "
        "script gives a picture for a scene, draw that, made concrete.\n\n"
        f"Rules for every drawing:\n{picture_rules(bool(cast))}"
        "- Catch people in the middle of an action (he scratches out a line and stares at the page), never posing "
        "or presenting to the viewer. Nobody draws, writes or points at a board, a screen or the picture itself.\n"
        "- Change the arrangement from scene to scene: one person alone, two face to face, a small group.\n"
        f"- Clothes and objects belong to {place}.\n"
        "- Do not draw maps, flags or diagrams: show places and journeys through people and objects (a suitcase, "
        "a bus, a small airplane).\n\n"
        "Write everything in English, whatever the "
        f"narration's language. {how}"
        "No words, labels or numbers in the drawing. Do not describe the drawing style, the background "
        f"or the medium. Return exactly {len(scenes)} items with index 1 to {len(scenes)}."
    )
    names = {c["name"].lower(): c["name"] for c in cast or []}
    for _ in range(2):
        out = ol.chat_json(model, [{"role": "user", "content": prompt}], DRAWINGS_SCHEMA,
                           agent="storyboard writer", what=f"{len(scenes)} scenes")
        items = {}
        for x in out.get("scenes", []):
            d = x.get("drawing", "").strip()
            if not d:
                continue
            d = by_name(d, cast or [])
            listed = [names[n.strip().lower()] for n in x.get("cast") or [] if n.strip().lower() in names]
            # Also catch a name used in the text but left off the list.
            listed += [n for k, n in names.items() if k in d.lower() and n not in listed]
            items[int(x["index"])] = {"idea": (x.get("idea") or "").strip(), "drawing": d, "cast": listed}
        if all(i + 1 in items for i in range(len(scenes))):
            if people is not None and not cast:
                known = {x["who"].lower() for x in people}
                people += [{"who": x["who"].strip(), "seen_as": x["seen_as"].strip()} for x in out.get("people") or []
                           if x.get("who", "").strip() and x.get("seen_as", "").strip() and x["who"].strip().lower() not in known]
            return [items[i + 1] for i in range(len(scenes))]
    raise SystemExit(f"{model} did not return a drawing for every scene; run again, or edit scenes.json by hand")


def motif_pattern(key: str) -> str:
    """Match a motif's name in singular or plural, word by word:
    "sombrero vueltiao" also finds "sombreros vueltiaos"."""
    words = [re.escape(w) + r"(?:s|es)?" for w in key.split()]
    return r"\b" + r"\s+".join(words) + r"\b"


def motif_names(key: str) -> list[str]:
    """The names a motif is found by: the ones written in its key ("vallenato
    accordion|accordion"), and the last word of a name of two or more, its
    main noun ("vallenato accordion" is found in "a red accordion"; the
    art director does not always use the full name)."""
    names = [n.strip() for n in key.split("|") if n.strip()]
    heads = [n.split()[-1] for n in names if len(n.split()) > 1 and len(n.split()[-1]) > 3]
    return list(dict.fromkeys(names + heads))


def motif_name(m: str) -> str:
    """A motif's own name: "vallenato accordion" for "vallenato accordion|accordion: a small red ..."."""
    return m.partition(":")[0].split("|")[0].strip()


PEOPLE = re.compile(r"\b(man|men|woman|women|person|people|boys?|girls?|child|children|friends?|couple|crowd|figures?|"
                    r"musicians?|singers?|players?|dancers?|he|she|they)\b", re.IGNORECASE)
CHILD = re.compile(r"\b(boys?|girls?|child|children|childhood|kids?|bab(?:y|ies)|toddlers?|teen\w*|young|youth|sons?|daughters?|"
                   r"grandchild\w*|grandsons?|granddaughters?|pupils?|students?|school\w*|"
                   r"ni[ñn][oa]s?|ni[ñn]ez|infancia|beb[ée]s?|jov[eé]n(?:es)?|muchach[oa]s?|adolescentes?|hij[oa]s?|niet[oa]s?|"
                   r"alumn[oa]s?|estudiantes?|escuela|colegio)\b", re.IGNORECASE)
AGED = re.compile(r"\b(other|old|elderly|middle-aged|aged|adult|grown|\d+)\b", re.IGNORECASE)


def grown_ups(narration: str, drawing: str) -> bool:
    """A scene with people and no word of anybody young: they are adults."""
    return bool(PEOPLE.search(drawing)) and not CHILD.search(drawing) and not CHILD.search(narration)


def with_ages(text: str) -> str:
    """Each man, woman or person with an age, where the text gives none. The
    image model drew "a man jumps back with wide eyes" as a child and "a
    40-year-old man" as a man. Said once for all ("Everyone is an adult"), it
    added people nobody asked for."""
    text = re.sub(r"\b(man|woman|person) of (?:about |around )?(\d\d)\b", r"\2-year-old \1", text)

    def put(hit: re.Match) -> str:
        before = re.split(r"[.,;:()]|\b(?:an?|the|one|two|three|four|and|with|of)\b", text[:hit.start()], flags=re.IGNORECASE)[-1]
        after = re.match(r"\s*(?:of|aged|in (?:his|her|their))\s[^.,;)]{0,12}", text[hit.end():])
        if AGED.search(before) or (after and AGED.search(after.group())) or (after and re.search(r"(ties|teens)\b", after.group())):
            return hit.group()
        return ("adult " if hit.group().lower() == "people" else "40-year-old ") + hit.group().lower()

    new = re.sub(r"\b(man|men|woman|women|person|people)\b", put, text, flags=re.IGNORECASE)
    return new[:1].upper() + new[1:] if text[:1].isupper() else new


LEGS = re.compile(r"\b(trousers|pants|jeans|shorts|overalls|skirt|shoes|boots|sandals|sneakers|slippers|barefoot|bare feet|suit|uniform|"
                  r"robe|gown|legs|feet)\b", re.IGNORECASE)
WORN = re.compile(r"\b((?:in|wearing|wears) (?:an? |his |her |their )?(?:[\w-]+ ){0,3}?)(shirts?|t-shirts?|sweaters?|jackets?|coats?|blouses?|dress(?:es)?)\b"
                  r"(\s+and\s+(?=an?\s))?", re.IGNORECASE)


def to_the_feet(text: str) -> str:
    """Something on the legs and feet of everyone whose clothes are named
    only above them. The image model draws what it is told of: "a man in a
    blue shirt" ended at the waist or the chest in spite of FULL_LENGTH, and
    "a man in a blue shirt, long trousers and shoes" stands whole."""
    def put(hit: re.Match) -> str:
        start = max(text.rfind(c, 0, hit.start()) for c in ".;\n") + 1
        end = min((i for i in (text.find(c, hit.end()) for c in ".;\n") if i >= 0), default=len(text))
        if LEGS.search(text[start:end]):
            return hit.group()
        top = hit.group(2).lower()
        more = ["shoes"] if top.startswith("dress") else ["a long skirt" if top.startswith("blouse") else "long trousers", "shoes"]
        said = hit.group(1) + hit.group(2)
        return f"{said}, {', '.join(more)} and " if hit.group(3) else said + (", " + more[0] if len(more) > 1 else "") + " and shoes"

    return WORN.sub(put, text)


def people_motif(m: str) -> bool:
    """A motif that says how the channel's people look ("people: Caribbean
    people with..."), not an object. Listed with the objects to call "by
    exactly this name", it had the art director write "a person" for every
    man and woman, and the image model drew some of them as children."""
    return bool(re.fullmatch(r"people|persons?|everyone|everybody|characters?|men and women", motif_name(m), re.IGNORECASE))


def motif_in(m: str, text: str) -> bool:
    """Is this motif ("name: how it looks") in the text?"""
    if people_motif(m):
        return bool(PEOPLE.search(text))
    return any(re.search(motif_pattern(n), text, re.IGNORECASE) for n in motif_names(m.partition(":")[0]))


NEGATIVE = re.compile(r";|,\s*(?=(?:never|not|no|without)\b)", re.IGNORECASE)


def look_parts(look: str) -> tuple[str, list[str]]:
    """A motif's look split in what it is and what it must never be:
    ("a small red button accordion", ["never piano keys"]). An image model
    reads "never piano keys" as "piano keys", so it only gets the first;
    the checker gets both."""
    parts = [p.strip().rstrip(".") for p in NEGATIVE.split(look) if p.strip()]
    bad = [p for p in parts if re.match(r"(never|not|no|without)\b", p, re.IGNORECASE)]
    good = [p for p in parts if p not in bad]
    return ", ".join(good), bad


# Added to a scene's prompt after a try fails, so the next try is drawn
# differently (the same words with another seed fail the same way).
SMALLER = "Everything is drawn small in the middle of the page, with wide empty white space on every side; nothing touches the edges."
FEWER = "Only the one or two main things are drawn, small; no ground, no floor, no background and no extra objects."
OLDER = "Mature faces with lines around the eyes and mouth, small heads on tall adult bodies."
NO_TEXT = "There is no writing, no letters and no numbers anywhere."


def motif_fix(m: str) -> str:
    return f"Important: the {motif_name(m)} must look exactly like this: {look_parts(m.partition(':')[2])[0]}."


def prompt_fixes(sc: dict, verdict: dict, motifs: list[str]) -> list[str]:
    """What to add to the scene's prompt after this try failed."""
    fixes = list(sc.get("fixes") or [])
    why = verdict.get("pixels", "")
    v = verdict.get("vision") or {}
    if why.startswith(("edges are not white", "too little white")):
        fixes.append(FEWER if SMALLER in fixes else SMALLER)
    if v.get("has_text"):
        fixes.append(NO_TEXT)
    if v.get("wrong_age"):
        fixes.append(OLDER)
    for name in v.get("wrong_motifs") or []:
        m = next((m for m in motifs if motif_name(m) == name), None)
        if m:
            fixes.append(motif_fix(m))
    return list(dict.fromkeys(fixes))[-5:]


# Asked for only in the storyboard's rules, the image model still drew people
# from the waist up, filling the page. Said first in its own prompt, it works.
# It names nobody: "everyone is seen whole, standing or sitting" drew extra
# people, most of them sitting, in 6 of 8 pictures; these words in none of 8.
FULL_LENGTH = "Full-length view from head to shoes, with wide empty white space all around."
CLOSE = re.compile(r"\bclose[- ]?up\b|\b(face|hands?) only\b", re.IGNORECASE)


def spell_out(m: str, text: str) -> tuple[str, bool]:
    """A motif's name replaced by how it looks. A name can pull the image
    model to something else it knows better: with the same seed and the same
    description next to it, "sombrero vueltiao" drew a wide Mexican sombrero
    and "a woven hat, cream colored..." a narrow-brimmed one. A look that uses
    the name itself ("people: Caribbean people with...") is left for a line of
    its own, and so is an object called only by its main noun."""
    key, _, look = m.partition(":")
    good = look_parts(look)[0].strip()
    names = sorted((n.strip() for n in key.split("|") if n.strip()), key=len, reverse=True)
    if not good or not names or re.search(motif_pattern(names[0]), good, re.IGNORECASE):
        return text, False
    bare = re.sub(r"^(an?|the)\s+", "", good, flags=re.IGNORECASE)
    pattern = r"(?:\b(an?|the)\s+)?(?:" + "|".join(motif_pattern(n) for n in names) + ")"
    a = "an " if bare[0].lower() in "aeiou" else "a "

    def put(hit: re.Match) -> str:
        said = (hit.group(1) or "").lower()
        joined = re.search(r"\b(and|with|in)\s$", text[:hit.start()], re.IGNORECASE)  # "a yellow shirt and sombrero vueltiao"
        return ("the " if said == "the" else a if said or joined else "") + bare

    new = re.sub(pattern, put, text, flags=re.IGNORECASE)
    return new, new != text


def scene_prompt(sc: dict, cast: list[dict], style: str, motifs: list[str] | None = None) -> str:
    """What the image model gets: the drawing, with each character's looks
    right after their name (so they stay tied to what that person does), how
    any listed motif looks, and the style."""
    text = sc["drawing"]
    if not sc.get("hand"):
        text = by_name(text, [c for c in cast if c["name"] in (sc.get("cast") or [])])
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
    text = "\n".join([text, *extra])
    extra, listed = [], text
    spelled = set()
    for m in motifs or []:
        key, _, look = m.partition(":")
        good = look_parts(look)[0]
        if not (good and key.strip() and motif_in(m, listed)):
            continue
        text, done = spell_out(m, text)
        if done:
            spelled.add(motif_name(m))
        else:
            extra.append(f"How they look: {good}." if people_motif(m) else f"The {motif_name(m)} is {good}.")
    # What earlier failed tries taught (see prompt_fixes), for motifs only
    # when the motif is in this drawing, and never by a name spelled out above.
    for f in sc.get("fixes") or []:
        if f.startswith("Important: the "):
            m = next((m for m in motifs or [] if f.startswith(f"Important: the {motif_name(m)} ")), None)
            if m is None or not motif_in(m, listed):
                continue
            if motif_name(m) in spelled:
                f = f"Important, exactly like this: {look_parts(m.partition(':')[2])[0]}."
        extra.append(f)
    if grown_ups(sc.get("narration", ""), listed):
        if not sc.get("hand") and not sc.get("opening") and not sc.get("cast"):  # the cast's looks say their age
            text = with_ages(text)
        style = style.replace("natural body proportions", "natural adult body proportions")
    # A description the person wrote is drawn as written.
    if not sc.get("hand") and not sc.get("opening") and not CLOSE.search(listed) and (sc.get("cast") or PEOPLE.search(sc["drawing"])):
        text = f"{FULL_LENGTH}\n{to_the_feet(text)}"
    return text + "".join(f"\n{e}" for e in extra) + f"\n\n{style}"


def vision_check(ol: Ollama, model: str, png: Path, narration: str, drawing: str, look: str = "sketch",
                 motifs: list[str] | None = None) -> dict:
    img = base64.b64encode(png.read_bytes()).decode()
    q = (
        "This image is meant to be one scene of a whiteboard explainer video.\n"
        f"Narration during the scene: {narration}\nIntended drawing: {drawing}\n\n"
        "white_background: is the background plain pure white (no paper texture, gray, color or frame)?\n"
        + ("line_art: is everything drawn as a flat illustration, ink outlines with flat marker color fills, with no "
           "photographic, metallic or 3D-rendered object? Color fills, marker streaks and hatching for shadow are fine.\n" if look == "color" else
           "line_art: is everything drawn as flat marker line art, with no photographic, metallic or 3D-rendered object?\n") +
        "matches_scene: would a viewer recognize the main subject of the intended drawing while hearing the "
        "narration? Judge the overall idea only. A missing small detail, an arrow pointing another way, extra "
        "or missing decoration, or a different arrangement is fine and still counts as true.\n"
        "has_text: does it contain any letters, words or numbers?\n"
        "looks_like: in a few plain words, what the main object in the image actually is.\n"
        "subject_wrong: is the main object actually a different thing from the intended one (for example a "
        "curling stone where a breaking ocean wave was meant, a rock where a fish was meant)?\n"
        + ("motifs: look at each of these objects on its own, one entry each, in this order. name: its name as "
           "written. in_image: is it in the image? seen: in a few plain words, how it is actually drawn (its "
           "shape, the size of a brim, keys or buttons, colors). right: true only if what you see matches what "
           "it must look like and shows none of what it must never be. Be strict: a look-alike is wrong.\n"
           + "\n".join(motif_question(m) for m in motifs) + "\n"
           if motifs else "")
        + ("ages: for each person, from left to right, what they look like: a man, a woman, an old man, a teenager, "
           "a child. Judge the face and the size of the head against the body.\n"
           "wrong_age: is anybody who should be an adult drawn as a child or a teenager? Everyone here is an adult.\n"
           if grown_ups(narration, drawing) else "") +
        "problems: one short sentence on what is wrong, or empty. Leave it empty when all is fine."
    )
    v = ol.chat_json(model, [{"role": "user", "content": q, "images": [img]}], CHECK_SCHEMA,
                     agent="drawing checker", what=png.stem.split(".")[0].replace("_", " "))
    if v.get("wrong_age"):
        said = f"an adult is drawn as a child or a teenager ({v.get('ages', '').strip() or 'wrong age'})"
        v["problems"] = "; ".join(x for x in (v.get("problems", "").strip().rstrip("."), said) if x)
    return judge_motifs(v, motifs or [])


def motif_question(m: str) -> str:
    good, bad = look_parts(m.partition(":")[2])
    return f"- {motif_name(m)}: must look like {good}" + (f"; must never be: {'; '.join(b for b in bad)}" if bad else "")


def judge_motifs(v: dict, motifs: list[str]) -> dict:
    """wrong_motif from the answers for each object, and what is wrong with
    them in problems, so the art director and the next try know."""
    names = {motif_name(m).lower(): motif_name(m) for m in motifs}
    wrong = []
    for a in v.get("motifs") or []:
        name = names.get(str(a.get("name", "")).strip().lower())
        if name and a.get("in_image") and not a.get("right"):
            wrong.append((name, str(a.get("seen", "")).strip()))
    if wrong:
        v["wrong_motif"] = True
        said = "; ".join(f"the {n} is drawn as {seen or 'something else'}" for n, seen in wrong)
        v["problems"] = "; ".join(x for x in (v.get("problems", "").strip().rstrip("."), said) if x)
    v["wrong_motifs"] = [n for n, _ in wrong]
    return v


def pixel_advice(why: str) -> str:
    """A failed pixel test, said as something the art director can act on."""
    if why.startswith("edges are not white"):
        return f"{why}: the drawing ran off the edges of the frame; fewer or smaller things, with white space all around"
    if why.startswith("too little white"):
        return f"{why}: too much was drawn or filled in; fewer objects, smaller, no filled background"
    if why == "almost blank":
        return "almost blank: the main object was not drawn; name it more plainly"
    return why


def check_note(v: dict | None, pixels: str) -> str:
    """One line on a try, for the art director."""
    if not v:
        return pixel_advice(pixels)
    seen = f"it looks like {v['looks_like']}" if v.get("looks_like") else ""
    return "; ".join(x for x in (v.get("problems", "").strip(), seen) if x) or pixel_advice(pixels)


ART_DIRECTOR_WAIT = 150  # seconds


def nearby(scenes: list[dict], n: int, reach: int = 3) -> list[str]:
    """What the scenes around this one show, as first described when a
    rewrite may have lost the people."""
    return [next((r["from"] for r in x.get("rewrites") or [] if r.get("from")), x["drawing"])
            for x in scenes if x["n"] != n and abs(x["n"] - n) <= reach and not x.get("opening")]


def rewrite_drawing(ol: Ollama, model: str, sc: dict, seen: list[str], note: str = "", look: str = "sketch",
                    cast: list[dict] | None = None, motifs: list[str] | None = None,
                    people: list[dict] | None = None, others: list[str] | None = None) -> str:
    """The art director: a new description for a scene the image model drew
    badly, from what the checks saw and what the person asked for."""
    who = [c for c in cast or [] if c["name"] in (sc.get("cast") or [])]
    motifs = [m for m in motifs or [] if not people_motif(m)]
    seen = [x for x in seen if x]
    # What the scene set out to show: without it every rewrite drops a little
    # more, until a duel is "two people face each other".
    first = next((r["from"] for r in sc.get("rewrites") or [] if r.get("from")), sc["drawing"])
    # Asked for in an earlier round: still wanted in this one.
    asked = [x for x in dict.fromkeys(r.get("note", "") for r in sc.get("rewrites") or []) if x and x != note]
    tried = list(dict.fromkeys(r["from"] for r in sc.get("rewrites") or [] if r.get("from") and r["from"] not in (sc["drawing"], first)))
    prompt = (
        "You are the art director of a whiteboard explainer video. The image model drew this scene badly; "
        "write a new description for it.\n\n"
        f"Narration during the scene: {sc['narration']}\n"
        + (f"What the viewer must understand or feel: {sc['idea']}\n" if sc.get("idea") else "")
        + (f"The first description, for what the scene set out to show: {first}\n" if first != sc["drawing"] else "")
        + f"The description it was given: {sc['drawing']}\n"
        + ("What the checker saw in the drawings it made:\n" + "\n".join(f"- {x}" for x in seen[-6:]) + "\n" if seen else "")
        + ("Descriptions already tried, which also failed (write something different):\n"
           + "\n".join(f"- {x}" for x in tried[-4:]) + "\n" if tried else "")
        + ("Asked for before, and still wanted unless the new request says otherwise:\n"
           + "\n".join(f"- {x}" for x in asked[-3:]) + "\n" if asked else "")
        + (f"What the person making the video asks for, which comes before any rule below: {note}\n" if note else "")
        + ("The characters, whose looks the image model is given separately:\n"
           + "\n".join(f"- {c['name']}: {c['look']}" for c in who) + "\n"
           "Keep them by name and do not describe their looks or clothes: never dress them differently from "
           "this (no wedding dress, uniform or costume of your own), or the character checker will fail it.\n"
           if who else "")
        # Rewritten on its own, a scene lost what its people look like in the rest.
        + ("The people of this video and the words they are drawn by in every scene. Use the same words for the ones "
           "in this scene, never their names:\n" + people_lines(people) + "\n" if people and not who else "")
        + ("The other scenes, for who looks how: someone who is also in this one keeps the same age, hair and clothes:\n"
           + "\n".join(f"- {x}" for x in others) + "\n" if others and not people and not who else "")
        + ("This channel's recurring objects, whose looks the image model is given when their name is in the "
           "description. If one is in the scene, call it by exactly this name and do not describe it: "
           + "; ".join(motif_name(m) for m in motifs) + "\n" if motifs else "")
        + "\nKeep what the scene is about: who is in it, what they do to each other and what they feel. Do not just "
        "reorder the words or cut them down: solve what the checker saw by showing the same idea another way.\n"
        "- Crowded, or ran off the edges: take out objects first, then furniture, then people; never the action.\n"
        "- Something was held or placed wrong: leave that object out, or give it to someone who uses it.\n"
        "- People got mixed up: tell them apart by where they are" + ("" if who else " and shirt color") + ", or show one of them alone.\n"
        "- It keeps failing: pick another moment of the same idea.\n"
        f"\nRules, in two to four short sentences in English:\n{picture_rules(bool(who))}"
        "- Say which way arrows point. Nobody draws on or points at a board or screen. No words, labels or numbers "
        "in the drawing. Do not describe the style, the background or the medium."
        + (" Name the main color of each important object." if look == "color" else "")
    )
    # One to three sentences take gemma4 well under a minute; an answer that
    # takes longer is stuck, and waiting for it only costs time. No cap on its
    # length: gemma4 thinks first, and a cap can leave its answer empty.
    # One more go if it fails, without thinking: gemma4 thinking over a long
    # prompt can take longer than the wait, and answers in seconds without
    # it. Then the scene keeps its description, so a model that stalls (the
    # Mac short of memory) never stops the render.
    for attempt in (1, 2):
        try:
            out = ol.chat_json(model, [{"role": "user", "content": prompt}], REWRITE_SCHEMA,
                               agent="art director", what=f"scene {sc['n']}" + (f": {note}" if note else "")
                               + (" (quick answer)" if attempt == 2 else ""),
                               timeout=ART_DIRECTOR_WAIT, think=None if attempt == 1 else False)
            # gemma4 sometimes marks the names it was given: `vallenato accordion`.
            drawing = re.sub(r"[`*]", "", out.get("drawing") or "").strip()
            if drawing:
                return by_name(drawing, who)
            why = "an empty answer"
        except (OSError, ValueError, SystemExit) as e:
            why = str(e) or type(e).__name__
        print(f"  scene {sc['n']:02d}: the art director did not answer ({why})"
              + ("; asking again for a quick answer" if attempt == 1 else "; its description stays"))
    return sc["drawing"]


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

def voice_take(manifest: dict, ref_audio: str, seed: int | None, started: bool) -> int:
    """The seed a video is narrated from, kept in scenes.json. A video with
    scenes already spoken (started) goes on with its own, so a scene said
    again later sounds like the rest, whatever was tested since. Another
    voice, or a narration that starts over, takes the seed it is given, or
    draws one."""
    voice = Path(ref_audio or "").name
    take = manifest.get("voice_take") or {}
    if not (started and take.get("voice") == voice and isinstance(take.get("seed"), int)):
        take = {"voice": voice, "seed": seed if seed is not None else random.randrange(2**24)}
    manifest["voice_take"] = take
    return take["seed"]


def clone_voices(a, items: list[tuple[int, str, Path]], retry: dict[int, dict] | None = None) -> None:
    """Narrate (n, text, wav) items in the --ref-audio voice with local/tts_clone.py.
    retry: {n: {"seed_offset", "takes"}} for scenes the director sent back."""
    retry = retry or {}
    python = Path(os.path.expanduser(a.tts_python))
    if not python.exists():
        raise SystemExit(f"No Python at {python}. Create it (docs/mac-mini-local.md, \"A voice in another language\") or pass --tts-python.")
    if not a.ref_audio or not Path(a.ref_audio).exists():
        raise SystemExit("--tts clone needs --ref-audio: a WAV of the voice to use")
    if not a.ref_text:
        raise SystemExit("--tts clone needs --ref-text: what --ref-audio says, word for word")
    ref_text = Path(a.ref_text).read_text().strip() if a.ref_text.endswith(".txt") and Path(a.ref_text).exists() else a.ref_text
    job = {
        "engine": getattr(a, "tts_engine", "voxcpm2"), "model": a.tts_model, "takes": getattr(a, "tts_takes", 1),
        "seed": getattr(a, "tts_seed", None), "style": getattr(a, "tts_style", None),
        "mode": getattr(a, "tts_mode", "hifi"), "steps": getattr(a, "tts_steps", None), "master": getattr(a, "tts_master", True),
        "ref_audio": str(Path(a.ref_audio).resolve()), "ref_text": ref_text, "lang": a.lang,
        "items": [{"text": text, "out": str(part_of(wav.resolve())), **(retry.get(n) or {})} for n, text, wav in items],
    }
    names = {str(part_of(wav.resolve())): (n, wav) for n, _, wav in items}
    env = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}  # Whisper needs ffmpeg
    print(f"Narrating {len(items)} scenes in the cloned voice ({getattr(a, 'tts_engine', 'voxcpm2')}, {a.tts_model or 'default model'})...")
    proc = subprocess.Popen([str(python), str(CLONE_HELPER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    proc.stdin.write(json.dumps(job))
    proc.stdin.close()
    for line in proc.stdout:
        if line.startswith(AGENT_PREFIX):
            print(line.rstrip(), flush=True)  # the activity panel's lines, passed on
            continue
        if line.startswith("  retake: "):
            print(line.rstrip(), flush=True)  # a sentence the voice agents said again
            continue
        if not line.startswith("{"):
            continue  # mlx-audio's own progress output
        r = json.loads(line)
        n, wav = names[r["out"]]
        part_of(wav).replace(wav)
        print(f"  voice {n:02d}: {r['seconds']:.1f} s{r.get('note', '')}")
    err = proc.stderr.read()
    if proc.wait() != 0:
        for _, _, wav in items:
            part_of(wav).unlink(missing_ok=True)
        raise SystemExit(f"tts_clone.py failed:\n{err[-1500:]}")


# ---------- main ----------

def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Render an approved wbp script locally (Ollama + mflux + whiteboard-animator).")
    ap.add_argument("job_dir", type=Path, help="output/<id>, the folder that holds script.md")
    ap.add_argument("--ollama", default="http://localhost:11434")
    ap.add_argument("--model", default="gemma4:31b", help="Ollama model for drawing prompts and checks (needs image input)")
    ap.add_argument("--voice-model", default="phonon")
    ap.add_argument("--voice", default=None, help="a voice from `ollama show phonon`, e.g. Hugh; default: the model's own")
    ap.add_argument("--tts", default="phonon", choices=["phonon", "clone"], help="clone: speak in the voice of --ref-audio (VoxCPM2 or Qwen3-TTS, any language)")
    ap.add_argument("--tts-python", default="~/wbp-tts/bin/python", help="--tts clone: the Python that has mlx-audio")
    ap.add_argument("--tts-engine", default="voxcpm2", choices=["voxcpm2", "qwen3"], help="--tts clone: voxcpm2 keeps more of the speaker's accent; qwen3 the timbre only")
    ap.add_argument("--tts-mode", default="hifi", choices=["hifi", "continue"], help="--tts clone, voxcpm2: hifi also gives the recording as the voice to clone (closest voice); continue only continues it")
    ap.add_argument("--tts-steps", type=int, default=None, help="--tts clone, voxcpm2: diffusion steps, 4-30 (default 16)")
    ap.add_argument("--no-tts-master", dest="tts_master", action="store_false", help="--tts clone: level each clip but skip the EQ, de-esser and compressor")
    ap.add_argument("--tts-model", default=None, help="--tts clone: model repo; default depends on --tts-engine")
    ap.add_argument("--tts-takes", type=int, default=1, help="--tts clone: takes per scene; the one Whisper understands best is kept")
    ap.add_argument("--tts-seed", type=int, default=None, help="--tts clone: the same seed for every scene keeps the voice steady (wbp ui, Voice page)")
    ap.add_argument("--tts-style", default=None, help="--tts clone, voxcpm2: a delivery hint, such as \"con energía, contando una historia\"")
    ap.add_argument("--ref-audio", default=None, help="--tts clone: 5-25 s of clean speech in the voice to use")
    ap.add_argument("--ref-text", default=None, help="--tts clone: what --ref-audio says, or a .txt file with it")
    ap.add_argument("--lang", default="en", help="--tts clone: narration language code, e.g. es")
    ap.add_argument("--scene-words", type=int, default=None, help="narration words per scene (default 30, about 12 s; 40 for a recording, which runs long)")
    ap.add_argument("--quantize", type=int, default=8, choices=[4, 8])
    ap.add_argument("--image-model-path", default=None, help="a pre-quantized Z-Image Turbo repo or folder, e.g. filipstrand/Z-Image-Turbo-mflux-4bit")
    ap.add_argument("--steps", type=int, default=9)
    ap.add_argument("--look", default="sketch", choices=sorted(LOOKS), help="sketch: black marker line art; color: ink outlines with flat marker colour")
    ap.add_argument("--redraw-prompts", action="store_true", help="write a new cast and drawing descriptions for every scene (their drawings are redone; voices are kept)")
    ap.add_argument("--setting", default=None, help="where the stories happen, for lived-in details, e.g. \"the Colombian Caribbean coast\"")
    ap.add_argument("--motif", action="append", default=[], help="how to draw a recurring object, e.g. \"button accordion: round buttons, no piano keys\"; repeatable")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--rewrites", type=int, default=2, help="times the art director rewrites a scene that fails every try")
    ap.add_argument("--improve", type=int, action="append", default=[], help="scene number to improve: the art director rewrites its drawing and it is drawn again; repeatable")
    ap.add_argument("--improve-notes", default="", help='JSON {"scene": "note"}: scenes to improve, each with its own note (the director uses this)')
    ap.add_argument("--note", default="", help="with --improve: what to change, in your words (\"the arrow points up the hill\")")
    ap.add_argument("--tries", type=int, default=3, help="drawings per scene; if none passes, the best one that passed the pixel test is kept")
    ap.add_argument("--no-vision-check", action="store_true")
    ap.add_argument("--quality", default="high", choices=["low", "medium", "high"])
    ap.add_argument("--seed", type=int, default=1000)
    ap.add_argument("--subtitles-band", type=float, default=0.0,
                    help="burn the subtitles into the picture: each drawing is made smaller to leave this bottom part of the frame white (0.16 = 16%%) and the words are written there; 0 = no burnt subtitles (the .srt is written either way)")
    ap.add_argument("--loudness", type=float, default=-14.0, help="LUFS of the finished video (YouTube plays at -14); 0 leaves it")
    ap.add_argument("--draw-fraction", type=float, default=0.55, help="part of each scene spent drawing; the finished drawing stays for the rest")
    ap.add_argument("--draw-max", type=float, default=4.0, help="longest a drawing takes to appear, in seconds")
    ap.add_argument("--music-volume", type=float, default=0.25, help="background music level (local/music.m4a) when there is no sound.json, 0-1; it dips further while someone speaks")
    ap.add_argument("--music-root", type=Path, default=None, help="the channel folder that sound.json's library paths start from; default: two levels above job_dir")
    ap.add_argument("--library", type=Path, default=None, help="the music library, for the licence warning; default: <music-root>/music/library.json")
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

    # Licences first: a render with an unlicensed sound can't be uploaded.
    root = (a.music_root or a.job_dir.resolve().parent.parent).expanduser()
    sheet = load_cue_sheet(a.job_dir)
    old_scenes = json.loads(manifest_path.read_text())["scenes"] if manifest_path.exists() else []
    unlicensed = licence_warnings(sheet, a.job_dir, root, a.library or root / "music" / "library.json", old_scenes)
    if unlicensed:
        print("Warning: wbp upload will hold this video back until these have a licence:")
        for w in unlicensed:
            print(f"  - {w}")

    # 1-2. Scenes and drawing prompts. A scene whose narration and picture
    # are unchanged keeps its drawing, voice and check.
    if a.scene_words is None:
        a.scene_words = 40 if recording_of(a.job_dir) else 30
    planned = plan_scenes(script, a.scene_words, a.lang)
    key = lambda sc: (sc["narration"], sc.get("picture", ""))
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else None
    # Only a story (a script in beats) has people who recur. Asked for a cast,
    # an explainer gets invented ones ("the tourist"), and their detailed looks
    # turn the drawing into a photo of a person.
    story = bool(script.get("beats"))
    if manifest and a.redraw_prompts:
        # New cast and drawing descriptions for every scene; voices are kept.
        print("Rewriting the cast and every drawing description (--redraw-prompts)...")
        body_idx = [i for i, sc in enumerate(manifest["scenes"]) if not sc.get("opening")]
        body = [manifest["scenes"][i] for i in body_idx]
        cast = write_cast(ol, a.model, script["title"], [sc["narration"] for sc in body], a.look, a.setting) if story else []
        for c in cast:
            print(f"  {c['name']}: {c['look']}")
        people = []
        new = write_drawings(ol, a.model, script["title"], script["visual"], [sc["narration"] for sc in body],
                             a.look, a.motif, cast, a.setting, [sc.get("picture", "") for sc in body], people)
        manifest["cast"], manifest["people"] = cast, people
        for i, d in zip(body_idx, new):
            sc = manifest["scenes"][i]
            sc.update(idea=d["idea"], drawing=d["drawing"], cast=d["cast"], check=None)
            (work / f"scene_{sc['n']:02d}.png").unlink(missing_ok=True)
        write_json(manifest_path, manifest)
    if not manifest or [key(sc) for sc in manifest["scenes"]] != [key(sc) for sc in planned]:
        old = {key(sc): sc for sc in (manifest or {}).get("scenes", [])}
        old_words = {sc["narration"]: sc for sc in (manifest or {}).get("scenes", [])}
        # An existing cast is kept (and may have been edited by hand).
        cast = manifest.get("cast") if manifest and "cast" in manifest else None
        new_body = [sc for sc in planned if key(sc) not in old and not sc.get("opening")]
        fresh = {}
        people = list((manifest or {}).get("people") or [])
        if new_body:
            print(f"Writing drawing prompts for {len(new_body)} new scenes with {a.model}...")
            if cast is None and not story:
                cast = []
            if cast is None:
                print("Writing the cast: who recurs and how they look...")
                cast = write_cast(ol, a.model, script["title"], [sc["narration"] for sc in planned if not sc.get("opening")], a.look, a.setting)
                for c in cast:
                    print(f"  {c['name']}: {c['look']}")
            drawings = write_drawings(ol, a.model, script["title"], script["visual"], [sc["narration"] for sc in new_body],
                                      a.look, a.motif, cast, a.setting, [sc.get("picture", "") for sc in new_body], people)
            fresh = {key(sc): d for sc, d in zip(new_body, drawings)}
        manifest = {"title": script["title"], "cast": cast or [], "people": people,
                    **({"voice_take": manifest["voice_take"]} if manifest and manifest.get("voice_take") else {}), "scenes": []}
        for i, p in enumerate(planned):
            spec = {k: v for k, v in p.items() if k != "opening"}
            if key(p) in old:
                sc = {k: v for k, v in old[key(p)].items() if k != "opening"}
                sc.update(spec)
            elif p.get("opening"):
                sc = {**spec, "drawing": OPENING_DRAWING, "seed": a.seed - 100, "check": None}
            else:
                sc = {**spec, "idea": fresh[key(p)]["idea"], "drawing": fresh[key(p)]["drawing"], "cast": fresh[key(p)]["cast"], "seed": a.seed + i * 100, "check": None}
                if p["narration"] in old_words:
                    sc["was_voice"] = old_words[p["narration"]]["n"]
            sc["was"] = sc.get("n")
            sc["n"] = i + 1
            if p.get("opening"):
                sc["opening"] = p["opening"]
            manifest["scenes"].append(sc)
        split = split_old_voices(work, old, manifest["scenes"])
        reuse_scene_files(work, manifest["scenes"])
        for n, f in split.items():
            f.rename(work / f"scene_{n:02d}.wav")
        if split:
            print(f"Cut {len(split)} shorter scenes out of the existing narration (no new voice needed)")
        kept = sum(1 for sc in manifest["scenes"] if sc.get("was"))
        if kept:
            print(f"Kept {kept} unchanged scenes; making {len(planned) - kept} new ones")
    save = lambda: write_json(manifest_path, manifest)
    save()

    # What a stopped render left unfinished.
    for pattern in ("scene_*.part.*", "scenes.part.json", "sounds.part.json", "video.part.*", "scene_*.drawing.png", "scene_*.usable.png"):
        for f in work.glob(pattern):
            f.unlink()

    # 3. Narration. A recording of your own for the opening (wbp ui, Opening
    # box) is used as it is.
    own = work / "opening_voice.wav"
    for sc in manifest["scenes"]:
        wav = work / f"scene_{sc['n']:02d}.wav"
        if sc.get("opening") and own.exists() and not wav.exists():
            copy_whole(own, wav)
            print(f"  voice {sc['n']:02d}: your recording ({wav_seconds(wav):.1f} s)")
    # A recording of the whole narration (wbp from-audio): each scene's piece
    # is cut out of it, so nothing is spoken by a model.
    recording = recording_of(a.job_dir)
    if recording:
        made = cut_narration(recording, json.loads((a.job_dir / "narration.json").read_text()), manifest["scenes"], work)
        if made:
            print(f"Cut {made} scene(s) out of {recording.name}")
    missing = [sc for sc in manifest["scenes"] if not (work / f"scene_{sc['n']:02d}.wav").exists()]
    if a.tts == "clone":
        if missing:
            # A scene the director sent back is spoken again from new seeds, with more takes.
            retry = {sc["n"]: {"seed_offset": 100 * sc["voice_retry"], "takes": min(6, getattr(a, "tts_takes", 1) + 2 * sc["voice_retry"])}
                     for sc in missing if sc.get("voice_retry")}
            spoken = [sc for sc in manifest["scenes"] if not (sc.get("opening") and own.exists())]
            a.tts_seed = voice_take(manifest, a.ref_audio, a.tts_seed, started=any(sc not in missing for sc in spoken))
            save()
            clone_voices(a, [(sc["n"], sc["narration"], work / f"scene_{sc['n']:02d}.wav") for sc in missing], retry)
    else:
        for sc in missing:
            secs = write_wav(work / f"scene_{sc['n']:02d}.wav", ol.speak(a.voice_model, a.voice, sc["narration"]))
            print(f"  voice {sc['n']:02d}: {secs:.1f} s")
        ol.unload(a.voice_model)

    # Improve on request (wbp ui's Improve button, or the director): the art
    # director rewrites the scene's drawing from what the check sees in it and
    # the note (the person's words, or what the final reviewer found).
    notes = {int(k): str(v) for k, v in json.loads(a.improve_notes or "{}").items()}
    improved_from = {}  # scene -> the description its old drawing was made from
    a.improve = sorted(set(a.improve) | set(notes))
    for n in a.improve:
        sc = next((x for x in manifest["scenes"] if x["n"] == n), None)
        if sc is None:
            raise SystemExit(f"There is no scene {n}")
        png = work / f"scene_{n:02d}.png"
        seen = []
        if png.exists() and not a.no_vision_check:
            seen.append(check_note(vision_check(ol, a.model, png, sc["narration"], sc["drawing"], a.look,
                                                [m for m in a.motif if motif_in(m, sc["drawing"])]), ""))
        print(f"Improving scene {n:02d}{f' ({notes.get(n, a.note)})' if notes.get(n, a.note) else ''}...")
        old = sc["drawing"]
        note = notes.get(n, a.note)
        sc["drawing"] = rewrite_drawing(ol, a.model, sc, seen, note, a.look, manifest.get("cast") or [], a.motif,
                                        manifest.get("people"), nearby(manifest["scenes"], n))
        sc.setdefault("rewrites", []).append({"from": old, "why": seen, "note": note})
        sc.pop("hand", None)  # Improve hands it back to the art director
        sc["check"] = None
        if png.exists():
            png.replace(work / f"scene_{n:02d}.before.png")
            # Kept until the scene has its new drawing: if this render is
            # stopped, the next one still knows what to go back to.
            sc["improving"] = {"from": old}
            save()
        print(f"  new drawing: {sc['drawing']}")
    if a.improve:
        save()
    # Improved now, or in a render that was stopped: if no try is usable, the
    # picture from before stays. The same goes for a description the person
    # wrote on the page (wbp ui), which is drawn as written.
    for sc in manifest["scenes"]:
        n = sc["n"]
        if (work / f"scene_{n:02d}.png").exists():
            sc.pop("improving", None)  # it has its drawing (the person's own image, say)
        elif sc.get("improving"):
            improved_from[n] = sc["improving"]["from"]
        if (sc.get("hand") and n not in improved_from and (work / f"scene_{n:02d}.before.png").exists()
                and not (work / f"scene_{n:02d}.png").exists()):
            improved_from[n] = next((r["from"] for r in reversed(sc.get("rewrites") or []) if r.get("from")), sc["drawing"])

    # 4-5. Drawings, checked and redrawn. A scene that fails every try goes to
    # the art director, who rewrites it from what the checks saw, up to
    # --rewrites times.
    todo = [sc for sc in manifest["scenes"] if not (work / f"scene_{sc['n']:02d}.png").exists()]
    if todo:
        ol.unload(a.model)
        print(f"Loading Z-Image Turbo (first run downloads the weights)...")
        drawer = Drawer(a.quantize, a.image_model_path, a.steps, a.width, a.height)
        unusable = []
        # Each time a scene is improved, new seeds: the same words with the
        # same seeds draw the very same picture.
        new_seeds = {sc["n"]: 100 * len(sc.get("rewrites") or []) for sc in todo}

        best: dict[int, tuple[int, dict, str]] = {}

        def draw_tries(sc: dict, rnd: int, seen: list[str], png: Path, usable: Path) -> bool:
            """Up to --tries drawings of one description; True when one passes every check.
            The best try that passed the pixel test is copied to `usable`, with
            its verdict and description in best[n]."""
            # A motif drawn wrong in any scene, in this render or an earlier
            # one, is stressed from the first try in every scene that has it.
            for m in a.motif:
                if motif_name(m) in (manifest.get("motif_trouble") or []) and motif_in(m, sc["drawing"]):
                    sc["fixes"] = list(dict.fromkeys([*(sc.get("fixes") or []), motif_fix(m)]))[-5:]
            for attempt in range(1, a.tries + 1):
                seed = sc["seed"] + new_seeds.get(sc["n"], 0) + 10 * rnd + attempt - 1
                with step("illustrator", "Z-Image Turbo", f"scene {sc['n']}, try {attempt}"):
                    drawer.draw(scene_prompt(sc, manifest.get("cast") or [], LOOKS[a.look], a.motif), seed, png)
                tidied = tidy_drawing(png)
                if tidied:
                    print(f"  scene {sc['n']:02d}: {tidied}")
                ok, why = pixel_check(png)
                fits_page = ok
                verdict = {"seed": seed, "pixels": why}
                if ok and not a.no_vision_check:
                    v = vision_check(ol, a.model, png, sc["narration"], sc["drawing"], a.look,
                                     [m for m in a.motif if motif_in(m, sc["drawing"])])
                    verdict["vision"] = v
                    # The opening's drawing illustrates the song, not the verse's words.
                    fits = v["matches_scene"] or bool(sc.get("opening"))
                    ok = (v["white_background"] and v.get("line_art", True) and fits and not v["has_text"]
                          and not v.get("wrong_motif") and not v.get("subject_wrong") and not v.get("wrong_age"))
                    # A scene someone asked to improve passes only when the
                    # checker finds nothing wrong at all ("the chair is not
                    # empty" is the very thing they wanted changed).
                    if ok and sc["n"] in a.improve and v.get("problems", "").strip():
                        ok = False
                    why = v.get("problems") or why
                seen.append(check_note(verdict.get("vision"), why))
                if not ok:
                    before = list(sc.get("fixes") or [])
                    sc["fixes"] = prompt_fixes(sc, verdict, a.motif)
                    for n in (verdict.get("vision") or {}).get("wrong_motifs") or []:
                        manifest["motif_trouble"] = list(dict.fromkeys([*(manifest.get("motif_trouble") or []), n]))
                    if sc["fixes"] != before:
                        print(f"  scene {sc['n']:02d}: next try adds: {' '.join(f for f in sc['fixes'] if f not in before)}")
                sc["check"] = {**verdict, "passed": ok, "attempts": attempt, "round": rnd}
                if fits_page:
                    if not sc.get("opening"):  # its title is written on it later
                        keep_try(work, sc, png, verdict, why, ok)
                    score = try_score(verdict)
                    if sc["n"] not in best or score >= best[sc["n"]][0]:
                        best[sc["n"]] = (score, dict(sc["check"]), sc["drawing"])
                        shutil.copyfile(png, usable)
                save()
                print(f"  draw {sc['n']:02d} try {attempt}: {'ok' if ok else 'redo'} ({why})")
                if ok:
                    return True
            return False

        for sc in todo:
            # Tries are drawn here; the scene's own file appears only when its
            # drawing is settled, so a stopped render draws the scene again
            # instead of keeping a try nobody accepted.
            final = work / f"scene_{sc['n']:02d}.png"
            png = work / f"scene_{sc['n']:02d}.drawing.png"
            # The best try that passed the pixel test: kept if no try passes
            # every check, because the animator can still trace it.
            usable = work / f"scene_{sc['n']:02d}.usable.png"
            usable.unlink(missing_ok=True)
            seen: list[str] = []
            # The opening illustrates the song; a description the person wrote
            # is theirs: neither goes to the art director.
            rounds = 1 if sc.get("opening") or sc.get("hand") else a.rewrites + 1
            passed = False
            for rnd in range(rounds):
                if rnd:
                    old = sc["drawing"]
                    sc["drawing"] = rewrite_drawing(ol, a.model, sc, seen, notes.get(sc["n"], a.note) if sc["n"] in a.improve else "",
                                                    a.look, manifest.get("cast") or [], a.motif,
                                                    manifest.get("people"), nearby(manifest["scenes"], sc["n"]))
                    if sc["drawing"] == old:
                        break  # no new words: drawing the same ones again would fail the same way
                    sc.setdefault("rewrites", []).append({"from": old, "why": seen[-a.tries:]})
                    save()
                    print(f"  scene {sc['n']:02d}: the art director rewrote it: {sc['drawing']}")
                passed = draw_tries(sc, rnd, seen, png, usable)
                if passed:
                    break
            if not passed:
                before = work / f"scene_{sc['n']:02d}.before.png"
                if not usable.exists() and sc["n"] in improved_from and before.exists():
                    # Improving it made nothing usable: the old drawing stays,
                    # so the video (and the director) can carry on.
                    png.rename(work / f"scene_{sc['n']:02d}.rejected.png")
                    copy_whole(before, final)
                    sc["drawing"] = improved_from[sc["n"]]
                    sc.pop("improving", None)
                    sc["check"] = {"passed": False, "attempts": 0,
                                   "pixels": "the improved drawings were never usable; kept the one from before"}
                    save()
                    print(f"  scene {sc['n']:02d}: no new try was usable; kept the drawing from before")
                    continue
                if not usable.exists():
                    # Gray, textured or photo-like on every try: animating it
                    # would make a bad video, so stop before animating.
                    png.rename(work / f"scene_{sc['n']:02d}.rejected.png")
                    unusable.append(sc["n"])
                    print(f"  scene {sc['n']:02d}: no try passed the pixel test; set aside as scene_{sc['n']:02d}.rejected.png")
                    continue
                usable.replace(png)
                # The verdict and words of the picture kept, not of the last try.
                _, sc["check"], sc["drawing"] = best[sc["n"]]
                save()
                print(f"  scene {sc['n']:02d}: kept the best try; look at {final} before uploading")
            usable.unlink(missing_ok=True)
            if sc.get("opening"):
                caption(png, sc["opening"]["song"], sc["opening"]["composer"])
                print(f"  scene {sc['n']:02d}: wrote \"{sc['opening']['song']}\" and {sc['opening']['composer']} on the board")
            png.replace(final)
            if sc.pop("improving", None):
                save()
        if unusable:
            raise SystemExit(
                f"No usable drawing for scene(s) {unusable}: every try was gray, textured or photo-like. "
                f"Rewrite their \"drawing\" in {manifest_path} with fewer, simpler objects (or raise --tries), "
                "then run again. The voice and the other drawings are kept.")

    # 6. Animate and join. A cue sheet (wbp sound) plans the music beat by
    # beat; without one, local/music.m4a plays under everything.
    try:
        import whiteboard_animator  # noqa: F401
    except ImportError:
        raise SystemExit("whiteboard-animator is not installed in this Python. See docs/mac-mini-local.md, step 6.")
    # Made as video.part.mp4: "Use this video" and the final check take
    # video.mp4, so it appears only when its sound and subtitles are done.
    # The one from before stays until then, with its own subtitles and sounds.
    video, srt, sounds = work / "video.mp4", work / "video.srt", work / "sounds.json"
    out = part_of(video)
    music = work / "music.m4a"
    for f in work.glob("pad_*.wav"):
        f.unlink()
    pads = interludes(sheet, manifest["scenes"], a.job_dir, root) if sheet else {}
    audio = {}
    for sc in manifest["scenes"]:
        wav = work / f"scene_{sc['n']:02d}.wav"
        if pads.get(sc["n"]):
            pad_wav(wav, work / f"pad_{sc['n']:02d}.wav", pads[sc["n"]])
            wav = work / f"pad_{sc['n']:02d}.wav"
        audio[sc["n"]] = wav
    clipped = any(sc.get("clip") for sc in manifest["scenes"])
    extras = bool(sheet and (sheet.get("bed") or any(b.get("cue") for b in sheet.get("beats", [])))) or (not sheet and music.exists()) or clipped
    voice_only = work / "video_voice.mp4" if extras else out
    band = min(max(a.subtitles_band, 0.0), 0.3)
    frames = {}
    for sc in manifest["scenes"]:
        png = work / f"scene_{sc['n']:02d}.png"
        if band:
            # Room under the drawing for the subtitles, burnt in after the mix.
            from burn_subtitles import make_room
            frames[sc["n"]] = work / f"frame_{sc['n']:02d}.png"
            make_room(png, frames[sc["n"]], band)
        else:
            frames[sc["n"]] = png
    print(f"Animating (each drawing takes {a.draw_fraction:.0%} of its scene, at most {a.draw_max:g} s)...")
    durations = paced_render_video(
        [(frames[sc["n"]], audio[sc["n"]]) for sc in manifest["scenes"]],
        voice_only, a.quality, a.draw_fraction, a.draw_max,
    )
    if not durations or len(durations) != len(manifest["scenes"]):
        durations = [wav_seconds(audio[sc["n"]]) for sc in manifest["scenes"]]
    n_cues = write_srt(part_of(srt), manifest["scenes"], [audio[sc["n"]] for sc in manifest["scenes"]], durations)
    print(f"Subtitles: {n_cues} cues -> {srt}")
    layers, ledger = [], []
    if sheet:
        layers, ledger = sheet_layers(sheet, manifest["scenes"], durations, pads, a.job_dir, root)
        if music.exists() and not any(e["where"] == "job" and e["file"] == "music.m4a" for e in ledger):
            print("  local/music.m4a is not in sound.json, so it is left out")
    elif music.exists():
        layers.append({"file": music, "at": 0.0, "length": None, "volume": a.music_volume, "loop": True, "fade_in": 2.0, "fade_out": 3.0})
        ledger.append({"file": "music.m4a", "where": "job", "use": "bed"})
    clips = scene_clips(work, manifest["scenes"], durations)
    layers += [{"file": f, "at": at, "length": dur, "volume": vol, "fade_out": 0.6} for f, at, dur, vol in clips]
    for sc in manifest["scenes"]:
        c = sc.get("clip")
        if c and (work / c["file"]).exists():
            ledger.append({"file": c["file"], "where": "job", "use": f"scene {sc['n']}", "from": f"uploads/{c.get('source', '')}.m4a"})
    if extras:
        print(f"Mixing in {len(layers)} sound layer(s){f' with {len(pads)} interlude(s)' if pads else ''}...")
        mix_layers(voice_only, out, layers)
    # What the mix holds, for the rights check at upload (src/music.js).
    write_json(part_of(sounds), {"sounds": ledger, "cueSheet": bool(sheet)})
    if a.loudness:
        normalize_loudness(out, a.loudness)
    if band and n_cues:
        from burn_subtitles import burn
        burnt = work / "video.burning.mp4"
        burn(out, part_of(srt), burnt, band=band)
        burnt.replace(out)
        print(f"Subtitles written under the drawings ({band:.0%} of the frame)")
    for f in (sounds, srt, video):
        part_of(f).replace(f)
    flagged = [sc["n"] for sc in manifest["scenes"] if sc.get("check") and not sc["check"]["passed"]]
    print(f"\nDone in {(time.time() - t0) / 60:.1f} min: {video}")
    if flagged:
        print(f"Scenes that never passed the check: {flagged}. Watch them, or delete their png and run again.")
    if unlicensed:
        print(f"Not uploadable yet: {len(unlicensed)} sound(s) without a licence (listed at the start).")
    print(f"Watch it, then: wbp attach {job_id} {video}")


if __name__ == "__main__":
    main(sys.argv[1:])
