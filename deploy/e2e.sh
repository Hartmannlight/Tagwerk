#!/usr/bin/env sh
# Browser E2E (Playwright: Chromium, Firefox, WebKit, mobile) against a fresh hub container.
#   sh deploy/e2e.sh            # builds tagwerk:dev, starts it on an isolated network, runs e2e/, cleans up
set -eu
cd "$(dirname "$0")/.."
NET=tagwerk-e2e
docker build -f deploy/Dockerfile --target runtime -t tagwerk:dev .
docker network create "$NET" >/dev/null 2>&1 || true
docker rm -f tagwerk-e2e-hub >/dev/null 2>&1 || true
docker run -d --name tagwerk-e2e-hub --network "$NET" tagwerk:dev >/dev/null
trap 'docker rm -f tagwerk-e2e-hub >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1' EXIT
docker run --rm --network "$NET" --ipc=host \
  -e TAGWERK_URL=http://tagwerk-e2e-hub:8080 -e TAGWERK_PREVIEW_BUDGET_MS="${TAGWERK_PREVIEW_BUDGET_MS:-30}" -e CI=1 \
  -v "$(pwd)/e2e:/e2e" -v tagwerk-e2e-npm:/root/.npm -w /e2e \
  mcr.microsoft.com/playwright:v1.65.2-noble \
  sh -c "npm install --no-audit --no-fund --silent && npx playwright test"
