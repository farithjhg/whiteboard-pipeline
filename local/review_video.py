#!/usr/bin/env python3
"""The last check before a person watches a rendered video.

    ~/wbp-tts/bin/python local/review_video.py output/<id> [--no-vision]

Runs in the Python that has mlx-whisper (the one that clones the voice). The
same checks serve every channel: the language, the words not to flag and the
loudness target come from the channel's "agents" settings (see check.js).
Writes output/<id>/local/review.json and prints what it found:

- voice:   each scene's narration heard back with Whisper and compared word by
           word with the script, so a skipped, added or mispronounced word
           ("Valedupar" for "Valledupar") is caught with its scene and time;
           words Whisper was unsure of are listed to listen to.
- sound:   loudness and peaks of the finished video (YouTube plays at about
           -14 LUFS), and long silences.
- picture: the video is as long as its scenes; drawings that never passed
           their check; and, with Ollama's vision model, every recurring
           character looked at again: drawn twice in one scene, or with the
           wrong hair or clothes.

Problems come in two kinds: "fix" (the video should not go out like this) and
"listen"/"look" (worth a person's attention). It passes with no "fix".
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from tts_clone import number_es, spoken_es  # noqa: E402
from agentlog import step  # noqa: E402

WHISPER = "mlx-community/whisper-large-v3-turbo"
ENV = {**os.environ, "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}


# ---------- voice ----------

# What differs between languages lives here; everything else is the same for
# every channel. A language without an entry is compared on plain letters, and
# numbers written in digits on one side are not judged.
def _es_sounds(w: str) -> str:
    """Latin American Spanish: spellings Whisper picks for the same sound
    (Geles / Gélez, Monchy / Monchi) are the same word. ll and l stay apart on
    purpose: "Valedupar" for "Valledupar" is what this should catch."""
    w = w.replace("z", "s").replace("v", "b").replace("ce", "se").replace("ci", "si")
    w = re.sub(r"(?<=.)y$", "i", w)  # "y" alone stays
    return re.sub(r"(?<!c)h(?=[aeiou])", "", w)  # the h in "ch" is a sound: chico is not cico


LANGS = {
    "es": {"spoken": spoken_es, "number": number_es, "sounds": _es_sounds},
}


def lang_of(lang: str | None) -> dict:
    return LANGS.get((lang or "").split("-")[0].lower(), {})


def sound_key(word: str, lang: str | None = "es") -> str:
    """A word reduced to how it sounds, so a spelling choice is not taken for a
    different word."""
    import unicodedata
    L = lang_of(lang)
    w = word.lower()
    if L.get("number"):
        w = re.sub(r"\d+", lambda m: L["number"](int(m.group())).replace(" ", ""), w)
    w = unicodedata.normalize("NFD", w)
    w = "".join(c for c in w if unicodedata.category(c) != "Mn")
    w = re.sub(r"[^a-z0-9]", "", w)
    return L["sounds"](w) if L.get("sounds") else w


def tokens(text: str, lang: str | None = "es") -> list[str]:
    spoken = lang_of(lang).get("spoken", lambda t: t)
    return [w for w in spoken(text).split() if sound_key(w, lang)]


def compare(expected: str, heard: list[dict], unsure: float = 0.5, lang: str | None = "es",
            ignore: tuple[str, ...] = ()) -> list[dict]:
    """Differences between the script and what Whisper heard.

    heard: [{"word", "start", "probability"}] from Whisper.
    ignore: words the channel does not want flagged (ones Whisper mishears).
    Returns [{"kind": "missing"|"extra"|"changed"|"unsure", "said", "want", "at"}].
    """
    want = tokens(expected, lang)
    got = [w for w in heard if sound_key(w["word"], lang)]
    a = [sound_key(w, lang) for w in want]
    b = [sound_key(w["word"], lang) for w in got]
    skip = {sound_key(w, lang) for x in ignore for w in x.split()}
    digits = re.compile(r"\d")
    out = []
    sm = SequenceMatcher(None, a, b, autojunk=False)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        at = got[j1]["start"] if j1 < len(got) else (got[-1]["end"] if got else 0.0)
        said = " ".join(w["word"].strip() for w in got[j1:j2])
        meant = " ".join(want[i1:i2])
        if op == "delete":
            # "bola a esto" is said "bolaesto": a lone vowel word merges with
            # the same vowel next to it (sinalefa); that is not a skip.
            if i2 - i1 == 1 and a[i1] in ("a", "e", "o", "y", "u") and (
                    (i1 > 0 and a[i1 - 1].endswith(a[i1].replace("y", "i"))) or
                    (i2 < len(a) and a[i2].startswith(a[i1].replace("y", "i")))):
                continue
            # Ignored words are taken out of the group; the rest is still reported.
            left = [w for w, k in zip(want[i1:i2], a[i1:i2]) if k not in skip]
            if not left:
                continue
            out.append({"kind": "missing", "said": "", "want": " ".join(left), "at": at})
        elif op == "insert":
            left = [w["word"].strip() for w, k in zip(got[j1:j2], b[j1:j2]) if k not in skip]
            if not left:
                continue
            out.append({"kind": "extra", "said": " ".join(left), "want": "", "at": at})
        elif op == "replace":
            # Whisper joining or splitting words ("a el" / "al") is not an error.
            if "".join(a[i1:i2]) == "".join(b[j1:j2]):
                continue
            # Digits against words in a language without number words: not judged.
            if bool(digits.search("".join(a[i1:i2]))) != bool(digits.search("".join(b[j1:j2]))):
                continue
            if skip:
                wa = [k for k in a[i1:i2] if k not in skip]
                wb = [k for k in b[j1:j2] if k not in skip]
                # What Whisper wrote in place of an ignored word is its way of
                # hearing it ("padre le" for "Párele"): fine when nothing else
                # was meant there.
                if not wa or "".join(wa) == "".join(wb):
                    continue
                meant = " ".join(w for w, k in zip(want[i1:i2], a[i1:i2]) if k not in skip)
                said = " ".join(w["word"].strip() for w, k in zip(got[j1:j2], b[j1:j2]) if k not in skip)
            out.append({"kind": "changed" if meant and said else "missing" if meant else "extra", "said": said, "want": meant, "at": at})
        else:
            for w in got[j1:j2]:
                if w.get("probability", 1.0) < unsure and sound_key(w["word"], lang) not in skip:
                    out.append({"kind": "unsure", "said": w["word"].strip(), "want": "", "at": w["start"]})
    return out


def voice_problems(n: int, diffs: list[dict]) -> list[dict]:
    out = []
    for d in diffs:
        t = f"{d['at']:.1f} s"
        if d["kind"] == "changed":
            out.append({"area": "voice", "scene": n, "severity": "fix",
                        "text": f"says \"{d['said']}\" instead of \"{d['want']}\" (at {t})"})
        elif d["kind"] == "missing":
            out.append({"area": "voice", "scene": n, "severity": "fix", "text": f"skips \"{d['want']}\" (at {t})"})
        elif d["kind"] == "extra":
            # One stray word is usually Whisper hearing a breath; more is the voice adding.
            sev = "fix" if len(d["said"].split()) > 1 else "listen"
            out.append({"area": "voice", "scene": n, "severity": sev, "text": f"adds \"{d['said']}\" (at {t})"})
        else:
            out.append({"area": "voice", "scene": n, "severity": "listen",
                        "text": f"\"{d['said']}\" may be unclear (at {t})"})
    return out


def hear(wav: Path, lang: str | None = None) -> list[dict]:
    import mlx_whisper
    with step("listener", "Whisper", wav.stem.replace("_", " ")):
        r = mlx_whisper.transcribe(str(wav), path_or_hf_repo=WHISPER, language=(lang or None), word_timestamps=True,
                                   condition_on_previous_text=False)
    return [w for s in r.get("segments", []) for w in s.get("words", [])]


# ---------- sound ----------

def loudness(video: Path) -> dict:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(video), "-vn", "-af", "ebur128=peak=true",
                        "-f", "null", "-"], capture_output=True, text=True, env=ENV)
    tail = r.stderr[r.stderr.rfind("Summary:"):]
    lufs = re.search(r"I:\s+(-?[\d.]+) LUFS", tail)
    peak = re.search(r"Peak:\s+(-?[\d.]+|-inf) dBFS", tail)
    return {"lufs": float(lufs.group(1)) if lufs else None,
            "peak": float(peak.group(1)) if peak and peak.group(1) != "-inf" else None}


def silences(video: Path, longest: float = 2.5) -> list[tuple[float, float]]:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(video), "-vn", "-af", f"silencedetect=noise=-50dB:d={longest}",
                        "-f", "null", "-"], capture_output=True, text=True, env=ENV)
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", r.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", r.stderr)]
    return list(zip(starts, ends))


def sound_problems(level: dict, quiet: list[tuple[float, float]], length: float, target: float = -14.0) -> list[dict]:
    out = []
    lufs, peak = level.get("lufs"), level.get("peak")
    if lufs is None:
        out.append({"area": "sound", "scene": None, "severity": "fix", "text": "the video has no sound"})
        return out
    off = lufs - target
    if abs(off) > 3:
        out.append({"area": "sound", "scene": None, "severity": "fix" if abs(off) > 6 else "listen",
                    "text": f"loudness is {lufs:.1f} LUFS against {target:g} for this channel, so it will sound "
                            f"{'quiet' if off < 0 else 'loud and squashed'}"})
    if peak is not None and peak > -0.5:
        out.append({"area": "sound", "scene": None, "severity": "listen",
                    "text": f"peaks reach {peak:.1f} dBFS; it may crackle after YouTube's encoding"})
    for s, e in quiet:
        if s > 0.5 and e < length - 0.5:
            out.append({"area": "sound", "scene": None, "severity": "listen",
                        "text": f"{e - s:.1f} s of silence at {s:.1f} s"})
    return out


# ---------- picture ----------

CAST_SCHEMA = {
    "type": "object",
    "properties": {
        "count": {"type": "integer"},
        "looks_right": {"type": "boolean"},
        "differences": {"type": "string"},
    },
    "required": ["count", "looks_right", "differences"],
}


def cast_question(name: str, look: str) -> str:
    return (
        f"This is a drawing from an illustrated video. One of the people in it is {name}, who should look like this: "
        f"{look}\n\n"
        f"count: how many people in the picture fit that description (about that age, that sex and those clothes)? "
        "0 if nobody does.\n"
        f"looks_right: does the person who is {name} have the hair color, skin tone and main clothes described? Judge "
        "hair color strictly (grey, black, brown, blond are different; teal or green hair is wrong unless described). "
        "Judge only those three: ignore teeth, eyebrows, jewelry, glasses, shoes, drawing style, pose and other small "
        "details.\n"
        "differences: what differs from the description, in a few words, or empty."
    )


def cast_problems(n: int, name: str, verdict: dict) -> list[dict]:
    out = []
    if verdict.get("count", 1) > 1:
        out.append({"area": "picture", "scene": n, "severity": "fix", "by": "character checker",
                    "text": f"{name} seems drawn {verdict['count']} times"})
    if verdict.get("count", 1) >= 1 and not verdict.get("looks_right", True):
        out.append({"area": "picture", "scene": n, "severity": "fix", "by": "character checker",
                    "text": f"{name} does not look as described: {verdict.get('differences') or 'see the drawing'}"})
    return out


def check_words(check: dict) -> str:
    """What the render's drawing check saw, for the person and the art director
    (who otherwise gets a note that says nothing)."""
    v = check.get("vision") or {}
    said = [x for x in (v.get("problems", "").strip(),
                        f"it looks like {v['looks_like']}" if v.get("looks_like") else "") if x]
    if not said and check.get("pixels"):
        said = [check["pixels"]]
    return "; ".join(said) or "look at it"


def duration(path: Path) -> float:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                       capture_output=True, text=True, env=ENV)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


# ---------- the run ----------

def review(job_dir: Path, ollama_url: str, model: str, vision: bool = True, log=print, lang: str | None = "es",
           ignore: tuple[str, ...] = (), loudness_target: float = -14.0, only: tuple[int, ...] = ()) -> dict:
    """only: look at the characters of these scenes again and keep the last
    review's verdict on the others (the director, after redrawing a few). The
    voices and the sound, which are quick, are always checked in full."""
    work = job_dir / "local"
    manifest = json.loads((work / "scenes.json").read_text())
    before = {}
    if only and (work / "review.json").exists():
        before = json.loads((work / "review.json").read_text())
    scenes = manifest["scenes"]
    cast = {c["name"]: c["look"] for c in manifest.get("cast", [])}
    video = work / "video.mp4"
    problems: list[dict] = []

    log(f"Listening to {len(scenes)} scenes with Whisper...")
    for sc in scenes:
        wav = work / f"scene_{sc['n']:02d}.wav"
        if not wav.exists():
            problems.append({"area": "voice", "scene": sc["n"], "severity": "fix", "text": "no narration recorded"})
            continue
        found = voice_problems(sc["n"], compare(sc["narration"], hear(wav, lang), lang=lang, ignore=ignore))
        problems += found
        log(f"  scene {sc['n']:02d}: {'; '.join(p['text'] for p in found) or 'ok'}")

    if not video.exists():
        problems.append({"area": "picture", "scene": None, "severity": "fix", "text": "there is no video.mp4 yet"})
    else:
        length = duration(video)
        log("Measuring the sound...")
        level = loudness(video)
        problems += sound_problems(level, silences(video), length, loudness_target)
        log(f"  {level['lufs']} LUFS, peak {level['peak']} dBFS, {length:.1f} s")
        expected = sum(duration(work / (f"pad_{sc['n']:02d}.wav" if (work / f"pad_{sc['n']:02d}.wav").exists()
                                        else f"scene_{sc['n']:02d}.wav")) for sc in scenes)
        if expected and abs(length - expected) > 1.0:
            problems.append({"area": "picture", "scene": None, "severity": "fix",
                             "text": f"the video lasts {length:.1f} s but its scenes add up to {expected:.1f} s; render again"})

    for sc in scenes:
        if sc.get("check") and not sc["check"].get("passed", True):
            problems.append({"area": "picture", "scene": sc["n"], "severity": "look",
                             "text": f"the drawing never passed its check: {check_words(sc['check'])}"})

    if vision and cast:
        sys.path.insert(0, str(HERE))
        from render import Ollama
        ol = Ollama(ollama_url)
        with_cast = [sc for sc in scenes if sc.get("cast") and (not only or sc["n"] in only)]
        if only:
            kept = [p for p in before.get("problems", []) if p.get("by") == "character checker" and p.get("scene") not in only]
            problems += kept
            log(f"Keeping the last look at the characters outside scene(s) {', '.join(map(str, only))} ({len(kept)} problem(s)).")
        log(f"Looking at the characters in {len(with_cast)} drawings with {model}...")
        for sc in with_cast:
            png = work / f"scene_{sc['n']:02d}.png"
            if not png.exists():
                continue
            img = base64.b64encode(png.read_bytes()).decode()
            for name in sc["cast"]:
                if name not in cast:
                    continue
                v = ol.chat_json(model, [{"role": "user", "content": cast_question(name, cast[name]), "images": [img]}],
                                 CAST_SCHEMA, agent="character checker", what=f"scene {sc['n']}, {name}")
                found = cast_problems(sc["n"], name, v)
                problems += found
                log(f"  scene {sc['n']:02d} {name}: {'; '.join(p['text'] for p in found) or 'ok'}")

    result = {"passed": not any(p["severity"] == "fix" for p in problems), "problems": problems}
    (work / "review.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return result


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("job_dir")
    ap.add_argument("--ollama-url", default=os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434"))
    ap.add_argument("--model", default="gemma4:31b", help="the vision model that looks at the drawings")
    ap.add_argument("--no-vision", action="store_true", help="skip looking at the characters (faster)")
    ap.add_argument("--lang", default="es", help="language of the narration (es, en, ...)")
    ap.add_argument("--ignore", action="append", default=[], help="a word not to flag; repeatable")
    ap.add_argument("--loudness", type=float, default=-14.0, help="the channel's loudness target in LUFS")
    ap.add_argument("--only", type=int, action="append", default=[],
                    help="look at the characters of this scene again, keep the last verdict on the rest; repeatable; 0 keeps them all")
    a = ap.parse_args()
    r = review(Path(a.job_dir), a.ollama_url, a.model, vision=not a.no_vision, lang=a.lang, ignore=tuple(a.ignore),
               loudness_target=a.loudness, only=tuple(a.only))
    fixes = [p for p in r["problems"] if p["severity"] == "fix"]
    notes = [p for p in r["problems"] if p["severity"] != "fix"]
    print(f"\n{'Passed' if r['passed'] else f'{len(fixes)} thing(s) to fix'}"
          f"{f', {len(notes)} to listen to or look at' if notes else ''}:")
    for p in fixes + notes:
        where = f"scene {p['scene']:02d}" if p["scene"] else "video"
        print(f"  {'!' if p['severity'] == 'fix' else '?'} {p['area']:<7} {where}: {p['text']}")
    print(f"Saved in {Path(a.job_dir) / 'local' / 'review.json'}")


if __name__ == "__main__":
    main()
