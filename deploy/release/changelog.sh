#!/usr/bin/env sh
# Changelog section from Conventional Commits (spec 13.6) between the previous tag and the given ref.
#   sh deploy/release/changelog.sh v0.2.0            # previous tag found automatically
#   sh deploy/release/changelog.sh v0.2.0 v0.1.0
# Commits that do not follow the convention are listed under "Sonstiges".
set -eu
TO=${1:?usage: changelog.sh <tag|ref> [previous]}
FROM=${2:-$(git describe --tags --abbrev=0 "$TO^" 2>/dev/null || true)}
RANGE=${FROM:+$FROM..}$TO
LOG=$(git log --no-merges --format='%s' "$RANGE")
section() {
  title=$1; pattern=$2
  lines=$(printf '%s\n' "$LOG" | grep -E "$pattern" | sed -E 's/^[a-z]+(\(([^)]*)\))?!?: /- **\2** /; s/\*\*\*\* //' || true)
  [ -n "$lines" ] && printf '### %s\n%s\n\n' "$title" "$lines"
  return 0
}
echo "## ${TO#v} ($(git log -1 --format=%cs "$TO"))"
echo
breaking=$(printf '%s\n' "$LOG" | grep -E '^[a-z]+(\([^)]*\))?!: ' || true)
[ -n "$breaking" ] && printf '### ⚠ Inkompatible Änderungen\n%s\n\n' "$(printf '%s\n' "$breaking" | sed 's/^/- /')"
section "Neu" '^feat(\(|!|:)'
section "Fehlerbehebungen" '^fix(\(|!|:)'
section "Leistung" '^perf(\(|!|:)'
section "Dokumentation" '^docs(\(|!|:)'
other=$(printf '%s\n' "$LOG" | grep -Ev '^(feat|fix|perf|docs|chore|ci|test|build|refactor|style)(\([^)]*\))?!?: ' | grep -v '^$' || true)
[ -n "$other" ] && printf '### Sonstiges\n%s\n\n' "$(printf '%s\n' "$other" | sed 's/^/- /')"
exit 0
