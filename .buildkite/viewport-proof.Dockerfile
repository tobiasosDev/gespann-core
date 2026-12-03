FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium curl ffmpeg git openssl x11-utils xvfb \
    && rm -rf /var/lib/apt/lists/*
