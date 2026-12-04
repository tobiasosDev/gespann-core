# gespann-orchestrator. Build from the repo root: docker build -f orchestrator/Dockerfile .
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS codex-login
WORKDIR /cli
COPY src/verify/toolchain/codex-login/package*.json ./
RUN npm ci --no-audit --no-fund \
    && cp /cli/node_modules/@openai/codex-linux-*/vendor/*/bin/codex /codex

FROM rust:1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS build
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

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
# Clients for the docker and ssh sandbox providers (SANDBOX_PROVIDER).
# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update && apt-get install -y --no-install-recommends ca-certificates openssh-client && rm -rf /var/lib/apt/lists/*
COPY --from=docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d /usr/local/bin/docker /usr/local/bin/docker
COPY --from=codex-login /codex /usr/local/bin/codex
COPY licenses/codex/ /usr/local/share/doc/codex/
COPY licenses/docker-cli/ /usr/local/share/doc/docker-cli/
# uid and gid 1000 like the UI image's node user: both write the same /data volume.
RUN groupadd --gid 1000 gespann && useradd --uid 1000 --gid 1000 --create-home gespann \
  && mkdir -p /data && chown gespann:gespann /data
COPY --from=build /src/orchestrator/target/release/gespann-orchestrator /usr/local/bin/gespann-orchestrator
COPY LICENSE /usr/local/share/doc/gespann-orchestrator/LICENSE
COPY --from=build /licenses /usr/local/share/doc/gespann-orchestrator/third-party
ENV DATA_DIR=/data NODE_ENV=production HEALTH_PORT=3001
USER gespann
VOLUME /data
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${HEALTH_PORT:-3001} && printf 'GET /healthz HTTP/1.0\\r\\n\\r\\n' >&3 && grep -q '200 OK' <&3"]
CMD ["gespann-orchestrator"]
