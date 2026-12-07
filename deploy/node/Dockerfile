# syntax=docker/dockerfile:1.7
# Tagwerk node as a container (spec 2.7, 13.6), e.g. on a Raspberry Pi with Docker. Built by the release pipeline
# from the static musl binaries of deploy/node/build.sh:
#   docker buildx build -f deploy/node/Dockerfile --build-context nodebin=dist/node \
#     --platform linux/amd64,linux/arm64,linux/arm/v7,linux/arm/v6 .
# Run (USB printers need the device nodes; BLE needs the host's D-Bus):
#   docker run -d --name tagwerk-node --restart unless-stopped --network host \
#     -v tagwerk-node:/var/lib/tagwerk-node -v /dev:/dev --device-cgroup-rule "c 189:* rmw" \
#     --device-cgroup-rule "c 166:* rmw" --device-cgroup-rule "c 180:* rmw" \
#     ghcr.io/hartmannlight/tagwerk-node pair --hub https://hub:8080 --token <token>
FROM alpine:3.22 AS extract
ARG TARGETARCH
ARG TARGETVARIANT
RUN --mount=from=nodebin,target=/dist set -eu; \
    case "$TARGETARCH$TARGETVARIANT" in \
      amd64) T=x86_64-unknown-linux-musl ;; \
      arm64) T=aarch64-unknown-linux-musl ;; \
      armv7) T=armv7-unknown-linux-musleabihf ;; \
      armv6) T=arm-unknown-linux-musleabihf ;; \
      *) echo "no node build for $TARGETARCH$TARGETVARIANT" >&2; exit 1 ;; \
    esac; \
    mkdir -p /n && tar -xzf /dist/tagwerk-node-*-$T.tar.gz -C /n --strip-components=1

FROM alpine:3.22
ARG VERSION=dev
LABEL org.opencontainers.image.title="Tagwerk Node" org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.source="https://github.com/Hartmannlight/Tagwerk"
RUN apk add --no-cache ca-certificates tini \
 && mkdir -p /etc/tagwerk-node /var/lib/tagwerk-node
COPY --from=extract /n/tagwerk-node /usr/local/bin/tagwerk-node
COPY --from=extract /n/node.toml /etc/tagwerk-node/node.toml
VOLUME ["/var/lib/tagwerk-node"]
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/tagwerk-node"]
CMD ["run", "--config", "/etc/tagwerk-node/node.toml"]
