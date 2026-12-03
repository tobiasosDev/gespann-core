FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ffmpeg x11-utils xvfb \
    && rm -rf /var/lib/apt/lists/*
