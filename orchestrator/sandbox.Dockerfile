# Unprivileged browser sandbox for the self-host quickstart.
# Build from the repo root: docker build -f orchestrator/sandbox.Dockerfile -t gespann-sandbox .
FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git procps xvfb x11-utils ffmpeg imagemagick \
  && npm i -g --no-audit --no-fund @openai/codex @playwright/mcp \
  && PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    node "$(npm root -g)/@playwright/mcp/node_modules/playwright/cli.js" install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm

RUN usermod -l user -d /home/user -m node && groupmod -n user node \
  && mkdir -p -m 1777 /tmp/.X11-unix
COPY --chown=user:user lite/sandbox/codex-config.toml /home/user/.codex/config.toml

ENV DISPLAY=:99 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
USER user
WORKDIR /home/user
CMD ["sh", "-c", "rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 && exec Xvfb :99 -screen 0 1440x900x24 -nolisten tcp"]
