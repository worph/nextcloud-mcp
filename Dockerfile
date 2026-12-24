# syntax=docker/dockerfile:1.6

# --- stage 1: build the Node wrapper ---
FROM node:26-alpine AS build
WORKDIR /wrapper
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev

# Node 26 runtime for the final image (trixie's apt nodejs is v20.x, EOL).
FROM node:26-trixie-slim AS node-runtime

# --- stage 2: final image layered on the upstream nextcloud-mcp-server ---
# Pinned: `latest` is not safe to build on — 0.199.x moved the venv from
# /app/.venv to /opt/venv, which breaks supervisord.conf. 0.72.3 is what the
# 1.0.2 image shipped with; 0.73.0 adds the deck_*_card_comment(s) tools and
# keeps the /app/.venv layout. Bump deliberately and re-test (upstream also
# gained its own talk_* tools, which mcp-proxy.ts shadows with ours).
FROM ghcr.io/cbcoutinho/nextcloud-mcp-server:0.73.0

USER root

# Upstream is Debian trixie, whose apt nodejs is v20.x (EOL), so the Node 26
# binary is copied from the official node:26-trixie-slim image instead.
# libatomic1 and libstdc++6 are the shared libraries that binary links against.
# Versions are pinned to what trixie (incl. trixie-security) serves, so two
# builds of the same commit install the same packages. When Debian supersedes
# one (e.g. a curl security update) the build fails: bump the pin deliberately.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libatomic1=14.2.0-19 \
      libstdc++6=14.2.0-19 \
      supervisor=4.2.5-3 \
      ca-certificates=20250419+deb13u1 \
      curl=8.14.1-2+deb13u7 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node

# Wrapper lives at /wrapper so /app stays owned by the upstream as-shipped.
WORKDIR /wrapper
COPY --from=build /wrapper/dist ./dist
COPY --from=build /wrapper/node_modules ./node_modules
COPY --from=build /wrapper/package.json ./package.json
COPY web/ ./web/

# Wrapper state lives under /app/wrapper-data (persisted via volume).
# Do NOT use /app/data in case the upstream ever ships something there.
# The image runs as the unprivileged `wrapper` user, UID/GID 1000 to match the
# `user: 1000:1000` that Yundera PCS pins. /app/wrapper-data is also chmod'd
# world-writable so the container works under any other runtime UID.
# A bind mount hides this directory: the host one must be writable by the
# runtime UID (see "Data directory ownership" in README.md).
# upstream.env lives in /tmp so a non-root runtime can recreate it at startup.
RUN useradd --uid 1000 --user-group --create-home --shell /usr/sbin/nologin wrapper \
 && mkdir -p /app/wrapper-data \
 && chown wrapper:wrapper /app/wrapper-data \
 && chmod 777 /app/wrapper-data

COPY supervisord.conf /etc/supervisord.conf

ENV PORT=9650 \
    UPSTREAM_PORT=8000 \
    DISCOVERY_PORT=9099 \
    CONFIG_PATH=/app/wrapper-data/config.json \
    UPSTREAM_ENV_PATH=/tmp/upstream.env

EXPOSE 9650 9099/udp

# The `wrapper` user created above.
USER 1000:1000

# Override the upstream image's entrypoint — supervisord is now PID 1.
ENTRYPOINT []
CMD ["supervisord", "-c", "/etc/supervisord.conf"]
