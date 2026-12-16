# gespann lite: the UI, orchestrator, bundled runner, Codex, Playwright/Chromium, Xvfb and Docker CLI
# in one container on a developer's machine (host network, no privileged sandbox container).
# Build from the repo root: docker build -f lite/Dockerfile . (`gespann lite start` builds and runs it).
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS ui
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY web ./web
COPY LICENSE ./
RUN npm run build && npm prune --omit=dev

FROM rust:1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS orchestrator
WORKDIR /src/orchestrator
# Dependencies first, against a dummy crate, so a source change does not rebuild them.
COPY orchestrator/Cargo.toml orchestrator/Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && touch src/lib.rs \
  && cargo build --release --locked \
  && rm -rf src
COPY orchestrator/build.rs ./
COPY package.json package-lock.json LICENSE /src/
COPY src /src/src
COPY docs /src/docs
COPY orchestrator/src ./src
COPY src/verify/output-patterns.json /src/src/verify/
# The intro and outro cards of the run videos, built into the binary.
COPY orchestrator/assets ./assets
# COPY keeps the files' old times; touch them so cargo rebuilds the crate itself.
RUN touch src/main.rs src/lib.rs && cargo build --release --locked
COPY orchestrator/collect-licenses.sh ./
RUN sh collect-licenses.sh /licenses

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
# git bundles the host's repositories (mounted read-only, owned by another uid: safe.directory); the
# Docker CLI (with compose and buildx) runs recipe containers on the host's engine.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git gnupg procps xz-utils \
      xvfb x11-utils ffmpeg imagemagick unzip \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && echo "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  /etc/apt/keyrings/docker.asc" | sha256sum -c - \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      docker-ce-cli=5:29.9.3-1~debian.12~bookworm \
      docker-buildx-plugin=0.39.1-1~debian.12~bookworm \
      docker-compose-plugin=5.8.1-1~debian.12~bookworm \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system safe.directory '*' \
    && mkdir -p -m 1777 /tmp/.X11-unix

# One Codex on PATH (used for both UI login/refresh and the tester), Playwright MCP and Chromium.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY lite/sandbox/toolchain/install-browsers.sh lite/sandbox/toolchain/browser-archives.txt /opt/gespann-tools/
COPY lite/sandbox/toolchain/package.json lite/sandbox/toolchain/package-lock.json /opt/gespann-tools/
RUN (cd /opt/gespann-tools && npm ci --no-audit --no-fund) \
  && ln -s /opt/gespann-tools/node_modules/.bin/codex /usr/local/bin/codex \
  && ln -s /opt/gespann-tools/node_modules/.bin/playwright-mcp /usr/local/bin/playwright-mcp \
  && sh /opt/gespann-tools/install-browsers.sh \
  && rm -rf /var/lib/apt/lists/* /root/.npm

COPY lite/sandbox/codex-config.toml /root/.codex/config.toml
COPY licenses/codex/ /usr/local/share/doc/codex/
COPY licenses/docker-cli/ /usr/local/share/doc/docker-cli/
WORKDIR /app
COPY --from=ui /app/node_modules ./node_modules
COPY --from=ui /app/dist ./dist
COPY package.json LICENSE ./
COPY docs ./docs
COPY --from=orchestrator /src/orchestrator/target/release/gespann-orchestrator /usr/local/bin/gespann-orchestrator
COPY --from=orchestrator /licenses /usr/local/share/doc/gespann-orchestrator/third-party
COPY lite/start.sh /usr/local/bin/gespann-lite-start
RUN printf '#!/bin/sh\nexec node /app/dist/bin.js "$@"\n' > /usr/local/bin/gespann-lite-runner \
  && chmod +x /usr/local/bin/gespann-lite-runner

# No NODE_ENV=production: that demands an https BASE_URL, and lite answers on http://localhost only.
# Root, because the host's docker socket belongs to root (or a group whose id differs per machine).
# One local user: their Jira may sit inside the company network (JIRA_ALLOW_PRIVATE).
ENV LITE=1 BIND_HOST=127.0.0.1 DATA_DIR=/data PORT=3737 BASE_URL=http://localhost:3737 UI_URL=http://127.0.0.1:3737 \
  SANDBOX_PROVIDER=local DISPLAY=:99 \
  MAX_PARALLEL_JOBS=1 HEALTH_PORT=3738 JIRA_ALLOW_PRIVATE=1
RUN mkdir -p /data
VOLUME /data
HEALTHCHECK --interval=10s --start-period=60s --start-interval=1s --timeout=3s CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3737) + '/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["gespann-lite-start"]
