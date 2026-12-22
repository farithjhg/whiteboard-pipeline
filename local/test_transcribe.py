import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import transcribe as T  # noqa: E402


class Paragraphs(unittest.TestCase):
    def test_a_long_pause_starts_a_paragraph(self):
        segs = [{"text": " Welcome back.", "start": 0, "end": 1.0}, {"text": " I'm Maya.", "start": 1.2, "end": 2.0},
                {"text": " And I'm Liam.", "start": 3.5, "end": 4.2}]
        self.assertEqual(T.paragraphs(segs), ["Welcome back. I'm Maya.", "And I'm Liam."])

    def test_a_long_paragraph_ends_at_a_sentence(self):
        segs = [{"text": "word " * 60 + "end.", "start": i, "end": i + 0.9} for i in range(3)]
        self.assertEqual(len(T.paragraphs(segs, longest=100)), 2)


if __name__ == "__main__":
    unittest.main()
