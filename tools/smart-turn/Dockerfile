# C1 sidecar: smart-turn v3 next to the shared transcription service.
# Base pinned by manifest-list digest; test/tools-image-pins.test.ts guards the pin.
FROM python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
# requirements.txt is fully hash-pinned (#520): --require-hashes makes pip verify
# every wheel against its PyPI SHA-256, the same integrity check fetch-model.sh
# applies to the model below.
RUN pip install --no-cache-dir --require-hashes -r requirements.txt

COPY server.py score.py fetch-model.sh ./
# Pinned model (BSD-2-Clause); fetch-model.sh retries transient model-host errors (#552)
# and verifies the SHA-256.
RUN ./fetch-model.sh /app

# Nothing at runtime needs root (#505): the model is fetched at build time, the port is
# unprivileged, and the server only reads /app. test/tools-image-pins.test.ts guards the USER.
RUN useradd --system --no-create-home --uid 10001 smartturn
USER 10001

# Loopback by default (#245): the token gate is the auth boundary, and a wider bind is a
# deployment's explicit choice (-e SMART_TURN_HOST=0.0.0.0). SMART_TURN_TOKEN is required
# to start unless SMART_TURN_ALLOW_UNAUTHENTICATED=1 opts into running without it. The
# turn-complete cutoff defaults to 0.5; a deployment tunes it with
# -e SMART_TURN_THRESHOLD=... (see README "Scorecard" for the trade-off, #567).
ENV SMART_TURN_MODEL=/app/smart-turn-v3.2-cpu.onnx \
    SMART_TURN_HOST=127.0.0.1 \
    SMART_TURN_PORT=8081 \
    SMART_TURN_THRESHOLD=0.5
EXPOSE 8081
ENTRYPOINT ["python", "server.py"]
