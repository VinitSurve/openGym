# How openGym fits together

A map of the code for people about to change it. For running an instance, read
[SELF_HOSTING.md](SELF_HOSTING.md); for the phone apps, [MOBILE.md](MOBILE.md) and
[APP_STORES.md](APP_STORES.md).

## The big picture

One React app runs everywhere: in a browser against your server, inside the Android and iPhone
apps (Capacitor), and as the browser-only demo. The server is small on purpose: plain `node:http`,
JSON files on disk, passkeys for sign-in.

```mermaid
flowchart LR
  subgraph Devices
    B[Browser / PWA]
    A[Android app<br/>APK or Google Play]
    I[iPhone app]
    W[Apple Watch]
    WG[Widgets and<br/>Live Activity]
  end

  subgraph Server["Your server (docker compose)"]
    N["web: nginx<br/>app files, 180 px media"]
    API["api: node:http<br/>server.js"]
    D[("./data<br/>db.json, state-&lt;user&gt;.json,<br/>uploads/, audit.log")]
  end

  B -- HTTPS, cookie --> N
  A -- HTTPS, bearer token --> N
  I -- HTTPS, bearer token --> N
  N -- /api --> API
  API --> D
  W <-- WatchConnectivity --> I
  I -- App Group snapshot --> WG

  MCP["mcp/ (optional)<br/>stdio, reads data, logs via API"] -.reads.-> D
  AI["AI provider<br/>(optional Coach)"]
  API -.Coach jobs.-> AI
  I -.on-device Coach.-> AI
  A -.on-device Coach.-> AI
```

The phone apps also work with no server at all. Then the phone is the account and the state lives
in a file in the app's private storage (MOBILE.md explains the modes).

## The repository

| Path | What lives there |
|---|---|
| `frontend/src/` | The app. `App.jsx` routes to `views/` (one file per screen), `sheets.jsx` holds the bottom sheets, `components/` the shared UI, `store/` the two Zustand stores, `lib/` the logic |
| `frontend/src/lib/` | Pure helpers, each with a `*.test.js` beside it: progression, 1RM, recovery, sync merge, imports, media, the native bridges |
| `frontend/src/locales/` | One pack per language. The key is the English text, English itself has no pack |
| `frontend/src/{instr,exercise-names,exercise-desc}/`, `lib/exercises-data.js` | Generated from `catalogue/` by `scripts/catalogue/build.mjs`. Don't edit by hand |
| `frontend/android/`, `frontend/ios/` | The Capacitor shells and the native plugins (rest alarm, Health Connect, Apple Health, watch, widgets, animation packs) |
| `api/` | `server.js` (routes, sessions, storage), plus small modules split out so they can be tested alone: `media.js`, `sync-stamps.js`, `queue.js`, `nudge.js`, `rate-limit.js`, `durable.js`, `password.js`, `passkeys-store.js`, `device-link.js` |
| `api/coach/` | The optional AI Coach. `core/` has no server state and is shared with the phone apps |
| `api/integrations/` | Settings → Integrations on the server: providers (the webhook first), sealed per-profile connections in `DATA_DIR/integrations/`, a durable outbox with idempotency, backoff and rate limits ([INTEGRATIONS.md](INTEGRATIONS.md)) |
| `web/` | The nginx image: builds the frontend, adds `catalogue/media`, proxies `/api` |
| `catalogue/` | The exercise database: one JSON per exercise, translations, the licensed 180 px media |
| `mcp/` | Optional MCP server for AI clients: reads the data folder, `log_workout` saves through the API |
| `scripts/` | Build and release helpers, see [scripts/README.md](../scripts/README.md) |
| `website/` | opengym.ch, plain HTML |
| `helm/`, `kubernetes/`, `contrib/nix/` | Other ways to deploy |

## Frontend

```mermaid
flowchart TB
  V["views/ and sheets.jsx<br/>(screens and bottom sheets)"] --> S["store/useStore.js<br/>persisted state S"]
  V --> U["store/useUI.js<br/>modals, toasts, timers"]
  V --> L["lib/ (pure logic)"]
  S --> L
  S -- "debounced push, pull, merge" --> API["lib/api.js<br/>the only fetch wrapper"]
  S -- "file mirror" --> M["lib/mobile.js<br/>Capacitor Filesystem"]
  L -. "native bridges" .-> P["Capacitor plugins<br/>android/ and ios/"]
```

- **State.** `useStore.js` holds everything a profile owns (`S`): routines, workouts, weigh-ins,
  settings. It is saved to `localStorage`, mirrored to a file on the phones (WebView storage can be
  evicted), and pushed to the server when signed in. `useUI.js` is everything that should not
  survive a reload.
- **Logic in `lib/`.** Anything that decides what you lift next, or reads a logged session back, is
  a pure function with a test beside it. Views stay thin.
- **Platform switches.** `lib/mobile.js` (`MOBILE`), `lib/channel.js` (APK or store build) and the
  `VITE_DEMO` flag for the demo. Native code is only reached through Capacitor plugins.

## Sync

Each profile is one JSON document with a server revision. A device sends the revision it last
saw; if someone else wrote in between, the server answers 409 with the current document, and the
device merges and tries again.

```mermaid
sequenceDiagram
  participant P as Phone
  participant S as Server
  participant L as Laptop
  P->>S: PUT /api/data (baseRev 7)
  S-->>P: 200, rev 8
  L->>S: PUT /api/data (baseRev 7)
  S-->>L: 409 + document at rev 8
  L->>L: merge field by field (lib/sync-merge.js)
  L->>S: PUT /api/data (baseRev 8)
  S-->>L: 200, rev 9
```

Every change carries its own timestamp, down to one setting or one field of a routine, so the merge
keeps the newest edit of each and a deletion stays deleted. The server applies the same rules for
writers that don't stamp (older apps, API scripts) in `api/sync-stamps.js`.

## Code that exists twice on purpose

The API image only contains `api/`, so a few rules are hand-copied from the frontend instead of
imported. When you change one side, change the other in the same pull request:

| Frontend | Server | Held together by |
|---|---|---|
| `lib/sync-merge.js` | `api/sync-stamps.js` | `lib/sync-stamps-parity.test.js` runs both on the same cases |
| `lib/glyphs.js` | `api/coach/core/glyphs.js` | `lib/coach-parity.test.js` |
| `lib/nudge.js` | `api/nudge.js` | mirrored cases in `lib/nudge.test.js` and `api/test/nudge.test.js` |
| `lib/queue.js` | `api/queue.js` | mirrored cases in `lib/queue.test.js` and `api/test/queue.test.js` |

The last two have no test that compares the code itself, so a change on one side only is not
caught automatically.

Equipment per gym (#808) needed no new rule on either side, on purpose. Each equipment profile
carries its gym's `plates`, `dumbbells`, `barDefaults` and `stackWeights` as ordinary entry fields
(merged field by field like any other, and put back by the server when an older app leaves them
out), and the top-level fields of the same names stay the active gym's copy, which every reader and
every older app keeps using. `frontend/src/lib/gym-inventory.js` keeps the two in step on each
change; its header says how and why. An entry of a list, and a gym's bars, also say when they were
edited and at which gym (`lib/gym-marker.js`), so a merge can tell what a switch only loaded from
what was edited.

The Coach goes the other way: `frontend/src/lib/coach-local.js` imports `api/coach/core/` directly,
so the phone apps run the same prompts and validation as the server. That is why the web image
copies `api/coach/core/` into its build stage.

## Server

`api/server.js` is a single `node:http` server. Routes are keys of one object
(`routes['GET /api/health']`), matched on method and path. Storage is two kinds of JSON file under
`DATA_DIR`: `db.json` for users, passkeys, invites and push subscriptions,
and one `state-<uid>.json` per profile. Every write goes to a temp file first and is renamed over
the old one (`durable.js`), so a crash never leaves half a file.

Sign-in is a passkey (`@simplewebauthn/server`), optionally a password, plus a signed session
cookie. Phones get the same signed session as a bearer token, made by pairing with a one-time code
(`device-link.js`). Every route is listed in `api/openapi.yaml`, and `openapi-routes.test.js` fails
when the two disagree.

## Exercise media

The animations are licensed from Gym visual and not covered by the AGPL (NOTICE.md). The licence
decides where each size may go, and the build follows it:

```mermaid
flowchart LR
  C["catalogue/media<br/>180 px stills + clips"] --> WEB["web image, demo, self-hosted"]
  C --> CI["CI builds (iOS simulator, tests)"]
  Q["private quality folders<br/>240 to 1080 px<br/>(release machine only)"] --> APK["APK: built in"]
  Q --> AAB["Google Play: built in + Play asset packs"]
  Q --> IPA["App Store: built in + Apple-hosted packs"]
```

Nothing larger than 180 px is ever committed, served by a server, or uploaded to CI. The store
packages are put together and signed on the release machine (`scripts/android/build-release.sh`,
`scripts/ios/finish-ipa.sh`).

## Native extras (iPhone)

- **Apple Watch** (`ios/App/Watch`, logic in the `WatchCore` Swift package with its own tests):
  the phone sends a snapshot of the running workout (`lib/watch-sync.js` →
  `WatchBridgePlugin.swift`), the watch runs the session on its own, and sends back small events
  ("set done") that the phone applies through the workout screen's own actions.
- **AirPods heart rate** (iOS 26, `PhoneWorkoutPlugin.swift`, `lib/phone-workout.js`): without an
  Apple Watch taking the workout, the iPhone runs the workout session itself so AirPods Pro 3 measure
  the heart rate, which fills the same per-set fields the watch does.
- **Widgets and the Live Activity** (`ios/App/OpenGymWidgets`): the page writes a small snapshot to
  the App Group (`lib/widgets.js` → `WidgetBridgePlugin.swift`), the widgets read it. On Android the
  same snapshot goes to SharedPreferences (`WidgetBridgePlugin.java`) and `OpenGymWidgetProvider.java`
  draws the Home Screen widget. A tap opens an `opengym://` link the page routes (`lib/widget-links.js`).
- **Animation packs** (`ios/App/AnimationPacksDownloader`, `AnimationPacksPlugin.swift`): the
  sharper animation sizes as Apple-hosted Background Assets.

## CI and releases

```mermaid
flowchart LR
  PR[Pull request] --> T["GitHub Actions<br/>test.yml, catalogue.yml, ios.yml"]
  T --> MAIN[main]
  MAIN --> MIR["mirror.yml"] --> GL["GitLab mirror CI<br/>tests, image checks, scans, SBOMs"]
  MAIN --> PG["pages.yml<br/>demo"]
  REL[Published release] --> DP["docker-publish.yml<br/>GHCR images"]
  RM["Release machine"] --> ART["APK, AAB, IPA<br/>signed locally"]
```

GitHub is the home of the project. GitLab is a fast-forward-only mirror. Release steps are in
[APP_STORES.md](APP_STORES.md) and the [changelog](../CHANGELOG.md) format is described at its top.

---

## Cloudflare-Native Architecture (`cloudflare-native-migration`)

On branch `cloudflare-native-migration`, openGym also runs as a zero-cost, serverless Cloudflare-native deployment with no Windows desktop, no custom domain, and no paid Cloudflare plans or R2 subscription:

```mermaid
flowchart LR
  subgraph Clients
    B["Browser / PWA<br/>(sw.js + IndexedDB)"]
    M["Capacitor Mobile<br/>(Bearer token)"]
  end

  subgraph Cloudflare["Cloudflare Free Plan (*.workers.dev)"]
    SA["Workers Static Assets<br/>(frontend/dist + 180 px media + /demo + /routines)"]
    W["Cloudflare Worker<br/>Fetch + 1-min Cron Trigger"]
    D1[("Cloudflare D1<br/>Users, State, Progress Metadata")]
  end

  subgraph Storage["External Free Storage (No R2, No KV Media)"]
    SB[("Supabase Storage<br/>Private bucket: opengym-media<br/>App & Shared Library Media <= 50 MiB")]
    GD[("Google Drive<br/>openGym/Progress Photos/User/&lt;uid&gt;/YYYY/MM/<br/>Personal Progress Photos Only")]
  end

  B -- "Static files (0 Worker reqs)" --> SA
  B -- "HTTPS /api/* (Cookie)" --> W
  M -- "HTTPS /api/* (Bearer)" --> W
  W --> D1
  W -- "Service role API" --> SB
  W -- "User OAuth (drive.file)" --> GD
  W -. "HTTPS Web Push / OIDC / AI / Webhook" .-> EXT["External HTTPS Services"]
```

### Feature Inventory & Classification

| Feature / Module | Classification | Cloudflare-Native Implementation |
|---|---|---|
| Frontend React 19 + Vite SPA + HashRouter | 1. Directly portable | Built into `dist/`, served via Workers Static Assets |
| Catalogue exercise media (`180 px`, 13,109 files) | 1. Directly portable | Staged into `dist/exercise-media/` under 20,000 asset limit |
| PWA (`manifest.json`, `sw.js`, IndexedDB media cache, `sync-merge.ts`) | 1. Directly portable | Preserved verbatim with cache versioning and offline sync queue |
| Sync conflict resolution (`api/sync-stamps.js`), nudge, queue, wrapped | 1. Directly portable | Imported directly into the Worker |
| WebAuthn passkeys (`@simplewebauthn/server` v13) | 2. Architectural adaptation | WebCrypto-compatible; challenges & credentials stored in D1 |
| Session cookies, CSRF, CORS, Bearer tokens | 2. Architectural adaptation | HMAC-SHA256 via WebCrypto; `sv` revocation stored in D1 `users` |
| User state (`GET/PUT /api/data`, `/api/data/rev`, `/api/nudge-check`) | 2. Architectural adaptation | D1 `user_states` (+ `user_state_chunks` above 750 KB) with optimistic `_rev`/`_wid` |
| Password auth (`api/password.js`) | 2. Architectural adaptation | PBKDF2-SHA256 (`100k` iterations, `<10 ms` CPU) + legacy scrypt migration via D1 |
| Rate limiting & lockout (`api/rate-limit.js`) | 2. Architectural adaptation | D1 `rate_limits` table across stateless isolates |
| Audit log (`api/server.js`) | 2. Architectural adaptation | D1 `audit_log` table with IP masking & retention pruning |
| Device links, recovery codes, phone pairing, watch relay | 2. Architectural adaptation | D1 tables (`device_links`, `pairings`, `watch_codes`, `watch_links`, `watch_mailboxes`) |
| Scoped API tokens, Calendar ICS, MCP OAuth 2.1 | 2. Architectural adaptation | D1 tables + WebCrypto + `fetch()` for CIMD |
| Custom exercise/workout/shared media (`api/media.js`, `cloudflare/src/storage.js`) | 3. External free object storage | **Supabase Storage** (`opengym-media` private bucket, `<= 50 MiB`) + D1 metadata + orphan cleanup; progress photos explicitly blocked from Supabase (`403`) |
| Private Progress Camera (`ProgressPhotos.jsx`, `cloudflare/src/drive.js`) | 2. / 4. Private camera + Drive OAuth | Live `getUserMedia()` (`Front` / `Side` / `Back`), in-memory preview/retake, resumable upload -> **Google Drive** + D1 `progress_photos` consistency; ZERO gallery picker / IDB / localStorage / Cache Storage persistence |
| Web Push (`web-push`) + Rest timers + Reminders | 3. Alternative implementation | Zero-dep WebCrypto RFC 8291/8292 (`fetch()`) + D1 `rest_timers` + 1-min Cron Trigger |
| AI Coach (`api/coach/*`) | 2. / 5. Partial adaptation | HTTPS providers (Anthropic, OpenAI, Gemini, OpenRouter, Compatible, MiniMax) + `fixture` via `fetch()` & `waitUntil()`; local CLI spawns (`claude`/`codex` subprocesses) and ChatGPT-plan loopback OAuth (`POST /api/admin/coach/chatgpt/start` & `/finish`, `COACH_CHATGPT_PLAN=on`, `http://127.0.0.1:1455/auth/callback`) are deliberately omitted in Workers (`AdminCoach.jsx` hides `<ChatGptSignIn />` automatically) |
| Integrations (`webhook`, `strava`) & Community Library & Trainers | 2. Architectural adaptation | D1 normalized tables + Supabase Storage (`opengym-media`) for shared media + Cron outbox delivery |
| OIDC login (`api/oidc/*`) | 4. External credentials | Pure WebCrypto JWKS/PKCE; enabled when `OIDC_ISSUER` & `OIDC_CLIENT_ID` configured |
| Local Unix socket admin CLI (`admin-socket.js`, `recover.js`) | 5. Unsupported in Workers | Replaced by Wrangler D1 commands and authenticated Admin API |

### Static Route & Site Parity Checklist

Comparison between the legacy `main:cloudflare/build.sh` failover bundle (`website/` + `/demo/` + `/routines/`) + self-hosted Node app (`api/server.js`), and the consolidated Cloudflare Workers + Static Assets deployment:

| Route / Capability | Previous Deployment | New Cloudflare Deployment | Notes |
|---|---|---|---|
| Authenticated openGym PWA (`/`, `/index.html`, `/sw.js`, `/manifest.json`) | Self-hosted `nginx` + Node `api/server.js` | **Root `/` & `/index.html`** (`200 OK`, `html_handling: none`) | Preserves SW precaching, offline launch, sync |
| Exercise media catalogue (`/exercise-media/`) | 13,109 180px files in frontend dist | **`/exercise-media/`** (`13,109` 180px files) | Single shared copy under Workers Free 20k cap |
| Browser Demo (`/demo/`, `/demo/sw.js`) | `dist/demo/` with duplicated media | **`/demo/`** (`VITE_DEMO=1` + `VITE_IMG_BASE=/exercise-media/...`) | Same demo + `X-Frame-Options: SAMEORIGIN` |
| Community Routines (`/routines/`, `/routines/<slug>/`, `/routines/index.json`) | `dist/routines/` (`scripts/routines/build.mjs`) | **`/routines/`** (21 pages, 13 index entries, 91 stills) | Served directly with clean directory index resolution |
| Website Landing Page | `/` (`website/index.html`) | **`/site.html`** (`302` from `/site` & `/site/`) | Coexists cleanly with root PWA `/` |
| Docs, API Ref, About, Brand, Privacy (`docs.html`, `api.html`, `about.html`, `brand.html`, `privacy.html`) | Root `/*.html` | **`/docs.html`, `/api.html`, `/about.html`, `/brand.html`, `/privacy.html`** | Identical static URLs + `styles.css`, `site.js`, `img/*` |
| Utility / Redirect Pages (`/go/`, `/it/`, `/nfc/`, `/openrouter/`, `/r/`) | Static HTML directories | **Preserved** (`/go/*`, `/it/*`, `/nfc/*`, `/openrouter/*`, `/r/*`) | Directory `index.html` resolution in `worker.js` |
| Universal Links (`/.well-known/apple-app-site-association`, `assetlinks.json`) | Static `/.well-known/` | **Preserved** via `env.ASSETS` fallback for static GETs | Coexists with MCP OAuth `/.well-known/*` routes |
