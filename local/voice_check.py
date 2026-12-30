"""What the voice agents use to hear a bad take, with numpy only.

VoxCPM2 can start a long text well and drift: the voice turns rough, hissy,
like scratching, while every word is still there, so Whisper's word count
alone keeps it. Three things here:

  sentences()  the scene cut in sentences (long ones at a comma), so each
               piece is short enough not to drift, and only a bad piece is
               said again;
  profile()    how the person's own reference recording sounds, frame by
               frame: how noise-like it is (spectral flatness) and how much
               of it is hiss above 6 kHz;
  inspect()    where a take sounds rougher than that reference, second by
               second, and from when;
  garbled()    where Whisper itself was unsure (low log-probability, or
               text repeated over and over): mumbled or broken speech.
"""
from __future__ import annotations

import re

import numpy as np

FRAME = 0.04  # seconds
WINDOW = 0.6  # seconds: a rough stretch shorter than this is a consonant
HISS_HZ = 6000
FLAT_FLOOR = 0.04
HISS_FLOOR = 0.05
SUSTAINED = 1.2  # seconds of roughness in a row: scratching, not sibilants


def sentences(text: str, max_words: int = 26, min_words: int = 4) -> list[str]:
    """The text in pieces of at most max_words, cut after . ? ! … and, in a
    long sentence, after , ; :. A piece of fewer than min_words joins the
    one before it, so no piece is a lone "Sí."."""
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return []
    out: list[str] = []
    for s in re.split(r"(?<=[.?!…])\s+", text):
        words = s.split()
        if len(words) <= max_words:
            out.append(s)
            continue
        piece: list[str] = []
        for w in words:
            piece.append(w)
            if len(piece) >= max_words // 2 and re.search(r"[,;:]$", w) or len(piece) >= max_words:
                out.append(" ".join(piece))
                piece = []
        if piece:
            out.append(" ".join(piece))
    merged: list[str] = []
    for p in out:
        if merged and len(p.split()) < min_words:
            merged[-1] = f"{merged[-1]} {p}"
        else:
            merged.append(p)
    if len(merged) > 1 and len(merged[0].split()) < min_words:
        merged[1] = f"{merged[0]} {merged[1]}"
        merged.pop(0)
    return merged


def _frames(audio: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per frame: loudness (dB), spectral flatness (0 tone .. 1 noise) and
    the share of energy above HISS_HZ."""
    a = np.asarray(audio, dtype=np.float32).reshape(-1)
    n = max(256, int(sr * FRAME))
    count = len(a) // n
    if count == 0:
        return np.zeros(0), np.zeros(0), np.zeros(0)
    f = a[: count * n].reshape(count, n) * np.hanning(n).astype(np.float32)
    power = np.abs(np.fft.rfft(f, axis=1)) ** 2 + 1e-12
    db = 10 * np.log10(power.mean(axis=1))
    flat = np.exp(np.log(power).mean(axis=1)) / power.mean(axis=1)
    freqs = np.fft.rfftfreq(n, 1 / sr)
    hiss = power[:, freqs >= HISS_HZ].sum(axis=1) / power.sum(axis=1)
    return db, flat, hiss


def _voiced(db: np.ndarray) -> np.ndarray:
    """Frames with speech in them: within 35 dB of the loudest."""
    return db > (db.max() - 35) if len(db) else np.zeros(0, bool)


def profile(audio: np.ndarray, sr: int) -> dict:
    """How the reference sounds while speaking: its usual and its roughest
    (90th percentile) flatness and hiss."""
    db, flat, hiss = _frames(audio, sr)
    v = _voiced(db)
    if v.sum() < 10:
        return {"flat": 0.05, "flat_hi": 0.15, "hiss": 0.02, "hiss_hi": 0.08}
    return {"flat": float(np.median(flat[v])), "flat_hi": float(np.percentile(flat[v], 90)),
            "hiss": float(np.median(hiss[v])), "hiss_hi": float(np.percentile(hiss[v], 90))}


def inspect(audio: np.ndarray, sr: int, ref: dict) -> dict:
    """Where a take sounds rougher than the reference.

    A window of WINDOW seconds is rough when, over its voiced frames, the
    median flatness or hiss is well above the reference's roughest.
    Returns {"rough": share of the voiced windows that are rough, "from":
    where the first stretch of at least SUSTAINED seconds starts (None if
    there is none: a few hissy "s" sounds are not scratching), "longest":
    the longest rough stretch, in seconds}."""
    db, flat, hiss = _frames(audio, sr)
    v = _voiced(db)
    w = max(1, int(WINDOW / FRAME))
    # Clean speech, from any recording here, stays under 0.01 on both; the
    # scratching VoxCPM2 drifts into is around 0.2. A reference with hiss of
    # its own raises the limits, so its own sound is never called rough.
    flat_lim = max(ref["flat_hi"] * 3.0, FLAT_FLOOR)
    hiss_lim = max(ref["hiss_hi"] * 3.0, HISS_FLOOR)
    hop = max(1, w // 2)
    rough, total, first = 0, 0, None
    run, longest, run_start = 0, 0, None
    for i in range(0, max(0, len(db) - w + 1), hop):
        sel = v[i : i + w]
        if sel.sum() < w // 3:
            continue  # mostly a pause: neither breaks nor extends a rough stretch
        total += 1
        if np.median(flat[i : i + w][sel]) > flat_lim or np.median(hiss[i : i + w][sel]) > hiss_lim:
            rough += 1
            run += 1
            if run == 1:
                run_start = i
            if run > longest:
                longest = run
            # A stretch, not one hissy "s": the first one that lasts.
            if first is None and (run - 1) * hop * FRAME + WINDOW >= SUSTAINED:
                first = round(run_start * FRAME, 2)
        else:
            run = 0
    longest_s = round((longest - 1) * hop * FRAME + WINDOW, 2) if longest else 0.0
    return {"rough": round(rough / total, 3) if total else 0.0, "from": first, "longest": longest_s}


def garbled(segments: list[dict]) -> float | None:
    """Where Whisper was unsure of what it heard, in seconds: a segment with
    a very low average log-probability, or text it heard as one thing
    repeated (compression ratio over 2.4). None when it all sounds clear."""
    for s in segments:
        if s.get("avg_logprob", 0) < -1.0 or s.get("compression_ratio", 1) > 2.4:
            return float(s.get("start", 0.0))
    return None


def verdict(score: float, sound: dict, unsure: float | None, min_score: float = 0.9) -> tuple[bool, str]:
    """(good, why) for one take of one sentence."""
    why = []
    if score < min_score:
        why.append(f"{score:.0%} of the words heard right")
    if sound["from"] is not None or sound["rough"] > 0.3:
        why.append(f"rough, like scratching, from {sound['from'] or 0:.1f} s")
    if unsure is not None:
        why.append(f"mumbled from {unsure:.1f} s")
    return not why, "; ".join(why)


def take_score(score: float, sound: dict, unsure: float | None) -> float:
    """To pick the best of several bad takes: words right, minus roughness."""
    return score - 1.5 * sound["rough"] - (0.15 if unsure is not None else 0.0)
