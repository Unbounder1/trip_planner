# Tripboard server + sync: contract

Branch `multiuser`. Goal: real accounts, shared plans and live sync so a group can plan together on their own devices.
The app must keep working exactly as before when opened from `file://` (local mode). When served by the Tripboard
server (http/https), it runs in **online mode**: sign in, plans live on the server, changes sync live.

## Stack (zero dependencies)
- `server/tripboard_server.py`: Python 3.9+ standard library only (`http.server.ThreadingHTTPServer`, `sqlite3`, `hashlib.scrypt`,
  `secrets`, `json`). Serves the static app (the project root) **and** the JSON API under `/api/`. No external packages.
- SQLite database in `DATA_DIR` (default `./data-server/`, created on start). WAL mode. One writer lock around writes.
- Config via env vars: `HOST` (127.0.0.1), `PORT` (8765), `DATA_DIR`, `PUBLIC_URL` (used in invite links; default derived from Host header),
  `SECURE_COOKIES` (1 when behind HTTPS), `ALLOW_SIGNUP` (1; 0 = invite-only signups), `MAX_BODY_MB` (5).
- Deploy docs in `server/README.md`: run directly, systemd unit, Caddy and nginx reverse-proxy snippets (TLS), Dockerfile, backups (`sqlite3 .backup`).

## Data (SQLite)
- `users(id TEXT PK, email TEXT UNIQUE COLLATE NOCASE, name, emoji, color, pw_hash, created_at)`
- `sessions(token_hash TEXT PK, user_id, created_at, expires_at, user_agent)`: cookie `tb_session` (random 32 bytes, base64url), stored hashed (sha256). 30-day expiry, sliding.
- `plans(id TEXT PK, owner_id, doc TEXT JSON, version INTEGER, updated_at, updated_by)`
- `plan_versions(plan_id, version, doc, created_at, user_id)`: keep the last 200 per plan (for 3-way merge bases + history).
- `access(plan_id, user_id, role)`: role `owner` | `editor` | `viewer`. Authoritative for permissions.
- `invites(token_hash PK, plan_id, role, created_by, created_at, expires_at, max_uses, uses, revoked)`

## Security
- Passwords: `hashlib.scrypt(n=2**14, r=8, p=1, dklen=64)` with a random 16-byte salt; constant-time compare.
- Cookies: `HttpOnly; SameSite=Lax; Path=/` (+ `Secure` when `SECURE_COOKIES=1`).
- CSRF: every non-GET `/api/` request must send header `X-Tripboard: 1` (and JSON content-type); otherwise 403.
- Login/signup rate limit: in-memory per IP + per email (e.g. 10 attempts / 10 min).
- Validate JSON, size limits, plan doc shape (object with `stays`, `events` arrays). Never trust `members[].userId` from clients:
  the server re-applies `userId` links from its own records on every write.
- Static file serving: only files under the project root; block `server/`, `data-server/`, `.git`, dotfiles; correct MIME types; no directory listing;
  `Cache-Control: no-cache` for html/js/css; long cache for images.
- Security headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, a CSP that allows the CDNs used (unpkg, openfreemap tiles,
  arcgis tiles, wikimedia, chasetravel/cnxloyalty images, photon geocoder, wikipedia API).

## API (JSON; errors are `{ "error": "human readable message", "code": "snake_case" }` with proper HTTP status)
| Method & path | Body | Returns |
|---|---|---|
| `GET /api/health` | | `{ ok: true, version }` |
| `GET /api/me` | | `{ user: {id,email,name,emoji,color} }` or 401 |
| `POST /api/auth/signup` | `{name,email,password}` (password ≥ 8) | sets cookie, `{user}` |
| `POST /api/auth/login` | `{email,password}` | sets cookie, `{user}` |
| `POST /api/auth/logout` | | clears cookie |
| `PATCH /api/me` | `{name?,emoji?,color?,password?,currentPassword?}` | `{user}` |
| `GET /api/plans` | | `{ plans: [{id,name,emoji,startDate,endDate,updatedAt,version,role,owner:{name}, people:[{name,emoji,color}]}] }` |
| `POST /api/plans` | `{ plan, claimMemberId? }` | creates (new server id unless the client id is free), caller = owner; ensures a member linked to the caller (claims `claimMemberId` if given, moving it first and making it organizer; else the first member without `userId`; else adds one from the user's profile). `{plan, version}` |
| `GET /api/plans/:id` | | `{plan, version, role}` |
| `PUT /api/plans/:id` | `{ base: <version the client edited from>, plan }` | **3-way merge** (below) → `{plan, version, merged: bool}`; viewers get 403 |
| `DELETE /api/plans/:id` | | owner only |
| `POST /api/plans/:id/leave` | | non-owners leave (their member stays in the doc as a guest) |
| `GET /api/plans/:id/people` | | `{ people: [{userId,name,email,emoji,color,role,memberId}] }` (who has access) |
| `PATCH /api/plans/:id/people/:userId` | `{role}` | owner only |
| `DELETE /api/plans/:id/people/:userId` | | owner only; revokes access |
| `POST /api/plans/:id/invites` | `{role: "editor"|"viewer", maxUses?, days?}` | owner/editor; `{ token, url }` where url = `<PUBLIC_URL>/#/join/<token>` |
| `GET /api/plans/:id/invites` / `DELETE /api/invites/:token` | | list / revoke (owner) |
| `GET /api/invites/:token` | (no auth needed) | `{ plan: {name,emoji,startDate,endDate}, invitedBy: {name}, role, members: [{id,name,emoji,color,claimed:bool}] }` or 404/410 |
| `POST /api/invites/:token/accept` | `{ memberId? }` (claim an unclaimed member, e.g. a placeholder "Bea") or nothing (add new member from profile) | requires auth; grants access; links member.userId; bumps version; `{planId}` |
| `GET /api/invites/:token/plan[?since=v]` | (no auth; **viewer** links only) | `{plan, version, role}` with userIds/emails stripped, or `{version, unchanged: true}`; editor links → 403 `join_required`; rate-limited |
| `GET /api/plans/:id/history?limit=50` | | `[{version, at, user:{name}}]` |
| `GET /api/plans/:id/stream` | | **Server-Sent Events**: `event: version` `data: {version, by: userId}` on every change; `event: presence` `data: {online: [userId…]}` when viewers join/leave; `: ping` every 25 s. Requires access. |
| `POST /api/plans/:id/presence` | `{ viewing?: "calendar" }` | optional heartbeat (SSE connection already counts as online) |

### 3-way merge (server, `PUT /api/plans/:id`)
Given `base` (doc at the client's base version, from `plan_versions`), `ours` (server's current doc) and `theirs` (client's doc):
- If `base == current version` → store `theirs` (after sanitizing) as version+1.
- Else merge recursively: for objects, merge key by key; for arrays of objects that all have `id`, merge element-wise by id (added on either side
  → keep; deleted on one side and unchanged on the other → delete; changed on both → merge recursively); for anything else (scalars, plain arrays):
  if `theirs` changed vs base take theirs, else keep ours. Preserve ours' order, append new items from theirs.
- If the base version is no longer available → 409 `{code: "stale_base", plan, version}` (client reloads and tells the user).
- Notes: this makes concurrent votes (`suggestion.votes` object), comments (array with ids), RSVPs (object) and edits to different events merge cleanly.
- Always re-apply server-authoritative fields: `members[].userId` links, `id`.

## Client (`js/sync.js`, plus small touches in `js/groupbar.js`)
- Online detection: if `location.protocol` is http(s), set `App.gate` to an async function that calls `GET /api/me`.
  - 200 → `App.auth = { user }`, `App.store.useNamespace(user.id)`, fetch all plans (`GET /api/plans` then each `GET /api/plans/:id`), call
    `App.store.replaceAll(plans, lastActive)` after load, return `{ seed: false }`.
  - 401 → show the full-page **welcome / sign-in screen** and resolve only after the user signs in or up (then continue as above).
  - Network error or 404 on `/api/health` → local mode (return `{}`), with a small "Offline: changes are saved on this device" note.
  - Route `#/join/<token>` → invite landing: plan preview ("Bea invited you to plan *China Group Trip*"), pick "Which one is you?" from unclaimed
    members (avatars) or "I'm new", sign in/up inline, accept → open the plan.
- Sync engine (per plan): track `version` (base) and `dirty`. On `plan:changed` (reason ≠ "remote") → debounce 600 ms → `PUT {base, plan}` →
  `App.store.replacePlan(serverPlan, {silent: !changedByOthers})` only if no newer local edits happened during the request (else re-send).
  Queue while offline; retry with backoff; flush on `online` event and `beforeunload` (sendBeacon not possible with custom header: use keepalive fetch).
- `plan:created` → `POST /api/plans`; `plan:deleted` → `DELETE` (owner) or `leave`. Import/duplicate/create version all go through create.
- Live: one `EventSource('/api/plans/:id/stream')` for the active plan; on `version` from someone else: if not dirty → GET + replacePlan; if dirty → push first.
  Presence → avatars with a green dot in the top bar ("Bea and Chen are here").
- Status indicator in the top bar: "Saved" / "Saving…" / "Offline: will sync" / "Sign in again".
- Account menu (avatar in the top bar when online): profile (name, emoji, color), "Invite people" (create link with role, copy button, list/revoke),
  "People with access" (roles, remove: owner), sign out. In online mode hide the local "plan as" person switcher (identity = account).
- Never lose data: before replacing a plan with a remote copy, if local dirty changes exist, push them first.
- In local mode (file://) everything keeps working as today.
- **Simple UI** (`index.html` on branch `simple`, detected by `App.sheets`): no `groupbar.js`/old top bar. The welcome card and
  `#/join/<token>` landing carry the test ids `auth-name|email|password|submit` and `join-accept`; signing in lands on Home
  (`#/`, empty state = "＋ New trip" / "Explore an example trip" → `App.sync.exploreExample()`), joining lands on `#/trip/<id>`.
  Home and the trip header show `App.sync.accountButton()` (Profile, Sign out); the trip header shows presence + "Saved ✓ /
  Saving… / Offline / View only" via `App.sync.renderBar(el, plan, {account:false})`. The People sheet uses
  `App.sync.createInvite(planId, role)`, `App.sync.people(planId)` and `App.sync.setAccess(planId, userId, role|null)`.
  Roles: server owner (or a member with role "organizer") = Organizer; editor = Traveler (suggestions when
  `plan.approval = "organizers"`); viewer = read-only (`App.readOnly(plan)`: no add boxes, votes or comments).
  Auto seats ("Traveler 2" from "How many people?") aren't offered in "Which one is you?": a new traveler takes the first
  free one and it's renamed to the account's name after joining.

## Testing
Run `python3 server/tripboard_server.py` (PORT=8765) from the project root, open `http://localhost:8765/` in the `ardia` browser.
Use two browser "users": a second ardia session with its own cookie jar isn't available, so test multi-user flows with curl (cookie jars) against
the API plus the browser as the other user.

## Admin app (`/admin`): a separate app for the server owner
Admins = emails in env `ADMIN_EMAILS` (comma-separated). Separate entry `admin/index.html` + `admin/admin.js` + `admin/admin.css`,
API under `/api/admin/*` (403 for non-admins). Backend in `server/admin_jobs.py` (imported by the main server).
- **Hotel data jobs**: choose an area (search a city → radius; draw a rectangle on a MapLibre map; pick a country; or "Whole world"),
  choose a provider, start a job. Big areas are split into grid tiles (e.g. 0.5°) and processed by a background worker thread with
  rate limiting, retries, pause/resume/cancel and resumability after restart (job + tile state in SQLite). Live progress (SSE or polling),
  per-tile log, ETA, counts, errors.
  - Providers (pluggable): **OpenStreetMap / Overpass** (free, worldwide; `tourism=hotel|hostel|guest_house|motel|apartment`; name, coords,
    stars, website, phone, brand; no prices; configurable endpoint `OVERPASS_URL` to allow a self-hosted instance for world-scale runs; obey usage
    policy: 1 request at a time, sleep between tiles). **Amadeus Hotel API** (optional, needs `AMADEUS_KEY/SECRET`; self-service closed July 2026, Enterprise keys only; list + offers with prices for
    given dates). **Import file** (upload JSON in the `data/hotels-*.json` shape, e.g. the Chase research files).
  - Results go to SQLite `hotels(id, provider, ext_id, name, lat, lng, stars, brand, url, phone, price_usd, price_date, images JSON, updated_at)`
    with a spatial-ish index (lat/lng range) and dedupe by provider+ext_id, then name+distance (< 80 m).
  - Coverage map: shows tiles done / hotels density; dataset stats per country/area; delete an area's data.
- **Public read API for the app**: `GET /api/hotels?bbox=minLng,minLat,maxLng,maxLat&limit=` (signed-in users) → hotels in view, so the
  app can show hotels for any stop, not only the bundled sample.
- **Live prices for the app**: `GET /api/hotels/live?lat=&lng=&radiusKm=&checkin=&checkout=&adults=&currency=&q=` (signed-in users) →
  hotels with prices for the stop's dates from the first configured provider (LiteAPI `LITEAPI_KEY`, then Google Hotels via SerpApi
  `SERPAPI_KEY`), else the no-key OSM fallback (database + one Overpass query per area, no prices). SQLite cache (6 h per provider + ~1 km
  area + dates + guests + currency), per-user and server-wide hourly limits, results merged into `hotels`. Admin: "Live prices" card in
  the Server view (providers from env, test lookup, cache stats/clear, refresh upcoming trips; optional `HOTEL_LIVE_REFRESH_HOURS`).
  Code: `server/hotel_providers.py` + the live section of `server/admin_jobs.py`. Why these providers: `docs/HOTEL_DATA.md`.
- **Other scripts**: rebuild the bundle (`build.py`), refresh place images (`fetch_place_images.py`), backup database now / list backups,
  with output logs streamed into the UI.
- **Users & server**: list users (last seen, trips), disable/enable, reset password (generates a one-time link), toggle signups (invite-only),
  server stats (users, trips, DB size, uptime).
