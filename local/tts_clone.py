#!/usr/bin/env python3
"""Narrate scenes in a cloned voice, with mlx-audio.

Runs in its own Python (docs/mac-mini-local.md, "A voice in another language"),
because mlx-audio and mflux pin different library versions. render.py and
wbp ui call it with a JSON job on stdin, so the model loads once:

    {"engine": "voxcpm2", "model": "...", "ref_audio": "voice/x.wav",
     "ref_text": "...", "lang": "es", "takes": 2, "loudness": -23,
     "pad_seconds": 0.35, "seed": 1234, "style": "con energía", "master": true,
     "mode": "hifi", "steps": 16, "rate": 48000, "say": {"Oñate": "Oñáte"},
     "items": [{"text": "...", "out": "output/<id>/local/scene_01.wav"}, ...]}

Engines (both bf16 by default: the 8-bit ports lose some of the voice):
  voxcpm2 (VoxCPM2, Apache 2.0, the default): continues the reference
      recording, so it keeps more of the speaker's accent and rhythm. 48 kHz.
  qwen3 (Qwen3-TTS Base, Apache 2.0): clones the timbre; the accent drifts to
      a neutral one. It sometimes says the reference's last words again
      before the new text; that part is cut. 24 kHz.

Each scene is said sentence by sentence ("piece_words", default 26; 0 says
it in one go), because VoxCPM2 can drift into a rough, scratching voice over
a long text. Each sentence is heard by Whisper (the words, and where it was
unsure) and by a sound check against the reference (voice_check.py); one that
fails is said again with another seed, up to "retakes" (default 3) times, and
the best take is kept. Every take is checked with Whisper. With "takes" > 1 the take whose words
match the text best is kept, so a mispronounced name is less likely. "!" and
"¡" are read as shouting, so they are spoken as plain sentences. The kept clip
is levelled to "loudness" LUFS and written as mono 16-bit at the model's own
rate (48 kHz for VoxCPM2), or at "rate".

  seed    take k of every scene starts from seed + k, so the voice stays the
          same from scene to scene and a re-render sounds the same. Without
          it a random seed is drawn (and printed, to keep it if you like it).
  say     respellings, word -> how to write it so it is said right. Also read
          from pronunciation.json next to the reference. Spanish numbers,
          percentages and common abbreviations are spelled out too.
  master  (default on) high-pass, a little less mud and hiss, gentle
          compression and a peak limit, before levelling.
  style   VoxCPM2 only: a delivery hint, sent as "(style)text".
  mode    VoxCPM2 only. "hifi" (default): the recording is both continued and
          given as the voice to clone, which VoxCPM2's authors say keeps the
          voice closest. "continue": continued only, as before.
  steps   VoxCPM2 only: diffusion steps, 4-30 (default 16; the model's own
          default is 10). More is slower and has more detail.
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

sys.path.insert(0, str(Path(__file__).parent))
from agentlog import step  # noqa: E402
import voice_check  # noqa: E402

WHISPER = "mlx-community/whisper-large-v3-turbo"
MODELS = {
    "voxcpm2": "mlx-community/VoxCPM2-bf16",
    "qwen3": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16",
}
VOXCPM_MODES = ("hifi", "continue")
VOXCPM_STEPS = 16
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


# ---------- saying it right ----------

_UNITS = "cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciséis diecisiete dieciocho diecinueve veinte".split()
_TWENTIES = {21: "veintiuno", 22: "veintidós", 23: "veintitrés", 26: "veintiséis"}
_TENS = {30: "treinta", 40: "cuarenta", 50: "cincuenta", 60: "sesenta", 70: "setenta", 80: "ochenta", 90: "noventa"}
_HUNDREDS = {100: "ciento", 200: "doscientos", 300: "trescientos", 400: "cuatrocientos", 500: "quinientos",
             600: "seiscientos", 700: "setecientos", 800: "ochocientos", 900: "novecientos"}
_ORDINALS = {1: "primero", 2: "segundo", 3: "tercero", 4: "cuarto", 5: "quinto", 6: "sexto", 7: "séptimo",
             8: "octavo", 9: "noveno", 10: "décimo"}
_ABBREV = {"Dr.": "doctor", "Dra.": "doctora", "Sr.": "señor", "Sra.": "señora", "Srta.": "señorita",
           "Nº": "número", "N.º": "número", "Ud.": "usted", "Uds.": "ustedes", "aprox.": "aproximadamente",
           "etc.": "etcétera", "km": "kilómetros", "EE. UU.": "Estados Unidos", "EE.UU.": "Estados Unidos"}


def number_es(n: int) -> str:
    """Spanish words for 0 <= n < 10**12 ("1997" -> "mil novecientos noventa y siete")."""
    if n <= 20:
        return _UNITS[n]
    if n < 30:
        return _TWENTIES.get(n, "veinti" + _UNITS[n - 20])
    if n < 100:
        t, u = divmod(n, 10)
        return _TENS[t * 10] + ("" if u == 0 else " y " + _UNITS[u])
    if n < 1000:
        h, r = divmod(n, 100)
        if n == 100:
            return "cien"
        return _HUNDREDS[h * 100] + ("" if r == 0 else " " + number_es(r))
    if n < 1_000_000:
        k, r = divmod(n, 1000)
        head = "mil" if k == 1 else _apocope(number_es(k)) + " mil"
        return head + ("" if r == 0 else " " + number_es(r))
    m, r = divmod(n, 1_000_000)
    head = "un millón" if m == 1 else _apocope(number_es(m)) + " millones"
    return head + ("" if r == 0 else " " + number_es(r))


_MASC_A = {"día", "días", "mapa", "mapas", "problema", "problemas", "tema", "temas", "programa", "programas",
           "idioma", "idiomas", "planeta", "sistema", "poema", "poemas", "drama", "dramas", "clima", "sofá"}


def _feminine(word: str) -> bool:
    if word in _MASC_A:
        return False
    return word.endswith(("a", "as", "ción", "ciones", "sión", "siones", "dad", "dades", "tud", "tudes"))


def _apocope(words: str) -> str:
    """'uno' before a noun: "veintiuno años" -> "veintiún años"."""
    if words.endswith("veintiuno"):
        return words[:-9] + "veintiún"
    if words.endswith("uno"):
        return words[:-3] + "un"
    return words


def respell(text: str, say: dict) -> str:
    """Whole-word respellings, longest first, any letter case."""
    for k, v in sorted(say.items(), key=lambda kv: -len(kv[0])):
        text = re.sub(rf"(?<![\w]){re.escape(k)}(?![\w])", v, text, flags=re.IGNORECASE)
    return text


def spoken_es(text: str, say: dict | None = None) -> str:
    """Text as it should be read aloud: respellings, abbreviations, numbers."""
    t = respell(text, say or {})
    for k, v in _ABBREV.items():
        t = re.sub(rf"(?<![\w]){re.escape(k)}(?![\w])", v, t)
    t = re.sub(r"(\d+)\s?%", lambda m: m.group(1) + " por ciento", t)
    t = re.sub(r"\b(10|[1-9])\.?\s?[ºo°](?=\s|$|[,.;:])", lambda m: _ORDINALS[int(m.group(1))], t)
    t = re.sub(r"\b(\d{1,3}(?:\.\d{3})+)\b", lambda m: m.group(1).replace(".", ""), t)  # 1.000.000
    t = re.sub(r"\b(\d+),(\d+)\b", lambda m: f"{number_es(int(m.group(1)))} coma {number_es(int(m.group(2)))}", t)

    def whole(m: re.Match) -> str:
        n = int(m.group(1))
        if n >= 10**12:
            return m.group(1)
        words = number_es(n)
        nxt = re.match(r"\s([a-záéíóúñ]+)", t[m.end():m.end() + 30])
        if not nxt or nxt.group(1) in ("y", "o", "de", "del", "en", "a"):
            return words
        if words.endswith("uno") and _feminine(nxt.group(1)):
            return words[:-1] + "a"  # "una canción", "veintiuna canciones"
        return _apocope(words)
    return re.sub(r"\b(\d+)\b", whole, t)


def load_say(job: dict) -> dict:
    if job.get("say"):
        return dict(job["say"])
    f = Path(job.get("ref_audio", "")).parent / "pronunciation.json"
    if f.exists():
        try:
            return {k: v for k, v in json.loads(f.read_text()).items() if isinstance(k, str) and isinstance(v, str) and k.strip()}
        except ValueError:
            print(f"warning: {f} is not valid JSON; ignored", file=sys.stderr)
    return {}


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


def master_chain(rate: int = 24000) -> str:
    """High-pass (rumble), a little less boxiness, a light de-esser around
    6 kHz, a gentle compressor so soft words aren't lost. The de-esser's
    frequency is a fraction of half the sample rate, so it is worked out from
    the rate: the same 6 kHz at 24 and at 48 kHz."""
    f = min(1.0, round(6000 / (rate / 2), 3))
    return ("highpass=f=75,equalizer=f=300:t=q:w=1.2:g=-2,"
            f"deesser=i=0.35:m=0.5:f={f},"
            "acompressor=threshold=-21dB:ratio=2.5:attack=8:release=160:makeup=1.5")


def level(src: Path, out: Path, lufs: float | None, master: bool = True, rate: int = 24000) -> None:
    """Mono 16-bit at rate, mastered and levelled to lufs (None keeps the volume)."""
    chain = [master_chain(rate)] if master else []
    if lufs is not None:
        chain += [f"loudnorm=I={lufs}:TP=-3:LRA=7", "alimiter=limit=0.7:attack=3:release=50:level=false"]
    af = ["-af", ",".join(chain)] if chain else []
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), *af,
                        "-ar", str(rate), "-ac", "1", "-c:a", "pcm_s16le", str(out)], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"ffmpeg: {r.stderr.strip()[-300:]}")


def voxcpm_args(job: dict, style: str = "") -> dict:
    """VoxCPM2's generate() arguments for a job.

    "hifi" passes the recording twice: as the audio to continue (with its
    words) and as the voice to clone. "continue" only continues it."""
    kw = dict(prompt_audio=job["ref_audio"], prompt_text=job["ref_text"], cfg_value=float(job.get("cfg", 2.0)),
              inference_timesteps=max(4, min(30, int(job.get("steps") or VOXCPM_STEPS))))
    if (job.get("mode") or "hifi") == "hifi":
        kw["ref_audio"] = job["ref_audio"]
    if style:
        kw["instruct"] = style
    return kw


def main() -> None:
    job = json.load(sys.stdin)
    # Whisper runs ffmpeg itself.
    os.environ["PATH"] = f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"
    import mlx.core as mx
    import mlx_whisper
    import numpy as np
    import soundfile as sf
    from mlx_audio.tts.utils import load_model

    engine = job.get("engine") or "voxcpm2"
    engine_name = {"voxcpm2": "VoxCPM2", "qwen3": "Qwen3-TTS"}.get(engine, engine)
    if engine not in MODELS:
        raise SystemExit(f"Unknown engine {engine!r}; use one of {', '.join(MODELS)}")
    mode = job.get("mode") or "hifi"
    if mode not in VOXCPM_MODES:
        raise SystemExit(f"Unknown mode {mode!r}; use one of {', '.join(VOXCPM_MODES)}")
    model = load_model(model_path=job.get("model") or MODELS[engine])
    sr = getattr(model, "sample_rate", 24000)
    rate = int(job.get("rate") or sr)
    lang = job.get("lang", "es")
    takes = max(1, int(job.get("takes", 1)))
    pad = float(job.get("pad_seconds", 0.35))
    lufs = job.get("loudness", -23)
    master = job.get("master", True) is not False
    say = load_say(job)
    style = (job.get("style") or "").strip() if engine == "voxcpm2" else ""
    base_seed = job.get("seed")
    base_seed = int(base_seed) if isinstance(base_seed, (int, float)) or (isinstance(base_seed, str) and base_seed.isdigit()) else int.from_bytes(os.urandom(3), "big")

    def speak(text: str, seed: int):
        mx.random.seed(seed)
        np.random.seed(seed)
        if engine == "voxcpm2":
            kw = voxcpm_args(job, style)
        else:
            kw = dict(ref_audio=job["ref_audio"], ref_text=job["ref_text"], lang_code=QWEN_LANG.get(lang, lang))
        parts = [np.array(r.audio, dtype=np.float32) for r in model.generate(text=text, **kw)]
        return np.concatenate(parts) if parts else np.zeros(0, np.float32)

    # The voice agents. The narrator says a scene sentence by sentence (a long
    # text in one go drifts into a rough, scratching voice); the listener
    # (Whisper) checks the words and where it was unsure; the sound inspector
    # compares each take with the person's own recording, second by second;
    # a sentence that fails is said again with another seed, the rest kept.
    ref_audio, ref_sr = sf.read(job["ref_audio"], dtype="float32")
    ref_sound = voice_check.profile(ref_audio.mean(axis=1) if ref_audio.ndim > 1 else ref_audio, ref_sr)
    piece_words = int(job.get("piece_words", 26))
    retakes = max(0, int(job.get("retakes", 3)))
    gap = np.zeros(int(sr * float(job.get("sentence_gap", 0.16))), dtype=np.float32)

    def say_piece(tmp: str, key: str, text: str, target: str, seeds: list[int], extra: int) -> dict:
        """The best take of one piece: up to len(seeds) takes, plus `extra`
        more while the takes so far are bad."""
        best = None
        tries = []
        for t in range(len(seeds) + extra):
            seed = seeds[t] if t < len(seeds) else seeds[-1] + 1 + t
            with step("narrator", engine_name, f"{text[:60]} (take {t + 1})"):
                audio = speak(text, seed)
            clip = Path(tmp) / f"{key}_{t}.wav"
            sf.write(str(clip), audio, sr)
            with step("voice listener", "Whisper", f"{text[:60]} (take {t + 1})"):
                r = mlx_whisper.transcribe(str(clip), path_or_hf_repo=WHISPER, language=lang, word_timestamps=True)
            words = [w for seg in r["segments"] for w in seg.get("words", [])]
            start = find_start(words, text)
            cut = max(0.0, start - 0.08) if start is not None else 0.0
            heard = " ".join(w["word"] for w in words if w["start"] >= cut)
            score = match(spoken_es(heard) if lang == "es" else heard, target)
            kept = audio[int(cut * sr):]
            sound = voice_check.inspect(kept, sr, ref_sound)
            unsure = voice_check.garbled([seg for seg in r["segments"] if seg.get("end", 0) > cut])
            good, why = voice_check.verdict(score, sound, unsure)
            rank = voice_check.take_score(score, sound, unsure)
            tries.append({"seed": seed, "good": good, "why": why})
            if best is None or rank > best["rank"]:
                best = {"rank": rank, "audio": kept, "cut": cut, "score": score, "good": good, "why": why, "seed": seed, "take": t}
            mx.clear_cache()
            if good and (score >= 0.97 or t + 1 >= len(seeds)):
                break  # clean and (word-perfect, or the takes asked for are done)
            if not good:
                print(f"  retake: \"{text[:40]}\" take {t + 1}: {why}; saying it again", flush=True)
        best["tries"] = tries
        return best

    def trim(audio, head: bool):
        """Silence off the end (and the start, for a piece after the first),
        so the sentences join at a natural pause."""
        if not len(audio):
            return audio
        n = max(1, int(sr * 0.02))
        env = np.sqrt(np.convolve(audio.astype(np.float32) ** 2, np.ones(n) / n, mode="same"))
        loud = np.nonzero(env > env.max() * 0.03)[0]
        if not len(loud):
            return audio
        a = max(0, loud[0] - int(sr * 0.04)) if head else 0
        b = min(len(audio), loud[-1] + int(sr * 0.08))
        return audio[a:b]

    with tempfile.TemporaryDirectory() as tmp:
        for n, item in enumerate(job["items"], 1):
            text = calm(item["text"])
            if lang == "es":
                text = spoken_es(text, say)
            elif say:
                text = respell(text, say)
            pieces = voice_check.sentences(text, piece_words) if piece_words > 0 else [text]
            offset = int(item.get("seed_offset") or 0)
            item_takes = max(1, int(item.get("takes") or takes))
            seeds = [base_seed + offset + t for t in range(item_takes)]
            said = []
            for k, piece in enumerate(pieces or [text]):
                # Whisper writes numbers as digits; compare in words on both sides.
                target = spoken_es(piece) if lang == "es" else piece
                said.append(say_piece(tmp, f"s{n}p{k}", piece, target, seeds, retakes))
            parts = []
            for k, b in enumerate(said):
                parts += ([gap] if k else []) + [trim(b["audio"], head=k > 0) if len(said) > 1 else b["audio"]]
            audio = np.concatenate(parts + [np.zeros(int(sr * pad), dtype=np.float32)])
            raw = Path(tmp) / f"raw{n}.wav"
            sf.write(str(raw), audio, sr)
            out = Path(item["out"])
            level(raw, out, lufs, master, rate)
            words_in = [len(p.split()) for p in pieces or [text]]
            score = sum(b["score"] * w for b, w in zip(said, words_in)) / max(1, sum(words_in))
            redone = [(k, b) for k, b in enumerate(said) if len(b["tries"]) > item_takes or not b["good"]]
            note = f", {score:.0%} of words heard right" if item_takes > 1 or len(said) > 1 else ""
            if len(said) > 1:
                note += f", {len(said)} sentences"
            for k, b in redone:
                first_why = next((x["why"] for x in b["tries"] if not x["good"]), b["why"])
                note += (f", sentence {k + 1} said again ({first_why})" if b["good"]
                         else f", sentence {k + 1} still not clean after {len(b['tries'])} takes ({b['why']}): listen to it")
            note += f", seed {said[0]['seed']}"
            cut = said[0]["cut"]
            if cut:
                note += f", cut {cut:.1f} s of repeated reference"
            print(json.dumps({"out": str(out), "seconds": round(len(audio) / sr, 2), "cut": round(cut, 2), "match": round(score, 3),
                              "seed": said[0]["seed"], "base_seed": base_seed, "text": text, "note": note,
                              "clean": all(b["good"] for b in said),
                              "sentences": [{"text": p, "takes": len(b["tries"]), "good": b["good"], "why": b["why"]} for p, b in zip(pieces or [text], said)]}),
                  flush=True)

if __name__ == "__main__":
    main()
