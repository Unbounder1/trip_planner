"""Live hotel providers: hotel lists WITH prices for given dates, looked up on demand.

Used by admin_jobs.py (GET /api/hotels/live and the admin "Live prices" card). Python 3.9+ stdlib only.
See docs/HOTEL_DATA.md for why these providers were chosen.

A provider turns a LiveQuery (a point + radius + dates + guests + currency) into a list of normalized hotels:

    {"ext_id", "name", "lat", "lng", "stars", "rating", "reviews", "perNight", "total", "currency", "images", "url",
     "address"}

`perNight` / `total` are for ONE room (`adults` = guests in that room) for the whole stay, in `currency`: the same
model the trip app uses (price per room per night; the app multiplies by its own room count).

Providers (credentials only from the environment; a provider without them is listed as "not configured"):

    liteapi  LiteAPI / Nuitee Connect: POST {LITEAPI_URL}/hotels/rates with latitude/longitude/radius and
             includeHotelData. Env LITEAPI_KEY (sandbox or production key), LITEAPI_URL (default
             https://api.liteapi.travel/v3.0), LITEAPI_NATIONALITY (guestNationality, default US).
             A SANDBOX key (starts with "sand") returns fake prices: it is used for photos and details only
             (GET {LITEAPI_URL}/data/hotels, `hotels_in_area`), never for prices.
    xotelo   Xotelo (unofficial, free, no key): TripAdvisor's partner offers (Booking.com, Agoda, ...) per hotel.
             GET {XOTELO_URL}/list?location_key=gNNN (hotels of a TripAdvisor location) and /rates?hotel_key=...
             Env XOTELO_URL (default https://data.xotelo.com/api), XOTELO=0 turns it off.
    serpapi  SerpApi Google Hotels: GET {SERPAPI_URL}?engine=google_hotels&q=... Env SERPAPI_KEY, SERPAPI_URL
             (default https://serpapi.com/search.json), SERPAPI_GL / SERPAPI_HL (optional country / language).

Outbound requests send a User-Agent with a contact (GUIDE_CONTACT, else PUBLIC_URL) so upstreams can reach the owner.

The no-key OpenStreetMap fallback lives in admin_jobs.py (it needs the hotels table and the Overpass helpers).
"""
import json
import math
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import date

USER_AGENT = "Tripboard/1.0 (self-hosted trip planner)"


def user_agent():
    contact = (os.environ.get("GUIDE_CONTACT") or os.environ.get("PUBLIC_URL") or "").strip()
    return "Tripboard/1.0 (self-hosted group trip planner%s)" % ("; " + contact[:120] if contact else "")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class ProviderError(Exception):
    """An upstream failure worth trying the next provider for (message is safe to show an admin)."""


class LiveQuery:
    def __init__(self, lat, lng, radius_km, checkin, checkout, adults=2, currency="USD", q=None, limit=50):
        self.lat, self.lng, self.radius_km = float(lat), float(lng), float(radius_km)
        self.checkin, self.checkout = checkin, checkout
        self.adults = int(adults)
        self.currency = (currency or "USD").upper()
        self.q = (q or "").strip() or None
        self.limit = int(limit)

    @property
    def nights(self):
        return max(1, (date.fromisoformat(self.checkout) - date.fromisoformat(self.checkin)).days)

    def as_dict(self):
        return {"lat": self.lat, "lng": self.lng, "radiusKm": self.radius_km, "checkin": self.checkin, "checkout": self.checkout,
                "adults": self.adults, "currency": self.currency, "q": self.q, "limit": self.limit}


# ───────────────────────────── helpers ─────────────────────────────
def _num(v, lo=None, hi=None):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(x) or (lo is not None and x < lo) or (hi is not None and x > hi):
        return None
    return x


def _url(v):
    v = str(v).strip() if v else ""
    if v.startswith("//"):
        v = "https:" + v
    return v[:800] if re.match(r"^https?://[^\s<>\"']+$", v, re.I) else None


def _text(v, n=200):
    v = str(v).strip() if v is not None else ""
    return v[:n] or None


def _dist_km(lat1, lng1, lat2, lng2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371.0088 * math.asin(min(1.0, math.sqrt(a)))


def _money(x):
    return None if x is None else round(x, 2)


def http_json(url, body=None, headers=None, timeout=15, method=None):
    """GET (body None) or POST JSON; returns the decoded JSON. Raises ProviderError with a short reason."""
    h = {"User-Agent": user_agent(), "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            d = json.loads(e.read().decode("utf-8", "replace"))
            err = d.get("error") if isinstance(d, dict) else None
            detail = (err.get("message") or err.get("description")) if isinstance(err, dict) else (err or "")
        except Exception:
            pass
        if e.code in (401, 403):
            raise ProviderError("the API key was rejected (HTTP %d)%s" % (e.code, ": " + str(detail)[:120] if detail else ""))
        if e.code == 429:
            raise ProviderError("rate limited by the provider (HTTP 429)")
        raise ProviderError("HTTP %d%s" % (e.code, ": " + str(detail)[:120] if detail else ""))
    except (urllib.error.URLError, OSError) as e:
        raise ProviderError("can't reach it (%s)" % (getattr(e, "reason", None) or e))
    try:
        return json.loads(raw.decode("utf-8"))
    except ValueError:
        raise ProviderError("returned something that isn't JSON")


# ───────────────────────────── LiteAPI ─────────────────────────────
class LiteApiProvider:
    id = "liteapi"
    name = "LiteAPI"
    env = ("LITEAPI_KEY",)
    signup = "https://dashboard.liteapi.travel/"
    priced = True

    @staticmethod
    def configured():
        return bool((os.environ.get("LITEAPI_KEY") or "").strip())

    @staticmethod
    def sandbox():
        """Sandbox keys ("sand_...") return fake prices; their hotel content (photos, stars, rating) is real."""
        return (os.environ.get("LITEAPI_KEY") or "").strip().lower().startswith("sand")

    def live_ok(self):
        return self.configured() and not self.sandbox()

    @staticmethod
    def base():
        return (os.environ.get("LITEAPI_URL") or "https://api.liteapi.travel/v3.0").rstrip("/")

    def detail(self):
        if not self.configured():
            return "Set LITEAPI_KEY (free sandbox key from the LiteAPI dashboard) and restart the server."
        if self.sandbox():
            return "%s (sandbox key: used for hotel photos & details only, its prices are fake; a production key adds real prices)." % self.base()
        return "%s (production key: prices, photos & details)." % self.base()

    def request_body(self, q):
        return {
            "latitude": round(q.lat, 6), "longitude": round(q.lng, 6), "radius": int(max(1000, round(q.radius_km * 1000))),
            "checkin": q.checkin, "checkout": q.checkout, "currency": q.currency,
            "guestNationality": (os.environ.get("LITEAPI_NATIONALITY") or "US").strip().upper()[:2],
            "occupancies": [{"adults": q.adults}],      # one room; the app multiplies by its room count
            "limit": q.limit, "maxRatesPerHotel": 1, "includeHotelData": True, "timeout": 8,
        }

    def search(self, q, timeout=15):
        if not self.configured():
            raise ProviderError("not configured")
        d = http_json(self.base() + "/hotels/rates", self.request_body(q),
                      {"X-API-Key": os.environ["LITEAPI_KEY"].strip()}, timeout=timeout)
        return self.parse(d, q)

    @staticmethod
    def parse(d, q):
        if not isinstance(d, dict):
            raise ProviderError("unexpected response")
        err = d.get("error")
        if err and not d.get("data"):
            code = str((err or {}).get("code") if isinstance(err, dict) else "")
            if code == "2001":  # no availability
                return []
            raise ProviderError("error %s: %s" % (code or "?", _text((err or {}).get("message") if isinstance(err, dict) else err, 120)))
        info = {}
        for h in d.get("hotels") or []:
            if isinstance(h, dict) and h.get("id"):
                info[str(h["id"])] = h
        nights = q.nights
        out = []
        for item in d.get("data") or []:
            if not isinstance(item, dict):
                continue
            hid = str(item.get("hotelId") or "")
            h = info.get(hid) or {}
            lat, lng = _num(h.get("latitude"), -90, 90), _num(h.get("longitude"), -180, 180)
            name = _text(h.get("name"))
            if not hid or not name or lat is None or lng is None:
                continue
            best, cur = None, q.currency
            for rt in item.get("roomTypes") or []:
                orr = (rt or {}).get("offerRetailRate") or {}
                amt = _num(orr.get("amount"), 0, 1e8)
                if amt is None:
                    for rate in (rt or {}).get("rates") or []:
                        tot = ((rate or {}).get("retailRate") or {}).get("total") or []
                        if tot:
                            amt = _num(tot[0].get("amount"), 0, 1e8)
                            orr = tot[0]
                            break
                if amt is not None and (best is None or amt < best):
                    best, cur = amt, (orr.get("currency") or q.currency)
            images = [u for u in (_url(h.get("main_photo")), _url(h.get("thumbnail"))) if u]
            out.append({
                "ext_id": hid, "name": name, "lat": lat, "lng": lng, "stars": _num(h.get("stars"), 0, 7),
                "rating": _num(h.get("rating"), 0, 10), "reviews": int(_num(h.get("review_count"), 0) or 0) or None,
                "perNight": _money(best / nights) if best is not None else None, "total": _money(best),
                "currency": str(cur or q.currency).upper()[:3], "images": images[:1] or images, "url": None,
                "address": _text(h.get("address"), 300),
            })
        return out


def _lite_content(h):
    """One hotel from GET /data/hotels -> normalized content (no prices)."""
    if not isinstance(h, dict) or h.get("deletedAt"):
        return None
    hid, name = str(h.get("id") or ""), _text(h.get("name"))
    lat, lng = _num(h.get("latitude"), -90, 90), _num(h.get("longitude"), -180, 180)
    if not hid or not name or lat is None or lng is None or (lat == 0 and lng == 0):
        return None
    img = _url(h.get("main_photo")) or _url(h.get("thumbnail"))
    return {"ext_id": hid[:100], "name": name, "lat": lat, "lng": lng, "stars": _num(h.get("stars"), 0.5, 7),
            "rating": _num(h.get("rating"), 0.1, 10), "reviews": int(_num(h.get("reviewCount") or h.get("review_count"), 0) or 0) or None,
            "images": [img] if img else [], "url": None, "address": _text(h.get("address"), 300), "brand": _text(h.get("chain"), 100)}


def hotels_in_area(lat, lng, radius_m, limit=1000, timeout=20):
    """LiteAPI hotel CONTENT (real with a sandbox key too) around a point: [normalized hotel], total upstream count.
    GET {LITEAPI_URL}/data/hotels?latitude&longitude&radius(m)&limit&offset, paged by 1000. Raises ProviderError."""
    if not LiteApiProvider.configured():
        raise ProviderError("not configured")
    out, offset, total, limit = [], 0, None, max(1, int(limit))
    while len(out) < limit:
        page = min(1000, limit - len(out))
        qs = urllib.parse.urlencode({"latitude": round(lat, 6), "longitude": round(lng, 6), "radius": int(max(100, radius_m)),
                                     "limit": page, "offset": offset})
        d = http_json(LiteApiProvider.base() + "/data/hotels?" + qs, headers={"X-API-Key": os.environ["LITEAPI_KEY"].strip()}, timeout=timeout)
        if not isinstance(d, dict):
            raise ProviderError("unexpected response")
        if d.get("error") and not d.get("data"):
            err = d["error"]
            raise ProviderError("error: %s" % _text(err.get("message") if isinstance(err, dict) else err, 120))
        rows = d.get("data") or []
        total = int(_num(d.get("total"), 0) or 0) or None
        for h in rows:
            n = _lite_content(h)
            if n:
                out.append(n)
        offset += len(rows)
        if len(rows) < page or (total is not None and offset >= total):
            break
    return out[:limit], (total if total is not None else len(out))


# ───────────────────────────── Xotelo (unofficial, free) ─────────────────────────────
XOTELO_CURRENCIES = {"USD", "GBP", "EUR", "CAD", "CHF", "AUD", "JPY", "CNY", "INR", "THB", "BRL", "HKD", "RUB", "BZD"}
LOCATION_RE = re.compile(r"(?:^|[^A-Za-z0-9])g(\d{2,10})(?=$|[^0-9])")


def parse_location_key(text):
    """'g294217', '294217' or a pasted TripAdvisor URL (...-g294217-...) -> 'g294217' (or None)."""
    t = str(text or "").strip()
    if re.match(r"^\d{2,10}$", t):
        return "g" + t
    m = LOCATION_RE.search(t)
    return ("g" + m.group(1)) if m else None


def location_name_from_url(text):
    """'https://www.tripadvisor.com/Tourism-g294217-Hong_Kong-Vacations.html' -> 'Hong Kong' (best effort)."""
    m = re.search(r"-g\d+-([^/?#]+)", str(text or ""))
    if not m:
        return None
    for seg in m.group(1).replace(".html", "").split("-"):
        if seg and not re.match(r"^(d\d+|Reviews|Vacations|Hotels|Activities|oa\d+)$", seg):
            return seg.replace("_", " ").strip()[:80] or None
    return None


class XoteloProvider:
    id = "xotelo"
    name = "Xotelo (TripAdvisor partners)"
    env = ()
    signup = None
    priced = True

    @staticmethod
    def configured():
        return (os.environ.get("XOTELO") or "1").strip().lower() not in ("0", "false", "no", "off")

    def live_ok(self):
        return self.configured()

    @staticmethod
    def base():
        return (os.environ.get("XOTELO_URL") or "https://data.xotelo.com/api").rstrip("/")

    def detail(self):
        if not self.configured():
            return "Off (XOTELO=0)."
        return ("%s: free, no key, unofficial (no published limits or terms; may change). Prices from TripAdvisor's partners "
                "(Booking.com, Agoda, ...) for hotels of a TripAdvisor location; cached and rate limited." % self.base())

    @staticmethod
    def _get(path, params, timeout):
        d = http_json(XoteloProvider.base() + path + "?" + urllib.parse.urlencode(params), timeout=timeout)
        if not isinstance(d, dict):
            raise ProviderError("unexpected response")
        if d.get("error"):
            err = d["error"]
            raise ProviderError(_text(err.get("message") if isinstance(err, dict) else err, 160) or "error")
        return d.get("result") or {}

    @staticmethod
    def parse_list_item(h):
        if not isinstance(h, dict):
            return None
        key, name = _text(h.get("key"), 60), _text(h.get("name"))
        g = h.get("geo") or {}
        lat, lng = _num(g.get("latitude"), -90, 90), _num(g.get("longitude"), -180, 180)
        if not key or not name or lat is None or lng is None or not re.match(r"^g\d+-d\d+$", key):
            return None
        rs = h.get("review_summary") or {}
        r5 = _num(rs.get("rating"), 0.1, 5)
        img = _url(h.get("image"))
        pr = h.get("price_ranges") or {}
        return {"ext_id": key, "name": name, "lat": lat, "lng": lng, "stars": None,
                "rating": round(r5 * 2, 1) if r5 is not None else None,  # TripAdvisor 0-5 -> the app's 0-10 scale
                "reviews": int(_num(rs.get("count"), 0) or 0) or None, "images": [img] if img else [], "url": _url(h.get("url")),
                "address": None, "kind": (_text(h.get("accommodation_type"), 30) or "hotel").lower().replace(" ", "_"),
                "priceMin": _num(pr.get("minimum"), 0, 1e7), "priceMax": _num(pr.get("maximum"), 0, 1e7)}

    def list(self, location_key, limit=100, offset=0, timeout=8):
        """One page of a location's hotels: ([normalized], total_count)."""
        r = self._get("/list", {"location_key": location_key, "limit": int(limit), "offset": int(offset), "sort": "best_value"}, timeout)
        items = [x for x in (self.parse_list_item(h) for h in (r.get("list") or [])) if x]
        return items, int(_num(r.get("total_count"), 0) or 0)

    def rates(self, hotel_key, checkin, checkout, adults=2, currency="USD", timeout=6):
        """Offers for ONE room per night: [{"name", "code", "rate"}] cheapest first (empty = no availability)."""
        r = self._get("/rates", {"hotel_key": hotel_key, "chk_in": checkin, "chk_out": checkout, "adults": int(adults), "rooms": 1,
                                 "currency": currency}, timeout)
        out = []
        for x in r.get("rates") or []:
            rate = _num((x or {}).get("rate"), 0.01, 1e7)
            if rate is not None:
                out.append({"name": _text(x.get("name"), 60) or _text(x.get("code"), 60) or "?", "code": _text(x.get("code"), 40), "rate": rate})
        out.sort(key=lambda o: o["rate"])
        return out


# ───────────────────────────── Wikidata: a city's TripAdvisor location id (P3134) ─────────────────────────────
def wikidata_base():
    return os.environ.get("WIKIDATA_API_URL") or "https://www.wikidata.org/w/api.php"


def wikidata_location_key(name, lat, lng, max_km=50.0, timeout=6):
    """Search Wikidata for `name`, keep items with coordinates (P625) within max_km of (lat, lng) and a TripAdvisor ID
    (P3134); return ('gNNN', qid, label) for the nearest, or None. Raises ProviderError when Wikidata can't be reached."""
    name = re.sub(r"\s+", " ", str(name or "")).strip()[:80]
    if not name:
        return None
    d = http_json(wikidata_base() + "?" + urllib.parse.urlencode({"action": "wbsearchentities", "search": name, "language": "en",
                                                                  "type": "item", "limit": 8, "format": "json"}), timeout=timeout)
    ids = [x.get("id") for x in (d.get("search") or []) if isinstance(x, dict) and re.match(r"^Q\d+$", str(x.get("id") or ""))]
    if not ids:
        return None
    d = http_json(wikidata_base() + "?" + urllib.parse.urlencode({"action": "wbgetentities", "ids": "|".join(ids), "props": "claims|labels",
                                                                  "languages": "en", "format": "json"}), timeout=timeout)
    best = None
    for qid, ent in ((d or {}).get("entities") or {}).items():
        claims = (ent or {}).get("claims") or {}
        ta, coord = None, None
        for c in claims.get("P3134") or []:
            v = (((c or {}).get("mainsnak") or {}).get("datavalue") or {}).get("value")
            k = parse_location_key(v) if isinstance(v, str) and not re.match(r"^d\d+$", v) else None
            if k:
                ta = k
                break
        for c in claims.get("P625") or []:
            v = (((c or {}).get("mainsnak") or {}).get("datavalue") or {}).get("value") or {}
            if isinstance(v, dict) and _num(v.get("latitude")) is not None and _num(v.get("longitude")) is not None:
                coord = (float(v["latitude"]), float(v["longitude"]))
                break
        if not ta or not coord:
            continue
        km = _dist_km(lat, lng, coord[0], coord[1])
        if km <= max_km and (best is None or km < best[0]):
            label = (((ent.get("labels") or {}).get("en") or {}).get("value")) or name
            best = (km, ta, qid, label)
    return (best[1], best[2], best[3]) if best else None


# ───────────────────────────── SerpApi (Google Hotels) ─────────────────────────────
class SerpApiProvider:
    id = "serpapi"
    name = "Google Hotels (SerpApi)"
    env = ("SERPAPI_KEY",)
    signup = "https://serpapi.com/users/sign_up"
    priced = True

    @staticmethod
    def configured():
        return bool((os.environ.get("SERPAPI_KEY") or "").strip())

    def live_ok(self):
        return self.configured()

    @staticmethod
    def base():
        return os.environ.get("SERPAPI_URL") or "https://serpapi.com/search.json"

    def detail(self):
        if not self.configured():
            return "Set SERPAPI_KEY (free plan: 250 searches a month) and restart the server."
        return "%s (key set; each uncached lookup uses 1 search)." % self.base()

    def params(self, q):
        p = {"engine": "google_hotels", "q": q.q or ("hotels near %.4f,%.4f" % (q.lat, q.lng)),
             "check_in_date": q.checkin, "check_out_date": q.checkout, "adults": q.adults, "currency": q.currency,
             "hl": (os.environ.get("SERPAPI_HL") or "en").strip()}
        if os.environ.get("SERPAPI_GL"):
            p["gl"] = os.environ["SERPAPI_GL"].strip()
        return p

    def search(self, q, timeout=20):
        if not self.configured():
            raise ProviderError("not configured")
        p = self.params(q)
        p["api_key"] = os.environ["SERPAPI_KEY"].strip()
        d = http_json(self.base() + "?" + urllib.parse.urlencode(p), timeout=timeout)
        return self.parse(d, q)

    @staticmethod
    def parse(d, q):
        if not isinstance(d, dict):
            raise ProviderError("unexpected response")
        if d.get("error") and not d.get("properties"):
            msg = str(d["error"])
            if "hasn't returned any results" in msg or "no results" in msg.lower():
                return []
            raise ProviderError(_text(msg, 160))
        nights, out = q.nights, []
        # Text search can drift (a "Paris" query may find Paris, Texas): keep what is near the stop.
        max_km = max(3.0, q.radius_km * 2)
        for p in d.get("properties") or []:
            if not isinstance(p, dict):
                continue
            g = p.get("gps_coordinates") or {}
            lat, lng = _num(g.get("latitude"), -90, 90), _num(g.get("longitude"), -180, 180)
            name = _text(p.get("name"))
            if not name or lat is None or lng is None or _dist_km(q.lat, q.lng, lat, lng) > max_km:
                continue
            pn = _num((p.get("rate_per_night") or {}).get("extracted_lowest"), 0, 1e7)
            total = _num((p.get("total_rate") or {}).get("extracted_lowest"), 0, 1e8)
            if pn is None and total is not None:
                pn = total / nights
            if total is None and pn is not None:
                total = pn * nights
            stars = _num(p.get("extracted_hotel_class"), 0, 7)
            if stars is None:
                m = re.match(r"^\s*(\d)", str(p.get("hotel_class") or ""))
                stars = _num(m.group(1), 0, 7) if m else None
            images = []
            for im in p.get("images") or []:
                u = _url((im or {}).get("original_image") or (im or {}).get("thumbnail"))
                if u:
                    images.append(u)
                if len(images) >= 3:
                    break
            out.append({
                "ext_id": str(p.get("property_token") or "%s@%.5f,%.5f" % (name, lat, lng))[:200], "name": name, "lat": lat, "lng": lng,
                "stars": stars, "rating": _num(p.get("overall_rating"), 0, 10), "reviews": int(_num(p.get("reviews"), 0) or 0) or None,
                "perNight": _money(pn), "total": _money(total), "currency": q.currency, "images": images,
                "url": _url(p.get("link")), "address": None,
            })
        return out[:q.limit]


PROVIDERS = {p.id: p for p in (LiteApiProvider(), XoteloProvider(), SerpApiProvider())}
DEFAULT_ORDER = ("liteapi", "xotelo", "serpapi")


def order():
    """Priced providers to try, in order: HOTEL_LIVE_PROVIDERS (comma list) or the default order (liteapi, xotelo, serpapi)."""
    raw = os.environ.get("HOTEL_LIVE_PROVIDERS")
    ids = [x.strip().lower() for x in raw.split(",")] if raw else list(DEFAULT_ORDER)
    return [i for i in ids if i in PROVIDERS]


def configured():
    """Providers the live price lookup uses, in order (a LiteAPI sandbox key is left out: its prices are fake)."""
    return [PROVIDERS[i] for i in order() if PROVIDERS[i].live_ok()]
