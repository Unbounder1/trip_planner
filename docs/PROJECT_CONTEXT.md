# Tripboard: project context and decision log

This document captures the whole history of how Tripboard was built so that a future developer (human or AI) can
understand **why** it looks the way it does, what the owner cares about, and what was tried and rejected.
It summarizes a long working session between the project owner and an AI coding assistant (Claude Code) in
Dec 2026. Read this first, then `README.md`, `USE_CASES.md`, `SIMPLE.md`, `SERVER.md`.

---

## 1. What the owner wants (standing preferences)

- **Purpose:** plan a real group trip (5 friends, China, Dec 28 2026 – Jan 13 2027) and, more generally, a simple tool
  for groups to plan trips together, self-hosted on the owner's server.
- **Simplicity above all.** The owner's explicit goal: *"the absolute minimum number of complexity in terms of clicks and
  understandability to deliver exactly what the user wants given the use cases."* Fewer screens, no duplicated
  workflows, no duplicated information, no jargon. Keep things that are *visually helpful* (photos, the map, the
  day-by-day timeline). Judge by trying it as a first-time user.
- **Everything tested end to end with Playwright** (Python), plus unit tests for the server.
- **Never book or buy anything** on the owner's behalf; collecting links and prices is fine.
- **Group features must be real**: accounts, invites, live sync on the owner's server (not "profiles on one device").
- **Admin console as an almost separate app** to run data scripts, especially generating hotel data for any area,
  up to the whole world if desired.
- **Layout preferences** (resizable panels) are saved in the browser.
- **Keep backups/branches** of previous versions before big rewrites (see §6).
- The owner has a Chase Sapphire Reserve card and was interested in using its travel credits; hotel and flight
  prices were collected from Chase Travel while the owner was signed in (read-only, nothing booked).
- Privacy: don't publish personal data (email, card details, session ids, local paths). Old git history containing Chase
  search session ids and local paths was **not** pushed; GitHub `main` starts from a clean snapshot.

## 2. The trip (sample data / real trip)

Original plan provided by the owner (kept at this level of detail on purpose; the owner explicitly asked to undo an
over-detailed hour-by-hour version):

| Dates | Stop | Plan |
|---|---|---|
| Dec 28 | Chengdu → Zhangjiajie | Train G2445 Chengdu East 08:00 → Zhangjiajie West 11:58 (~$62 pp); bus/taxi to Wulingyuan |
| Dec 28–31 | Zhangjiajie · Wulingyuan (3 nights) | Dec 29 Bailong Elevator, Yuanjiajie, Tianzi Mountain · Dec 30 Golden Whip Stream + Huangshi Village (or Grand Canyon Glass Bridge) · weather backup: swap days |
| Dec 31 | Zhangjiajie City (1 night) | Tianmen Mountain via Line C (city cableway closed), NYE crowds |
| Jan 1–3 | Guangzhou (2 nights) | Jan 1 train from Zhangjiajie West (~$73 pp), dim sum + Canton Tower · Jan 2 Shamian, Chen Clan Hall, Beijing Road |
| Jan 3–6 | Hong Kong (3 nights) | Jan 3 train Guangzhou South → West Kowloon (~$30 pp), TST promenade, Temple Street · Jan 4 Peak, Central, Star Ferry · Jan 5 Ngong Ping 360 |
| Jan 6–7 | Shenzhen (1 night) | Train to Futian (~$11 pp); OCT Loft, Huaqiangbei, Dongmen (or Window of the World) |
| Jan 7–10 | Harbin (3 nights) | Flight SZX → HRB ($178 1-stop / $286 nonstop pp) · Jan 8 Saint Sophia, Ice and Snow World ~3:30pm · Jan 9 Tiger Park, Songhua River |
| Jan 10–13 | Shanghai (3 nights) | Flight Juneyao HRB → PVG 11:35–14:45 ($166 pp) · Bund, Yu Garden, French Concession, Nanjing Road, Jing'an · Jan 13 fly home |

The real trip file is `trips/china-group-trip.tripboard.json` (import it via Home → Import). The built-in
"Example Group Trip" is the same itinerary plus demo people/suggestions for exploring group features.

### Research findings worth keeping (Dec 2026)
- **Trains** are cheaper and better than flights for Chengdu→Zhangjiajie (no nonstop flights). A later date-specific
  search did **not** show G2445 running on Dec 28 (T2321 10:30 / T2447 14:10 did): noted on the item, original kept.
- China sells train tickets **15 days ahead**; Jan 1–3 is the New Year holiday (book at sale open).
- **Yu Garden is reported closed on Mondays** (Jan 11 is a Monday): noted on the item.
- Tianmen Mountain: only Line C runs; Symphony of Lights (HK) ended Nov 2026; Guangzhou North is far from downtown.
- **Visa (US passports):** no 30-day visa-free entry; the route can work as two 240-hour visa-free transits split by
  Hong Kong, with conditions; a tourist visa is safer. See `data/guides/_essentials.json`.
- **Chase Travel**: hotel prices for all 7 stops (2,354 hotels with coordinates, photos, Edit/IHG flags) were collected
  from the owner's signed-in portal; flights on Chase were much pricier than Kiwi/Trip.com. Card perks (The Edit $500,
  $250 select-hotel credit) need 2+ nights and prepaid booking; the UI hides this jargon by default.
- Several research coordinates were in China's GCJ-02 offset; they were corrected to WGS84.

## 3. Product evolution (branches)

| Branch | What | Why it exists |
|---|---|---|
| `main` (local) | First single-page map planner (Leaflet → MapLibre) | Initial "Google Maps-like" hotel map |
| `groups` / `feature-full` (tag `feature-full-v1`) | Full-featured app: 6 tabs (Map, Calendar, Group, Itinerary, Guides, Budget), ⌘K palette, wizard, scheduler, suggestions/votes/versions as local profiles | "Production-ready, feature-full" request; kept as a backup |
| `multiuser` | feature-full + real server, sync, admin console | "Implement real accounts on my server" |
| `simple` (→ GitHub `main`) | **Current product.** Radically simplified UI + server + admin + Playwright suite | "Simplify as much as possible, test as a first-time user" |

Only the `simple` product is on GitHub (clean snapshot). Other branches exist in the owner's local repo.

## 4. Key design decisions (and why)

**Information architecture (from the first first-time-user audit, `UX_AUDIT.md`):**
- Two screens only: **Home** (your trips) and **Trip** (day-by-day plan with photos + live map side by side).
  Everything else is a **sheet** (side panel; bottom sheet on phones): Hotel, Guide, Item, To decide, People, Costs,
  Compare, Settings. One sheet at a time; Esc closes.
- Removed: Calendar view (plan list shows times; .ics export instead), separate Itinerary view (the plan list *is* the
  itinerary and prints), Guides/Budget/Group tabs, ⌘K palette, undo/redo buttons (Undo lives in toasts + ⌘Z),
  Editing/Suggesting toggle, person switcher, multi-step wizard, 10 map filter chips, auto-planner dialog.
- **One add flow:** the inline "Add to <day>…" box (place search + guide picks + free text with time parsing).
- **Words:** Trip, Stop (where you sleep), Day, Activity, Idea (no day yet), Suggestion (a proposed change), Version.
  "Who's going" instead of "RSVP". Avoid "plan" as a noun for trips.
- **Roles instead of modes:** Organizers edit directly; travelers' changes automatically become suggestions when
  "Travelers' changes need my approval" is on (default). Only organizers accept. Viewers are read-only and are not
  counted as travelers. RSVP ("I'm out") is always a direct personal change, never a suggestion.
- **Costs:** one definition. The header shows *your share* (each person pays their share, respecting "I'm out");
  group figures elsewhere say "average per person"; a solo trip shows "total". Estimates are labelled "est.".
  Trip currency is chosen from the destination country (display only, nothing converted).
- **Versions** are private copies ("only you can see it") that can be compared with the main trip; their changes can be
  sent to the organizer as suggestions; organizers can adopt a version.
- **On the trip:** a Today card (next item, Directions, tonight's hotel); before the trip "Preview Day 1"; earlier days
  fold during the trip.
- **Hotels:** always pickable: bundled data, server hotels (`/api/hotels?bbox`), or "add the hotel you booked".
  The hotel chooser is a **non-modal** panel over the plan side so the map stays usable; every option is a price pin;
  list ↔ map hover/click sync; the list is always exactly the hotels in the map view (owner, Dec 2026: "list all
  hotels in view of the map, not an arbitrary range"), each card one click from a Booking.com/Google price search.
  Stop search ranks close-spelled cities/towns first (a stop typed "Naning" once landed on a village 60 km from
  Nanning and found no hotels). Room totals (rooms × nights) are consistent with Costs.
- **Resizable layout:** plan/map divider, panel edges and the phone bottom-sheet grip; saved in `localStorage`
  (`tb.layout.v1`); double-click resets; arrow keys work.
- **Click budgets** are part of the spec and measured by tests (`tests/CLICK_BUDGET.md`): create a trip 3, add an
  activity 1, choose a hotel 2, vote 1, accept 1, see your share 1, directions on phone 1, copy invite link 2.

**Architecture:**
- Static, no-build front end (classic `<script>` files; works from `file://` for solo/local mode and from the server).
  Core shared modules: `js/core.js` (store, undo, router, utilities, geocoding), `js/group.js` (members, suggestions,
  votes, RSVP, versions, suggest-interception), `js/sync.js` (auth screens, invites, sync engine, presence),
  `js/shell.js` (modal/toast/menu/placeSearch primitives). Simple UI in `js/s/*.js` + `css/s-*.css`.
  MapLibre GL + OpenFreeMap tiles; Photon geocoder; Wikipedia for images/summaries.
- **Server** `server/tripboard_server.py`: Python 3.9+ stdlib + SQLite only. Accounts (scrypt/PBKDF2, hashed session
  tokens, CSRF header `X-Tripboard: 1`, rate limits, CSP), shared plans with **server-side 3-way merge** (concurrent
  votes/edits both survive), invite links (roles editor/viewer; anonymous view-only links), SSE live updates and
  presence, version history. Deployment: `server/README.md` (systemd, Docker, Caddy/nginx TLS + SSE settings, backups).
- **Admin** `/admin` (`admin/`, `server/admin_jobs.py`), admins via `ADMIN_EMAILS`: hotel data jobs by city radius /
  drawn rectangle / country / whole world, tiled and resumable, providers OpenStreetMap Overpass (free, no prices),
  Amadeus (prices, needs keys), JSON import (e.g. the Chase research files); coverage map; script runner
  (`build.py`, `fetch_place_images.py`), backups, user management, sign-up toggle.
- Data pipeline: research JSON in `data/` (hotels per stop, trains, flights, activities, `data/guides/*` city guides +
  essentials) → `python3 build.py` → `data/bundle.js`.
- **Airports/stations:** intercity legs run where you board, not city center to city center (stop pins stay at the
  stop). `data/airports.js` (≈3,200 large/medium airports with scheduled service, from OurAirports, public domain;
  rebuild with `python3 scripts/build_airports.py`) + `js/places.js`: flight ends snap to the airport named by an IATA
  code ("(SZX)", "SZX → HRB") or else the nearest large airport, on every store update and once on load for old plans;
  train ends that a leg names as a station ("Guangzhou South") are looked up online (Photon) and stored in the plan.
  **Owner's choice (Dec 2026): "show both"**: the city/stop pin stays at the city (where people sleep), each airport
  gets its own ✈ pin labelled with its code (SZX) from region zoom, and a dotted line in the stop's colour joins the
  city pin to its airport (`portlinks` layer in `js/s/tripmap.js`).
- **Join by code:** every invite also has an 8-character code (K7P4-QXMD, no 0/O/1/I); Home → "Join a trip" → type it.
  It joins straight away when there's no real seat choice; wrong codes are rate-limited per IP; the People sheet reuses
  the open invite so the code doesn't change between visits.
- **Live data instead of hand-made JSON:** hotels via LiteAPI (default) / SerpApi Google Hotels with an OSM fallback
  (`docs/HOTEL_DATA.md`); guides and photos for any city from Wikivoyage/Wikipedia/Wikidata/OSM with optional keyed
  providers (`docs/GUIDE_DATA.md`). Keys only in the server environment. Admin → Server shows what's on.
- **New online trips have no placeholder travelers:** the trip stores `expectedPeople`; header "3 travelers · 2 haven't
  joined", costs split "each · 3 travelers" until everyone joins; rooms follow the planned group (`App.roomsFor`).

## 5. How quality was established

- **Playwright suite** (`tests/`, ~190 tests): every use case in `USE_CASES.md`, desktop 1440×900 and phone 390×844,
  multi-user server scenarios (two browser contexts, live edits, merges, viewer read-only), click-budget assertions;
  any page/console error fails a test. Server/admin unit tests: `server/test_server.py`, `server/test_admin.py` (65).
- **Seven cold first-time-user walkthroughs** (`UX_AUDIT*.md`) by agents that never saw the code, each driving a real
  browser as organizer / invited friend on a phone / traveler mid-trip / view-only family. Scores: 7 → 7 → 7.5 → 8.5 →
  8.5 → 8.5 → 8; every round's real problems were fixed with tests added. Read the latest audits before changing UX.
- **Rounds 8–14 (Dec 2026)** after live data, join codes and airports: 7.5 → 8.5 → 9 → 9.5 → 9 → 9.5 → 9.7. Round 14's
  verdict: every core flow is at its theoretical minimum (vote 1, accept 1, join by code 2, suggest 2, trip with a
  flight 5, hotel choose+book+mark 4, leg booked 1, today's directions 1 tap) and nothing confusing or duplicated; the
  owner accepted this as done. Per-round fixes are pinned by `tests/test_audit8_*.py` … `tests/test_audit13.py`.
- Full suite now ~290 tests, ~14 min; run it with `--timeout=180` (pytest-timeout) so a dead browser fails one test
  instead of hanging the run. Server tests: 97 (`server/test_*.py`).
- Known test-harness gotchas: the test server must log to a file (an unread pipe stalls it); per-IP sign-up limits
  require distinct `X-Forwarded-For` per browser context; full suite takes ~7 min; avoid running two suites at once.

## 6. Known limitations / open ideas

- Hotel **prices** for new cities: live, on demand, from LiteAPI or Google Hotels via SerpApi when the server has a key
  (`docs/HOTEL_DATA.md`; the owner asked for something "more dynamic than manually looking and putting into a json").
  Without a key only OpenStreetMap (no prices) and imports. Amadeus self-service closed in July 2026.
- Within a shared trip, the document is shared: a malicious editor crafting raw API requests could alter others'
  votes (documented in `server/README.md`).
- View-only anonymous links poll (~20 s) instead of streaming.
- "Suggest a version's changes" matches activities by title; stop changes go as a single idea.
- Currency is display-only; bundled prices are USD.
- Whole-world hotel jobs are realistic only with a self-hosted Overpass.
- Signed-out page load logs one expected 401 (`/api/me`).

## 7. Where things are

`README.md` (run/test) · `USE_CASES.md` (personas, jobs, use cases, scenarios) · `SIMPLE.md` (UI spec, test ids,
audit decisions) · `SERVER.md` (API, sync, admin contract) · `server/README.md` (deploy) · `docs/HOTEL_DATA.md` (live hotel price providers) · `ARCHITECTURE.md`,
`GROUPS.md` (module contracts from the full-featured version, still relevant for core/group) · `UX_AUDIT*.md`
(usability walkthroughs) · `tests/REPORT.md`, `tests/CLICK_BUDGET.md` · `data/guides/SCHEMA.md` · `trips/` (the real trip).
