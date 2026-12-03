FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium curl ffmpeg git openssl x11-utils xvfb \
    && rm -rf /var/lib/apt/lists/*
