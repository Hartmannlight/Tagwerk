# syntax=docker/dockerfile:1.7
# Tagwerk hub image (spec 2.7): node:24-bookworm-slim + poppler-utils + tagwerk-node sidecar binary.
# Stages: node-build (Rust) · deps (pnpm) · studio (Vite build) · test (vitest incl. hub↔node E2E) · runtime

ARG NODE_IMAGE=node:24-bookworm-slim
ARG RUST_IMAGE=rust:1-bookworm
# where the tagwerk-node sidecar binary comes from: node-build (compile here) or node-prebuilt (release pipeline:
# static musl binaries from deploy/node/build.sh, passed as `--build-context nodebin=dist/node`)
ARG NODE_BIN_FROM=node-build

# ---------------------------------------------------------------- tagwerk-node (Rust)
FROM ${RUST_IMAGE} AS node-build
WORKDIR /src
COPY Cargo.toml Cargo.lock* ./
COPY crates ./crates
COPY packages/protocol/fixtures ./packages/protocol/fixtures
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release -p tagwerk-node && cp target/release/tagwerk-node /usr/local/bin/tagwerk-node

# ---------------------------------------------------------------- tagwerk-node from release tarballs
FROM ${NODE_IMAGE} AS node-prebuilt
ARG TARGETARCH
RUN --mount=from=nodebin,target=/dist set -eu;     case "$TARGETARCH" in amd64) T=x86_64-unknown-linux-musl ;; arm64) T=aarch64-unknown-linux-musl ;;       *) echo "no prebuilt node for $TARGETARCH" >&2; exit 1 ;; esac;     mkdir -p /tmp/n && tar -xzf /dist/tagwerk-node-*-$T.tar.gz -C /tmp/n --strip-components=1     && install -D -m 0755 /tmp/n/tagwerk-node /usr/local/bin/tagwerk-node

FROM ${NODE_BIN_FROM} AS node-bin

# ---------------------------------------------------------------- JS dependencies
FROM ${NODE_IMAGE} AS deps
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json vitest.config.ts ./
COPY packages ./packages
COPY apps ./apps
RUN --mount=type=cache,target=/pnpm/store pnpm install --frozen-lockfile

# ---------------------------------------------------------------- studio build
FROM deps AS studio
RUN if [ -f apps/studio/package.json ]; then pnpm --filter @tagwerk/studio run build; else mkdir -p apps/studio/dist; fi

# ---------------------------------------------------------------- tests (docker build --target test)
FROM deps AS test
# poppler for PDF rastering (spec 4.8), CUPS ipptool + test files for the IPP acceptance test (spec 13)
RUN apt-get update  && apt-get install -y --no-install-recommends poppler-utils cups-ipp-utils  && rm -rf /var/lib/apt/lists/*
COPY --from=node-build /usr/local/bin/tagwerk-node /usr/local/bin/tagwerk-node
ENV TAGWERK_NODE_BIN=/usr/local/bin/tagwerk-node CI=1
CMD ["pnpm", "exec", "vitest", "run", "apps/hub"]

# ---------------------------------------------------------------- production dependencies only
FROM ${NODE_IMAGE} AS prod-deps
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps/hub ./apps/hub
RUN --mount=type=cache,target=/pnpm/store pnpm install --frozen-lockfile --prod --filter "@tagwerk/hub..." \
 && rm -rf packages/*/test packages/*/golden packages/*/scripts apps/hub/test

# ---------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ARG VERSION=dev
LABEL org.opencontainers.image.title="Tagwerk Hub" org.opencontainers.image.version="${VERSION}" org.opencontainers.image.source="https://github.com/Hartmannlight/Tagwerk"
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 tagwerk \
 && useradd --system --uid 10001 --gid tagwerk --home-dir /data --shell /usr/sbin/nologin tagwerk \
 && mkdir -p /data && chown tagwerk:tagwerk /data \
 && printf '#!/bin/sh\n# tagwerk-hub <openapi|seed|backup|restore> (spec 13.5)\nexec node /app/apps/hub/src/cli.ts "$@"\n' > /usr/local/bin/tagwerk-hub \
 && chmod 755 /usr/local/bin/tagwerk-hub
WORKDIR /app
COPY --from=prod-deps /app ./
COPY --from=studio /app/apps/studio/dist ./apps/studio/dist
COPY --from=node-bin /usr/local/bin/tagwerk-node /usr/local/bin/tagwerk-node
ENV NODE_ENV=production \
    TAGWERK_DATA_DIR=/data \
    TAGWERK_HTTP_PORT=8080 \
    TAGWERK_IPP_PORT=8631 \
    TAGWERK_STUDIO_DIR=/app/apps/studio/dist \
    TAGWERK_LOCAL_NODE_BIN=/usr/local/bin/tagwerk-node
USER tagwerk
VOLUME ["/data"]
EXPOSE 8080 8631
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.TAGWERK_HTTP_PORT||8080)+'/api/v1/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/hub/src/main.ts"]
