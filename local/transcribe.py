#!/usr/bin/env python3
"""Write down a recording, word by word with times, for a video made from it.

    ~/wbp-tts/bin/python local/transcribe.py narration.mp3 narration.json [--lang en]

wbp from-audio runs this: the recording (a podcast, a talk, a narration of
your own) becomes the video's script, and render.py later cuts it into one
piece of sound per scene from these times instead of speaking the words.

narration.json: {"language", "duration", "text", "paragraphs": [...],
"words": [{"word", "start", "end"}]}. A new paragraph starts where the
speaker pauses for longer than --pause seconds (often a change of speaker).

Runs in the voice Python (~/wbp-tts): it needs mlx-whisper.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from agentlog import step  # noqa: E402

WHISPER = "mlx-community/whisper-large-v3-turbo"


def paragraphs(segments: list[dict], pause: float = 1.0, longest: int = 120) -> list[str]:
    """Segments joined into paragraphs: a break at a long pause, or when a
    paragraph has grown past `longest` words and a sentence ends."""
    out, cur, last_end = [], [], None
    for s in segments:
        text = s.get("text", "").strip()
        if not text:
            continue
        words = sum(len(x.split()) for x in cur)
        if cur and ((last_end is not None and s["start"] - last_end > pause)
                    or (words > longest and cur[-1].rstrip().endswith((".", "?", "!")))):
            out.append(" ".join(cur))
            cur = []
        cur.append(text)
        last_end = s.get("end", s["start"])
    if cur:
        out.append(" ".join(cur))
    return out


def transcribe(audio: Path, lang: str | None = None) -> dict:
    import mlx_whisper

    with step("listener", "Whisper", f"writing down {audio.name}"):
        r = mlx_whisper.transcribe(str(audio), path_or_hf_repo=WHISPER, language=lang or None, word_timestamps=True)
    segs = r.get("segments", [])
    words = [{"word": w["word"].strip(), "start": round(w["start"], 3), "end": round(w["end"], 3)}
             for s in segs for w in s.get("words", []) if w.get("word", "").strip()]
    paras = paragraphs(segs)
    return {"language": r.get("language"), "duration": round(segs[-1]["end"], 3) if segs else 0.0,
            "text": "\n\n".join(paras), "paragraphs": paras, "words": words}


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("audio", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--lang", default=None, help="the language spoken (en, es...); default: Whisper finds out")
    a = ap.parse_args(argv)
    if not a.audio.exists():
        raise SystemExit(f"No {a.audio}")
    r = transcribe(a.audio, a.lang)
    if not r["words"]:
        raise SystemExit(f"Whisper heard no words in {a.audio}")
    a.out.write_text(json.dumps(r, indent=1, ensure_ascii=False))
    print(f"{len(r['words'])} words in {len(r['paragraphs'])} paragraphs, {r['duration'] / 60:.1f} min, language {r['language']}")


if __name__ == "__main__":
    main(sys.argv[1:])
