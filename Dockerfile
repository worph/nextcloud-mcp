# syntax=docker/dockerfile:1.6

# --- stage 1: build the Node wrapper ---
FROM node:20-alpine AS build
WORKDIR /wrapper
RUN corepack enable
COPY package.json pnpm-lock.yaml* ./
RUN pnpm install --frozen-lockfile || pnpm install
COPY tsconfig.json ./
COPY src/ ./src/
RUN pnpm run build && pnpm prune --prod

# --- stage 2: final image layered on the upstream nextcloud-mcp-server ---
# Pinned: `latest` is not safe to build on — 0.199.x moved the venv from
# /app/.venv to /opt/venv, which breaks supervisord.conf. 0.72.3 is what the
# 1.0.2 image shipped with; 0.73.0 adds the deck_*_card_comment(s) tools and
# keeps the /app/.venv layout. Bump deliberately and re-test (upstream also
# gained its own talk_* tools, which mcp-proxy.ts shadows with ours).
FROM ghcr.io/cbcoutinho/nextcloud-mcp-server:0.73.0

USER root

# Upstream is Debian trixie — install Node 20 + supervisor + curl via apt.
# nodejs in trixie is v20.x, new enough for built-in fetch (Node >=18).
RUN apt-get update \
 && apt-get install -y --no-install-recommends nodejs supervisor ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# Wrapper lives at /wrapper so /app stays owned by the upstream as-shipped.
WORKDIR /wrapper
COPY --from=build /wrapper/dist ./dist
COPY --from=build /wrapper/node_modules ./node_modules
COPY --from=build /wrapper/package.json ./package.json
COPY web/ ./web/

# Wrapper state lives under /app/wrapper-data (persisted via volume).
# Do NOT use /app/data in case the upstream ever ships something there.
# /app/wrapper-data is chmod'd world-writable so the container works under any
# runtime UID (Yundera PCS pins `user: 1000:1000`, local dev runs as root).
# upstream.env lives in /tmp so a non-root runtime can recreate it at startup.
RUN mkdir -p /app/wrapper-data \
 && chmod 777 /app/wrapper-data

COPY supervisord.conf /etc/supervisord.conf

ENV PORT=9650 \
    UPSTREAM_PORT=8000 \
    DISCOVERY_PORT=9099 \
    CONFIG_PATH=/app/wrapper-data/config.json \
    UPSTREAM_ENV_PATH=/tmp/upstream.env

EXPOSE 9650 9099/udp

# Override the upstream image's entrypoint — supervisord is now PID 1.
ENTRYPOINT []
CMD ["supervisord", "-c", "/etc/supervisord.conf"]
