#!/usr/bin/env bash
# Builds the openGym PWA frontend & static assets for Vercel hosting (while Worker API stays on Cloudflare).
# Configure VITE_API_BASE in Vercel Environment Variables:
#   Preview/Staging: https://opengym-staging.survevinit56.workers.dev
#   Production:      https://opengym.survevinit56.workers.dev
set -euo pipefail
cd "$(dirname "$0")/../.."

# Vercel excludes /api via .vercelignore so legacy Node endpoints are never deployed as Functions.
# Check for required files (not just directory existence, since partial/empty api/coach/core dirs
# can exist from cache or unpacking). Restore all shared modules temporarily when missing.
STAGED_COACH_CORE=0
cleanup_staged_api() {
  if [ "$STAGED_COACH_CORE" -eq 1 ]; then
    rm -rf api
  fi
}
trap cleanup_staged_api EXIT

if [ ! -f "api/coach/core/providers.js" ] || [ ! -f "api/coach/core/categories.js" ] || [ ! -f "api/coach/core/starter-plans.js" ]; then
  if [ ! -f "scripts/vercel/coach-core/providers.js" ] || [ ! -f "scripts/vercel/coach-core/categories.js" ]; then
    echo "ERROR: Missing both api/coach/core files and scripts/vercel/coach-core fallback" >&2
    exit 1
  fi
  if [ ! -f "api/server.js" ]; then
    STAGED_COACH_CORE=1
  fi
  rm -rf api/coach/core
  mkdir -p api/coach/core
  cp -r scripts/vercel/coach-core/. api/coach/core/
  COACH_CORE_FILES=$(find api/coach/core -type f | wc -l | tr -d ' ')
  EXPECTED_FILES=$(find scripts/vercel/coach-core -type f | wc -l | tr -d ' ')
  if [ "$COACH_CORE_FILES" -lt "$EXPECTED_FILES" ] || [ ! -f "api/coach/core/providers.js" ] || [ ! -f "api/coach/core/categories.js" ]; then
    echo "ERROR: Failed to restore all coach-core modules ($COACH_CORE_FILES/$EXPECTED_FILES)" >&2
    exit 1
  fi
  echo "Temporarily staged ${COACH_CORE_FILES} shared coach-core modules for Vercel static build"
fi

LOCK_STAMP="frontend/node_modules/.og-lock.sha256"
CUR_LOCK_SHA=$(node -e "const c=require('crypto'),fs=require('fs');console.log(c.createHash('sha256').update(fs.readFileSync('frontend/package-lock.json')).digest('hex'))")
PREV_LOCK_SHA=$(cat "$LOCK_STAMP" 2>/dev/null || true)

if [ ! -d "node_modules" ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
if [ ! -d "frontend/node_modules" ] || [ ! -d "frontend/node_modules/three" ] || [ "$CUR_LOCK_SHA" != "$PREV_LOCK_SHA" ]; then
  (cd frontend && npm ci --ignore-scripts --no-audit --no-fund)
  printf '%s' "$CUR_LOCK_SHA" > "$LOCK_STAMP"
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

# Remove temporary coach-core staging before Vercel packages output/functions
cleanup_staged_api
if [ -e "dist/api" ]; then
  echo "ERROR: Legacy api/ unexpectedly present in dist/" >&2
  exit 1
fi

COUNT=$(find dist -type f | wc -l | tr -d ' ')
echo "Vercel dist/ ready: ${COUNT} files (VITE_API_BASE=${VITE_API_BASE:-same-origin})"
