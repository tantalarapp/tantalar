# Tantalar — single image: Node LTS + FFmpeg, SQLite default,
# PostgreSQL via config/secret. Build from the repo root:
#   docker build --build-arg TANTALAR_BUILD_VERSION=<version> -t tantalar:<version> .
# Run (SQLite):
#   docker run -p 8790:8790 -v tantalar-data:/data tantalar:<version>
# See docs/deploy.md for PostgreSQL mode and compose examples.

ARG TANTALAR_BUILD_VERSION=0.1.0-alpha.20261231.1507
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

FROM deps AS build
ARG TANTALAR_BUILD_VERSION
COPY tsconfig.base.json tsconfig.json LICENSE ./
COPY apps ./apps
COPY packages ./packages
COPY plugins ./plugins
COPY scripts ./scripts
COPY packaging/build.mjs packaging/launch.mjs packaging/tools.mjs ./packaging/
COPY Dockerfile README.md ./
COPY docker/compose.sqlite.yml docker/compose.postgres.yml docker/compose.vpn.yml ./docker/
COPY docs/release.md docs/deploy.md ./docs/
RUN node scripts/version.mjs assert "$TANTALAR_BUILD_VERSION"
RUN pnpm run build
RUN pnpm --filter @tantalar/web run build
# The folder of the packages without Docker. Its three parts are three layers of the image: Node.js, the
# dependencies and Tantalar. An update downloads only the parts that changed.
RUN node packaging/build.mjs image /out \
  && cd /out/server-image \
  && mkdir -p /parts/node /parts/app/node_modules \
  && mv runtime/node runtime/LICENSE /parts/node/ && rmdir runtime \
  && mv node_modules/@tantalar node_modules/dev.tantalar.plugin.* /parts/app/node_modules/ \
  && mv node_modules /parts/modules \
  && mv * /parts/app/

# FFmpeg of the Jellyfin project, the same version as in packaging/tools.mjs. It has its own drivers for
# Intel and AMD graphics cards, so the image needs no Mesa and no LLVM from Debian.
FROM scratch AS ffmpeg-amd64
ADD --checksum=sha256:d26a3a733898d6b7072e6a6de692e7f30508c3420ee84b774e554fd1287bdf2e \
  https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.4-1/jellyfin-ffmpeg8_8.1.4-1-bookworm_amd64.deb /ffmpeg.deb
FROM scratch AS ffmpeg-arm64
ADD --checksum=sha256:2114c1375222b63d6a519b7f9183feedc5d295cfa3028ec2768c1b70888b49a5 \
  https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.4-1/jellyfin-ffmpeg8_8.1.4-1-bookworm_arm64.deb /ffmpeg.deb
FROM ffmpeg-$TARGETARCH AS ffmpeg-package

FROM debian:bookworm-slim AS ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends gcc
COPY --from=ffmpeg-package /ffmpeg.deb /tmp/
# Leave out the parts that Tantalar cannot use:
# - The Vulkan drivers, and the QSV library for newer Intel cards, which work through VAAPI.
# - The libraries for Blu-ray menus, audio fingerprints and Vulkan shaders. They bring 60 MB, with ICU and FFTW.
# - The FDK library for AAC sound. FFmpeg has its own AAC, and the license of FDK does not fit the GPL of FFmpeg.
# FFmpeg does not start without these libraries, so one small library with the same functions takes their place.
# Each function stops FFmpeg.
RUN dpkg-deb -x /tmp/ffmpeg.deb / \
  && cd /usr/lib/jellyfin-ffmpeg \
  && rm -rf vainfo share/vulkan lib/libvulkan_* lib/libmfx-gen* lib/libchromaprint.* lib/libfftw3f.* lib/libshaderc_* lib/libfdk-aac.* \
  && nm -D --undefined-only lib/*.so.* | grep -oE '\b((bd|chromaprint|shaderc)_|aacDecoder_|aacEnc)\w+' | sort -u \
    | sed 's/.*/void &(void) { __builtin_trap(); }/' | gcc -shared -nostdlib -Wall -x c -o lib/libunused.so - \
  && for name in libbluray.so.2 libchromaprint.so.1 libshaderc_shared.so.1 libfdk-aac.so.2; do ln -s libunused.so "lib/$name"; done \
  && mkdir -p /parts/usr/lib /parts/usr/share/doc /parts/usr/local/bin \
  && mv /usr/lib/jellyfin-ffmpeg /parts/usr/lib/ && mv /usr/share/doc/jellyfin-ffmpeg8 /parts/usr/share/doc/ \
  && ln -s /usr/lib/jellyfin-ffmpeg/ffmpeg /usr/lib/jellyfin-ffmpeg/ffprobe /parts/usr/local/bin/

FROM debian:bookworm-slim
# Keep this before the build arguments. A new revision or date reuses the layer.
# For security updates, build with --pull: a new base image installs these again. Node.js and FFmpeg stay the same
# until their versions change in this repository.
# The entrypoint needs curl and xz-utils. FFmpeg needs the libraries and the font.
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl xz-utils \
    fontconfig-config fonts-dejavu-core libelf1 libexpat1 libgmp10 libgnutls30 libmp3lame0 libopenmpt0 libopus0 \
    libpciaccess0 libstdc++6 libvorbisenc2 libvpx7 libwebp7 libwebpmux3 libx264-164 libx265-199 libzstd1 libzvbi0 \
    ocl-icd-libopencl1 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/log/apt /var/log/dpkg.log \
  && useradd --uid 1000 --user-group --shell /bin/bash --create-home node
COPY --from=ffmpeg /parts /
RUN ! find /usr/lib/jellyfin-ffmpeg -type f -executable -o -name '*.so*' | xargs ldd 2>&1 | grep 'not found'
COPY --from=build /parts/node/node /usr/local/bin/
COPY --from=build /parts/node/LICENSE /usr/local/share/doc/node/
WORKDIR /app
COPY --from=build /parts/modules ./node_modules
COPY --from=build /parts/app ./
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
