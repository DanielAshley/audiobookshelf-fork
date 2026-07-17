# Security audit: external access via Cloudflare Tunnel

**Date:** 2026-07-17  
**Scope:** This fork at **v2.35.0** (`todo` branch lineage), intended exposure via **Cloudflare Tunnel** from a home server.  
**Method:** Static review of auth, API surface, public endpoints, file I/O, SSRF, Docker deploy, and known upstream advisories (2023–2026).  
**Not done:** Live pentest, fuzzing, or runtime exploit verification.

## Bottom line

Audiobookshelf can be exposed carefully, but it is **not** a zero-trust app. Auth is solid for a self-hosted media server; several **capability-by-design** and **configuration** risks become critical once the origin is on the public internet. Prefer tunnel + strong identity controls over “open login to the world.”

No clear “unauthenticated RCE / full library dump without any secret” was found in this tree at 2.35. Recent upstream IDOR/XSS issues appear addressed. Once anyone has a valid session/share/stream ID or weak/stolen admin credentials, impact is severe (full media + admin host control). Public shares and unauthenticated stream/session/HLS routes are the main **capability risks** for internet exposure. Publishing the Docker host port on all interfaces is the main **deployment footgun**.

**Practical recommendation:** expose only via Cloudflare Tunnel bound to localhost, put **Cloudflare Access** in front if the library is personal, lock down admin, disable shares, rotate the JWT secret, and treat any public-share slug as world-readable media.

---

## Attack surface summary

| Surface | Auth required? | Risk when public |
|--------|----------------|------------------|
| `/login`, `/api/*` (JWT/API key) | Yes (most) | Account takeover if creds weak |
| `/public/share/*`, `/feed/*` | No | Full audio if slug known |
| `/public/session/:id/track/*` | No (session UUID) | Full audio if session ID leaks |
| `/hls/:stream/*` | No (stream ID) | Segments if stream ID leaks |
| `/api/items/:id/cover`, `/api/authors/:id/image` | No (GET) | Cover scraping / ID oracle |
| `/status`, `/ping`, `/healthcheck` | No | Fingerprinting |
| Socket.IO | Token after connect | Broad CORS; unauth connect allowed |
| Admin APIs (filesystem, backups, reprocess) | Admin JWT | Full server impact if admin stolen |
| Fork: reprocess pipeline | Admin | Library write + handoff volume |

---

## Critical / high (fix before exposing)

### 1. Unauthenticated media streaming by secret knowledge

**Severity: High (by design; becomes high when public)**

These endpoints do **not** re-check JWT; possession of an ID is enough:

- **`GET /public/session/:id/track/:index`** — streams library audio for any open playback session
- **`GET /hls/:stream/:file`** — serves HLS segments if `streamId` exists (historical path-traversal issues on HLS were fixed; auth is still absent)
- **Public shares** `/public/share/:slug/...` — anyone with the slug can listen/download (if downloadable)
- **RSS feeds** `/feed/:slug/...` — same model

Session/stream IDs are UUIDs (hard to brute-force), but they appear in client network traffic, mobile apps, logs, and shared URLs. On a public origin, **leak = full book download**.

**Mitigations:**

- Prefer **Cloudflare Access** (or VPN) in front of the whole app for private libraries
- Avoid long-lived public shares/RSS when exposed; use short expiry; no downloadable shares
- Don’t log full media URLs; rotate sessions on suspicious use

### 2. Admin account = full host filesystem + library rewrite

**Severity: High**

If an **admin/root** token is stolen:

- **`GET /api/filesystem`** — directory listing starting at `/` (admin-gated, but entire host FS from the container’s view)
- Backups create/download/apply
- Library scan, delete, upload, match
- This fork’s **reprocess** endpoints rewrite library content via the handoff volume

Root can also exist **with an empty password** (code explicitly allows it).

**Mitigations:**

- Strong unique root password; never empty
- Separate low-priv “listener” users for day-to-day; don’t use root on phones
- Don’t expose admin UI from untrusted networks without Access
- Container: run non-root (compose sets `user: "1001:1001"`), mount only needed library paths

### 3. Docker port published on all interfaces

**Severity: High (deploy config)**

Typical compose mapping:

```yaml
ports:
  - "13378:80"
```

That binds **0.0.0.0:13378**, so the host LAN (and any open router port) can hit ABS **bypassing Cloudflare**.

**Fix for tunnel-only access:**

```yaml
ports:
  - "127.0.0.1:13378:80"
```

Or omit host ports and attach the tunnel sidecar to the same Docker network.

### 4. Legacy JWTs without expiry still accepted

**Severity: High if any old tokens exist**

New access tokens expire (default **1 hour**), refresh **30 days**.  
`jwtAuthCheck` still accepts tokens **with no `exp`** (legacy “old token” path). Those remain valid until the JWT secret rotates.

**Mitigations:**

- After going public: rotate `JWT_SECRET_KEY` / server `tokenSecret` and force re-login for everyone
- Invalidate sessions (logout all / destroy sessions table)
- Prefer refresh-cookie flow over permanent API tokens where possible

### 5. Rate-limit IP spoofing if tunnel headers are wrong

**Severity: Medium–High**

Auth rate limit: **40 attempts / 10 minutes / IP**, using `request-ip` (trusts `X-Forwarded-For`, `CF-Connecting-IP`, etc.).

If ABS is reachable **without** Cloudflare (see #3), attackers can spoof `X-Forwarded-For` and **bypass** rate limits. Express does **not** set `trust proxy`.

**Mitigations:**

- Localhost-only bind + tunnel only
- Keep Cloudflare “proxied” (orange cloud) / tunnel-only
- Optionally tighten CF WAF rate limits on `/login` and `/auth/*`
- Never set `RATE_LIMIT_AUTH_MAX=0` in production

---

## Medium findings

### 6. Unauthenticated cover / author image endpoints

Covers and author images skip JWT (`Auth.authNotNeeded`). Guessable/leaked UUIDs → cover scrape and confirmation that items exist. Lower impact than audio, but useful recon.

### 7. JWT in query string

Passport accepts `?token=...` for bearer-like use. Tokens can land in access logs, browser history, reverse proxies. The app sets `Referrer-Policy: no-referrer` (good). Still prefer `Authorization: Bearer` only for external clients.

### 8. Login success redirect puts tokens in URL

OAuth/local web callback: `?setToken=...&accessToken=...`. Mitigated by no-referrer; still avoid sharing those URLs.

### 9. bcrypt cost factor 8

`bcrypt.hash(password, 8)` is weak by 2026 standards (12+ is common). Offline cracking of a stolen DB is easier.

### 10. OIDC issuer config SSRF (admin-only)

`GET /auth/openid/config?issuer=...` fetches arbitrary URLs **without** the SSRF filter used for covers/podcasts. Requires admin JWT. Still useful for internal network probing if admin is compromised. Keep OIDC auto-register **off** unless you control the IdP.

### 11. API keys act as full user

Keys are JWTs bound to a `userId`. Auth loads that user; stored “API key permissions” are **not applied** in `jwtAuthCheck`. Treat every API key as that user’s full privilege. Don’t mint root keys for automation.

### 12. Socket.IO `cors: { origin: '*' }`

Unauthenticated connections allowed; auth is a later `auth` event. CSRF-style abuse is limited without a token, but the socket surface is open for connection spam / recon.

### 13. Missing app-level security headers

Only CSP `frame-ancestors` (if iframes disallowed) and `Referrer-Policy` are set. No HSTS, `X-Content-Type-Options`, etc. **Cloudflare can supply** many of these at the edge.

### 14. Express session cookie `secure: false`

OIDC flow uses express-session; cookie is not HTTPS-only at the app. Behind Cloudflare HTTPS this is usually OK if the tunnel is the only path; still suboptimal if HTTP ever hits the origin.

### 15. Upload DoS

`/api/upload` (requires `canUpload`): multipart with temp files, no obvious max size in server config. Authenticated uploaders can fill disk.

### 16. Information disclosure on `/status`

Public JSON: app name, version, init state, auth methods. Useful fingerprinting (low severity).

### 17. Fork-specific: reprocess + handoff volume

Admin-only reprocess is fine for authz, but a stolen admin can stage/rewrite library media and interact with the book-processor volume. Ensure `abs-book-processor` is **not** published to the internet; only ABS should be tunneled.

---

## Lower / residual

| Item | Notes |
|------|--------|
| Passwordless root | Explicitly allowed; must not ship that way |
| Share slug enumeration | Depends on slug entropy; use long random slugs |
| HTML sanitizer for login message | Older XSS path fixed (sanitize on save/read) — good in 2.35 |
| Known collection/download IDOR CVEs | Appear **patched** in this tree (library checks present) |
| Path traversal on podcast create | Contained with `isSameOrSubPath` |
| Cover download SSRF | Uses `ssrf-req-filter` unless disabled |
| `DISABLE_SSRF_REQUEST_FILTER` / `EXP_PROXY_SUPPORT` | Do **not** enable for public deploys |

---

## Upstream advisory status (relevant to 2.35)

| Issue | Patched versions | This tree |
|-------|------------------|-----------|
| Session XSS → admin (GHSA-qr9h…) | ≥ 2.33.0 | Looks fixed (no `v-html` device string in config sessions) |
| Login custom message XSS | ≥ 2.33.0 | Sanitized in `authFormData` / update |
| Bulk download cross-library | 2.32.2 | `libraryId` scoped in query |
| Collections library bypass | 2.34.0 | Filtered + middleware check |
| Podcast path traversal | 2.33.2 | Subpath check present |
| Older HLS path traversal (CVE-2023-47624) | old | Path relative check present |

Still treat ABS as an app with an active public security history — keep merging upstream security releases.

---

## What looks solid

- JWT access + rotating refresh tokens, httpOnly refresh cookie when not mobile
- Login rate limiting (when IP is real)
- Password hashing with bcrypt
- Per-library / tag / explicit content permission model on most item routes
- Admin gates on backups, users, filesystem, API keys, reprocess
- SSRF filter on cover/podcast downloads by default
- OIDC web callback restricted to same-origin
- Clickjacking: `frame-ancestors 'self'`
- `x-powered-by` disabled
- Share create is admin-only

---

## Cloudflare tunnel hardening checklist

### Network

1. Tunnel to ABS only; **do not** publish host port on `0.0.0.0`
2. Do not port-forward 13378 on the router
3. Keep book-processor, Ollama, DB, handoff dirs **internal only**

### Cloudflare

4. Orange-cloud / tunnel only; Full (strict) TLS
5. Prefer **Cloudflare Access** (email OTP / Google / etc.) in front of ABS for a private library
6. WAF: rate-limit `/login`, `/auth/*`, `/api/*`
7. Optional: geo allow, bot fight, managed rules
8. If you only need mobile apps that can’t do Access easily, use Access service tokens or a VPN for those clients

### ABS config

9. Strong root password; disable guest if unused
10. No empty passwords; no root on mobile
11. Set explicit `JWT_SECRET_KEY` in env (long random); rotate before go-live if secrets were ever exposed
12. Leave SSRF filter on
13. Leave `ALLOW_CORS` unset
14. Don’t enable public shares / open RSS unless intentional
15. Short access tokens already default; don’t extend refresh to years
16. Minimal API keys; never root-scoped long-lived keys without rotation

### Ops

17. Monitor failed logins (ABS logs username + IP)
18. Backups of `config/` offline
19. Keep image/base OS patched; merge upstream ABS security releases
20. Run `./scripts/reprocess-maintenance-stop.sh` before container restarts (ops integrity, not internet threat)

---

## Recommended exposure models (safest → least)

1. **Best:** Cloudflare Tunnel + **Cloudflare Access** (everyone authenticates at CF, then again at ABS)
2. **Good:** Tunnel + ABS auth only, **no public shares**, strong passwords, localhost bind, CF WAF rate limits
3. **Acceptable for family only:** (2) + dedicated non-admin users + no download permission if not needed
4. **Avoid:** Port-forward ABS, public shares, guest accounts, empty root password, SSRF disabled

---

## Key code references (this repo)

| Area | Location |
|------|----------|
| Auth middleware / public cover ignore | `server/Auth.js` |
| Token issue/refresh/JWT checks | `server/auth/TokenManager.js` |
| Auth rate limiter | `server/utils/rateLimiterFactory.js` |
| App middleware, CORS, routes | `server/Server.js` |
| Public share/session tracks | `server/routers/PublicRouter.js`, `server/controllers/ShareController.js`, `server/controllers/SessionController.js` |
| HLS (no JWT) | `server/routers/HlsRouter.js` |
| Filesystem browse | `server/controllers/FileSystemController.js` |
| Local password hashing | `server/auth/LocalAuthStrategy.js` |
| SSRF on downloads | `server/utils/fileUtils.js` (`downloadFile`) |
| Socket.IO CORS / auth | `server/SocketAuthority.js` |
| Deploy ports / processor isolation | `docker-compose.yml` |

---

## Document history

| Date | Notes |
|------|--------|
| 2026-07-17 | Initial audit for Cloudflare Tunnel external access planning |
