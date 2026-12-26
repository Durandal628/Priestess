import unittest

from priestess_voice.engines import CosyVoiceTTS, NotBuiltError


class Unbuilt(unittest.TestCase):
    def test_unbuilt_parts_refuse_to_start(self):
        for create in (CosyVoiceTTS,):
            with self.subTest(create.__name__), self.assertRaises(NotBuiltError):
                create()
