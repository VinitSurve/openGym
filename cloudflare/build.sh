#!/usr/bin/env bash
# Builds the complete openGym Cloudflare Workers Static Assets bundle into dist/:
#   1. Website informational pages, docs, API reference, images & .well-known
#   2. Root authenticated openGym PWA app (/) + 180 px licensed exercise media (/exercise-media/)
#   3. Browser-only interactive demo (/demo/, sharing root /exercise-media/)
#   4. Community routines static directory (/routines/)
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -d "node_modules" ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
if [ ! -d "frontend/node_modules" ]; then
  (cd frontend && npm ci --ignore-scripts --no-audit --no-fund)
fi
if [ ! -d "cloudflare/node_modules" ]; then
  (cd cloudflare && npm ci --ignore-scripts --no-audit --no-fund)
fi

rm -rf dist && mkdir -p dist

# 1. Website informational & utility assets (about, docs, api, brand, privacy, go/r/nfc, .well-known)
cp -r website/. dist/
rm -f dist/README.md dist/build-images.sh
mv dist/index.html dist/site.html

# Cloudflare/clean Linux or macOS hosts without libwebp in system ffmpeg fall back to ffmpeg-static
if ! command -v ffmpeg >/dev/null || ! ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libwebp; then
  if [ ! -x "node_modules/.bin/ffmpeg-static" ] && ! node -e "require.resolve('ffmpeg-static')" 2>/dev/null; then
    npm install --no-save --no-package-lock --no-audit --no-fund ffmpeg-static
  fi
  export PATH="$(dirname "$(node -p "require('ffmpeg-static')")"):$PATH"
fi
bash website/build-images.sh dist/img

# 2. Root authenticated PWA frontend (/) + licensed 180 px exercise media (/exercise-media/)
(cd frontend && npm run build)
cp -r frontend/dist/. dist/
node scripts/catalogue/stage-media.mjs dist

# 3. Browser-only demo under /demo/ (shares root /exercise-media/ to stay well under 20,000 asset cap)
(cd frontend && VITE_DEMO=1 VITE_IMG_BASE=/exercise-media/still/ VITE_GIF_BASE=/exercise-media/clip/ npm run build)
mv frontend/dist dist/demo

# 4. Community routines static site under /routines/
node scripts/routines/build.mjs --out dist/routines --origin "${SITE_ORIGIN:-https://opengym.survevinit56.workers.dev}"

# 5. Edge cache & security headers
cp cloudflare/_headers dist/_headers

COUNT=$(find dist -type f | wc -l | tr -d ' ')
echo "Cloudflare dist/ ready: ${COUNT} files"
if [ "$COUNT" -gt 20000 ]; then
  echo "ERROR: ${COUNT} files exceeds Cloudflare Workers Free 20,000 asset limit" >&2
  exit 1
fi
