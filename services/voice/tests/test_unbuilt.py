import unittest

from priestess_voice.service import CosyVoiceTTS, FunASRRecognizer, NotBuiltError, create_app


class Unbuilt(unittest.TestCase):
    def test_unbuilt_parts_refuse_to_start(self):
        for create in (create_app, FunASRRecognizer, CosyVoiceTTS):
            with self.subTest(create.__name__), self.assertRaises(NotBuiltError):
                create()
