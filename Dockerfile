# Tantalar — single image: Node LTS + ffmpeg, SQLite default,
# PostgreSQL via config/secret. Build from the repo root:
#   docker build --build-arg TANTALAR_BUILD_VERSION=<version> -t tantalar:<version> .
# Run (SQLite):
#   docker run -p 8790:8790 -v tantalar-data:/data tantalar:<version>
# See docs/deploy.md for PostgreSQL mode and compose examples.

ARG TANTALAR_BUILD_VERSION=0.1.0-alpha.20261230.1426
ARG TANTALAR_BUILD_REVISION=""
ARG TANTALAR_BUILD_DATE=""

# Package manifests only. A source edit does not change the dependency stages.
FROM node:22-bookworm-slim AS manifests
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps ./apps
COPY packages ./packages
COPY plugins ./plugins
RUN find apps packages plugins \( -type f ! -name package.json -o -type d -empty \) -delete

FROM node:22-bookworm-slim AS deps
RUN corepack enable
WORKDIR /app
COPY --from=manifests /app ./
RUN pnpm install --frozen-lockfile

# The server reads apps/web/dist, so the web packages stay out of the image.
FROM deps AS prod-deps
RUN find . -name node_modules -type d -prune -exec rm -rf {} + \
  && CI=true pnpm install --prod --frozen-lockfile --offline \
    --filter '!@tantalar/web'

FROM deps AS build
ARG TANTALAR_BUILD_VERSION
COPY tsconfig.base.json tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY plugins ./plugins
COPY scripts ./scripts
COPY packaging/tools.mjs ./packaging/
COPY Dockerfile README.md ./
COPY docker/compose.sqlite.yml docker/compose.postgres.yml docker/compose.vpn.yml docker/compose.unraid.yml ./docker/
COPY docs/release.md docs/deploy.md ./docs/
RUN node scripts/version.mjs assert "$TANTALAR_BUILD_VERSION"
RUN pnpm run build
RUN pnpm --filter @tantalar/web run build
RUN mkdir /out && tar -cf /tmp/out.tar --exclude=node_modules . && tar -xf /tmp/out.tar -C /out

FROM node:22-bookworm-slim
# Keep this before the build arguments. A new revision or date reuses the layer.
# For security updates, build with --pull: a new base image installs these again.
# FFmpeg only recommends the drivers for Intel and AMD graphics cards, so they are named here. The Intel driver
# in "main" has only a limited set of encoders. The complete one is in "non-free".
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg curl xz-utils mesa-va-drivers \
    $([ "$(dpkg --print-architecture)" != amd64 ] || echo intel-media-va-driver-non-free i965-va-driver) \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app
COPY --from=prod-deps /app ./
COPY --from=build /out ./
ARG TANTALAR_BUILD_VERSION
ARG TANTALAR_BUILD_REVISION
ARG TANTALAR_BUILD_DATE
LABEL org.opencontainers.image.title="Tantalar" \
      org.opencontainers.image.version="$TANTALAR_BUILD_VERSION" \
      org.opencontainers.image.revision="$TANTALAR_BUILD_REVISION" \
      org.opencontainers.image.created="$TANTALAR_BUILD_DATE" \
      org.opencontainers.image.source="https://github.com/tantalarapp/tantalar"
ENV NODE_ENV=production \
    TANTALAR_CONFIG_FILE=/config/tantalar.yaml \
    TANTALAR_DATA_DIR=/data \
    TANTALAR_INSTALL=docker \
    TANTALAR_BUILD_VERSION=$TANTALAR_BUILD_VERSION \
    TANTALAR_BUILD_COMMIT=$TANTALAR_BUILD_REVISION \
    TANTALAR_BUILD_DATE=$TANTALAR_BUILD_DATE

COPY docker/entrypoint.sh /usr/local/bin/tantalar-entrypoint
# setpriv (util-linux, an Essential Debian package) drops to PUID/PGID at start.
RUN chmod +x /usr/local/bin/tantalar-entrypoint \
  && setpriv --version \
  && mkdir -p /data /config \
  && ln -s /data /app/data

EXPOSE 8790
EXPOSE 8096
EXPOSE 8097
# The boot storage check reads the whole SQLite file before /healthz answers.
# A large database on a slow disk needs minutes (see docs/deploy.md).
HEALTHCHECK --interval=15s --timeout=5s --start-period=5m --retries=5 \
  CMD curl -fsS http://127.0.0.1:${TANTALAR_PORT:-8790}/healthz || exit 1

ENTRYPOINT ["tantalar-entrypoint"]
CMD ["server"]
