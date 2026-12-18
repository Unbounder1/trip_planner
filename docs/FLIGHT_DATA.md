# Flight data: where live flight options come from

Before this, flights were static research (`data/flights.json`, Kiwi/Trip.com search links). Now a flight leg's sheet
lists real options for the leg's route and date, cheapest first, and "Use this flight" fills the leg in one step.
Nothing is ever booked: Tripboard reads prices and links out to the booking site (an owner rule).

## Recommendation

- **Default: Google Flights via SerpApi** (`SERPAPI_KEY`, the same key as the hotel fallback). Real search results:
  exact times, stops and layover airports, durations, airlines and prices, including domestic China. Free plan
  250 searches a month, shared with hotel lookups. With the 6 h cache a trip's few legs cost a handful of searches.
- **Fallback: Travelpayouts / Aviasales Data API** (`TRAVELPAYOUTS_TOKEN`). Free, no quota worth worrying about, but
  the prices are **cached fares that Aviasales users found in the last days**, not a live search: a route/date nobody
  searched recently returns nothing, prices can be stale, and there are no arrival times or layover airports.
  Good as a free second source and for its Aviasales booking links.

Either one is enough. **Without any key** the sheet still lists real "possible flights": the airlines that actually
fly the route, from the Wikipedia articles of both airports ("Airlines and destinations"; CC BY-SA, shown as
"Routes: Wikipedia (CC BY-SA)"), each with "Check prices ↗" (a Google Flights search for that airline, route and
date), plus Trip.com / Kiwi.com links and the hint "A free SerpApi key adds live prices and times". No prices or
times, and Wikipedia can be out of date, but it answers "who flies SZX → HRB?" for free.

## Comparison (Dec 2026)

| Option | Access | Free tier | Data | Verdict |
|---|---|---|---|---|
| **SerpApi Google Flights** ([docs](https://serpapi.com/google-flights-api), [pricing](https://serpapi.com/pricing)) | Self-serve, instant key | 250 searches/mo; $25/mo for 1,000 | Live Google Flights results: times, stops, layovers, airline logos, price | **Default** |
| **Travelpayouts / Aviasales Data API** ([docs](https://support.travelpayouts.com/hc/en-us/articles/203956163)) | Self-serve affiliate account, token in the dashboard | Free | Cached fares users found in the last ~48 h; departure time, duration, transfers, Aviasales link | **Fallback** |
| Amadeus Self-Service | Closed to new users (July 2026) | – | – | Not possible |
| Kiwi Tequila | Closed to new users | – | – | Not possible |
| Duffel / airline NDC | Business onboarding, built for selling tickets | Pay per booking | Live offers | Too heavy for a planner |
| Scraping Google Flights / Trip.com directly | Against their terms, breaks often | – | – | Not done |
| **Wikipedia airport articles** (+ Wikidata for IATA → article) | No key; polite User-Agent with a contact | Free (CC BY-SA 4.0, attribute) | Which airlines fly a route, seasonal / charter flags. No prices, times or dates; community-maintained | **No-key airline list** |

Terms worth knowing: SerpApi sells scraped Google results (its "Legal Shield" starts at the $150 plan); keep volume low
and show the source ("Google Flights · updated 3 min ago"). Travelpayouts is an affiliate program: its links may carry
your marker (`TRAVELPAYOUTS_MARKER`) and earn a commission.

## What Tripboard does

```
leg sheet (flight leg, both ends snapped to airports with codes, has a date, signed in on a server)
   │  GET /api/flights?from=SZX&to=HRB&date=2027-01-07&adults=5&currency=USD          15 s timeout in the app
   ▼
server/flight_providers.py
   cache hit? (DATA_DIR/flights.sqlite3, 6 h, key = route + date + travelers + currency) → answer
   per-user limit (20/h → 429) · server limit (100/h → empty answer + note)
   for each provider in FLIGHT_PROVIDERS order (default serpapi,travelpayouts) that has a key:
      SerpApi   GET search.json?engine=google_flights&departure_id&arrival_id&outbound_date&type=2&adults=1&currency&hl
      Travelpayouts GET /aviasales/v3/prices_for_dates?origin&destination&departure_at&one_way=true&currency&sorting=price&limit=30
                    (token in the X-Access-Token header)
      error or no flights → next provider; flights → normalize, sort by price, flag cheapest/fastest, cache, answer
   in parallel (unless FLIGHT_ROUTES=0; waits up to FLIGHT_ROUTES_BUDGET s): airlines on the route, server/flight_routes.py
      per airport (cached 30 days in the same sqlite file, table route_cache):
        Wikidata API  list=search srsearch=haswbstatement:P238=SZX → wbgetentities (enwiki title, P931 "place served")
                      (falls back to the SPARQL endpoint: ?a wdt:P238 "SZX". ?article schema:about ?a …)
        Wikipedia API prop=redirects (links may use a redirect title) · parse prop=sections → "Airlines and destinations"
                      · parse prop=wikitext&section=N → {{Airport destination list}} rows (refs/comments stripped,
                      cargo tables skipped: under a "Cargo" heading, or every table after the first without headings)
      an airline flies the route if the origin's row links the destination's article / a redirect, or a link is
      labelled with its city (e.g. [[Harbin Taiping International Airport|Harbin]]); same the other way round;
      union of both, '''Seasonal:''' / '''Charter:''' markers kept; airline websites from Wikidata P856
   ▼
{flights:[{airline, logo, flightNumbers, depart:"2027-01-07T08:30", arrive, durationMin, stops, stopAirports, price,
           currency, perPerson:true, bookingUrl, provider, cheapest?, fastest?}], provider, cachedAt, cached, note, links,
 routes:[{airline, iata?, seasonal, charter, listedAt:["SZX","HRB"], wiki?, links:{googleFlights, airline?}}] | null,
 routesSource:{name:"Wikipedia", url:<origin article>, license:"CC BY-SA 4.0", licenseUrl}, routesSources:[{airport, title, url}]}
```

- **Prices are per person, one way, economy**, in the trip's currency (no conversion). SerpApi is asked for one adult
  because Google shows the whole party's total otherwise; the sheet multiplies by the leg's travelers ("$890 for 5").
- **bookingUrl:** SerpApi's Google Flights page for the search; Travelpayouts' Aviasales link for the fare; otherwise
  a Google Flights search (`https://www.google.com/travel/flights?q=Flights%20from%20SZX%20to%20HRB%20on%202027-01-07`).
  Every answer also has `links`: Google Flights, Trip.com and Kiwi.com searches for the route and date.
- **No key:** `{flights: [], needsKey: true, env: ["SERPAPI_KEY", "TRAVELPAYOUTS_TOKEN"], links, routes, routesSource}`. All providers failed:
  `{flights: [], unavailable: true, errors: [{provider, message}]}` (not cached). Keys are read at request time and
  never returned or logged; provider error messages are scrubbed.
- **The sheet** (`js/s/flights.js`, mounted by `js/s/item.js`): "Flights on Thu, Jan 7", the top 4 options (more on
  request): times (+1 for next-day arrivals), airline and flight numbers, duration, stops, price per person and for the
  group, Cheapest/Fastest tags, "Book ↗", "Use this flight". Using one writes, as one undoable change (toast with
  Undo): the title (app-written titles become "Flight · China Southern CZ6481 · SZX → HRB"; a typed title gets the
  flight number appended), the start/end times (end only if it lands the same day), the cost per person and a
  "Book CZ6481" link first in the leg's links. In approval mode it becomes a suggestion like any edit.
  Offline, local (file://) mode, train/bus/car legs and legs without airport codes or a date: unchanged (search links only).
- **Airlines on the route** (`routes`): with no priced flights the sheet shows "Airlines flying SZX → HRB", one row per
  airline (name, IATA code when known, Seasonal / Charter tags, "Check prices ↗" =
  `https://www.google.com/travel/flights?q=Flights%20from%20SZX%20to%20HRB%20on%202027-01-07%20on%20China%20Southern%20Airlines`,
  "Airline ↗" when Wikidata knows its website), "Search: Trip.com ↗ · Kiwi.com ↗", "Routes: Wikipedia (CC BY-SA)"
  (linked to the article) and, without a key, "A free SerpApi key adds live prices and times (Admin → Server)". With
  priced flights the list is collapsed under "All airlines on this route (7)". Nothing listed in either article:
  "No direct flights listed on Wikipedia; connections may still exist" plus the three search links. Lookup failed or
  timed out: `routes: null` + `routesNote` (not cached; the sheet falls back to the one-line no-key message).
  Ordering: year-round first, then seasonal, then charter, alphabetical within. `listedAt` says which article(s)
  listed it (they often disagree; the union is shown).
- **Admin → Server → Flights:** providers (configured or not, with sign-up links), cache and limits, recent errors,
  *Clear flight cache*, and a test lookup (from, to, date; optional provider and "skip the cache").
- Tests: `server/test_flights.py` (fake SerpApi + Travelpayouts: parsing, order and fallback, cache, limits, auth,
  no key, keys never leaked; fake Wikidata/SPARQL/Wikipedia from `server/fake_wiki.py` with real-shaped wikitext:
  refs, 3rd column, seasonal/charter markers, cargo tables, redirects, both directions, SPARQL fallback, cache, off
  switch, failures), `tests/test_flights.py` (Playwright: options on the example trip's SZX → HRB leg, "Use this
  flight" in 2 actions and its Undo, no-key line, the no-key airline list, "no direct flights", the collapsed list
  next to priced flights, local mode, train legs, the admin card). `tests/conftest.py`'s shared server runs with
  `FLIGHT_ROUTES=0`, so the suite never calls the real Wikipedia.
- Real check by hand (not in the suite): `GUIDE_CONTACT=you@example.org python3 -c "import sys; sys.path.insert(0,'server');
  import flight_providers as fp, flight_routes as fr; …RouteFinder(fp.Fetcher(), cache, log).routes('SZX','HRB')"`
  (Dec 2026: SZX → HRB gave China Southern, Hainan, LJ Air, Loong Air, Shenzhen Airlines, Spring, XiamenAir).

## Turning it on

1. **SerpApi** (recommended): sign up at <https://serpapi.com/users/sign_up> (email + phone verification, no card for
   the free plan). Open <https://serpapi.com/manage-api-key> and copy the **Private API Key**.
2. **Travelpayouts** (optional, free): sign up at <https://www.travelpayouts.com/> (as a partner; give your Tripboard
   server's URL as the project). Join the **Aviasales** program (Programs → Aviasales → Join). The token is issued
   automatically: **Profile → API token** ([help](https://support.travelpayouts.com/hc/en-us/articles/13024069738386-Where-to-find-API-token)).
   Copy it, and if you like your partner **marker** (shown in the same profile) for affiliate links. Data API access
   rules: [requirements](https://support.travelpayouts.com/hc/en-us/articles/203956083-Requirements-for-Aviasales-data-API-access).
3. Put the keys in the server's environment (systemd `EnvironmentFile`, Docker `--env-file`), never in the repo:
   `SERPAPI_KEY=…`, `TRAVELPAYOUTS_TOKEN=…` (optional `TRAVELPAYOUTS_MARKER=…`). Restart the server.
4. Check: Admin → Server → **Flights** → Test lookup (e.g. SZX → HRB on a date in the next months).

## Settings

| Env | Default | Meaning |
|---|---|---|
| `SERPAPI_KEY` | – | SerpApi key (also used for hotels) |
| `TRAVELPAYOUTS_TOKEN` | – | Travelpayouts API token |
| `TRAVELPAYOUTS_MARKER` | – | Affiliate marker added to Aviasales links |
| `FLIGHT_PROVIDERS` | `serpapi,travelpayouts` | Order (and which ones are used) |
| `FLIGHTS_TTL_HOURS` | `6` | Cache time per route + date + travelers + currency |
| `FLIGHTS_USER_LIMIT` | `20` | Uncached searches per user per hour (then 429) |
| `FLIGHTS_GLOBAL_LIMIT` | `100` | Uncached searches for the whole server per hour |
| `FLIGHTS_TIMEOUT` | `10` | Seconds per provider request |
| `SERPAPI_URL`, `TRAVELPAYOUTS_URL` | the real APIs | Base URLs (tests point them at fakes) |
| `SERPAPI_HL`, `SERPAPI_GL` | `en`, – | Google language / country |
| `FLIGHT_ROUTES=0` | on | Turn off the Wikipedia airline list |
| `FLIGHT_ROUTES_TTL_DAYS` | `30` | Cache time per airport (article, redirects, parsed table); unknown airports 1 day |
| `FLIGHT_ROUTES_BUDGET` | `12` | Seconds a request waits for the airline list (it keeps running and caches) |
| `FLIGHT_ROUTES_USER_LIMIT` | `60` | Uncached airline-list lookups per user per hour |
| `GUIDE_WIKIDATA_API`, `GUIDE_WIKIPEDIA_API`, `WIKIDATA_SPARQL_URL` | the real APIs | Base URLs (shared with the guide module; tests point them at fakes) |
| `GUIDE_CONTACT` / `PUBLIC_URL` | – | Contact in the User-Agent. **Wikimedia answers 429 to clients without one** |
| `FLIGHTS=0` | on | Turn the feature off |

## Limitations / ideas

- One-way economy searches for the leg's date only; no flexible dates, cabins, bags or round trips.
- SerpApi results are Google's for that moment; the booking site's final price (taxes, bags, seat availability for
  the whole group) can differ. Travelpayouts fares can be days old or missing for unpopular routes/dates.
- Travelpayouts gives no arrival time or layover airports; its airline names come from a small built-in table
  (unknown codes show as the code).
- The 250 free SerpApi searches a month are shared with hotel lookups; the 6 h cache and the limits keep usage low.
- Picking a flight doesn't mark the leg booked (that stays the traveler's "Booked" switch after buying).
- Not done: SerpApi `booking_token` → per-site booking options; price alerts / refresh for upcoming legs.
- The airline list is only as good as Wikipedia: no dates of operation (a route can be suspended), only nonstop
  routes, and articles that use a plain wikitable instead of `{{Airport destination list}}` give nothing. Matching
  by city label skips links to other airports, so a city with two airports relies on the article link or redirects.
  IATA codes for airlines come from a small built-in table.
