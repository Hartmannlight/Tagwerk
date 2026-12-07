#!/usr/bin/env sh
# Fails unless Cargo.toml, Cargo.lock and every package.json carry the same version (optionally: the given one).
#   sh deploy/release/check-version.sh            # all equal
#   sh deploy/release/check-version.sh 0.2.0      # all equal to 0.2.0 (release tag vX.Y.Z)
set -eu
cd "$(dirname "$0")/../.."
WANT=${1:-$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n1)}
BAD=0
check() { [ "$2" = "$WANT" ] || { echo "$1: $2 (expected $WANT)" >&2; BAD=1; }; }
check Cargo.toml "$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n1)"
for c in node drivers protocol; do
  check "Cargo.lock tagwerk-$c" "$(sed -n "/^name = \"tagwerk-$c\"$/{n;s/^version = \"\(.*\)\"/\1/p}" Cargo.lock)"
done
for f in apps/*/package.json packages/*/package.json; do
  check "$f" "$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' "$f" | head -n1)"
done
[ $BAD = 0 ] && echo "version $WANT everywhere"
exit $BAD
