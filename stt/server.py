"""Распознавание голосовых клиентов (orbita-stt): faster-whisper на CPU, только внутренняя сеть docker.

Зачем свой сервис: аудио клиентов не уходит третьим лицам, расход $0. Вызывает только микросервис
(services/stt.ts) — выборочно, для голосовых без ответа в открытых диалогах ИИ-РОПа.

  POST /transcribe   тело — байты аудио (ogg/opus из WhatsApp и любые форматы, которые читает PyAV),
                     заголовок X-Max-Seconds (по умолчанию 180). Ответ JSON:
                     {text, language, language_probability, duration, processing}
                     413 — длиннее лимита, 400 — не аудио, 503 — модель ещё грузится.
  GET  /health       {ok, model, ready}

Очередь по одному файлу (замок): на 3 CPU параллельные расшифровки только мешают друг другу.
Аудио на диск не пишется: байты → numpy в памяти → текст; после ответа ссылки отпускаются.
"""
import io
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from faster_whisper import WhisperModel, decode_audio

MODEL_NAME = os.environ.get("STT_MODEL", "large-v3-turbo")
COMPUTE = os.environ.get("STT_COMPUTE", "int8")
THREADS = int(os.environ.get("STT_THREADS", "3"))
MAX_BODY = 8 * 1024 * 1024  # 3 мин opus ≈ 0.5 МБ; запас на другие кодеки
PORT = int(os.environ.get("PORT", "9000"))
# Язык определяет маленькая модель и только среди STT_LANGS (клиенты пишут по-русски и по-казахски). Бенчмарк 06.11
# на CPU сервера: автоопределение большой моделью — второй проход энкодера (42–73 с на голосовое 4–13 с); small
# определяет за 4–9 с, turbo с заданным языком — 20–42 с. Пустой STT_DETECT_MODEL — определяет основная модель.
DETECT_MODEL = os.environ.get("STT_DETECT_MODEL", "small")
LANGS = [x for x in os.environ.get("STT_LANGS", "ru,kk").split(",") if x]
MODELS_DIR = os.environ.get("STT_MODELS_DIR", "/models")

_model = None
_detector = None
_ready = threading.Event()
_lock = threading.Lock()


def _load():
    global _model, _detector
    _model = WhisperModel(MODEL_NAME, device="cpu", compute_type=COMPUTE, cpu_threads=THREADS, download_root=MODELS_DIR)
    if DETECT_MODEL:
        _detector = WhisperModel(DETECT_MODEL, device="cpu", compute_type=COMPUTE, cpu_threads=THREADS, download_root=MODELS_DIR)
    _ready.set()


def pick_language(probs: dict, langs: list) -> tuple:
    """Самый вероятный язык из разрешённых (ru/kk): «польский» на смешанной речи нам не нужен."""
    if not langs:
        best = max(probs.items(), key=lambda kv: kv[1])
        return best[0], best[1]
    best = max(langs, key=lambda l: probs.get(l, 0.0))
    return best, probs.get(best, 0.0)


def transcribe(data: bytes, max_seconds: float) -> dict:
    audio = decode_audio(io.BytesIO(data), sampling_rate=16000)
    duration = len(audio) / 16000.0
    if duration > max_seconds:
        raise ValueError(f"too_long:{duration:.1f}")
    t0 = time.time()
    with _lock:
        language, prob = None, None
        if _detector is not None:
            _, _, all_probs = _detector.detect_language(audio)
            language, prob = pick_language(dict(all_probs), LANGS)
        segments, info = _model.transcribe(
            audio, language=language, beam_size=1, vad_filter=True,
            condition_on_previous_text=False, initial_prompt=None,
        )
        text = " ".join(s.text.strip() for s in segments).strip()
    del audio
    return {
        "text": text, "language": info.language,
        "language_probability": round(prob if prob is not None else info.language_probability, 3),
        "duration": round(duration, 2), "processing": round(time.time() - t0, 2),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "orbita-stt"

    def _json(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "model": MODEL_NAME, "compute": COMPUTE, "ready": _ready.is_set()})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            return self._json(404, {"error": "not found"})
        if not _ready.is_set():
            return self._json(503, {"error": "model loading"})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            return self._json(413 if n > MAX_BODY else 400, {"error": "bad body size"})
        data = self.rfile.read(n)
        try:
            max_s = float(self.headers.get("X-Max-Seconds") or 180)
            out = transcribe(data, max_s)
        except ValueError as e:
            msg = str(e)
            if msg.startswith("too_long:"):
                return self._json(413, {"error": "too long", "duration": float(msg.split(":")[1])})
            return self._json(400, {"error": "bad audio"})
        except Exception as e:  # битый файл, неизвестный кодек
            return self._json(400, {"error": "bad audio", "detail": type(e).__name__})
        finally:
            data = None
        self._json(200, out)

    def log_message(self, fmt, *args):  # без текста и тела запросов в логе
        pass


if __name__ == "__main__":
    threading.Thread(target=_load, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
