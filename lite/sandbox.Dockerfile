# The sandbox image of gespann lite: one container per project, made by the docker provider
# (SANDBOX_IMAGE=gespann-lite-sandbox, SANDBOX_DOCKER_ARGS=--privileged, SANDBOX_USER=user). It has what
# docs/self-host.md lists for a sandbox host: Node, git, Codex, Playwright's MCP server and its Chromium,
# a screen (Xvfb on :99) with ffmpeg for the recording, and its own Docker engine for the recipes.
# Build from the repo root: docker build -f lite/sandbox.Dockerfile -t gespann-lite-sandbox .
# The launcher copies the exact compiled runner and dependencies from its UI image.
# A standalone build can still compile the runner directly from the checkout.
ARG LITE_RUNNER_IMAGE=runner
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runner
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY docs ./docs
RUN npm run build:runner && npm prune --omit=dev

FROM ${LITE_RUNNER_IMAGE} AS bundled

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

# Freeze the signed Debian indexes used for this image and subsequent browser dependencies.
RUN sed -i -E 's@https?://deb.debian.org/debian-security@http://snapshot.debian.org/archive/debian-security/20261201T000000Z@g; s@https?://deb.debian.org/debian$@http://snapshot.debian.org/archive/debian/20261201T000000Z@g' /etc/apt/sources.list.d/debian.sources \
    && printf 'Acquire::Check-Valid-Until "false";\n' > /etc/apt/apt.conf.d/99snapshot \
    && apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git gnupg procps iptables xz-utils \
    xvfb x11-utils ffmpeg imagemagick unzip \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && echo "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  /etc/apt/keyrings/docker.asc" | sha256sum -c - \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update && apt-get install -y --no-install-recommends docker-ce=5:29.9.3-1~debian.12~bookworm docker-ce-cli=5:29.9.3-1~debian.12~bookworm containerd.io=2.4.2-4~debian.12~bookworm docker-buildx-plugin=0.39.1-1~debian.12~bookworm docker-compose-plugin=5.8.1-1~debian.12~bookworm \
  && rm -rf /var/lib/apt/lists/*

# Codex and the browser tool for every sandbox; Chromium and its system libraries where every user reads them.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY lite/sandbox/toolchain/install-browsers.sh lite/sandbox/toolchain/browser-archives.txt /opt/gespann-tools/
COPY lite/sandbox/toolchain/package.json lite/sandbox/toolchain/package-lock.json /opt/gespann-tools/
RUN (cd /opt/gespann-tools && npm ci --no-audit --no-fund) \
  && ln -s /opt/gespann-tools/node_modules/.bin/codex /usr/local/bin/codex \
  && ln -s /opt/gespann-tools/node_modules/.bin/playwright-mcp /usr/local/bin/playwright-mcp \
  && sh /opt/gespann-tools/install-browsers.sh \
  && rm -rf /var/lib/apt/lists/* /root/.npm

# The provider's default SANDBOX_HOME is /home/user: the image's uid 1000 (node) becomes `user` there, with
# the Docker engine's group. Its HOME is the sandbox's, so Codex reads the config below directly.
RUN usermod -l user -d /home/user -m node && groupmod -n user node && usermod -aG docker user \
  && mkdir -p -m 1777 /tmp/.X11-unix
COPY --chown=user:user lite/sandbox/codex-config.toml /home/user/.codex/config.toml
COPY lite/sandbox/start.sh /usr/local/bin/gespann-sandbox-start
COPY LICENSE /usr/local/share/doc/gespann-lite-sandbox/LICENSE
COPY --from=bundled /app/package.json /opt/gespann/package.json
COPY --from=bundled /app/dist /opt/gespann/dist
COPY --from=bundled /app/docs /opt/gespann/docs
COPY --from=bundled /app/node_modules /opt/gespann/node_modules
RUN printf '#!/bin/sh\nexec node /opt/gespann/dist/bin.js "$@"\n' > /usr/local/bin/gespann-lite-runner \
  && chmod +x /usr/local/bin/gespann-lite-runner

# Recipes run `docker compose` against the engine inside; its images outlive a stopped sandbox in this
# volume, and `docker rm -v` (the provider's remove) deletes them with the sandbox.
VOLUME /var/lib/docker
ENV DISPLAY=:99
HEALTHCHECK --interval=5s --start-period=60s --start-interval=1s --timeout=3s \
  CMD runuser -u user -- docker info >/dev/null && runuser -u user -- xdpyinfo >/dev/null
CMD ["gespann-sandbox-start"]
