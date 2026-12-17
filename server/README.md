# Tripboard server

One Python file (`tripboard_server.py`, standard library only, Python 3.9+) that serves the Tripboard app and its
JSON API. You get accounts, shared plans, invite links, live sync between devices (Server-Sent Events) and
"who's here" presence. Data lives in one SQLite file.

```
python3 server/tripboard_server.py          # from the project root
# Tripboard is running at http://localhost:8765/
```

Open the URL, create an account, and your plans are stored on the server. Opening `index.html` straight from
disk (`file://`) still works the old way, with everything kept in that browser.

> **Which Python?** Use a Python that has `hashlib.scrypt`, which is any build linked against OpenSSL: python.org,
> Homebrew, Debian/Ubuntu, or the Docker image. macOS's `/usr/bin/python3` is linked against LibreSSL and has no
> scrypt. It still works, because it falls back to PBKDF2-SHA256 (600k iterations), but passwords saved under scrypt
> can only be checked by a Python that has scrypt. Run the server with the same kind of Python every time.
> PBKDF2 hashes are upgraded to scrypt automatically at the next sign-in on a scrypt-capable Python.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Interface to listen on. Keep the default behind a reverse proxy. Use `0.0.0.0` in Docker. |
| `PORT` | `8765` | Port. |
| `DATA_DIR` | `./data-server` | Where `tripboard.sqlite3` lives (created with mode 0700). Do **not** use `./data` (that holds the app's bundled research files). |
| `PUBLIC_URL` | *(from the Host header)* | Public base URL used in invite links, e.g. `https://trips.example.com`. Set it in production. |
| `SECURE_COOKIES` | `0` | Set to `1` when served over HTTPS, which adds `Secure` to the session cookie. |
| `ALLOW_SIGNUP` | `1` | `0` makes it invite-only: people can create an account only from a valid invite link. Create the first account with `--create-user`. Admins can override this at runtime. |
| `MAX_BODY_MB` | `5` | Largest request (and largest plan) accepted. |
| `TRUST_PROXY` | `auto` | `auto` trusts `X-Forwarded-For` / `-Proto` / `-Host` only from a loopback peer (a proxy on the same machine). `1` always trusts them, `0` never does. Used for rate limits, logs and invite URLs. |
| `ADMIN_EMAILS` | *(none)* | Comma-separated emails of server admins (for the `/admin` app). |
| `ADMIN_MAX_BODY_MB` | `100` | Request size limit for `/api/admin/*` (file imports). |
| `CSP` | *(built-in)* | Override the Content-Security-Policy header (`off` removes it). |
| `LOG_LEVEL` | `INFO` | `DEBUG` also logs static file requests. Logs go to stdout. |

## Command-line tools

```
python3 server/tripboard_server.py --create-user you@example.com [--name "You"]   # prompts for a password; resets it if the user exists
python3 server/tripboard_server.py --backup /var/backups/tripboard-$(date +%F).sqlite3
```

Both read the same `DATA_DIR` as the server, so set it the same way, and they are safe to run while the server is running.

## Run it for real

### systemd (Linux)

```
sudo useradd --system --home /opt/tripboard --shell /usr/sbin/nologin tripboard
sudo git clone <your repo> /opt/tripboard && sudo chown -R tripboard: /opt/tripboard
sudo cp /opt/tripboard/server/tripboard.service /etc/systemd/system/
sudoedit /etc/systemd/system/tripboard.service        # set PUBLIC_URL, ADMIN_EMAILS, ...
sudo systemctl daemon-reload && sudo systemctl enable --now tripboard
journalctl -u tripboard -f                            # logs
```

The unit stores data in `/var/lib/tripboard` (via `StateDirectory=`) and runs with systemd's sandboxing options.
`systemctl stop` sends SIGTERM. The server then closes live streams, lets any in-flight save finish, and exits.

### Reverse proxy with TLS

Live updates use a long-lived `GET /api/plans/<id>/stream` (Server-Sent Events). The proxy must **not buffer** it
and must allow long reads. The server sends a comment ping every 25 s and `X-Accel-Buffering: no`.

**Caddy** (automatic HTTPS):

```
trips.example.com {
    encode gzip
    reverse_proxy 127.0.0.1:8765 {
        flush_interval -1          # stream SSE immediately
    }
}
```

**nginx**:

```
server {
    listen 443 ssl http2;
    server_name trips.example.com;
    ssl_certificate     /etc/letsencrypt/live/trips.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/trips.example.com/privkey.pem;
    client_max_body_size 10m;                      # >= MAX_BODY_MB (and ADMIN_MAX_BODY_MB if you use /admin imports)

    location / {
        proxy_pass http://127.0.0.1:8765;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection        "";
    }
    location ~ ^/api/plans/[^/]+/stream$ {          # Server-Sent Events
        proxy_pass http://127.0.0.1:8765;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection        "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }
}
server { listen 80; server_name trips.example.com; return 301 https://$host$request_uri; }
```

With either proxy, set `PUBLIC_URL=https://trips.example.com` and `SECURE_COOKIES=1`.

### Docker

```
docker build -f server/Dockerfile -t tripboard .
docker run -d --name tripboard -p 127.0.0.1:8765:8765 -v tripboard-data:/data \
  -e PUBLIC_URL=https://trips.example.com -e SECURE_COOKIES=1 tripboard
docker exec -it tripboard python3 server/tripboard_server.py --create-user you@example.com
```

Inside the container, the peer address is the Docker bridge, not loopback. If the proxy runs on the host, add
`-e TRUST_PROXY=1` so rate limits see real client IPs. Only do that when the port is published on `127.0.0.1`
as above.

## Backups

The database is a single SQLite file in WAL mode. Don't copy it with `cp` while the server runs. Use either:

```
python3 server/tripboard_server.py --backup /backups/tripboard-$(date +%F).sqlite3
sqlite3 /var/lib/tripboard/tripboard.sqlite3 ".backup '/backups/tripboard-$(date +%F).sqlite3'"
```

For a nightly cron job (keeps 30 days):

```
15 3 * * * cd /opt/tripboard && DATA_DIR=/var/lib/tripboard python3 server/tripboard_server.py --backup /backups/tripboard-$(date +\%F).sqlite3 && find /backups -name 'tripboard-*.sqlite3' -mtime +30 -delete
```

To restore, stop the server, replace `tripboard.sqlite3` with the backup, delete any `tripboard.sqlite3-wal` and
`-shm` files next to it, and start the server.

The server also keeps the last 200 versions of every plan, which you can read at `GET /api/plans/<id>/history`.

## Upgrading

```
cd /opt/tripboard && sudo -u tripboard git pull && sudo systemctl restart tripboard
```

Take a backup first. Schema changes are applied automatically at startup, and they only ever add things. Restarting
drops live connections, and browsers reconnect by themselves within a few seconds. Sign-ins survive restarts because
sessions are stored in the database.

## Security notes

- Passwords are hashed with scrypt (n=2^14, r=8, p=1, 16-byte salt), falling back to PBKDF2-SHA256 as described
  above, and compared in constant time. Signing in with an unknown email costs the same time as a wrong password.
- Session cookie `tb_session` holds 32 random bytes and is `HttpOnly; SameSite=Lax` (`Secure` with
  `SECURE_COOKIES=1`). Only its SHA-256 is stored. Sessions expire after 30 days with sliding renewal. Changing your
  password signs out your other sessions.
- CSRF: every non-GET API call must send `X-Tripboard: 1`, and bodies must be `application/json`. A cross-site page
  can't send either without a CORS preflight, and the server never answers CORS.
- Rate limits are kept in memory. Failed sign-ins are capped at 10 per email and 50 per IP per 10 minutes, and
  sign-ups at 20 per IP per 10 minutes. Wrong current passwords on password change count against the user. Blocked
  requests get `429` with `Retry-After`.
- Every plan endpoint checks the `access` table. If you have no access, the plan returns 404, so the server doesn't
  reveal that it exists. Viewers can't write. Owner-only actions are checked on the server.
- The server owns `members[].userId` and re-applies it on every write. Editors can't link members to accounts,
  duplicate a linked member, or remove one, because a removed member comes back. The plan `id` is also fixed by the
  server.
- Invite tokens are 24 random bytes and only their hash is stored. That means an invite link is shown once, when it
  is created, and to share it again you create a new link. Invites can expire, have a use limit, and be revoked.
- Static files: only files under the project root are served. `server/`, `data-server/` (or wherever `DATA_DIR`
  points inside the root), dotfiles and dot-directories (`.git`, `.env`), `*.py`, `*.md` and database files are
  blocked. Directories aren't listed, and symlinks that point outside the root are refused.
- Headers on every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
  `X-Frame-Options: DENY`, and a Content-Security-Policy that allows only the CDNs and tile and image hosts the app
  uses. Inline event handlers are allowed only by hash (`onerror="this.remove()"`).
- Request bodies are capped at `MAX_BODY_MB`, and JSON nesting is capped at 64 levels.
- Not covered: inside a plan, the document is shared. An editor can, for example, edit a suggestion's `authorId` or
  someone else's vote by crafting requests by hand. Invite only people you trust to edit.

## How sync works (for developers)

- `PUT /api/plans/:id {base, plan}`: if `base` is the current version, the plan is stored as is. Otherwise the server
  runs a 3-way merge of base, its current copy, and the incoming copy:
  - Objects merge key by key.
  - Arrays whose items all have an `id` merge item by item. The server's order is kept and new items are appended.
  - Something deleted on one side and unchanged on the other is deleted.
  - Something deleted on one side and edited on the other keeps the edited copy, so an edit is never silently lost.
  - Any other conflict (the same scalar changed on both sides, plain arrays) goes to the incoming copy, the last writer.

  So concurrent votes, comments, RSVPs and edits to different events all survive. If the base version is no longer
  kept (more than 200 versions old), the server answers `409 {code: "stale_base", plan, version}`. A write that
  changes nothing doesn't create a new version.
- `GET /api/plans/:id/stream` (SSE) sends these events:
  - `hello` `{version, role, userId}` on connect.
  - `version` `{version, by}` after every change.
  - `presence` `{online: [userId], viewing: {userId: view}}`.
  - `people` `{}` when access or roles change.
  - `revoked` `{reason}` when you are removed or leave, and then the stream closes.
  - `deleted` `{by}` when the plan is deleted.

  It also sends `: ping` comments every 25 s.

## Extension hook (admin app)

If `server/admin_jobs.py` exists, the server imports it at startup and calls `admin_jobs.init(ext)` with an
`ExtContext`:

- `ext.config`, `ext.store` (`connect()`, `read()`, `tx()`, `write_lock`, `path`, `backup()`), `ext.hub`
- `ext.json_response(handler, status, payload)`, `ext.ApiError(status, code, message)`, `ext.sse(event, data)`
- `ext.current_user(handler)`, `ext.is_admin(user)`, `ext.allow_signup()`, `ext.set_allow_signup(on)`
- `ext.hash_password`, `ext.project_root`, `ext.data_dir`, `ext.started_at`, `ext.version`, `ext.log`

Every request to `/api/admin` or `/api/admin/*`, and to `/api/hotels`, is then passed to
`admin_jobs.handle(handler, method, path, query, body, user)`. Before that, the server has already:

- checked the CSRF header on non-GET requests,
- required a signed-in user (401),
- required an admin for `/api/admin*` (403, admins come from `ADMIN_EMAILS`),
- read the body as raw bytes.

`handle` returns `True` once it has written a response, and `False` for a 404. It can raise `ext.ApiError` to send a
JSON error. If the module has a `shutdown()` function, the server calls it on graceful shutdown. The admin UI's static
files are served from `admin/` at `/admin/`, and `/admin` redirects there.

Users have `disabled` (a disabled user can't sign in, and their sessions stop working) and `last_seen_at` columns.
The `meta` table key `allow_signup` (`'1'`/`'0'`) overrides `ALLOW_SIGNUP` at runtime.

## Tests

```
python3 -m unittest -v server/test_server.py
```

The tests start real servers on random ports with temporary data directories. They cover every endpoint, the merge
rules, static-file blocking, SSE and presence, the extension hook and graceful shutdown.

## Admin

`/admin` is a separate operations console for the server owner. It is served from `admin/` and its backend is
`server/admin_jobs.py`, which the server loads through the extension hook above.

```
ADMIN_EMAILS=you@example.com python3 server/tripboard_server.py
# sign up or sign in as you@example.com, then open http://localhost:8765/admin
```

What it does:

- **Hotels**: pick an area on a map, which can be a place plus a radius, a rectangle you drag, a country (its
  bounding box), or the whole world. Then pick a source and start a job.
  - *OpenStreetMap* (Overpass API): free and worldwide, no prices. It collects `tourism=hotel|hostel|guest_house|motel|apartment`
    nodes and ways with name, stars, brand, website, phone and address.
  - *Amadeus*: Hotel List plus Hotel Search, with prices for the dates you give. Needs `AMADEUS_KEY` / `AMADEUS_SECRET`.
    Amadeus closed its self-service portal in July 2026, so this only works with Enterprise credentials; for prices
    use **Live prices** below instead.
  - *Import JSON file*: a file in the `data/hotels-*.json` shape (`totalUsd` / `perNightUsd`, `images`, `stars`, `rating`, `url`).
- **Jobs**: areas are split into grid tiles (0.5° by default). A single background worker handles one job and one
  tile at a time. A tile that times out, or returns too much, is split into 4. Jobs can be paused, resumed, cancelled
  and retried. Job and tile state is kept in SQLite, so after a restart an unfinished job carries on by itself. You
  get live progress, ETA, errors and a log, plus a coverage map that shows the finished tiles and hotel density.
- **Scripts**: run `build.py` or `fetch_place_images.py` and watch the output. You can also back up the database
  now, and download or delete backups in `DATA_DIR/backups`.
- **Users & server**: list users, disable or enable them, reset a password (a temporary password is shown once,
  and their sessions are signed out), turn sign-ups on or off, and see server stats.
- **Live prices** (Server view): which price providers are configured, a test lookup (place + dates → hotels,
  prices, photos), cache stats, *Clear cache*, and *Refresh prices for upcoming trips now*.

### Live hotel prices (no manual JSON)

When someone opens a stop's hotels in the trip app, it calls
`GET /api/hotels/live?lat=&lng=&radiusKm=5&checkin=&checkout=&adults=&currency=&q=<stop name>` (any signed-in user).
The server tries the configured price providers in order (`server/hotel_providers.py`):

1. **LiteAPI** (`LITEAPI_KEY`): hotels around the point with rates for the dates, photos, stars, rating.
2. **Google Hotels via SerpApi** (`SERPAPI_KEY`): searches by the stop's name; prices, photos, rating.
3. **OpenStreetMap fallback** (no key): hotels already in the database near the stop, topped up with one Overpass query
   per area (at most weekly). No prices.

Answers are cached in SQLite (`hotel_live_cache`) per provider, ~1 km area, dates, guests and currency, for
`HOTEL_LIVE_TTL_HOURS` (6). Every hotel found is also merged into the `hotels` table, so `/api/hotels` and the coverage
map get it too (the price is stored only when it is in USD). Prices are per room (`adults` = guests in one room) for the
trip's currency; the app multiplies by its room count. Response:
`{hotels: [{id, hotelId, name, lat, lng, stars, rating, reviews, perNight, total, currency, priceUsd, images, url, address, provider}],
provider, providerName, live, cached, cachedAt, nights, currency, errors}`. Choosing the provider or `fresh=1` (skip the
cache) is for admins only. See `docs/HOTEL_DATA.md` for the provider comparison and terms.

Turn it on: sign up at <https://dashboard.liteapi.travel/> (free; the sandbox key works at once, a production key needs
a card on file) and/or <https://serpapi.com/users/sign_up> (250 free searches a month), then for example

```
LITEAPI_KEY=... SERPAPI_KEY=... ADMIN_EMAILS=you@example.com python3 server/tripboard_server.py
```

(with systemd, put them in an `EnvironmentFile`, never in the repo).

| Variable | Default | Meaning |
|---|---|---|
| `LITEAPI_KEY` | *(none)* | Turns on LiteAPI. Sandbox keys give test prices. |
| `LITEAPI_URL` | `https://api.liteapi.travel/v3.0` | API base (tests point it at a fake). |
| `LITEAPI_NATIONALITY` | `US` | `guestNationality` sent with rate searches (prices can depend on it). |
| `SERPAPI_KEY` | *(none)* | Turns on Google Hotels via SerpApi. Each uncached lookup uses one search. |
| `SERPAPI_URL`, `SERPAPI_GL`, `SERPAPI_HL` | SerpApi, *(none)*, `en` | API URL; Google country and language. |
| `HOTEL_LIVE_PROVIDERS` | `liteapi,serpapi` | Order of the price providers. |
| `HOTEL_LIVE_TTL_HOURS` | `6` | Cache lifetime. `0` = no cache. |
| `HOTEL_LIVE_USER_LIMIT` | `20` | Uncached lookups per user per hour (then 429). Cache hits are free. |
| `HOTEL_LIVE_GLOBAL_LIMIT` | `200` | Uncached lookups per hour for the whole server (then the OSM fallback answers). |
| `HOTEL_LIVE_OSM` | `1` | `0` turns off the on-demand Overpass query in the fallback. |
| `HOTEL_LIVE_REFRESH_HOURS` | `0` (off) | Every N hours, look up prices for upcoming stops of all trips on the server. |
| `HOTEL_LIVE_REFRESH_MAX` | `40` | Max stops per scheduled refresh. |

Duplicates are merged: by provider plus external id first, then by a matching name less than 80 m away. When a
match comes from another source, it only fills in missing fields. Prices always take the latest value.

Hotels are stored in the `hotels` table (`hotel_refs` maps provider ids to hotels). The trip app can read them with
`GET /api/hotels?bbox=minLng,minLat,maxLng,maxLat&limit=200`, which any signed-in user can call. It returns
`{hotels: [{id, name, lat, lng, stars, brand, url, phone, priceUsd, priceDate, images, provider, kind, address, rating}]}`,
with the highest stars first, then the hotels closest to the middle of the box.

| Variable | Default | Meaning |
|---|---|---|
| `OVERPASS_URL` | `https://overpass-api.de/api/interpreter` | Overpass endpoint. Use a [self-hosted Overpass](https://wiki.openstreetmap.org/wiki/Overpass_API/Installation) for country- or world-scale runs. |
| `OVERPASS_DELAY` | `2` (`0.5` with a custom URL) | Seconds between requests. It can't go below 2 on the public instance. |
| `OVERPASS_TIMEOUT` | `90` | Overpass `[timeout:]` for each tile. |
| `OVERPASS_BACKOFF` | `15` | Base wait in seconds after a 429 or 5xx (doubles on each retry). |
| `AMADEUS_KEY`, `AMADEUS_SECRET` | *(none)* | Turn on the Amadeus provider. |
| `AMADEUS_ENV` | `test` | `production` uses `api.amadeus.com` (live data). The test environment has limited, partly synthetic data. |

**Usage policy.** The public Overpass instance is shared. The worker sends one request at a time, waits at least
2 s between requests, identifies itself as `Tripboard-admin/1.0`, and backs off on 429 and 504. A city takes
seconds and a country takes minutes to hours. The whole world is about 13,000 tiles at 2°, and well over 100,000
at 0.5°. That's days of querying, so run it against your own Overpass.

Tests: `python3 -m unittest -v server/test_admin.py server/test_hotels_live.py`. They use a fake local Overpass,
Amadeus, LiteAPI and SerpApi, and make no network calls.
