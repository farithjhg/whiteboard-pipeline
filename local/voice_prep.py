#!/usr/bin/env python3
"""Turn a voice recording into a reference for cloning (local/tts_clone.py).

Runs in the TTS Python (~/wbp-tts). wbp ui calls it after a recording is made
in the browser or a file from a phone is uploaded:

    python local/voice_prep.py IN OUT.wav [--lang es] [--max-seconds 14]

1. ffmpeg: any format (webm, m4a, mp3, ogg, wav) to 24 kHz mono, with a
   low-cut filter and loudness levelled to -18 LUFS.
2. Whisper with word timings.
3. Keeps one 6-14 s stretch of speech, ending where a sentence ends or at
   the longest pause, because Qwen3-TTS clones best from a short clean reference whose
   words are known exactly.
4. Writes OUT.wav (padded with silence, faded at both ends) and prints one
   JSON line: {"out", "seconds", "text", "full_text", "start", "end"}.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

WHISPER = "mlx-community/whisper-large-v3-turbo"
SENTENCE_END = (".", "?", "!", "…")


def pick_window(words: list[dict], max_s: float = 14.0, min_s: float = 6.0) -> tuple[int, int]:
    """Indexes [i, j) of the words to keep.

    Starts at the first word and ends, within min_s..max_s, after the last word
    that finishes a sentence; else at the longest pause (Whisper often leaves
    out punctuation, but people breathe between phrases); else after the last
    word that fits.
    """
    if not words:
        return 0, 0
    t0 = words[0]["start"]
    fits = [k for k, w in enumerate(words) if w["end"] - t0 <= max_s]
    if not fits:
        return 0, 1
    last = fits[-1]
    if last == len(words) - 1:
        return 0, len(words)  # it all fits
    ok = [k for k in fits if words[k]["end"] - t0 >= min_s]
    for k in reversed(ok):
        if words[k]["word"].strip().endswith(SENTENCE_END):
            return 0, k + 1
    if ok:
        gap = lambda k: words[k + 1]["start"] - words[k]["end"]
        best = max(ok, key=gap)
        if gap(best) >= 0.2:
            return 0, best + 1
    return 0, last + 1


def heard_seconds(words: list[dict]) -> float:
    return sum(max(0.0, w["end"] - w["start"]) for w in words)


def heard_too_little(words: list[dict], speech_s: float) -> bool:
    """True when Whisper's words cover under half of the speech in the
    recording. The punctuated prompt sometimes makes Whisper skip a whole
    reading and keep only its last words ("Ya está."): a 0.8 s reference
    then clones the model's default accent, not the speaker's."""
    return speech_s >= 3.0 and heard_seconds(words) < 0.5 * speech_s


def speech_seconds(wav: Path, env: dict) -> float:
    """Length of the recording minus its silences."""
    import re

    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(wav), "-af", "silencedetect=noise=-35dB:d=0.3", "-f", "null", "-"],
                       capture_output=True, text=True, env=env)
    total = re.search(r"time=(\d+):(\d+):([\d.]+)", r.stderr.split("silencedetect")[-1])
    whole = sum(float(x) * m for x, m in zip(total.groups(), (3600, 60, 1))) if total else 0.0
    quiet = sum(float(x) for x in re.findall(r"silence_duration: ([\d.]+)", r.stderr))
    return max(0.0, whole - quiet)


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("src", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--lang", default="es")
    ap.add_argument("--max-seconds", type=float, default=14.0)
    a = ap.parse_args(argv)

    import mlx_whisper
    import numpy as np
    import soundfile as sf

    # Whisper runs ffmpeg itself, so Homebrew's must be on this process's PATH.
    os.environ["PATH"] = f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"
    env = os.environ
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "in.wav"
        print("Converting to 24 kHz mono...", flush=True)
        r = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(a.src),
             "-ac", "1", "-ar", "24000", "-af", "highpass=f=70,loudnorm=I=-18:TP=-2:LRA=11", str(wav)],
            capture_output=True, text=True, env=env,
        )
        if r.returncode != 0:
            raise SystemExit(f"ffmpeg could not read the recording: {r.stderr.strip()[-400:]}")
        print("Listening with Whisper...", flush=True)
        # A punctuated prompt makes Whisper punctuate, so the cut can land on a full stop.
        prompt = {"es": "Hola, compadre. ¿Cómo está? Bien, gracias.", "en": "Hello there. How are you? Fine, thanks."}.get(a.lang)
        t = mlx_whisper.transcribe(str(wav), path_or_hf_repo=WHISPER, language=a.lang, word_timestamps=True, initial_prompt=prompt)
        words = [w for s in t["segments"] for w in s.get("words", [])]
        speech = speech_seconds(wav, env)
        if heard_too_little(words, speech):
            print(f"Whisper heard {heard_seconds(words):.1f} s of {speech:.1f} s of speech; listening again without the prompt...", flush=True)
            t = mlx_whisper.transcribe(str(wav), path_or_hf_repo=WHISPER, language=a.lang, word_timestamps=True)
            again = [w for s in t["segments"] for w in s.get("words", [])]
            if heard_seconds(again) > heard_seconds(words):
                words = again
        if not words:
            raise SystemExit("No speech found in the recording. Check the microphone and try again.")
        i, j = pick_window(words, max_s=a.max_seconds)
        start = max(0.0, words[i]["start"] - 0.15)
        end = words[j - 1]["end"] + 0.25
        audio, sr = sf.read(str(wav), dtype="float32")
        clip = audio[int(start * sr): int(end * sr)]
        fade = int(0.015 * sr)
        if len(clip) > 2 * fade:
            ramp = np.linspace(0.0, 1.0, fade, dtype=clip.dtype)
            clip[:fade] *= ramp
            clip[-fade:] *= ramp[::-1]
        pad = np.zeros(int(0.3 * sr), dtype=clip.dtype)
        clip = np.concatenate([pad, clip, pad])
        a.out.parent.mkdir(parents=True, exist_ok=True)
        sf.write(str(a.out), clip, sr, subtype="PCM_16")
    text = " ".join(w["word"].strip() for w in words[i:j]).strip()
    full = " ".join(w["word"].strip() for w in words).strip()
    print(json.dumps({"out": str(a.out), "seconds": round(len(clip) / sr, 2), "text": text, "full_text": full,
                      "start": round(start, 2), "end": round(end, 2)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
