ARG APP_IMAGE
ARG ORCHESTRATOR_IMAGE=scratch
FROM ${APP_IMAGE} AS production
FROM ${ORCHESTRATOR_IMAGE} AS orchestrator

FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS core-dependencies
WORKDIR /core
COPY package.json package-lock.json ./
RUN --mount=type=cache,id=gespann-fixture-npm,target=/npm-cache,sharing=locked \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund --cache /npm-cache \
    && install -d /fixture-npm-cache \
    && cp -a /npm-cache/_cacache /fixture-npm-cache/

FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS comment-dependencies
WORKDIR /comment-renderer
COPY comment-renderer/package.json comment-renderer/package-lock.json ./
RUN --mount=type=cache,id=gespann-fixture-npm,target=/npm-cache,sharing=locked \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund --cache /npm-cache
COPY comment-renderer/comment-markdown.mjs ./

FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS fixture
ARG COPILOT_REAL=0
ARG CODEX_REAL=0
COPY fixture-tools /opt/fixture/tools
# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium curl ffmpeg git \
       openssl openssh-client openssh-server xvfb x11-utils \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node /data \
    && passwd -d node \
    && install -d /run/sshd /opt/fixture/bin \
    && if [ "$CODEX_REAL" = 1 ] || [ "$COPILOT_REAL" = 1 ]; then (cd /opt/fixture/tools && npm ci --no-audit --no-fund); fi \
    && if [ "$CODEX_REAL" = 1 ]; then ln -s /opt/fixture/tools/node_modules/.bin/codex /usr/local/bin/codex; else ln -s /acceptance/fixture-codex.mjs /opt/fixture/bin/codex; fi \
    && ln -s /acceptance/fixture-restore-git.sh /opt/fixture/bin/git \
    && ln -s /acceptance/fixture-claude.mjs /opt/fixture/bin/claude \
    && if [ "$COPILOT_REAL" = 1 ]; then ln -s /opt/fixture/tools/node_modules/.bin/copilot /usr/local/bin/copilot; else ln -s /acceptance/fixture-claude.mjs /opt/fixture/bin/copilot; fi \
    && ln -s /acceptance/fixture-claude.mjs /opt/fixture/bin/grok
WORKDIR /app
COPY --from=core-dependencies --chown=node:node /fixture-npm-cache /opt/fixture/npm-cache
COPY --from=comment-dependencies /comment-renderer /opt/fixture/comment-renderer
COPY --from=production /app /app
COPY --chown=node:node gespann-core.git /opt/fixture/gespann-core.git
ENV NODE_ENV=production DATA_DIR=/data
USER node
VOLUME /data

FROM fixture AS recording
COPY --from=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d /usr/local/bin/docker /usr/local/bin/docker
ENV PATH=/opt/fixture/bin:$PATH \
    GIT_CONFIG_GLOBAL=/fixture-state/fixture.gitconfig GIT_CONFIG_NOSYSTEM=1 \
    GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0 \
    NPM_CONFIG_CACHE=/opt/fixture/npm-cache NPM_CONFIG_OFFLINE=true

FROM recording AS external
COPY --from=orchestrator /usr/local/bin/gespann-orchestrator /usr/local/bin/gespann-orchestrator
