#!/usr/bin/env bash
# Builds the openGym PWA frontend & static assets for Vercel hosting (while Worker API stays on Cloudflare).
# Configure VITE_API_BASE in Vercel Environment Variables:
#   Preview/Staging: https://opengym-staging.survevinit56.workers.dev
#   Production:      https://opengym.survevinit56.workers.dev
set -euo pipefail
cd "$(dirname "$0")/../.."

# Vercel excludes /api via .vercelignore so legacy Node endpoints are never deployed as Functions.
# When /api is absent during a Vercel build, stage only the pure frontend-shared coach-core modules temporarily.
if [ ! -d "api/coach/core" ]; then
  if [ ! -d "scripts/vercel/coach-core" ]; then
    echo "ERROR: Missing both api/coach/core and scripts/vercel/coach-core fallback" >&2
    exit 1
  fi
  mkdir -p api/coach
  cp -r scripts/vercel/coach-core api/coach/core
  trap 'rm -rf api' EXIT
fi

if [ ! -d "node_modules" ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
if [ ! -d "frontend/node_modules" ]; then
  (cd frontend && npm ci --ignore-scripts --no-audit --no-fund)
fi

rm -rf dist && mkdir -p dist

# 1. Informational website pages & .well-known
cp -r website/. dist/
rm -f dist/README.md dist/build-images.sh
mv dist/index.html dist/site.html

if ! command -v ffmpeg >/dev/null || ! ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libwebp; then
  if [ ! -x "node_modules/.bin/ffmpeg-static" ] && ! node -e "require.resolve('ffmpeg-static')" 2>/dev/null; then
    npm install --no-save --no-package-lock --no-audit --no-fund ffmpeg-static
  fi
  export PATH="$(dirname "$(node -p "require('ffmpeg-static')")"):$PATH"
fi
bash website/build-images.sh dist/img

# 2. Root openGym PWA (/) wired to Cloudflare Worker via VITE_API_BASE + 180 px licensed exercise media
(cd frontend && npm run build)
cp -r frontend/dist/. dist/
node scripts/catalogue/stage-media.mjs dist

# 3. Interactive browser demo (/demo/, shares /exercise-media/)
(cd frontend && VITE_DEMO=1 VITE_IMG_BASE=/exercise-media/still/ VITE_GIF_BASE=/exercise-media/clip/ npm run build)
mv frontend/dist dist/demo

# 4. Community routines static directory (/routines/)
node scripts/routines/build.mjs --out dist/routines --origin "${VERCEL_PROJECT_PRODUCTION_URL:+https://$VERCEL_PROJECT_PRODUCTION_URL}"

COUNT=$(find dist -type f | wc -l | tr -d ' ')
echo "Vercel dist/ ready: ${COUNT} files (VITE_API_BASE=${VITE_API_BASE:-same-origin})"
