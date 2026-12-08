# gespann lite: the UI and the orchestrator in one container on a developer's machine, sandboxes on the
# same Docker engine (its socket is mounted). Build from the repo root: docker build -f lite/Dockerfile .
# `gespann lite start` builds and runs it; the sandbox image is lite/sandbox.Dockerfile.
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS codex-login
WORKDIR /cli
COPY src/verify/toolchain/codex-login/package*.json ./
RUN npm ci --no-audit --no-fund \
    && cp /cli/node_modules/@openai/codex-linux-*/vendor/*/bin/codex /codex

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

FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# git bundles the host's repositories (mounted read-only, owned by another uid: safe.directory); the
# docker CLI drives the sandboxes on the host's engine.
# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/* \
  && git config --system safe.directory '*'
COPY --from=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d /usr/local/bin/docker /usr/local/bin/docker
COPY --from=codex-login /codex /usr/local/bin/codex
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
# No NODE_ENV=production: that demands an https BASE_URL, and lite answers on http://localhost only.
# Root, because the host's docker socket belongs to root (or a group whose id differs per machine).
# One local user: their Jira may sit inside the company network (JIRA_ALLOW_PRIVATE).
ENV LITE=1 BIND_HOST=0.0.0.0 DATA_DIR=/data PORT=3000 BASE_URL=http://localhost:3737 UI_URL=http://127.0.0.1:3000 \
  SANDBOX_PROVIDER=docker SANDBOX_IMAGE=gespann-lite-sandbox SANDBOX_DOCKER_ARGS="--privileged --add-host=host.docker.internal:host-gateway" SANDBOX_USER=user \
  MAX_PARALLEL_JOBS=1 HEALTH_PORT=3001 JIRA_ALLOW_PRIVATE=1
RUN mkdir -p /data
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=10s --start-period=60s --start-interval=1s --timeout=3s CMD node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["gespann-lite-start"]
