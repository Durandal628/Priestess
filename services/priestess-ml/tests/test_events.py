import json
import unittest
from pathlib import Path

from priestess_voice.events import make_event

EXAMPLE = Path(__file__).parents[3] / "packages/priestess-contracts/schemas/examples/event.mic.json"


class EventContract(unittest.TestCase):
    def test_matches_the_example_that_the_core_also_checks(self):
        example = json.loads(EXAMPLE.read_text(encoding="utf-8"))
        made = make_event(
            "transcript_final", example["payload"], confidence=example["confidence"], visibility="private",
            simulated=True, time_ms=example["time"], event_id=example["eventId"],
        )
        self.assertEqual(made, example)

    def test_ids_are_unique(self):
        first, second = (
            make_event("transcript_final", {"text": "x"}, confidence=1.0, visibility="private", simulated=True) for _ in range(2)
        )
        self.assertNotEqual(first["eventId"], second["eventId"])


if __name__ == "__main__":
    unittest.main()
