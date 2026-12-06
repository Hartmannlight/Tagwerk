#!/usr/bin/env sh
# Builds node release artefacts (spec 2.7, 13.6) in Docker: static musl binaries, tarballs and .debs.
#   sh deploy/node/build.sh                       # all targets
#   sh deploy/node/build.sh aarch64 armv7         # selected targets (aarch64, armv7, armv6, x86_64)
# Output: dist/node/tagwerk-node-<version>-<target>.tar.gz and tagwerk-node_<version>_<arch>.deb
set -eu
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
OUT="$ROOT/dist/node"
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n1)
mkdir -p "$OUT"
[ $# -gt 0 ] || set -- aarch64 armv7 x86_64

for t in "$@"; do
  case "$t" in
    aarch64) TARGET=aarch64-unknown-linux-musl; IMAGE=aarch64-musl; DEB=arm64 ;;
    armv7)   TARGET=armv7-unknown-linux-musleabihf; IMAGE=armv7-musleabihf; DEB=armhf ;;
    armv6)   TARGET=arm-unknown-linux-musleabihf; IMAGE=arm-musleabihf; DEB="" ;;
    x86_64)  TARGET=x86_64-unknown-linux-musl; IMAGE=x86_64-musl; DEB=amd64 ;;
    *) echo "unknown target $t" >&2; exit 1 ;;
  esac
  echo "== $TARGET"
  MSYS_NO_PATHCONV=1 docker run --rm \
    -v "$ROOT:/src" -v tagwerk-cargo:/root/.cargo/registry -v "tagwerk-target-$t:/target" \
    -e CARGO_TARGET_DIR=/target -e CFLAGS_aarch64_unknown_linux_musl=-mno-outline-atomics -w /src "ghcr.io/rust-cross/rust-musl-cross:$IMAGE" \
    sh -c "cargo build --release --locked -p tagwerk-node --target $TARGET && cp /target/$TARGET/release/tagwerk-node /src/dist/node/tagwerk-node-$TARGET"

  # tarball + .deb (in a Debian container for dpkg-deb and correct ownership)
  MSYS_NO_PATHCONV=1 docker run --rm -v "$ROOT:/src" -w /src debian:bookworm-slim sh -eu -c "
    NAME=tagwerk-node-$VERSION-$TARGET
    STAGE=\$(mktemp -d)/\$NAME
    mkdir -p \$STAGE
    install -m 0755 dist/node/tagwerk-node-$TARGET \$STAGE/tagwerk-node
    install -m 0644 deploy/node/tagwerk-node.service deploy/node/60-tagwerk-node.rules deploy/node/node.toml \$STAGE/
    install -m 0755 deploy/node/install.sh \$STAGE/install.sh
    tar -C \$(dirname \$STAGE) --owner=0 --group=0 -czf dist/node/\$NAME.tar.gz \$NAME
    if [ -n '$DEB' ]; then
      PKG=\$(mktemp -d)/pkg
      install -d \$PKG/DEBIAN \$PKG/usr/bin \$PKG/etc/tagwerk-node \$PKG/lib/systemd/system \$PKG/lib/udev/rules.d
      install -m 0755 \$STAGE/tagwerk-node \$PKG/usr/bin/tagwerk-node
      install -m 0644 \$STAGE/node.toml \$PKG/etc/tagwerk-node/node.toml
      install -m 0644 \$STAGE/tagwerk-node.service \$PKG/lib/systemd/system/tagwerk-node.service
      install -m 0644 \$STAGE/60-tagwerk-node.rules \$PKG/lib/udev/rules.d/60-tagwerk-node.rules
      sed -e 's/@VERSION@/$VERSION/' -e 's/@ARCH@/$DEB/' deploy/node/debian/control > \$PKG/DEBIAN/control
      install -m 0644 deploy/node/debian/conffiles \$PKG/DEBIAN/conffiles
      install -m 0755 deploy/node/debian/postinst deploy/node/debian/prerm deploy/node/debian/postrm \$PKG/DEBIAN/
      dpkg-deb --root-owner-group --build \$PKG dist/node/tagwerk-node_${VERSION}_$DEB.deb >/dev/null
    fi
    rm -f dist/node/tagwerk-node-$TARGET
  "
done
ls -l "$OUT"
