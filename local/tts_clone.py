#!/usr/bin/env python3
"""Narrate scenes in a cloned voice, with mlx-audio.

Runs in its own Python (docs/mac-mini-local.md, "A voice in another language"),
because mlx-audio and mflux pin different library versions. render.py and
wbp ui call it with a JSON job on stdin, so the model loads once:

    {"engine": "voxcpm2", "model": "...", "ref_audio": "voice/x.wav",
     "ref_text": "...", "lang": "es", "takes": 2, "loudness": -23,
     "pad_seconds": 0.35,
     "items": [{"text": "...", "out": "output/<id>/local/scene_01.wav"}, ...]}

Engines:
  voxcpm2 (VoxCPM2, Apache 2.0): continues the reference recording, so it
      keeps more of the speaker's accent and rhythm. 48 kHz.
  qwen3 (Qwen3-TTS Base, Apache 2.0): clones the timbre; the accent drifts to
      a neutral one. It sometimes says the reference's last words again
      before the new text; that part is cut.

Every take is checked with Whisper. With "takes" > 1 the take whose words
match the text best is kept, so a mispronounced name is less likely. "!" and
"¡" are read as shouting, so they are spoken as plain sentences. The kept clip
is levelled to "loudness" LUFS and written as 24 kHz mono 16-bit.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

WHISPER = "mlx-community/whisper-large-v3-turbo"
MODELS = {
    "voxcpm2": "mlx-community/VoxCPM2-8bit",
    "qwen3": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit",
}
# Qwen3 only knows language names; anything else silently means "auto".
QWEN_LANG = {"es": "spanish", "en": "english", "pt": "portuguese", "fr": "french", "it": "italian", "de": "german"}


def norm(word: str) -> str:
    w = unicodedata.normalize("NFD", word.lower())
    w = "".join(c for c in w if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9]", "", w)


def calm(text: str) -> str:
    """Exclamations read as shouting: "¡Ajá, compadre!" -> "Ajá, compadre."."""
    t = text.replace("¡", "").replace("!", ".")
    return re.sub(r"\.(\s*\.)+", ".", t)


def match(heard: str, text: str) -> float:
    """0..1: how close Whisper's words are to the text's."""
    a = " ".join(n for n in map(norm, text.split()) if n)
    b = " ".join(n for n in map(norm, heard.split()) if n)
    return SequenceMatcher(None, a, b).ratio()


def find_start(words: list[dict], target: str, look: int = 3) -> float | None:
    """Start time of the target text in a word-timed transcript.

    words: [{"word": str, "start": float, "end": float}, ...] from Whisper.
    Returns None when the transcript already starts with the target (nothing
    to cut) or when the target's opening words can't be found.
    """
    want = [norm(w) for w in target.split() if norm(w)][:look]
    got = [norm(w["word"]) for w in words]
    if not want or not got:
        return None

    def score(i: int) -> float:
        seg = got[i : i + len(want)]
        return SequenceMatcher(None, " ".join(want), " ".join(seg)).ratio()

    if score(0) >= 0.8:
        return None
    best = max(range(1, len(got)), key=score, default=None)
    if best is None or score(best) < 0.8:
        return None
    return words[best]["start"]


def level(src: Path, out: Path, lufs: float | None) -> None:
    """24 kHz mono 16-bit, levelled to lufs (None keeps the volume)."""
    af = ["-af", f"loudnorm=I={lufs}:TP=-3:LRA=7"] if lufs is not None else []
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), *af,
                        "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", str(out)], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"ffmpeg: {r.stderr.strip()[-300:]}")


def main() -> None:
    job = json.load(sys.stdin)
    # Whisper runs ffmpeg itself.
    os.environ["PATH"] = f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"
    import mlx.core as mx
    import mlx_whisper
    import numpy as np
    import soundfile as sf
    from mlx_audio.tts.utils import load_model

    engine = job.get("engine") or "qwen3"
    if engine not in MODELS:
        raise SystemExit(f"Unknown engine {engine!r}; use one of {', '.join(MODELS)}")
    model = load_model(model_path=job.get("model") or MODELS[engine])
    sr = getattr(model, "sample_rate", 24000)
    lang = job.get("lang", "es")
    takes = max(1, int(job.get("takes", 1)))
    pad = float(job.get("pad_seconds", 0.35))
    lufs = job.get("loudness", -23)

    def speak(text: str):
        if engine == "voxcpm2":
            kw = dict(prompt_audio=job["ref_audio"], prompt_text=job["ref_text"], cfg_value=float(job.get("cfg", 2.0)))
        else:
            kw = dict(ref_audio=job["ref_audio"], ref_text=job["ref_text"], lang_code=QWEN_LANG.get(lang, lang))
        parts = [np.array(r.audio, dtype=np.float32) for r in model.generate(text=text, **kw)]
        return np.concatenate(parts) if parts else np.zeros(0, np.float32)

    with tempfile.TemporaryDirectory() as tmp:
        for n, item in enumerate(job["items"], 1):
            text = calm(item["text"])
            best = None
            for t in range(takes):
                audio = speak(text)
                clip = Path(tmp) / f"clip{n}_{t}.wav"
                sf.write(str(clip), audio, sr)
                r = mlx_whisper.transcribe(str(clip), path_or_hf_repo=WHISPER, language=lang, word_timestamps=True)
                words = [w for s in r["segments"] for w in s.get("words", [])]
                start = find_start(words, text)
                cut = max(0.0, start - 0.08) if start is not None else 0.0
                kept = [w for w in words if w["start"] >= cut]
                score = match(" ".join(w["word"] for w in kept), text)
                if best is None or score > best[0]:
                    best = (score, audio[int(cut * sr):], cut, t)
                mx.clear_cache()
                if score >= 0.97:
                    break  # word-perfect; no need for another take
            score, audio, cut, t = best
            audio = np.concatenate([audio, np.zeros(int(sr * pad), dtype=audio.dtype)])
            raw = Path(tmp) / f"raw{n}.wav"
            sf.write(str(raw), audio, sr)
            out = Path(item["out"])
            level(raw, out, lufs)
            note = f", take {t + 1}, {score:.0%} of words heard right" if takes > 1 else ""
            if cut:
                note += f", cut {cut:.1f} s of repeated reference"
            print(json.dumps({"out": str(out), "seconds": round(len(audio) / sr, 2), "cut": round(cut, 2), "match": round(score, 3), "note": note}), flush=True)


if __name__ == "__main__":
    main()
