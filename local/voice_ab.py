#!/usr/bin/env python3
"""Hear what each change to the cloned voice does, one step at a time.

Runs in the TTS Python (~/wbp-tts), from the channel folder:

    ~/wbp-tts/bin/python ~/whiteboard-pipeline/local/voice_ab.py voice/originales/maria.m4a --lang es

It makes references from the recording as it arrived (raw and cleaned, short
and long), then speaks the same sentence with the same seed in each setting
below, each adding one change to the one before. It writes them, with an
index.html to play them side by side, to voice/ab-<name>/:

  1  before, Qwen3 8-bit (the old default)
  2  before, VoxCPM2 8-bit, continuing a 20 s raw reference
  3  + bf16 model
  4  + Hi-Fi mode (the reference is also given as the voice to clone)
  5  + cleaned reference, up to 25 s
  6  + 16 steps, written at 48 kHz: the new default
  7  the new default without the polish (EQ, de-esser, compressor)
  8  Qwen3 bf16 with the cleaned reference

--only 1,6,7 runs some of them. Each loads its model again, so the whole set
takes a few minutes; the first run downloads the bf16 models (about 4 GB for
VoxCPM2) and the cleaner.
"""
from __future__ import annotations

import argparse
import html
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OLD = {"voxcpm2": "mlx-community/VoxCPM2-8bit", "qwen3": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit"}
TEXT = {
    "es": "Ajá, compadre, póngale cuidado a esta. Casi todo el mundo cree que esa canción la compuso Omar Geles. "
          "Pues no, señor. Esa canción tiene otro dueño, y una historia que duele.",
    "en": "Here is a story almost nobody tells. Everyone thinks they know who wrote this song. "
          "They are wrong, and the real story is better.",
}

# (file name, what changed, reference, job settings)
VARIANTS = [
    ("1-before-qwen3", "Before: Qwen3 8-bit, raw 14 s reference (the old default)", "raw14",
     {"engine": "qwen3", "model": OLD["qwen3"], "rate": 24000, "master": True}),
    ("2-before-voxcpm2", "Before: VoxCPM2 8-bit, continuing a raw 20 s reference, 10 steps, 24 kHz", "raw20",
     {"engine": "voxcpm2", "model": OLD["voxcpm2"], "mode": "continue", "steps": 10, "rate": 24000, "master": True}),
    ("3-bf16", "+ bf16 model (no 8-bit loss)", "raw20",
     {"engine": "voxcpm2", "mode": "continue", "steps": 10, "rate": 24000, "master": True}),
    ("4-hifi", "+ Hi-Fi mode: the reference is also the voice to clone", "raw20",
     {"engine": "voxcpm2", "mode": "hifi", "steps": 10, "rate": 24000, "master": True}),
    ("5-clean-25s", "+ cleaned reference (MossFormer2), up to 25 s", "clean25",
     {"engine": "voxcpm2", "mode": "hifi", "steps": 10, "rate": 24000, "master": True}),
    ("6-new-default", "+ 16 steps, 48 kHz: the new default", "clean25",
     {"engine": "voxcpm2", "mode": "hifi", "steps": 16, "master": True}),
    ("7-new-no-polish", "The new default without the polish (only levelled)", "clean25",
     {"engine": "voxcpm2", "mode": "hifi", "steps": 16, "master": False}),
    ("8-qwen3-bf16", "Qwen3 bf16 with the cleaned 14 s reference", "clean14",
     {"engine": "qwen3", "master": True}),
]
REFS = {"raw14": (14, False), "raw20": (20, False), "clean25": (25, True), "clean14": (14, True)}


def last_json(stdout: str) -> dict:
    for line in reversed(stdout.splitlines()):
        if line.startswith("{"):
            return json.loads(line)
    return {}


def run(args: list[str], stdin: str | None = None) -> dict:
    r = subprocess.run([sys.executable, *args], input=stdin, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"{Path(args[0]).name} failed:\n{r.stderr.strip()[-1500:]}")
    return last_json(r.stdout)


def page(rows: list[dict], text: str) -> str:
    items = "\n".join(
        f'<li><p><b>{html.escape(r["file"])}</b>: {html.escape(r["what"])}<br>'
        f'<small>{html.escape(r["note"])}</small></p><audio controls preload="none" src="{html.escape(r["file"])}"></audio></li>'
        for r in rows)
    return f"""<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><title>Voice A/B</title>
<style>body{{font:16px system-ui;max-width:46rem;margin:2rem auto;padding:0 1rem}}li{{margin:1rem 0}}audio{{width:100%}}</style>
<h1>Voice A/B</h1>
<p>Every clip says the same sentence with the same seed. Each step adds one change to the one before it.
Listen with headphones, for the voice (does it sound like the person?), the accent, and noise or a robotic edge.</p>
<blockquote>{html.escape(text)}</blockquote>
<ol>{items}</ol>
</html>
"""


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("recording", type=Path, help="the recording as it arrived, e.g. voice/originales/maria.m4a")
    ap.add_argument("--lang", default="es")
    ap.add_argument("--text", default=None, help="the sentence to say (default: the Voice page's test sentence)")
    ap.add_argument("--seed", type=int, default=1234)
    ap.add_argument("--out", type=Path, default=None, help="default: voice/ab-<recording name>/")
    ap.add_argument("--only", default=None, help="comma-separated numbers, e.g. 1,6,7")
    a = ap.parse_args(argv)
    if not a.recording.exists():
        raise SystemExit(f"No recording at {a.recording}")
    text = a.text or TEXT.get(a.lang, TEXT["en"])
    out = a.out or Path("voice") / f"ab-{a.recording.stem}"
    out.mkdir(parents=True, exist_ok=True)
    pick = {int(x) for x in a.only.split(",")} if a.only else None
    todo = [v for v in VARIANTS if pick is None or int(v[0].split("-")[0]) in pick]
    if not todo:
        raise SystemExit("--only picked none of 1-8")

    refs = {}
    for key in dict.fromkeys(v[2] for v in todo):
        seconds, clean = REFS[key]
        wav = out / f"ref-{key}.wav"
        print(f"Reference {key}: up to {seconds} s, {'cleaned' if clean else 'raw'}...", flush=True)
        r = run([str(HERE / "voice_prep.py"), str(a.recording), str(wav), "--lang", a.lang,
                 "--max-seconds", str(seconds), *([] if clean else ["--no-clean"])])
        if clean and not r.get("cleaned"):
            print(f"  warning: {key} could not be cleaned, so it is the raw recording", flush=True)
        refs[key] = (wav, r["text"])
        print(f"  {r['seconds']} s: \"{r['text']}\"", flush=True)

    rows = []
    for name, what, key, settings in todo:
        wav, ref_text = refs[key]
        job = {**settings, "ref_audio": str(wav.resolve()), "ref_text": ref_text, "lang": a.lang,
               "takes": 1, "seed": a.seed, "items": [{"text": text, "out": str((out / f"{name}.wav").resolve())}]}
        print(f"{name}: {what}...", flush=True)
        r = run([str(HERE / "tts_clone.py")], json.dumps(job))
        note = f"{r.get('seconds', '?')} s, {r.get('match', 0):.0%} of words heard right"
        print(f"  {note}", flush=True)
        rows.append({"file": f"{name}.wav", "what": what, "note": note})
    (out / "index.html").write_text(page(rows, text))
    print(f"Done. To listen: open {out / 'index.html'}")


if __name__ == "__main__":
    main(sys.argv[1:])
