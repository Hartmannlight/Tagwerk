#!/usr/bin/env sh
# Sets the one shared version (spec 13.6) in Cargo.toml and every package.json, and updates Cargo.lock.
#   sh deploy/release/set-version.sh 0.2.0
set -eu
cd "$(dirname "$0")/../.."
V=${1:?usage: set-version.sh X.Y.Z}
echo "$V" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' || { echo "not a SemVer version: $V" >&2; exit 1; }
sed -i.bak -E "0,/^version = \".*\"/s//version = \"$V\"/" Cargo.toml && rm Cargo.toml.bak
for f in apps/*/package.json packages/*/package.json; do
  sed -i.bak -E "0,/\"version\": \"[^\"]*\"/s//\"version\": \"$V\"/" "$f" && rm "$f.bak"
done
# keep Cargo.lock in step without network access
sed -i.bak -E "/^name = \"tagwerk-(node|drivers|protocol)\"$/{n;s/^version = \".*\"/version = \"$V\"/}" Cargo.lock && rm Cargo.lock.bak
sh deploy/release/check-version.sh "$V"
