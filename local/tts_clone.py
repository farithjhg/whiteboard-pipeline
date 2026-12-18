#!/usr/bin/env python3
"""Narrate scenes in a cloned voice: Qwen3-TTS Base through mlx-audio.

Runs in its own Python (docs/mac-mini-local.md, "A voice in another language"),
because mlx-audio and mflux pin different library versions. render.py calls it
once per video with a JSON job on stdin, so the models load once:

    {"model": "...", "ref_audio": "voice/mi_voz_ref.wav", "ref_text": "...",
     "lang": "es", "pad_seconds": 0.35,
     "items": [{"text": "...", "out": "output/<id>/local/scene_01.wav"}, ...]}

Qwen3-TTS clones by continuing the reference, and it often says the last few
words of the reference again before the new text. Each clip is transcribed with
Whisper and cut where the new text starts, so only the approved words remain.
"""
from __future__ import annotations

import json
import re
import sys
import tempfile
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

WHISPER = "mlx-community/whisper-large-v3-turbo"


def norm(word: str) -> str:
    w = unicodedata.normalize("NFD", word.lower())
    w = "".join(c for c in w if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9]", "", w)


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


def main() -> None:
    job = json.load(sys.stdin)
    import mlx.core as mx
    import mlx_whisper
    import numpy as np
    import soundfile as sf
    from mlx_audio.tts.generate import generate_audio
    from mlx_audio.tts.utils import load_model

    model = load_model(model_path=job["model"])
    pad = float(job.get("pad_seconds", 0.35))
    lang = job.get("lang", "es")
    with tempfile.TemporaryDirectory() as tmp:
        for n, item in enumerate(job["items"], 1):
            generate_audio(
                item["text"], model=model, lang_code=lang,
                ref_audio=job["ref_audio"], ref_text=job["ref_text"],
                output_path=tmp, file_prefix=f"clip{n}", audio_format="wav",
                join_audio=True, verbose=False,
            )
            clip = Path(tmp) / f"clip{n}.wav"
            audio, sr = sf.read(str(clip), dtype="float32")
            r = mlx_whisper.transcribe(str(clip), path_or_hf_repo=WHISPER, language=lang, word_timestamps=True)
            words = [w for s in r["segments"] for w in s.get("words", [])]
            start = find_start(words, item["text"])
            cut = 0.0
            if start is not None:
                cut = max(0.0, start - 0.08)
                audio = audio[int(cut * sr):]
            audio = np.concatenate([audio, np.zeros(int(sr * pad), dtype=audio.dtype)])
            out = Path(item["out"])
            sf.write(str(out), audio, sr, subtype="PCM_16")
            note = f", cut {cut:.1f} s of repeated reference" if cut else ""
            print(json.dumps({"out": str(out), "seconds": round(len(audio) / sr, 2), "cut": round(cut, 2), "note": note}), flush=True)
            mx.clear_cache()


if __name__ == "__main__":
    main()
