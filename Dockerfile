# syntax=docker/dockerfile:1.7
# FFmpeg makes video posters and reads a video's size, length and frame rate (ADR 0025). It
# opens files people upload, so it is built from the current upstream release (Debian's has
# decoder bugs without a fix) with only what that needs: local files, the containers and codecs
# phones and screen recorders write, and WebP output. No network, devices or other encoders.
# It is compiled on the builder's CPU for the target's, as emulating arm64 would take an hour.
FROM --platform=$BUILDPLATFORM debian:bookworm-slim AS ffmpeg-build
ARG TARGETARCH
ARG FFMPEG_VERSION=9.0.2
ARG FFMPEG_SHA256=8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
ARG FFMPEG_BUILD_JOBS=4
RUN set -eu; \
    case "$TARGETARCH" in \
        amd64) arch=x86_64; triplet=x86_64-linux-gnu ;; \
        arm64) arch=aarch64; triplet=aarch64-linux-gnu ;; \
        *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    dpkg --add-architecture "$TARGETARCH"; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gcc make nasm pkg-config \
        xz-utils libc6-dev "gcc-$(echo "$triplet" | tr _ -)" "libc6-dev:$TARGETARCH" \
        "libdav1d-dev:$TARGETARCH" "libwebp-dev:$TARGETARCH"; \
    curl -fsSL "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" -o /tmp/ffmpeg.tar.xz; \
    echo "${FFMPEG_SHA256}  /tmp/ffmpeg.tar.xz" | sha256sum -c -; \
    mkdir /tmp/ffmpeg; \
    tar -xJf /tmp/ffmpeg.tar.xz -C /tmp/ffmpeg --strip-components=1; \
    cd /tmp/ffmpeg; \
    export PKG_CONFIG_LIBDIR="/usr/lib/$triplet/pkgconfig:/usr/share/pkgconfig"; \
    ./configure --prefix=/opt/ffmpeg --enable-cross-compile --target-os=linux --arch="$arch" \
        --cross-prefix="$triplet-" --pkg-config=pkg-config --host-cc=gcc \
        --disable-autodetect --disable-network --disable-devices --disable-hwaccels \
        --disable-doc --disable-debug --disable-ffplay \
        --disable-protocols --enable-protocol=file \
        --disable-demuxers --enable-demuxer=mov,matroska,avi,mpegps,mpegts,flv,ogg,mp3,wav,flac,aac,amr \
        --disable-decoders --enable-decoder=h264,hevc,libdav1d,vp8,vp9,mpeg4,mpeg1video,mpeg2video,h263,mjpeg,prores,theora,flv \
        --disable-encoders --enable-encoder=libwebp --disable-muxers --enable-muxer=image2 \
        --enable-libdav1d --enable-libwebp; \
    make -j"${FFMPEG_BUILD_JOBS}"; \
    make install

# What the server runs besides Node: FFmpeg above, and the Postgres client tools for backups.
# The Debian release is named because FFmpeg is linked against its libraries.
FROM node:24-bookworm-slim AS runtime
ARG POSTGRES_MAJOR=17
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl libdav1d6 libwebp7 \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        -o /usr/share/keyrings/postgresql.asc \
    && . /etc/os-release \
    && echo "deb [signed-by=/usr/share/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
        > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends "postgresql-client-${POSTGRES_MAJOR}" \
    && apt-get purge -y curl \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ffmpeg-build /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/

FROM runtime AS base
WORKDIR /workspace
COPY package.json ./
RUN npm install -g "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")" \
    && rm package.json

# Used by scripts/dev.sh: the checkout is bind-mounted and dependencies live in volumes.
# Do not create the volume mount points here: Docker resets an empty volume's owner to
# the image directory's on every mount, undoing the chown to the host user in dev.sh.
FROM base AS development
ENV NODE_ENV=development
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/* \
    && chown node:node /workspace
CMD ["sh", "scripts/dev-entrypoint.sh"]

# Vite/Rolldown and tsdown run once on the builder's CPU for all target images.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /workspace
COPY package.json ./
RUN npm install -g "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")"
ARG THROW_CHANNEL=dev
# Set only for browser tests, which also need the modules they import (scripts/e2e-source.ts).
ARG E2E_SOURCE=
COPY . .
# The full install above validates workspace patches. The server-only deploy below excludes
# the web app, so allow its SQLite patch to be unused during that narrowed install.
RUN --mount=type=cache,id=throw-pnpm-store,target=/pnpm-store \
    export PNPM_CONFIG_STORE_DIR=/pnpm-store \
    && pnpm install --frozen-lockfile \
    && pnpm --filter @throw/web build \
    && pnpm --filter @throw/server build \
    && printf '\nallowUnusedPatches: true\n' >> pnpm-workspace.yaml \
    && pnpm --filter @throw/server deploy --prod --legacy \
        --os=linux --cpu=x64 --cpu=arm64 --libc=glibc /out

# The deploy above runs once on the build machine for every target image, so it installs
# sharp's prebuilt binaries for each Linux CPU the image ships to (sharp loads the one it runs
# on). Apart from those, the target runtime can consume this dependency tree only while it is
# platform independent.
RUN node scripts/check-deployed-modules.mjs /out/node_modules

FROM runtime AS production
WORKDIR /app
ARG THROW_VERSION=
ARG THROW_CHANNEL=dev
ENV NODE_ENV=production \
    PORT=3000 \
    WEB_DIST_DIR=/app/web \
    MIGRATIONS_DIR=/app/drizzle \
    THROW_VERSION=${THROW_VERSION} \
    THROW_CHANNEL=${THROW_CHANNEL}
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /workspace/apps/server/dist ./dist
COPY --from=build /workspace/apps/server/drizzle ./drizzle
COPY --from=build /workspace/apps/web/dist ./web
# A new named volume takes its owner from the image's directory. Without a volume there, the
# server refuses attachments rather than keep them in the container (ADR 0025).
RUN mkdir -p /data/attachments /data/backups && chown node:node /data/attachments /data/backups
USER node
EXPOSE 3000
# `exec` makes the server the first process, which Docker sends the signal to stop. The shell would
# not pass it on, and Docker would kill everything ten seconds later.
CMD ["sh", "-c", "node dist/db/migrate.mjs && exec node dist/index.mjs"]
