# 3D Exercise Library & Asset Delivery Architecture

openGym integrates all **682 exercises** and the official Three.js `TTF1` skinned player from [`cihataykas/talktofit-3d-exercises`](https://github.com/cihataykas/talktofit-3d-exercises) pinned to **v2.2.4** (commit `61230a8e997d0199d31db7978fc77ba22f13c1dd`).

## 1. Upstream Dataset Audit (`v2.2.4`)

Audited directly against commit `61230a8e997d0199d31db7978fc77ba22f13c1dd`:

| Category | Count | Total Bytes | Size (MiB) | Notes |
| --- | ---: | ---: | ---: | --- |
| `catalog.json` | 1 (682 unique IDs) | 422,136 | 0.40 MiB | 100% unique exercise IDs; 1,953 mistake demos across all 682 exercises |
| `clips/` (`<id>-male.bin`, `<id>-female.bin`) | 1,364 | 220,503,540 | 210.29 MiB | 0 missing clips; 0 invalid `TTF1` headers; max file `530,300` B |
| `rigs/` (8 `.bin` + 8 `.json`) | 16 | 10,073,428 | 9.61 MiB | 0 missing; 0 `rigHash` mismatches; max file `1,287,848` B |
| `skins/` (`male.jpg`, `female.jpg`) | 2 | 1,427,867 | 1.36 MiB | Max file `752,393` B |
| `equipment/` (`.bin`, `.json`, `gym3d-LICENSE.txt`) | 1,609 | 68,510,811 | 65.34 MiB | 778 referenced pairs (0 missing), 26 unreferenced pairs (`4.90 MiB`), max file `1,277,456` B |
| **Total `data/`** | **2,992** | **300,937,782** | **287.00 MiB** | `121` SHA-256 duplicate content groups across `data/` |

## 2. Hosting Options Evaluated (Strict Free / Zero-Billing Constraint)

| Option | Capacity & Limits | Egress / Latency | Verdict |
| --- | --- | --- | --- |
| **Vercel Static Assets (`dist/`)** | Current `dist/` already has **13,875 files (340 MiB)**. Adding 2,992 files (`16,867` total / `627 MiB`) exceeds Vercel Hobby's 15,000-file deployment cap and bloats offline/CI builds. | Fast edge, immutable URLs. | **Rejected** for the 287 MiB binary dataset (kept only for tiny compiled UI/metadata chunks). |
| **Cloudflare Workers Static Assets** | Workers Free caps at 20,000 static files (`16,921` after adding 3D assets), bloats every Worker staging/prod deploy, and forces cross-origin serving for Vercel PWA. | Fast edge, immutable URLs. | **Rejected** to keep Worker bundle/assets lean and separate from 287 MiB third-party meshes. |
| **Supabase Storage (`opengym-media`)** | 1 GiB storage free tier (`287 MiB` fits), `50 MiB` max object (`1.28 MiB` max fits), **5 GiB/month shared egress limit** across the project. | Would consume shared project egress needed for openGym's existing app media or require Worker subrequests if proxied. | **Rejected** to avoid exhausting Supabase Free 5 GiB/month egress and Worker subrequests. |
| **Commit-Pinned Immutable CDN + Browser Cache (`v2.2.4`)** | Commit SHA `61230a8e997d0199d31db7978fc77ba22f13c1dd` on `cdn.jsdelivr.net/gh/...` (1-year `immutable` cache, `Access-Control-Allow-Origin: *`, HTTP 200 measured on `.bin`/`.json`/`.jpg`) with automatic failover to `raw.githubusercontent.com/...` at the exact same commit SHA. | `0 B` added to Worker, `0 B` of Supabase egress, `0` files added to Vercel `dist/`. Overridable via `VITE_3D_BASE`. | **Selected** |

> Cloudflare R2 and paid plans are strictly excluded. Personal Progress Photos remain exclusively in Google Drive and never touch public exercise asset caches or Supabase Storage.

## 3. Runtime On-Demand Loading & Storage Isolation

1. **Zero initial PWA startup cost**: Both `three` (`ExercisePlayer`) and the compact 682-exercise metadata catalog (`exercises3d-data.json`) live in lazy-loaded frontend chunks imported only when opening the 3D Exercise Library or tapping **3D Demo** inside an exercise sheet.
2. **Per-exercise minimal fetch**: Viewing one exercise fetches only `<id>-<sex>.bin`, its referenced `rig` (`.json` + `.bin`), skin (`male.jpg` / `female.jpg`), and the exact equipment meshes declared in its `TTF1` header.
3. **In-memory reuse + bounded LRU `CacheStorage` (`opengym-3d-v2.2.4`)**:
   - Shared rigs (`8` total) and skins (`2` total) are cached in memory across exercise switches.
   - Fetched `.bin`, `.json`, and `.jpg` files are cached in a dedicated `opengym-3d-v2.2.4` Cache Storage bucket (isolated from `opengym-rt-*`, `opengym-media-v1`, and strictly separate from Progress Photos) with LRU metadata tracking (`MAX_ENTRIES = 120`, `MAX_BYTES = 48 MiB`), `navigator.storage?.estimate()` guard, and automatic `QuotaExceededError` eviction so 682 exercises are never precached.
4. **Resilient cancellation & failover**: Switching exercises aborts in-flight `fetch` calls via `AbortController`, falls back from jsDelivr to commit-pinned `raw.githubusercontent.com` on primary failure, and cleanly disposes WebGL resources on unmount.
