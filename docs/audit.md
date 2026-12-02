# Audit, 2026-11-11

Scope: speed and security of https://dni.onegoodman.studio and this repository at `439fa41`.
Method: reading all of `public/*.js`, `worker/`, `server/`, `wrangler.toml`, `public/_headers`, `scripts/`;
`curl` against production; `wrangler dev --local` and Node for everything that was changed or timed.
No browser was used, nothing was deployed, nothing in the Cloudflare account was touched, and no
real-looking personal data was sent anywhere (every payload used the unassigned 95.000.000 range with
the names PRUEBA / FALSO; against production only `GET /api/health` and `HEAD`/`GET` of static files were sent).

Status key for external facts: **verified** (command or source named) or **recalled** (not checked this session).

## 1. Where user data goes

| Data | Leaves the browser? | Where | Evidence |
|---|---|---|---|
| Photos (front, back, strip) | No | stay in canvases; only a SHA-1 of each strip image is sent | `public/app.js:874-880` (hash then `fetch('api/sign')`); no other `fetch` in `app.js` (`grep -n "fetch(" app.js` gives one hit, `:880`) |
| Form fields (apellido, nombres, DNI, sexo, dates, ejemplar, trámite, CUIL, nacionalidad, raw code text) | Yes, only on "Agregar a Apple Wallet" | `POST /api/sign` on the same origin, about 400-560 B | `app.js:880-884`, `worker/index.mjs` |
| The signed pass (zip) | No | built in the page, handed to the service worker, navigated as `/pkpass/<serial>.pkpass` | `app.js:891-915`, `public/sw.js:16-36` |
| Anything in `localStorage` / IndexedDB / cookies / URL parameters | Not used | | `grep -nE "localStorage\|sessionStorage\|indexedDB\|location\.(search\|hash)\|URLSearchParams" public/*.js` is empty |
| Third-party requests | None | CSP `default-src 'self'` and no external URL in html/css/js | `public/_headers`, `grep -n "https\?://" public/index.html public/styles.css public/app.js` shows only the README-style link to github.com in a plain `<a>` |

Server side (Worker, `worker/index.mjs`):

- The request body is parsed, signed and answered; nothing is written. No KV, D1, R2, Durable Object, `waitUntil` or `fetch` appears in the file (verified by reading all 76 lines).
- The only write is `env.PASES.writeDataPoint({ blobs: ['sign'], indexes: ['sign'] })` (`worker/index.mjs:23`): one constant word per signed pass, no IP, no field, no serial. `scripts/stats.mjs` only reads that dataset through the Cloudflare SQL API with a token the owner supplies in the environment; it logs nothing and stores nothing.
- `console.error('[pass]', e)` runs only for status >= 500 (`:62`). The errors that can reach it (crypto, missing certificate) do not carry the request body. Before the fix below, a body of `null` produced a TypeError there ("Cannot read properties of null (reading 'fields')"), which contains no data either.
- The rate limiter key is the IP (`CF-Connecting-IP`), held by Cloudflare's binding, not by this code.
- `wrangler.toml`: `[observability] enabled = true` with `invocation_logs = false`. **Not verified in the dashboard**: whether Workers Logs/traces are actually off for request payloads there; the file says only error `console.*` lines are kept.
- Cloudflare itself sees IP, path and status for every request, as `index.html` already says (verified by reading `index.html` privacy list; that Cloudflare keeps nothing of the body is **recalled**, not checked).
- Claims in README/index.html on data flow match the code as far as read. One precision: the README says the signed `.pkpass` carries the photo; the service worker holds those bytes in memory for at most 120 s (`sw.js:21`) and never in a Cache (`sw.js:27-36` returns before the caching branch).

## 2. Security checklist

1. **DOM sinks.** `grep -nE "innerHTML|insertAdjacent|document.write|eval\(|new Function|javascript:|outerHTML"` over `public/*.js` finds only `app.js:688` and `:709`, both `innerHTML = ''` (clearing). Every user-controlled string reaches the DOM through `textContent` (`:683`, `:696-697`, `:716`, `:700-704`). The one `href` built from data (`:699-700`) comes from the fixed `attributedValue` in `pass-json.js:95`, not from input. **Pass.**
2. **Stored state, URL parameters, scanned input.** No storage and no URL parameters are read. Scanned PDF417/QR text goes through `parseDni` (`app.js:311-335`): digit/letter/date checks per field, JWT dropped; an unparseable payload is kept verbatim only in the `raw` textarea and sent as the barcode message (<= 400 chars, `pass-json.js:37`). The text is never injected as HTML. **Pass**, with the residual noted in section 6.
3. **Worker signing endpoint.**
   - Pass type, team id and org name come from `wrangler.toml` `[vars]` (`worker/index.mjs:31`), never from the body. Verified under `wrangler dev`: a body carrying `organizationName: "Banco"` and `passTypeIdentifier: "pass.evil"` produced a pass with the configured values.
   - The manifest is built server-side from the server's own icons plus three SHA-1 strings (`server/pkpass.mjs`, `signClientPass`); the three keys and the 40-hex format are enforced.
   - **Finding (fixed):** free text was not whitelisted. Before the fix, `apellido: "Visit http://x.example"` was signed. See section 4, commit 1.
   - **Finding (fixed):** body `null` gave a 500 and an error log line; arrays passed the `typeof === 'object'` check.
   - Size: 8192 characters, checked after reading the body; now also by `Content-Length` first.
   - Abuse: `SIGN_LIMITER` 6 per 10 s per IP. Measured under `wrangler dev --local`: nine POSTs in a row gave `200 200 200 200 200 200 429 429 429`. Whether the production limiter behaves identically is **not verified** (would need to hammer production).
   - CORS: the Worker sends no `Access-Control-*` header and answers `OPTIONS` with 404; a cross-site `Origin` gets 403 (`:41`). Verified locally. A request without `Origin` (curl) is accepted by design.
   - Error responses: fixed strings or the validation message; no stack or field values.
   - `GET /api/health` returns `passTypeId`, `teamId`, `orgName` and whether signing is configured. Those three values are inside every pass, so this is low (section 6).
4. **Signing key and certificates.** `certs/*`, `.env`, `.dev.vars`, `.wrangler/` are ignored; `git ls-files` lists only `certs/.gitkeep` (verified). History: `git log --all -p -S` for `-----BEGIN`, `PRIVATE KEY`, `LS0tLS1CRUdJTi` (base64 of `-----BEGIN`), `AKIA`, `ghp_`, `cloudflare_api`, `api_token` found nothing except the two commits that contain the PEM *parser regex* in `server/pkpass.mjs`. `git log --all --name-only` shows no `.pem/.p12/.cer/.env/.dev.vars` ever committed. The untracked local `dni-wallet.bundle` (4 commits, Sep 11) was cloned into a scratch directory and searched the same way: no key, no 8-digit number other than code constants. History was also scanned for 8-digit numbers outside the unassigned range: only code constants (`90000000`) and the `12345678` placeholder.
5. **`server/` and `Dockerfile`.** Not used by production: `wrangler.toml` has `main = "worker/index.mjs"`, no CI file references either. `server/pkpass.mjs` and `server/assets/` are live (imported by the Worker and by `scripts/gen-pass-assets.mjs`); **`server/index.mjs` and the `Dockerfile` are a local/PaaS path only** (last real change to the Dockerfile: `01c8c73`, 2026-09-11). Reported, not deleted. If anyone deploys the image it has no rate limit, no Origin check, no security headers, runs as root, and the static handler checks `file.startsWith(PUBLIC)` (a sibling folder named `public-x` would pass). See section 6.
6. **Third-party requests.** None (section 1). Fonts are system fonts (`styles.css:20`, `-apple-system, system-ui`). Cloudflare's RUM beacon was previously injected and blocked by the CSP (per `CLAUDE.md`, **recalled**, not re-checked); the live `index.html` fetched with `curl` contains no beacon script.
7. **`_headers` vs production.** `curl -sI https://dni.onegoodman.studio/` on `/`, `/app.js`, `/pass-assets.js`, `/vendor/zxing-library.min.js`, `/styles.css`, `/icons/mark.svg`, `/sw.js`, `/manifest.webmanifest` (verified, 2026-11-11): all eight carry exactly the file's HSTS (`max-age=31536000; includeSubDomains`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, COOP `same-origin`, CORP `same-origin`, `Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()` and the CSP from the file. CSP: `script-src 'self'` (no `unsafe-inline`, no `unsafe-eval`), `style-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`. There is **no inline script or style in `index.html`** (`grep -nE "<script[^>]*>[^<]|<style|style=|on[a-z]+=" public/index.html` is empty), so no hashes are needed and none were changed; the CSP itself was not modified. Inline styles are set only through the CSSOM (`style.setProperty`, `style.transform`), which `style-src 'self'` allows.
   - Gap (fixed): the Worker's API responses carried none of these headers because `_headers` covers static assets only. Production `HEAD /api/health` returns 404 (HEAD is not handled), `GET /api/health` returns 200 with only `Content-Type`/`Cache-Control`. Fixed in code; **production still lacks them until the owner deploys**.
8. **Service worker (`public/sw.js`).** Scope is the origin root (served from `/sw.js`). Update path: browser re-fetches `sw.js` (`max-age=0, must-revalidate`, verified), `skipWaiting` + `clients.claim`, old caches deleted by name. Strategy is network-first with a cache fallback; `/api/` and non-GET are never cached; only same-origin 200 GETs are cached, so no personal data. Delivery of the pass is by an in-memory map keyed by path. Risks, not changed: (a) `cache.addAll(SHELL)` is atomic, so one missing URL (for example `vendor/zxing-library.min.js` if a build skipped `postinstall`) makes the install fail and removes the pass-delivery path; (b) the in-memory map is lost if the browser kills the worker between `postMessage` and the navigation (window is a few ms, so unlikely).
9. **`npm audit --omit=dev`:** `found 0 vulnerabilities` (verified). Full `npm audit`: 4 high, all development-only through `wrangler` -> `miniflare` -> `sharp` (librsvg advisory) and `undici` (WebSocket decompression DoS). Not touched: it needs a `wrangler` upgrade and is not in the shipped code.

## 3. Speed, measured

### First load (live, 2026-11-11, `curl --compressed`, Cloudflare brotli/gzip as served)

| Resource | raw B | gzip B (live) | br B (live) | Cache-Control (live) |
|---|---:|---:|---:|---|
| `/` index.html | 11482 | 3798 | 3822 | `max-age=0, must-revalidate` |
| styles.css | 15067 | 4655 | 4939 | same |
| vendor/zxing-library.min.js | 336008 | 99083 | 97454 | same (before fix) |
| app.js (module) | 52218 | 18424 | 19057 | same |
| pass-json.js (import) | 6340 | 2738 | 2742 | same |
| pkpass-build.js (import) | 3353 | 1501 | 1500 | same |
| pass-assets.js (import, base64 icons) | 5090 | 3447 | 3564 | same |
| icons/mark.svg (CSS mask) | 488 | 311 | 297 | same (before fix) |
| icons/camera.svg (CSS mask) | 275 | 199 | 188 | same |
| manifest.webmanifest | 477 | 272 | 265 | same |
| icons/icon-192.png (favicon) | 539 | 539 | 539 | same |
| **Total** | **431337** | **134967** | **134367** (approx., sum of the rows) | |

- Requests: 11 on the page, plus `sw.js` (1.1 KB), plus the service worker install, which fetches the 14 URLs of `SHELL` again (conditional requests when the HTTP cache has them; unconditional on the very first visit, so bytes can double once). `apple-touch-icon.png` (6.5 KB) is fetched only by iOS when adding to the home screen. `icons/retake.svg` is only requested once a photo exists.
- `zxing-library.min.js` is 336008 B raw and 97454 B br, i.e. **72.5% of first-load bytes**, and it is only needed when a photo is decoded. It was a classic script at the end of `<body>` (parser-blocking, not render-blocking for the content above it; recalled behaviour of Chromium/WebKit, not measured in a browser).
- `pass-assets.js` is 5090 B raw / 3447 B gzip. It does not block first paint in any meaningful way but is imported statically by `app.js`; at 3.4 KB, lazy loading would save one small request and was not worth the change.
- Time to first byte, one request per file per encoding (28 requests): 60-100 ms typical, some 230-280 ms (cold edge connections); no pattern by file.
- Compression note: Cloudflare's live brotli is *larger* than its gzip for the small text files (app.js 19057 vs 18424), and much larger than `brotli -q 11` run locally (zxing 77616 B). That is dynamic compression at a low level, **not** something the repo can change without pre-compressing, which Workers Static Assets does not do (**recalled**).

### Main interaction: building the pass (Node 25.8.1, 50 iterations, this machine)

| Step | Time |
|---|---:|
| client: SHA-1 of the three strip images (75 KB total) | 0.17 ms |
| server: `signClientPass` (build pass.json, hash icons, RSA PKCS#7 via WebCrypto) | 2.03 ms |
| client: `zipStore` of the whole pass (85260 B) | 0.57 ms |
| client: base64 decode of the pass icons | 0.009 ms |

The pass-building CPU is under 3 ms in Node; the 10 ms Workers Free CPU budget has room (the 2.03 ms figure is Node, **not** workerd; the Worker was observed to answer in 138-180 ms wall-clock locally including the first-request warm-up). What cannot be timed in Node and probably dominates the click: three `canvas.toBlob('image/png')` calls on 375/750/1125-px strips (`app.js:874`), and the network round trip. **Not measured in a browser.**

Interaction cost found by reading (not changed): during a pan or pinch, every animation frame calls `renderPreviewStrip` (`app.js:136-141`), which composes a new 1125x369 canvas (`composeStrip(3)`) and copies it into the preview canvas. A scale-1 or scale-2 preview composition would cut that work by 9x or 2.25x but changes the preview sharpness, so it is a product decision.

### JS doing CSS's job, rendering problems

- No `setInterval`, no scroll listeners, no `offsetWidth` loops. `getBoundingClientRect` is called once per pointer gesture (`app.js:206`) and once per shot (`:798`). The only `resize` listener (`:1016`) redraws canvases, which needs JS. The rAF at `:164` coalesces gesture redraws and is justified.
- Candidates that could be CSS but were left: the preview flip button toggles `hidden` on two panels (`:963-968`); it could be `:has(#flipBtn[aria-pressed=true])`, but the `aria-pressed`/`aria-label` updates stay in JS either way, so the gain is nil. Pull-to-refresh writes `style.transform` on every touchmove (`:981`) and `style.transition` in `reset` (`:985`); the first must stay JS (it follows the finger), the second could be a class, trivial.
- Animations are `transform`/`filter`/`opacity` only (`styles.css` lines 34, 36, 96, 129, 153, 163); `prefers-reduced-motion` is honoured. No layout-property animation.
- Canvases and the page have no `<img>` without dimensions (`grep -n "<img" public/index.html` is empty); the two canvases have `width`/`height` attributes.
- Fonts: system fonts only, so no `font-display` concern.
- `aria-live`: `#pass` had `aria-live="polite"` and is rebuilt on every `input` event (fixed). `#addBtn` keeps it; its text changes on state changes only.
- Focus: native UA focus rings are not suppressed anywhere (`grep outline` in `styles.css` shows only input focus styles and `.cta:focus-visible`). Input focus uses `:focus`, which also fires on mouse; cosmetic. **Accessibility finding, not changed:** "Elegir de la galería" is a `<label for="frontFile">` of a `hidden` file input (`index.html:52`), so a keyboard-only user cannot reach it (the camera button is a real `<button>`).
- Dark/light: `prefers-color-scheme` is handled in `styles.css:10-19`. 375 px: no fixed width above 375 px found except `max-width` rules, `.cam-tip` is `white-space:nowrap` inside a fixed-position overlay. **Not verified in a browser.**

## 4. What was fixed

Commits on `main` (not pushed):

1. `0738a5d` fix(worker): whitelist the signed fields, answer 400 to a null body, add security headers to the API. `server/pkpass.mjs` (field whitelist in `signClientPass`), `worker/index.mjs`, `server/index.mjs`. Before: `apellido: "Visit http://x.example"` signed (200), body `null` gave 500, API responses without HSTS/nosniff/Referrer-Policy/CORP/CSP. After (wrangler dev --local): same name gives `400 Campo inválido: apellido`, `null` gives `400 Body no es un objeto`, API headers present. 13 field cases run through `signClientPass` (minimal; full new-format record; accents and apostrophes in names; empty sexo/ejemplar and null codeFormat; an unknown QR text kept in `raw`; a partial date; numeric dni; and six invalid ones): all behave as intended. Residual: the first draft rejected partial dates and would have broken half-typed forms; relaxed before commit.
2. `6dcf3e3` perf: preload the module graph, defer ZXing, cache icons and vendor for a day. `modulepreload` for `app.js`, `pass-json.js`, `pkpass-build.js`, `pass-assets.js` removes the second round trip for the three imports; ZXing (72.5% of the bytes) is `defer`; `/icons/*` and `/vendor/*` get `max-age=86400`. Verified only under `wrangler dev --local` (`Cache-Control` per path); the effect on timing was **not measured in a browser**, only reasoned.
3. `73b4142` fix(a11y): drop aria-live from the pass preview.
4. This file (`docs: record the 2026-11-11 audit`).

Before/after summary: first-load bytes unchanged (about 134 KB compressed), but ZXing no longer blocks the parser and four requests move from a two-step waterfall to one wave; repeat-visit conditional requests for icons and vendor drop by about 5 per visit once deployed. Pass-signing time is unchanged (2.03 ms in Node; the whitelist adds a few regex tests).

No tests or build exist in `package.json` (`scripts` has start/dev/vendor/postinstall/assets/dev:worker/deploy/secrets/stats only), so nothing was run beyond `node --check` on the three changed `.mjs` files and the ad-hoc runs above. Pass assets (`pass-assets.js`, `server/assets/*.png`) were not touched.

## 5. Not verified

- Anything in a real browser: rendering at 375 px, light/dark, keyboard focus order, the `modulepreload`/`defer` effect on first paint, that ZXing still loads before the first scan, the pass build click-to-Wallet time, and that the whitelist accepts every real card (names with uncommon characters, old PDF417 records) in a live flow.
- Production behaviour of the changes: nothing was deployed, so production still serves the old Worker (no API security headers, no field whitelist) and old `_headers` cache values.
- The production rate limiter (only the local binding was exercised), the Workers Logs/observability dashboard state, Cloudflare's retention claims, and whether the zone's RUM injection is off.
- `workerd` CPU time for signing (Node figure only).
- The `dni-wallet.bundle` was searched for keys and numbers but not exhaustively reviewed.

## 6. Open, needs the owner

1. **Signing surface that remains.** Anyone with curl can get passes signed by the Apple certificate with arbitrary letters in the name fields and an arbitrary barcode message of up to 400 characters (`raw` is intentionally free, so an unknown QR can be kept). The rate limit is per IP and the Origin check is skipped when no `Origin` header is sent. Turnstile or an allow-list/shape check on `raw` is a product decision (it would break the "unknown QR kept verbatim" behaviour).
2. **`server/index.mjs` and `Dockerfile`:** unused in production; unsafe if deployed as documented in the README ("any PaaS"): no rate limit, no Origin check, no headers, root user. Decide: delete, or port the Worker's protections.
3. **`GET /api/health`** exposes `passTypeId`, `teamId`, `orgName` and the signing flag. They are public inside every pass; trimming it to `{ ok: true }` is a one-line change but changes a documented endpoint.
4. **`cache.addAll` atomicity in the service worker** can silently disable pass delivery if one shell URL 404s; a tolerant precache would be safer but needs a browser test.
5. **Lazy-load ZXing on the first photo** would take about 97 KB br off the critical path entirely, but needs a browser test of the scan flow and a decision on offline behaviour (the service worker precaches it anyway).
6. **Gallery label is not keyboard-reachable** (`index.html:52`, `:71`).
7. **Dev-only advisories** (`wrangler`/`miniflare`/`sharp`/`undici`, 4 high): upgrade `wrangler` when convenient.
8. Strip preview recomposed at 3x on every frame of a gesture (section 3).

## Zone-wide: Cloudflare Web Analytics injection (parent session, 2026-11-11)

Cloudflare injects its Web Analytics beacon into the HTML of every site on the
`onegoodman.studio` zone when the request looks like a browser's. Verified
2026-11-11: `curl -s -A '<Chrome UA>' -H 'Accept: text/html' https://<host>/`
returns `<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/...">`
on cadence, flights, dni, rioplatense, all and the apex; a plain `curl -s`
gets no tag, so an audit by curl alone reports "no third-party requests" and a
"byte-identical" page, and both are wrong for real visitors.

Here the CSP (`script-src 'self'`) blocks the script: one console error per page load, and nothing is sent to Cloudflare Insights.

The switch is a zone setting in the Cloudflare dashboard (Web Analytics,
automatic setup), not in this repository, and it is the owner's decision; it
was not changed.

### Decision and change (owner, 2026-11-11)

The owner chose to allow the beacon rather than turn the injection off. The CSP
now carries `script-src ... https://static.cloudflareinsights.com` and
`connect-src ... https://cloudflareinsights.com`, the same two entries flightlog
already had (its console shows no CSP error with them, checked 2026-11-11). The analytics script sees the page URL and timing, not the form: the form data still goes only to `POST /api/sign`.
Not verified: the beacon loading on this site, which can only be seen after a
deploy, because the tag is injected at Cloudflare's edge and never locally.

## Rendering, checked in a browser (parent session, 2026-11-11)

Live site, production build before this audit's commits, Chromium in the
Claude desktop browser pane, viewport 375x812: `scrollWidth` 375 =
`clientWidth` 375 (no horizontal scroll); dark and light `prefers-color-scheme`
both apply (body background rgb(13, 12, 11) dark, rgb(250, 247, 242) light). The first screen (both photo steps) was rendered; the scan flow and the form were not exercised. Not checked: keyboard
focus order, a real phone, and the pages after this audit's changes (they are
not deployed).

## Before deploying 0738a5d (parent session, 2026-11-11)

The field whitelist in `signClientPass` changes what production accepts. It
was exercised with 13 synthetic cases only. Before the deploy, sign passes from
real scans of each code format the parser knows (PDF417 of the 2012+ card, the
older card, the Mi Argentina QR): a date or trámite value in a shape the regexes
do not expect would now return 400 where it used to produce a pass.

## Origin required, unused server removed (owner's decision, 2026-11-11)

Closes two items of section 6.

- `POST /api/sign` now answers 403 unless `Origin` equals the Worker's own
  origin. Before, a request with no `Origin` header was accepted. This does not
  stop a client that forges the header (curl); it stops other sites from using
  the signer through a visitor's browser, and bare scripted requests.
  Checked under `wrangler dev --port 8788`: no `Origin` -> 403, `Origin:
  https://evil.example` -> 403, `Origin: http://localhost:8788` -> past the gate
  (400 "Faltan los hashes del strip" for the deliberately incomplete test body);
  a `fetch('/api/sign', {method: 'POST'})` from the page in Chromium (Claude
  desktop browser pane) also passes the gate, so the browser does send `Origin`
  on a same-origin POST. Not checked: Safari on iOS, the browser the tool is
  made for; that browsers send `Origin` on every same-origin POST is recalled
  from the Fetch standard, observed here in Chromium only. Check one real pass
  on an iPhone after the deploy.
- `server/index.mjs`, `Dockerfile`, `.dockerignore` and `.env.example` are
  deleted: production never used them and they had none of the Worker's
  protections. `server/pkpass.mjs` stays, the Worker imports it. `npm start`
  now runs `wrangler dev`; local certificates go in `.dev.vars`.
- `wrangler.toml` gains `preview_urls = false` (the project checklist asks for
  it; takes effect on the next deploy).

Still open: the free `raw` barcode text (up to 400 characters), by decision.

## Redesign and the pre-deploy signing check (2026-11-26)

Scope: the four commits of 2026-11-26 (the studio's board design, the pass preview laid out from a Wallet
screenshot, the two-sides strip, the retake icon) on top of the six commits of 2026-11-11, which had not been
deployed. All ten were pushed together on the owner's word after the checks below.

**Signing, by code format.** Under `wrangler dev` (the Worker with the field whitelist and the Origin gate,
local certificates from `.dev.vars`), in Chromium (Claude desktop browser pane), through the page itself: a
synthetic front photo, the payload pasted into "Código leído" (the form parses it on `change`), then the
"Agregar a Apple Wallet" button, with `fetch` wrapped to record the `POST /api/sign` answer and stop before the
download. Six cases, six times 200 with `passJson, manifest, signature, serial`:

| Case | What it stresses | Result |
|---|---|---|
| PDF417 2012+, 9 fields | apostrophe and accents in the names, CUIL rebuilt from the 3-digit tail | 200 |
| PDF417 2009-12, 17 fields | DNI padded with spaces, nacionalidad and vencimiento from the code | 200 |
| QR 2026, the 7 fields the app keeps | DD/MM/AA dates expanded to four-digit years, 11-digit trámite, sexo picked by hand | 200 |
| 9 fields with numeric sexo (`2`) | ISO 5218 mapped to F before it is sent | 200 |
| Typed by hand, no code | mixed-case name with apostrophe, hyphen and a full stop, DNI typed with dots (the form strips them), a half-typed date, trámite with spaces and a hyphen, sexo X | 200 |
| Unrecognised code text | opaque payload kept verbatim in `raw`, three fields typed | 200 |

All data is synthetic, in the unassigned 95-99 million range. **This is not the check the section "Before
deploying 0738a5d" asks for**: the payloads were written from the layouts in the parser, not read off real
cards, so a field shape that only real documents have is still untested. The old-format sample in particular is
a reconstruction. Not checked: Safari on iOS, a real scan, the Wallet sheet.

**Rendering.** 320, 375 and 1280 px, light and dark, empty and filled: `scrollWidth` equals the viewport at
each width; no console errors under the CSP from `_headers`. Text contrast, computed (WCAG ratio): status text
on `--surface-2` light 5.5 / 5.7 / 5.3 (good / warn / bad), dark 8.2 / 8.1 / 6.8; white on the accent fill 8.2
light, 6.3 dark; the notice: `#0b0c0e` on `--dni` `#c7def2` (the flag celeste `#74acdf` at 40% over white, shared with onegoodman.studio since 2026-12-02) in both themes, 14.1; the disabled action 4.8 light, 6.4 dark. Keyboard
focus order was not walked.

**First load.** Three font files are new: Onest latin 400, 500 and 700, 14,748 + 15,348 + 15,488 = 45,584 B
of woff2, served from `/vendor/` on the same origin (cached a day, precached by the service worker); 700 and
400 are preloaded. `styles.css` went from 15,067 to 23,674 B and `app.js` from 52,218 to 57,111 B, uncompressed.
Request count and transfer size on the live site were not measured.

**Stack.** `@fontsource/onest` is a dev dependency used only by `scripts/vendor.mjs` to copy those three
files; nothing of it runs in the page. The reason is the studio's design system, which sets everything in Onest.
