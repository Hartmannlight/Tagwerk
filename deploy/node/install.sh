#!/bin/sh
# Tagwerk node installer (spec 2.7, 7.8): user `tagwerk`, binary, config, udev rules, systemd unit.
#   sudo sh install.sh                          # from an unpacked tarball (binary next to this script)
#   sudo sh install.sh tagwerk-node-…tar.gz     # from a tarball
#   TAGWERK_NODE_URL=https://…/download sudo -E sh install.sh   # download the tarball for this machine
# Idempotent: re-running updates the binary and keeps node.toml and the pairing.
set -eu

die() { echo "install.sh: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "please run as root (sudo)"
command -v systemctl >/dev/null || die "systemd is required"

case "$(uname -m)" in
  aarch64|arm64) TARGET=aarch64-unknown-linux-musl ;;
  armv7l|armv8l) TARGET=armv7-unknown-linux-musleabihf ;;
  armv6l)        TARGET=arm-unknown-linux-musleabihf ;;
  x86_64|amd64)  TARGET=x86_64-unknown-linux-musl ;;
  *) die "unsupported architecture $(uname -m)" ;;
esac

HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

SRC=""
if [ $# -ge 1 ]; then
  [ -f "$1" ] || die "$1 not found"
  tar -xzf "$1" -C "$WORK"
  SRC=$(find "$WORK" -name tagwerk-node -type f -perm -u+x | head -n1 | xargs dirname)
elif [ -x "$HERE/tagwerk-node" ]; then
  SRC=$HERE
elif [ -n "${TAGWERK_NODE_URL:-}" ]; then
  VERSION=${TAGWERK_NODE_VERSION:-latest}
  URL="$TAGWERK_NODE_URL/tagwerk-node-$VERSION-$TARGET.tar.gz"
  echo "downloading $URL"
  if command -v curl >/dev/null; then curl -fsSL "$URL" -o "$WORK/n.tgz"; else wget -qO "$WORK/n.tgz" "$URL"; fi
  tar -xzf "$WORK/n.tgz" -C "$WORK"
  SRC=$(find "$WORK" -name tagwerk-node -type f | head -n1 | xargs dirname)
else
  die "no tagwerk-node binary found – pass a tarball or set TAGWERK_NODE_URL"
fi
[ -n "$SRC" ] && [ -f "$SRC/tagwerk-node" ] || die "tarball does not contain tagwerk-node"
"$SRC/tagwerk-node" --version >/dev/null 2>&1 || die "the binary does not run on this machine (expected $TARGET)"

# user and groups
getent group tagwerk >/dev/null || groupadd --system tagwerk
getent passwd tagwerk >/dev/null || useradd --system --gid tagwerk --home-dir /var/lib/tagwerk-node --no-create-home --shell /usr/sbin/nologin tagwerk
for g in dialout bluetooth; do getent group "$g" >/dev/null && usermod -aG "$g" tagwerk || true; done

# files
systemctl stop tagwerk-node 2>/dev/null || true
install -m 0755 "$SRC/tagwerk-node" /usr/bin/tagwerk-node
install -d -m 0755 /etc/tagwerk-node
[ -f /etc/tagwerk-node/node.toml ] || install -m 0644 "$SRC/node.toml" /etc/tagwerk-node/node.toml
install -d -m 0750 -o tagwerk -g tagwerk /var/lib/tagwerk-node
install -m 0644 "$SRC/60-tagwerk-node.rules" /etc/udev/rules.d/60-tagwerk-node.rules
install -m 0644 "$SRC/tagwerk-node.service" /etc/systemd/system/tagwerk-node.service

udevadm control --reload-rules && udevadm trigger --subsystem-match=usb --subsystem-match=usbmisc || true
systemctl daemon-reload || echo "warning: systemd not running (container?) – run systemctl daemon-reload later"

echo "tagwerk-node $(/usr/bin/tagwerk-node --version | awk '{print $2}') installed ($TARGET)."
if [ -f /var/lib/tagwerk-node/credentials.toml ]; then
  systemctl enable --now tagwerk-node
  echo "already paired – service (re)started."
else
  echo "next: in the Studio open Nodes → Add node, run the shown 'sudo tagwerk-node pair …' here,"
  echo "      then: sudo systemctl enable --now tagwerk-node"
fi
