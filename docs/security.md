# Security Architecture (Cloudflare Workers)

openGym on Cloudflare preserves the self-hosted security model using WebCrypto primitives, Cloudflare D1 parameterized SQL queries, encrypted Worker secrets, and browser-side privacy scrubbing.

## 1. Secrets & Plan Constraints

- **Secret storage**: `SERVER_SECRET` (HMAC session signing + AES-256-GCM integration/token sealing) and optional `VAPID_PRIVATE_KEY` are stored as encrypted Cloudflare Worker secrets (`npx wrangler secret put ...`), never in Git, frontend bundles, `.env`, or plaintext config.
- **No billing / no R2**: Cloudflare billing is never activated; OAuth scopes used by Wrangler exclude `billing:write`.
- **Fail-closed production & staging guard**: In `production` and `staging` (or any non-localhost HTTPS origin), `getServerSecret()` strictly requires `env.SERVER_SECRET` (`>= 32` non-trivial characters) and fails closed with HTTP `503 { ok: false, code: 'missing-server-secret' | 'invalid-server-secret' }` if missing, weak, or truncated — it never auto-generates or writes a fallback secret to D1 `app_config`. Local development (`http://localhost:8787` / `ENVIRONMENT=dev`) retains an isolated per-DB `WeakMap` + D1 local dev bootstrap convenience.

## 2. Authentication, Passkeys & Sessions

- **Passwords**: Hardware-accelerated WebCrypto `PBKDF2-SHA256` (`100,000` iterations, 16-byte random salt, constant-time byte comparison) replaces heavy `scrypt` to stay inside the 10 ms Workers Free CPU limit. Legacy `$scrypt$` hashes from self-hosted backups verify on login and automatically rehash to PBKDF2-SHA256.
- **Passkeys / WebAuthn**: `@simplewebauthn/server` verifies registration and authentication challenges stored short-lived in D1 (`auth_challenges`, strongly consistent — not KV). Bound to exact production `ORIGIN` and `RP_ID`.
- **Session cookies & revocation**: Sessions are HMAC-SHA256 signed (`__Host-gymsid` on HTTPS bare origins, `HttpOnly; Secure; SameSite=Lax`) carrying the user's `sv` (session version). Changing a password, disabling/deleting an account, or calling `POST /api/logout/all` increments `sv` in D1, immediately invalidating all cookies, scoped `ogt_` API tokens, and Watch relay links across every edge POP.

## 3. Request & Data Protection

- **CSRF & Origin enforcement**: State-changing browser routes verify `Origin` / `Sec-Fetch-Site` against `cfg.origin` (`cloudflare/src/http.js`), refusing cross-origin writes with `403 origin-mismatch` (bearer token clients without ambient cookies authenticate via SHA-256 token hash lookup).
- **SQL injection**: All D1 statements use `.prepare(...).bind(...)` parameter binding (`undefined` values rejected).
- **Rate limiting**: D1 `rate_limits` enforces per-IP and per-account sliding windows and exponential lockouts on login, password resets, email changes, pairing, device links, media uploads, and trainer lookups.
- **SSRF protection (`cloudflare/src/net-guard.js`)**: Push subscription endpoints and outbound webhook URLs require `https:` (except loopback only if explicitly enabled in dev) and block private IPv4/IPv6 CIDR ranges (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, `.local`, `.internal`, cloud metadata hosts).
- **XSS, Upload Validation & Storage Isolation**:
  - **Application media (Supabase Storage)**: `cloudflare/src/storage.js` enforces strict scope isolation, rejecting any `progress*` / `drive:*` object key with `403 forbidden-storage-scope` so personal progress photos can never enter Supabase. `SUPABASE_SERVICE_ROLE_KEY` lives strictly in Worker secrets.
  - **Private Progress Camera (Google Drive)**: Uses per-user PKCE OAuth (`https://www.googleapis.com/auth/drive.file`), AES-256-GCM token sealing bound via AAD `drive-token:<uid>`, `idempotencyKey` upload-before-D1 consistency recovery, `user_id` ownership checks on every `/api/progress-photos/*` route, and `Cache-Control: private, no-store, no-cache, must-revalidate` + `default-src 'none'; sandbox` on image proxy responses. The PWA forbids gallery pickers (`<input type="file">`), IndexedDB (`opengym-media`), `localStorage`, Service Worker caching (`/progress-photos`), and auto-download, revoking ephemeral in-memory `ObjectURL` previews immediately after upload/retake/unmount.
  - Worker verifies SHA-256 content hashes, validates magic bytes (`JPEG`, `PNG`, `WebP`, `GIF`, `MP4/MOV`, `WebM`, `WAV`) and MP4 track durations, and rolls back Supabase objects if the accompanying D1 `media_objects` insert fails.
- **Response headers (`cloudflare/_headers`)**: Static assets ship `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, and strict `Permissions-Policy`.
