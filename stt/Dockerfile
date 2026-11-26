# orbita-stt: распознавание голосовых клиентов (faster-whisper, CPU, int8). Только внутренняя сеть docker.
# Модели (large-v3-turbo ≈1,6 ГБ + small ≈0,5 ГБ) скачиваются при первом старте в том stt_models (/models).
FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HF_HUB_DISABLE_TELEMETRY=1 HF_HOME=/models/hf
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py .
RUN useradd -r -u 10001 stt && mkdir -p /models && chown stt /models
USER stt
EXPOSE 9000
HEALTHCHECK --interval=30s --timeout=5s --start-period=600s --retries=3 \
  CMD python -c "import json,urllib.request;r=json.load(urllib.request.urlopen('http://127.0.0.1:9000/health',timeout=3));exit(0 if r['ready'] else 1)"
CMD ["python", "server.py"]
