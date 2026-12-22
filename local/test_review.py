"""Tests for review_video.py's judgements (no Whisper or Ollama needed)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import review_video as R  # noqa: E402


def heard(text, p=0.95):
    return [{"word": f" {w}", "start": i * 0.4, "end": i * 0.4 + 0.3, "probability": p} for i, w in enumerate(text.split())]


class Voice(unittest.TestCase):
    def test_a_mispronounced_name_is_caught(self):
        d = R.compare("murió en Valledupar, a los 57 años.", heard("murió en Valedupar a los 57 años."))
        self.assertEqual([(x["kind"], x["said"], x["want"]) for x in d], [("changed", "Valedupar", "Valledupar,")])

    def test_numbers_spelling_and_seseo_are_not_errors(self):
        d = R.compare("Omar Geles murió el 21 de mayo de 2024, en Valledupar.",
                      heard("Omar Gélez murió el 21 de mayo de 2024 en Valledupar."))
        self.assertEqual(d, [])

    def test_years_in_digits_and_final_y_are_not_errors(self):
        d = R.compare("En 1999, Monchy y Alexandra. En 2016, Dread Mar I.",
                      heard("En 1999, Monchi y Alexandra. En 2016, Dreadmary."))
        self.assertEqual(d, [])

    def test_merged_vowels_are_not_a_skip(self):
        self.assertEqual(R.compare("Párele bola a esto.", heard("Párele bola esto.")), [])

    def test_a_real_skip_and_an_addition(self):
        d = R.compare("la canción tiene otro dueño", heard("la canción tiene un otro dueño señor"))
        kinds = sorted(x["kind"] for x in d)
        self.assertEqual(kinds, ["extra", "extra"])
        d = R.compare("la canción tiene otro dueño", heard("la canción tiene dueño"))
        self.assertEqual([(x["kind"], x["want"]) for x in d], [("missing", "otro")])

    def test_unsure_words_are_to_listen_not_to_fix(self):
        d = R.compare("ajá compadre", heard("ajá compadre", p=0.3))
        probs = R.voice_problems(2, d)
        self.assertTrue(probs and all(p["severity"] == "listen" for p in probs))


class OtherLanguages(unittest.TestCase):
    def test_english_has_no_spanish_sound_rules(self):
        d = R.compare("Deploy the Vue app.", heard("Deploy the boo app."), lang="en")
        self.assertEqual([(x["kind"], x["want"]) for x in d], [("changed", "Vue")])
        # In Spanish rules b and v sound alike; in English they are different words.
        self.assertNotEqual(R.sound_key("vote", "en"), R.sound_key("boat", "en"))

    def test_digits_against_words_are_not_judged_without_number_words(self):
        self.assertEqual(R.compare("It has 16 cores.", heard("It has sixteen cores."), lang="en"), [])

    def test_ignored_words_are_not_flagged(self):
        d = R.compare("Ajá, compadre. Párele bola a esto.", heard("Ajá compadre padre le bola esto"), lang="es",
                      ignore=("Párele",))
        self.assertEqual(d, [])
        self.assertEqual(R.compare("Ajá, compadre Wilfran.", heard("Ajá compadre"), lang="es", ignore=("Wilfran",)), [],
                         "an ignored word Whisper left out is not a skip")
        self.assertEqual(R.compare("Ajá, compadre.", heard("Ajá compadre Wilfran"), lang="es", ignore=("Wilfran",)), [],
                         "nor one it added")
        self.assertEqual([x["kind"] for x in R.compare("Ajá, compadre.", heard("Ajá compadre bola"), lang="es",
                                                       ignore=("Wilfran",))], ["extra"])

    def test_an_ignored_word_grouped_with_another_leaves_only_the_other(self):
        d = R.compare("Ajá, compadre Wilfran Castillo.", heard("Ajá compadre"), lang="es", ignore=("Wilfran",))
        self.assertEqual([(x["kind"], x["want"]) for x in d], [("missing", "Castillo.")])
        d = R.compare("Ajá, compadre.", heard("Ajá compadre Wilfran bola"), lang="es", ignore=("Wilfran",))
        self.assertEqual([(x["kind"], x["said"]) for x in d], [("extra", "bola")])

    def test_ch_is_a_sound_of_its_own(self):
        self.assertNotEqual(R.sound_key("chico"), R.sound_key("cico"))
        self.assertEqual(R.sound_key("hola"), R.sound_key("ola"))


class Sound(unittest.TestCase):
    def test_the_channel_target_is_used(self):
        self.assertEqual(R.sound_problems({"lufs": -16.0, "peak": -2.0}, [], 60.0, target=-16), [])
        self.assertEqual(len(R.sound_problems({"lufs": -16.0, "peak": -2.0}, [], 60.0, target=-9)), 1)

    def test_quiet_video_and_silence_inside(self):
        probs = R.sound_problems({"lufs": -26.0, "peak": -3.0}, [(0.0, 3.0), (40.0, 44.0)], 120.0)
        self.assertEqual([p["severity"] for p in probs], ["fix", "listen"])
        self.assertIn("quiet", probs[0]["text"])

    def test_good_level_passes(self):
        self.assertEqual(R.sound_problems({"lufs": -14.5, "peak": -1.5}, [], 100.0), [])

    def test_no_sound(self):
        self.assertEqual(R.sound_problems({"lufs": None, "peak": None}, [], 10.0)[0]["severity"], "fix")


class Cast(unittest.TestCase):
    def test_drawn_twice_and_wrong_hair(self):
        probs = R.cast_problems(4, "the narrator", {"count": 2, "looks_right": False, "differences": "teal hair"})
        self.assertEqual(len(probs), 2)
        self.assertIn("2 times", probs[0]["text"])
        self.assertIn("teal hair", probs[1]["text"])

    def test_right_or_absent(self):
        self.assertEqual(R.cast_problems(4, "x", {"count": 1, "looks_right": True, "differences": ""}), [])
        self.assertEqual(R.cast_problems(4, "x", {"count": 0, "looks_right": False, "differences": ""}), [])


if __name__ == "__main__":
    unittest.main()


class CheckWords(unittest.TestCase):
    def test_the_review_says_what_the_drawing_check_saw(self):
        self.assertEqual(R.check_words({"vision": {"problems": "a gray background", "looks_like": "a car"}}),
                         "a gray background; it looks like a car")
        self.assertEqual(R.check_words({"pixels": "edges are not white (85% white)"}), "edges are not white (85% white)")
        self.assertEqual(R.check_words({"passed": False}), "look at it")


class OnlySomeScenes(unittest.TestCase):
    """The director's later rounds: the characters of redrawn scenes are looked at again, the rest kept."""

    def test_the_last_verdict_on_untouched_scenes_is_kept(self):
        import json
        import tempfile
        import render

        asked = []

        class FakeOllama:
            def __init__(self, url):
                pass

            def chat_json(self, model, messages, schema, **_):
                asked.append(messages[0]["images"][0])
                return {"count": 1, "looks_right": True, "differences": ""}

        real_ollama, real_hear = render.Ollama, R.hear
        render.Ollama = FakeOllama
        R.hear = lambda wav, lang=None: [{"word": " hola", "start": 0.0, "end": 0.4}]
        self.addCleanup(setattr, render, "Ollama", real_ollama)
        self.addCleanup(setattr, R, "hear", real_hear)
        with tempfile.TemporaryDirectory() as d:
            job = Path(d)
            work = job / "local"
            work.mkdir()
            work.joinpath("scenes.json").write_text(json.dumps({
                "cast": [{"name": "Ana", "look": "a woman with short grey hair"}],
                "scenes": [{"n": n, "narration": "Hola.", "cast": ["Ana"]} for n in (1, 2, 3)],
            }))
            for n in (1, 2, 3):
                (work / f"scene_0{n}.wav").write_bytes(b"x")
                (work / f"scene_0{n}.png").write_bytes(f"png{n}".encode())
            old = [{"area": "picture", "scene": 1, "severity": "fix", "by": "character checker", "text": "Ana seems drawn 2 times"},
                   {"area": "picture", "scene": 2, "severity": "fix", "by": "character checker", "text": "Ana does not look as described"},
                   {"area": "voice", "scene": 3, "severity": "fix", "text": "skips \"hola\""}]
            work.joinpath("review.json").write_text(json.dumps({"passed": False, "problems": old}))

            r = R.review(job, "http://x", "m", log=lambda *_: None, only=(2,))
            self.assertEqual(len(asked), 1, "only scene 2 is looked at again")
            texts = [p["text"] for p in r["problems"]]
            self.assertIn("Ana seems drawn 2 times", texts, "scene 1's verdict is kept")
            self.assertNotIn("Ana does not look as described", texts, "scene 2 was redrawn and now passes")
            self.assertNotIn('skips "hola"', texts, "voices are heard again in full, never carried over")

            asked.clear()
            R.review(job, "http://x", "m", log=lambda *_: None, only=(0,))
            self.assertEqual(asked, [], "0: no drawing looked at again")
