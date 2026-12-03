# Unprivileged browser sandbox for the self-host quickstart.
# Build from the repo root: docker build -f orchestrator/sandbox.Dockerfile -t gespann-sandbox .
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

COPY lite/sandbox/toolchain/install-browsers.sh lite/sandbox/toolchain/browser-archives.txt /opt/gespann-tools/
COPY lite/sandbox/toolchain/package.json lite/sandbox/toolchain/package-lock.json /opt/gespann-tools/

# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git procps xvfb x11-utils ffmpeg imagemagick unzip \
  && (cd /opt/gespann-tools && npm ci --no-audit --no-fund) \
  && ln -s /opt/gespann-tools/node_modules/.bin/codex /usr/local/bin/codex \
  && ln -s /opt/gespann-tools/node_modules/.bin/playwright-mcp /usr/local/bin/playwright-mcp \
  && PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    sh /opt/gespann-tools/install-browsers.sh \
  && rm -rf /var/lib/apt/lists/* /root/.npm

RUN usermod -l user -d /home/user -m node && groupmod -n user node \
  && mkdir -p -m 1777 /tmp/.X11-unix
COPY --chown=user:user lite/sandbox/codex-config.toml /home/user/.codex/config.toml

ENV DISPLAY=:99 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
USER user
WORKDIR /home/user
CMD ["sh", "-c", "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 && exec Xvfb :99 -screen 0 1440x900x24 -nolisten tcp"]
