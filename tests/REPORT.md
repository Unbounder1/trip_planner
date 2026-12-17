# Tripboard "simple": E2E test report

Final run 2026-12-17 ~03:05, working tree of branch `simple`. That tree includes the merged server (`7bd9ecc`) and the
other agents' uncommitted fixes.

```
.venv/bin/python -m pytest tests -q
92 passed in 175 s   (0 failed, 0 skipped: the server tests run now that server/tripboard_server.py exists)
```

## How the suite works
- `tests/conftest.py` sets up the pages:
  - Fixtures: `desktop` (1440×900), `mobile` (390×844, touch), `new_page(label, mobile)` for more users, and a session-scoped `server`. The server fixture starts `server/tripboard_server.py` on a free port with a temp `DATA_DIR` and skips if the file is missing.
  - Error check: any `pageerror` or `console.error` fails the test. Third-party network noise (failed tile/CDN/image loads, 401s, MapLibre `AbortError`) is ignored.
  - Instrumentation (test-only, injected by init script): Photon place search is mocked with a fixed gazetteer, and clipboard writes, `window.print` and `window.open` are recorded.
- Helpers:
  - Navigation and setup: `open_example`, `create_trip` (drives the New trip sheet), `set_today(page, iso)` (sets `App.today`/`App.util.today` before boot and moves the browser clock), `me_as(page, name)` (setup only: act as a traveler).
  - Item and compare: `open_item`, `open_compare`.
  - Screen checks: `no_h_overflow`, `sheet`, `toast_undo` (accepts `toast-action` or `toast-undo`).
- `User` counts user actions, and `user.budget(name, max)` asserts the click budget. A terminal summary prints the
  table, and `tests/CLICK_BUDGET.md` is rewritten at the end of every run (set `TB_NO_BUDGET_FILE=1` to skip writing it).
- Tests act through clicks, typing and key presses. `App` is only touched for setup (`me_as`, `set_today`, one approval
  setup in D4) and for read-only checks of the saved trip (`plan_json`).

## Coverage → tests (all PASS)
| Use case | Tests |
|---|---|
| A1 first visit / example | test_home: a1_home_explains_and_offers_example, a1_trip_card_shows_essentials, a1_versions_not_shown_as_separate_cards; test_server: signup_lands_on_home |
| A2 create trip | test_home: a2_create_trip_one_city_within_budget, a2_new_trip_sheet_defaults, a2_create_two_stops_dates_chain; mobile_create_trip |
| A3 undated | test_home: a3_create_undated_trip |
| A4 invite link → join | test_server: invite_join_and_live_edits |
| A5 return visit | test_home: a5_reload_keeps_trip_and_bare_url_lands_on_last_trip |
| A6 local mode | test_home: a6_local_mode_no_account_and_saved_on_device |
| B1–B6 route | test_route: b1 ×2, b2, b3, b4 ×2, b5 ×4 (budget, sheet contents, "add your own", booked), b6 |
| C1–C8 days | test_days: c1 ×3, c2, c3, c4 ×2, c5 ×2, c6 ×2 (numbered pins, hover highlights pin), c7, c8, before_you_go_hidden_without_guides |
| D2–D8 group (local) | test_group: d2, d3 ×2, d4 ×3, d5 ×3, d6 ×2, d7, d8 ×2, solo_trip_has_no_group_ui |
| D1/D10 live, G1 viewer | test_server: invite_join_and_live_edits, vote_merge_two_users, scenario5_move_while_voting, viewer_is_read_only, create_trip_online_persists |
| E1–E3 money | test_money: e1 ×3, e2, e3 |
| F1–F4 on the trip | test_on_trip_mobile: f1 ×4, f2, f3, f4 (offline) |
| G2–G5 output | test_share: trip_menu_contents, g2 ×2 (print + print CSS), g3 (.ics), g4 (copy text), g5 (export → import) |
| H3 delete + undo | test_home: h3_delete_trip_with_undo |
| Mobile | no_horizontal_overflow ×4 (home, trip, trip+sheet, new-trip), map_toggle, sheet_usable, header_fits; desktop layout, Esc closes sheet |
| Scenarios 1–8 | test_scenarios: s1, s2, s3, s4, s6, s7, s8; scenario 5 = test_server::scenario5_move_while_voting; the multi-device part of scenario 2 = test_server::invite_join_and_live_edits |

## Pass/fail per test (final run)
All 92 PASS: test_days (14), test_group (15), test_home (11), test_money (5), test_on_trip_mobile (16 incl. 4
parametrized overflow), test_route (11), test_scenarios (7), test_server (6), test_share (7). The per-test list is in
the `-rA` output of the run.

## History: failures found during the run and how they were classified
| Test(s) | Failure | Cause | Status |
|---|---|---|---|
| d5_to_decide_pill_and_sheet | Organizer's "To decide" list was sorted by tally; proposals still needing my vote were not first | **App bug** `js/s/decide.js` (`needsMe` returned true for every organizer, so the sort ignored my votes) | Fixed by the app team (`a453224`) |
| test_trip_menu_contents, d8_make_copy_and_compare, s6_plan_b | No "Compare versions" in the ⋯ menu. Compare was only reachable from the To-decide pill, which is hidden on a fresh copy or when nothing is open, so a copy could not be compared at all | **App bug / spec mismatch** `js/s/menu.js` | Fixed (`a453224`) |
| a5_…_bare_url_lands_on_last_trip | Opening `index.html` with no hash landed on Home, not the last trip (USE_CASES A5) | **Spec mismatch** `js/s/app.js` `shell.start` | Fixed (`a453224`) |
| test_server (all) | Auth and invite-landing screens had none of the SIMPLE.md test ids (`auth-email`, `auth-password`, `auth-name`, `auth-submit`, `join-accept`) | **Spec mismatch** `js/sync.js` | Fixed (uncommitted `js/sync.js`); the tests also fall back to field names |
| test_server invite flows | People sheet "Create link" showed **"The server didn't return a link."** and opened a second "Share" dialog with its own "Create link" (3+ clicks) | **App bug** `js/s/people.js` called `App.sync.invite(planId, role)` expecting `{token,url}`, but `sync.invite` opens a dialog | Fixed (uncommitted `js/s/people.js`: the link is ready when the sheet opens; invite + copy = 2 actions) |
| b4_travel_between_stops_suggested | A trip from the New trip sheet had no "Book ↗" link on the travel card | **App bug** `js/s/home.js:231` creates legs with `links: []` | Worked around in `js/s/plan.js` (render falls back to `travelLinks`); `home.js` still stores no links (see open list) |
| a1_trip_card_shows_essentials | Expected "Harbin" on the card, but the card shows 4 stops + "+3" | Test bug | Fixed in test |
| b1_add_stop…, a3_undated, b6 | `create_trip` only ever added nights (Tokyo stayed at the default 3); typing "Japan" picks the local "Tokyo, Japan"; clicked the confirm button mid-animation | Test bugs | Fixed in test |
| b5_mark_hotel_booked, d7, c3, c7, b4_set_travel_time | Clicked the card centre (hit a Book ↗ link), a hidden checkbox, a collapsed ideas list, or the wrong menu button | Test bugs | Fixed: `open_item` clicks the title; label click; expand Ideas first; use `day-menu` |
| e3, s7 | Expected "X owes Y"; the app says "X pays Y $N" | Wording (spec example vs app) | Test accepts both |
| mobile_sheet_usable | Sheet measured 30 px below the screen | Test bug (measured during the slide-up animation) | Fixed in test |
| d4_item_sheet…, s6, d8 | Read the plan before the async change landed | Test races | Fixed with `wait_for_function` |
| c6_hover_item_highlights_pin | Flaky: the highlight applies only after the map style loads from the network | Test timing | Re-hovers for up to 15 s |
| g5_export_then_import (once) | `console.error: AbortError: The user aborted a request.` | MapLibre logs a cancelled style/tile fetch when the map is removed on leaving the trip. Not user-visible. | Added to the ignored-noise list (see open item 4) |

## Click budget (measured, final run)
Counting rule: each click/tap, key press or select = 1 action. "Type text + Enter" = 1 action.

| Task | Max | Used |
|---|---:|---:|
| Create a trip with one city | 3 | **3** (New trip · "Tokyo⏎" · Create trip) |
| Add an activity to a day | 2 | **1** ("Canton Tower⏎" in the day box) |
| Choose a hotel | 3 | **2** (hotel row · Choose) |
| Vote | 1 | **1** |
| Accept a suggestion | 1 | **1** (in the To decide sheet; also inline in the day) |
| See per-person cost | 1 | **1** (already shown in the header pill; 1 click for everyone's share) |
| Today's directions on mobile | 1 | **1** (Directions on the Today card, first thing on screen) |
| Move an item to another day (mobile) | 3 | **3** (item · day select · close) |
| Add a stop | 3 | **3** (＋ Stop · "Kyoto⏎" · Add stop) |
| Delete a trip + undo | 4 | **4** (⋯ · Delete trip · confirm · Undo) |
| Open the example trip | 1 | **1** |
| Invite: copy link (server) | 2 | **2** (Invite · Copy); it was ≥ 3 plus an error before the people.js fix |
| Scenario 1: build Tokyo + Kyoto trip | 9 | **5** |

Full table: `tests/CLICK_BUDGET.md`.

## Open app issues (prioritized)
None of these currently fails a test. Bug 1 was reproduced in a browser; bugs 2–4 come from reading the code and logs; the last two are observations.
1. **P2: `js/s/home.js` (`build()`, ~line 231): travel legs created by New trip get `links: []` and `status: "idea"`.**
   The Book ↗ link only appears because `plan.js` computes a fallback at render time. Exports, the .ics file, the
   text copy and the item sheet's "Book" section see no links.
   Repro (verified): New trip Tokyo 3 + Kyoto 2 → open the train item → the sheet has no "Book" section;
   `App.store.active().events.find(e=>e.kind==='travel').links` is `[]`.
2. **P3: `js/s/plan.js` stop sheet (~line 856): Enter on a highlighted place suggestion both picks it AND adds the stop.**
   The comment says Enter on a suggestion "only picks". `placeSearch` closes the list before the second keydown
   handler runs, so `wasOpen` is always false. The behaviour is arguably better (fewer clicks), but the comment and
   code disagree. Also, the "Add stop" button stays clickable during the 180 ms close animation, so a fast second
   click adds a duplicate stop.
   Repro: ＋ Stop → type "Kyoto" → Enter → immediately click "Add stop" → 2 Kyotos.
3. **P3: `js/sync.js` first-run welcome: "Plan a new trip" lands on Home instead of opening the New trip sheet.**
   This adds one click to the server-mode "create a trip" path (the Home empty state then needs "＋ New trip").
4. **P4: `js/s/tripmap.js`: removing the map while its style is still loading** (leaving a trip quickly) makes
   MapLibre log `AbortError: The user aborted a request.` as a console error. It's harmless, but it pollutes logs and
   error monitoring.
5. **Observation (test limitation): activity pins are WebGL symbol layers, not DOM markers.** C6 can therefore only
   check the numbered stop markers. The day-order numbering of activity pins and the hover highlight are checked
   indirectly, by observing MapLibre `setFilter` calls.
6. **Observation: wording.** Settle up says "Bea pays You $165"; USE_CASES uses "Sam owes Maya $120". Both read fine.
   SIMPLE.md lists `toast-undo`, but the shell uses `toast-action` with the label "Undo". Update SIMPLE.md or alias the id.
