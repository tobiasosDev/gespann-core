FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium curl ffmpeg git openssl x11-utils xvfb \
    && rm -rf /var/lib/apt/lists/*
