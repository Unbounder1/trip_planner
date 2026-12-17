# Live city guides and photos

Until now, recommendations (things to do, food, tips) and photos were researched by hand into `data/guides/*.json` and
`data/place-images.json`, so only the sample China trip had real guides. Any other city got one Wikipedia paragraph.
This doc compares the data sources we could use (status checked Dec 2026), recommends a setup, and describes what is
built: `server/guide_providers.py`, wired into `server/tripboard_server.py` at `/api/guide` and `/api/photos`.

## Recommendation

**Default, no keys:** Wikivoyage for what to see/do/eat and practical tips, Wikipedia + Wikidata + Wikimedia Commons
for summaries, coordinates and photos with proper credits, and OpenStreetMap (Overpass) for restaurants with a cuisine.
It works out of the box in any city with a Wikivoyage/Wikipedia article. The licences allow caching and reuse with
attribution, and images may be hotlinked from `upload.wikimedia.org`.

**Best optional upgrade: Google Places API (New)** (`GOOGLE_PLACES_KEY`). It has the best ratings, photos and coverage
outside China, but it is pay-per-use and its terms forbid caching anything except place IDs. Tripboard therefore keeps
Google results in memory for one hour and never writes them to disk. If you'd rather not have a billing account,
**Foursquare** (`FOURSQUARE_KEY`, 10k free Pro calls/month) is the cheap upgrade for food. **OpenTripMap** (free key,
non-commercial) adds extra sights. **Unsplash** (`UNSPLASH_KEY`) only fills in a city photo when Wikimedia has none.

## Comparison

| Source | Key / cost | What it gives | Terms that matter | China coverage |
|---|---|---|---|---|
| **Wikivoyage** (MediaWiki API `action=parse`) | none | See/Do/Eat/Drink listings (name, coords, hours, price, url, Wikidata id), Get around, Stay safe, Climate | CC BY-SA 4.0 text: attribute + link, share-alike. Send a descriptive User-Agent; unauthenticated rate limits have been enforced since spring 2026 (expect HTTP 429 when bursting) | Good for big cities (Harbin, Shanghai, Zhangjiajie have articles); listing coords are WGS84 |
| **Wikipedia** (Action API: extracts, pageimages, geosearch, search) | none | City summary, short description, lead photo, notable landmarks near a point | CC BY-SA text; page images are free-licence Commons files (`pilicense=free` by default) | Good for landmarks |
| **Wikidata** (`wbgetentities`) | none | Coordinates (P625), image (P18), Wikipedia sitelink | CC0, no attribution needed | Good |
| **Wikimedia Commons** (`imageinfo` + `extmetadata`) | none | Thumbnails at any width, author + licence for the credit line | Each file has its own licence (mostly CC BY/BY-SA): show author + licence + link. Hotlinking is allowed | Good |
| **OpenStreetMap Overpass** (overpass-api.de) | none | Restaurants/cafés with `cuisine`, hours, website | ODbL: "© OpenStreetMap contributors". Public instance: about 10k queries/day and 1 GB/day, no parallel bulk queries; self-host or use a paid instance for heavy use | Patchy in mainland China (sparse tags, few English names) |
| OpenTripMap | free key | Sights with a popularity rate, Wikidata ids | Free plan: **non-commercial**, 5,000 req/day, 10 req/s (dev.opentripmap.org/price). Data is mostly OSM + Wikidata (ODbL/CC BY-SA) | Medium |
| Foursquare Places (new `places-api.foursquare.com`) | key; 10k free Pro calls/month, then pay as you go | Restaurants/cafés by popularity, categories | Show "Powered by Foursquare". Ratings, photos and tips are paid "Premium" fields | Weak |
| Geoapify Places | key; 3,000 credits/day free | OSM POIs by category (repackaged) | Free plan allowed in production with Geoapify + OSM attribution | Same as OSM |
| Unsplash | key; demo 50 req/h, production 5,000 req/h after approval | High-quality city photos | Must hotlink the returned URLs, credit photographer + Unsplash with links, trigger the download endpoint on "download-like" actions | Some |
| Pexels | key; free | Stock city photos | Credit Pexels + photographer | Some |
| **Google Places API (New)** | key + billing; pay per call (Photos is an Enterprise-tier SKU) | Best ratings, reviews, editorial summaries, photos | **No caching** of content except place IDs; show Google attributions and photo authors | Weak in mainland China |
| Tripadvisor Content API | key + card; first 5,000 calls/month free | Ratings, up to 5 reviews and 5 photos per location | Display rules (logo, link back); limited caching | Medium |
| Yelp Fusion / Places API | paid after a 30-day trial (2024 change) | Restaurant ratings and reviews | Strict display + no caching beyond 24 h | None in mainland China |

Sources: Wikimedia API access policy and User-Agent policy (mediawiki.org, meta.wikimedia.org/wiki/User-Agent_policy),
Wikimedia APIs changelog (2026 rate limits), OSM wiki *Overpass API* (usage limits), dev.opentripmap.org/price,
foursquare.com/pricing, geoapify.com/pricing, Unsplash API guidelines (help.unsplash.com), Google *Policies and
attributions for Places API* and Places (New) SKU pages, Tripadvisor Content API FAQ, Yelp developer pricing coverage
(TechCrunch Aug 2024). Prices change, so check each page before relying on a number.

## What's built

### Server: `server/guide_providers.py`

| Route | Who | Returns |
|---|---|---|
| `GET /api/guide?name=Lisbon&lat=38.72&lng=-9.14&lang=en` | signed-in users | a guide in the `data/guides/SCHEMA.md` shape: `tagline`, `summary`, `image` + `imageCredit`, `weather.summary`, `gettingAround`, `mustKnow[]`, `places[]` (name, category, summary, ticket, hours, lat/lng, image, imageCredit, url, source, rating), `food[]` (name, localName, cuisine, price `$`–`$$$`, hours, lat/lng, url, source), `sources[]` ({name, url, license}), plus `live: true`, `found`, `partial`, `providers` (per-provider `ok`/`error`/`pending`) |
| `GET /api/photos?q=Belém Tower&lat=..&lng=..` | signed-in users | `{photos: [{url, thumb, title, page, credit: {author, license, source, url}}]}`. Uses Wikipedia search, accepted only within 30 km of the coordinates and when the title shares a word with the query, so no random photos. Falls back to Unsplash (if keyed) when there are no coordinates |
| `GET /api/guide/status` (`?clear=1` empties the cache) | admins (`ADMIN_EMAILS`) | configured providers (never key values), cache stats per provider, request count, recent upstream errors. Ready for the admin UI to show |

How a guide is assembled:
1. In parallel: the Wikipedia city page, the Wikivoyage article (plus up to 2 district articles such as `Lisbon/Alfama`
   when the city page only links to districts), Wikipedia geosearch (landmarks within 10 km, filtered to sights,
   ranked by article length), Overpass restaurants within 2.5 km, and any keyed providers.
2. Wikidata + Commons resolve the Wikivoyage entries' coordinates, photos and photo credits in one batched call each,
   plus 2-sentence Wikipedia intros for them.
3. The results are merged and deduped (by name, Wikidata id and Wikipedia title). Anything more than 60 km from the stop
   is dropped. Places with photos come first (up to 18 places and 12 food spots).

Caching and politeness: every provider result is its own row in `DATA_DIR/guides.sqlite3` (TTL `GUIDE_CACHE_DAYS`,
default 14). Google results are kept in memory only (1 h). A failed provider is not cached and is retried on the next
request. A slow one doesn't hold the response (`GUIDE_BUDGET`, default 12 s): it keeps running and caches its result
for next time. Requests carry `User-Agent: Tripboard/1 (self-hosted group trip planner; <PUBLIC_URL or GUIDE_CONTACT>)`.
They are spaced per API (`GUIDE_MIN_INTERVAL` 0.2 s, at least 1 s for Overpass) and time out after `GUIDE_TIMEOUT`
(10 s). An HTTP 429/503 puts that API on cooldown for its `Retry-After`. Building new guides is limited per user to 60
per 10 min (`GUIDE_USER_LIMIT`); cached guides are never limited. `GUIDES=0` turns the feature off.

Set `GUIDE_CONTACT` (a URL or email address) so Wikimedia can reach you; their policy asks for contact info in the
User-Agent.

### Client

- `js/core.js` adds `App.geo.live()` (signed in to a server, online) and `App.geo.guide(stay)` (6 s timeout, kept in
  memory). It also adds `App.geo.photo(q, {lat, lng})`, which uses `/api/photos` when live and Wikipedia otherwise, and
  is cached in memory + `localStorage` `tb.photos.v1` for 7 days. `App.geo.photoCached` and `App.geo.guideCached` read
  those caches synchronously.
- `js/s/guide.js`: a stop without a bundled guide shows a skeleton, then the live guide in the same layout: hero photo
  with its credit, summary, Places and Food photo cards with "＋ Add", and "Good to know" (getting around + stay safe).
  The sheet also says where the data came from and lists the sources with licences. Hover a card photo to see its
  credit. If the request takes longer than 6 s, the Wikipedia fallback shows and the sheet retries once 8 s later (the
  server finishes and caches the guide in the meantime). Local/offline mode is unchanged. Bundled guides are untouched.
- `js/s/plan.js`: stop photos for stops without bundled images use `App.geo.photo` (server when live, else
  Wikipedia). Activity thumbnails come from the live guide's photo when the names match; otherwise, when live, they use
  `/api/photos` for items that have coordinates. At most 3 lookups run at once, the plan is repainted once per burst,
  and rendering never waits.

## Enabling optional providers

Put keys in the server's environment (systemd `Environment=`, Docker `-e`, or an env file outside the repo), never in
the repository. Restart the server. Check `GET /api/guide/status` as an admin.

| Env var | Sign up | Notes |
|---|---|---|
| `GOOGLE_PLACES_KEY` | https://console.cloud.google.com/ → enable "Places API (New)" → API key (restrict it to that API and your server IP) | Billing account required. Each guide uses 1 Text Search + up to 8 photo calls, cached in memory for 1 h |
| `FOURSQUARE_KEY` | https://foursquare.com/developers/ → create a project → Service API key | Sent as `Authorization: Bearer` |
| `OPENTRIPMAP_KEY` | https://dev.opentripmap.org/register | Free plan is non-commercial only |
| `UNSPLASH_KEY` | https://unsplash.com/developers → New application → Access Key | Starts at 50 req/h (demo); apply for production |

Tests and mirrors can point the providers at other URLs: `GUIDE_WIKIPEDIA_API`, `GUIDE_WIKIVOYAGE_API` (may contain
`{lang}`), `GUIDE_WIKIDATA_API`, `GUIDE_COMMONS_API`, `GUIDE_OVERPASS_URL` (e.g. a self-hosted Overpass),
`OPENTRIPMAP_API`, `FOURSQUARE_API`, `GOOGLE_PLACES_API`, `UNSPLASH_API`.

## Tests

- `python3 -m unittest server/test_guides_live.py`: fake local servers stand in for every upstream. Covers the guide
  shape, auth, caching and TTL, partial results, a slow provider, 429 back-off, the per-user limit, photos, admin
  status, keyed providers (Google never on disk, keys never leaked), and wikitext parsing.
- `tests/test_guides_live.py` (Playwright, server mode with the fake upstreams): Lisbon gets a live guide with places,
  food, photos, credits and sources. "＋ Add" adds Belém Tower to a day with its coordinates. The stop photo comes from
  `/api/photos`, and the item thumbnail comes from the live guide.

## Limitations

- The quality depends on Wikivoyage. Small towns may have only a few listings, and then the guide leans on Wikipedia
  landmarks. Wikivoyage listings have no cuisine field, so food cuisine comes from OSM (or Foursquare). There are no
  ratings without a paid key.
- Only English Wikivoyage listing templates (`{{see}}`, `{{do}}`, `{{eat}}`, `{{listing}}`) are parsed. Other
  languages' Wikivoyage use different templates (e.g. de `{{vCard}}`).
- There's no live temperature data; the weather line is the Wikivoyage "Climate" paragraph.
- The first build of a big city takes about 5–15 s (several upstream calls, Overpass can be slow). The client shows
  the fallback after 6 s and retries once.
- In mainland China, OSM restaurant data is sparse and Google/Yelp don't work. Wikivoyage + Wikipedia still give
  sights, and bundled guides remain the best there.
- Anonymous view-only links don't get live guides (the routes need a signed-in user); they keep the Wikipedia fallback.
- Photo credits: the hero shows author/licence/source with a link. Card photos show the credit on hover, and the
  sources list points to Commons. A future step could show per-card credits on touch devices.
