# Tripboard

Plan a trip together: where you'll stay, what you'll do each day, and what it costs. One screen per trip
(day-by-day plan + map), with hotels, city guides, suggestions and votes, costs per person, and a "Today" view on the trip.

## Run it
- **Just you, on this computer:** open `index.html` in a browser. Trips are saved in the browser.
- **With friends (accounts, invite links, live sync):** run the server and open it in a browser:
  ```sh
  python3 server/tripboard_server.py          # http://127.0.0.1:8765
  ```
  Python 3.9+, no packages needed (SQLite). Deployment (systemd, Docker, Caddy/nginx with HTTPS, backups): `server/README.md`.
- **Admin console** (hotel data for any area of the world, scripts, backups, users): `http://<server>/admin`.
  Admins are listed in the `ADMIN_EMAILS` environment variable.

## Branches
| Branch | What it is |
|---|---|
| `simple` | This version: the simplified app + server + admin, tested end to end |
| `feature-full` (tag `feature-full-v1`) | The previous full-featured version (map, calendar, itinerary, guides, budget, group views) |
| `multiuser` | The full-featured version plus the server, sync and admin |
| `main` | The original single-user planner |

## Tests
```sh
python3 -m venv .venv && .venv/bin/pip install playwright pytest pytest-playwright && .venv/bin/python -m playwright install chromium
.venv/bin/python -m pytest tests -q                         # 186 end-to-end tests (desktop, phone, multi-user server)
python3 -m unittest server/test_server.py server/test_admin.py   # 65 server + admin tests
```
`tests/CLICK_BUDGET.md` records how many actions each core task takes (e.g. create a trip: 3, add an activity: 1,
vote: 1, see your cost share: 1). `USE_CASES.md` lists every use case the tests cover; `UX_AUDIT*.md` are the
first-time-user walkthroughs that drove the design (six rounds; final score 8.5/10, last round's issues fixed).

## Docs
**Start with [`docs/PROJECT_CONTEXT.md`](docs/PROJECT_CONTEXT.md)**: the owner's goals, design decisions and why, the trip and research findings, branch history, quality process and known limitations.

`SIMPLE.md` (product/UI spec), `USE_CASES.md`, `SERVER.md` (API + sync), `server/README.md` (deploy), `data/guides/SCHEMA.md`.
