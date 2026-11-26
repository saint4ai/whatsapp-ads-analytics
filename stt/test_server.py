"""Юнит-тест выбора языка (без модели): python -m pytest stt/test_server.py или python stt/test_server.py."""
import sys, types
sys.modules.setdefault("faster_whisper", types.SimpleNamespace(WhisperModel=None, decode_audio=None))
from server import pick_language


def test_only_allowed_languages():
    assert pick_language({"pl": 0.6, "ru": 0.3, "kk": 0.1}, ["ru", "kk"]) == ("ru", 0.3)
    assert pick_language({"ru": 0.2, "kk": 0.5}, ["ru", "kk"])[0] == "kk"
    assert pick_language({"en": 0.9, "ru": 0.1}, [])[0] == "en"


if __name__ == "__main__":
    test_only_allowed_languages()
    print("ok")
