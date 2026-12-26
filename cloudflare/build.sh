#!/usr/bin/env bash
# Builds the openGym PWA frontend + 180 px licensed exercise media into dist/
# for Cloudflare Workers Static Assets (cloudflare/wrangler.jsonc).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d "frontend/node_modules" ]; then
  (cd frontend && npm ci --ignore-scripts)
fi
if [ ! -d "cloudflare/node_modules" ]; then
  (cd cloudflare && npm ci --ignore-scripts)
fi

rm -rf dist
(cd frontend && npm run build)
cp -r frontend/dist dist
node scripts/catalogue/stage-media.mjs dist
cp cloudflare/_headers dist/_headers

echo "Cloudflare dist/ ready: $(find dist -type f | wc -l | tr -d ' ') files"
