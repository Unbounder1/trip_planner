# Hotel data: where live prices come from

The owner asked for hotel data that is "more dynamic than manually looking and putting into a json". This document
compares the realistic sources for a **small self-hosted app** (a few friends, a few hundred lookups a month) that needs
hotel lists **with prices for given dates, photos and coordinates**, and explains what Tripboard does.

Research date: **Dec 2026**. Pricing and terms change. Items marked *unverified* come from third-party write-ups or were
not on the provider's own pages when checked.

## Recommendation

- **Default: LiteAPI (now "Nuitée Connect").** Free self-serve sign-up with a sandbox key at once. The rates endpoint
  takes a point and a radius and returns hotels, prices for the dates, photos, stars and rating in one call. That matches
  the "hotels near this stop" question exactly. The docs say core search/booking endpoints are free; a production key
  needs a credit card on file. The account is made for booking, but you don't have to book anything.
- **Fallback (or alternative default): Google Hotels via SerpApi.** Free plan of 250 searches a month, no approval,
  instant key. It shows what Google Hotels shows: broad coverage, the lowest price across booking sites, photos, rating.
  It searches by text (the stop's name), not by coordinates, and it is a scraping service.
- **Always on, no key: OpenStreetMap** (already in the admin console). Names, coordinates, stars and websites, no
  prices.

With both keys set, the server tries LiteAPI first, then SerpApi, then OSM. With no keys, trips still get OSM hotels and
the booking-site links. Amadeus Self-Service, the previous "prices" option, is **closed** (see below).

## Comparison

| Source | Sign-up | Free tier / price | Prices for dates | Photos | Coords | Fits a small self-hosted app? |
|---|---|---|---|---|---|---|
| **LiteAPI / Nuitée Connect** ([API reference](https://docs.liteapi.travel/reference/post_hotels-rates), [FAQ](https://docs.nuitee.com/docs/faq)) | Self-serve; sandbox key at once; production key unlocked by adding a credit card | FAQ: "Core booking and management endpoints are free", some premium endpoints billed. No public price table (the old pricing URL now goes to a "contact sales / free sandbox" page). Sandbox limit 5 req/s. Third parties report a 5,000:1 look-to-book rule (*unverified*) | Yes (`POST /hotels/rates`) | Yes (`main_photo`, `thumbnail`) | Yes; search **by lat/lng + radius (m)** | **Yes: default** |
| **SerpApi Google Hotels** ([docs](https://serpapi.com/google-hotels-api), [pricing](https://serpapi.com/pricing)) | Self-serve, instant key | 250 searches/mo free; $25/mo for 1,000; $75/mo for 5,000. Cached and failed searches don't count | Yes (`rate_per_night`, `total_rate`) | Yes | Yes (in results; query is text) | **Yes: fallback** |
| OpenStreetMap / Overpass | None | Free (public instance: be gentle; or self-host) | No | No | Yes | Yes, as the no-key fallback |
| Amadeus Self-Service ([PhocusWire](https://www.phocuswire.com/amadeus-shut-down-self-service-apis-portal-developers)) | **Closed**: self-service keys disabled around 17 Jul 2026; Enterprise only, by request | n/a | (was yes) | (was no) | Yes | No (kept in the admin console for Enterprise keys only) |
| Hotelbeds APITUDE ([portal](https://developer.hotelbeds.com/)) | Self-serve evaluation key; production needs a contract and certification | Evaluation key: 50 requests/day, test environment | Yes | Yes (content API) | Yes | Not for real prices without a distribution contract |
| Expedia Rapid ([launch requirements](https://developers.expediagroup.com/rapid/setup/launch-requirements/lodging-launch-reqs)) | Partner application ("become a partner"), launch requirements and review | Commission model; no public free tier | Yes | Yes | Yes | No (business partnership) |
| Booking.com Demand API ([prerequisites](https://developers.booking.com/demand/docs/getting-started/prerequisites)) | Managed Affiliate Partner contract; key issued through an account manager | n/a | Yes | Yes | Yes | No (contract) |
| RateHawk / ETG ([docs](https://docs.emergingtravel.com/docs/integration-requirements/)) | B2B agreement, then sandbox, then certification. Sandbox "for new partners starting Q4 2025" | Net rates; no public free tier | Yes | Yes | Yes (geo search) | No (travel-business contract) |
| Duffel Stays ([guide](https://duffel.com/docs/guides/getting-started-with-stays)) | Self-serve test token; live access after account verification (and possibly an access request, *unverified*) | Per-booking fees | Yes | Yes | Yes | Maybe later; test mode doesn't give real prices |
| Makcorps | Self-serve | About 30 free calls, then about $350/mo for 10k (*sources disagree*) | Yes (booking-site price comparison) | Partial | Partial | Free tier too small |
| Xotelo ([site](https://xotelo.com)) | None | Advertised as free; limits and terms not stated | Yes (needs a TripAdvisor hotel key per hotel) | Some | Some | Unofficial; not used |
| Travelpayouts / Hotellook ([FAQ](https://support.travelpayouts.com/hc/en-us/articles/29534131568530-FAQ-on-the-closure-of-Hotellook)) | n/a | **Shut down 20 Oct 2025** (the API returns errors) | n/a | n/a | n/a | No |

### Mainland China (the owner's trip)

- **Google Hotels (SerpApi)** lists mainland-China hotels with prices from the booking sites that sell them. *Not
  verified city by city.* Watch out: Google's coordinates in mainland China may be in **GCJ-02**, a few hundred metres
  off the WGS84 map. Pins can look shifted; the list and prices are still right.
- **LiteAPI** China coverage: *unverified* (no public per-country numbers found). Try Admin → Server → Live prices →
  Test lookup with Shanghai or Harbin and your key.
- **OpenStreetMap** in China is sparse outside big cities.
- The Chase research files in `data/` remain the best data for the original trip. Live prices are added on top: in
  the hotel sheet, a live price for a hotel with the same name replaces the older research price.

### Terms that matter

- **LiteAPI** is built for booking. Prices are retail rates that can change until prebook, and the sandbox returns
  test prices. Production may expect some bookings relative to searches (*unverified*), so Tripboard caches answers
  for 6 h and limits lookups.
- **SerpApi** sells scraped Google results. It offers a "Legal Shield" only from the $150 plan. Google photos are
  hot-linked, not copied. Keep volume low and show where the data comes from ("Live prices · Google Hotels (SerpApi)").
- **Overpass** has a public usage policy: one request at a time, a pause between requests, identify yourself.
  Tripboard makes at most one on-demand Overpass query per area per week.
- **Nothing is ever booked.** Tripboard only reads prices and links out to booking sites (an owner rule).

## What Tripboard does

```
trip app (hotel sheet; the stop has dates + coordinates; online)
   │  GET /api/hotels/live?lat&lng&radiusKm=5&checkin&checkout&adults(per room)&currency(trip)&q(stop name)   6 s timeout
   ▼
server (admin_jobs.py, "live prices" section)
   cache hit? (hotel_live_cache, 6 h, key = provider + ~1 km area + dates + guests + currency) → answer
   else, for each provider in HOTEL_LIVE_PROVIDERS order (only those with keys):
      limits (per user 20/h → 429; whole server 200/h → skip to the fallback)
      LiteAPI POST /hotels/rates {latitude, longitude, radius, checkin, checkout, currency, occupancies:[{adults}], includeHotelData}
      SerpApi GET search.json?engine=google_hotels&q&check_in_date&check_out_date&adults&currency
      → normalize → merge into the `hotels` table → cache → answer
   no provider / no prices → OSM fallback: hotels table near the point (+ one Overpass query for the area, weekly)
   ▼
sheet: price pins + list ("Live prices · LiteAPI · updated 3 min ago"); if nothing comes back → /api/hotels?bbox (4 s),
then the bundled list / booking-site links, silently
```

- Prices are **per room** for the whole stay, in the **trip's currency**. The app shows amounts in the trip currency
  and never converts. The sheet multiplies by its room count, so the sheet and Costs agree.
- Code: `server/hotel_providers.py` (providers), the "live prices" section of `server/admin_jobs.py` (cache, limits,
  fallback, routes, scheduled refresh), `js/s/hotel.js` (`fetchLive`, `liveNote`), admin `#server` → "Live prices".
- Admin console → Server → **Live prices**: which providers are configured (read from env; keys are never shown), a test
  lookup (place + dates → hotels with prices and photos), cache stats, *Clear cache*, *Refresh prices for upcoming
  trips now*. `HOTEL_LIVE_REFRESH_HOURS=N` runs that refresh every N hours.
- Tests: `server/test_hotels_live.py` (fake LiteAPI/SerpApi/Overpass: parsing, failover, cache/TTL, limits, auth,
  refresh) and `tests/test_hotels_live.py` (Playwright: the sheet shows live prices and pins, the cache is used on
  reopen, the silent fallback, the admin card).

## Turning it on

1. LiteAPI: sign up at <https://dashboard.liteapi.travel/> and copy the sandbox key (test prices), or add a card to
   unlock the production key (real prices).
2. Optional: SerpApi at <https://serpapi.com/users/sign_up> (250 free searches a month).
3. Put the keys in the server's environment (systemd `EnvironmentFile`, Docker `--env-file`), never in the repo:
   `LITEAPI_KEY=…`, `SERPAPI_KEY=…`. Restart. Check with Admin → Server → Live prices → Test lookup.

All settings: `server/README.md` → "Live hotel prices".

## Not done / ideas

- Prices are the cheapest offer per hotel (room type, board and refund rules aren't shown).
- No currency conversion. A USD price is stored in the `hotels` table; prices in other currencies live only in the cache.
- Only SerpApi's regular `properties` are used (not ads); vacation rentals aren't requested.
- Duffel Stays or a bed bank could be added as another provider class in `hotel_providers.py`, with the same interface:
  `configured()`, `search(LiveQuery) -> [normalized hotel]`.
