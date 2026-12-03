# Unprivileged browser sandbox for the self-host quickstart.
# Build from the repo root: docker build -f orchestrator/sandbox.Dockerfile -t gespann-sandbox .
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

COPY lite/sandbox/toolchain/package.json lite/sandbox/toolchain/package-lock.json /opt/gespann-tools/

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git procps xvfb x11-utils ffmpeg imagemagick \
  && (cd /opt/gespann-tools && npm ci --no-audit --no-fund) \
  && ln -s /opt/gespann-tools/node_modules/.bin/codex /usr/local/bin/codex \
  && ln -s /opt/gespann-tools/node_modules/.bin/playwright-mcp /usr/local/bin/playwright-mcp \
  && PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    node /opt/gespann-tools/node_modules/playwright/cli.js install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm

RUN usermod -l user -d /home/user -m node && groupmod -n user node \
  && mkdir -p -m 1777 /tmp/.X11-unix
COPY --chown=user:user lite/sandbox/codex-config.toml /home/user/.codex/config.toml

ENV DISPLAY=:99 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
USER user
WORKDIR /home/user
CMD ["sh", "-c", "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 && exec Xvfb :99 -screen 0 1440x900x24 -nolisten tcp"]
