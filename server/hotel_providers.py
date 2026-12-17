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
    serpapi  SerpApi Google Hotels: GET {SERPAPI_URL}?engine=google_hotels&q=... Env SERPAPI_KEY, SERPAPI_URL
             (default https://serpapi.com/search.json), SERPAPI_GL / SERPAPI_HL (optional country / language).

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
    h = {"User-Agent": USER_AGENT, "Accept": "application/json"}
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
    def base():
        return (os.environ.get("LITEAPI_URL") or "https://api.liteapi.travel/v3.0").rstrip("/")

    def detail(self):
        if not self.configured():
            return "Set LITEAPI_KEY (free sandbox key from the LiteAPI dashboard) and restart the server."
        key = os.environ["LITEAPI_KEY"].strip()
        kind = "sandbox key: test prices" if key.lower().startswith("sand") else "key set"
        return "%s (%s)." % (self.base(), kind)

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


PROVIDERS = {p.id: p for p in (LiteApiProvider(), SerpApiProvider())}
DEFAULT_ORDER = ("liteapi", "serpapi")


def order():
    """Priced providers to try, in order: HOTEL_LIVE_PROVIDERS (comma list) or the default order."""
    raw = os.environ.get("HOTEL_LIVE_PROVIDERS")
    ids = [x.strip().lower() for x in raw.split(",")] if raw else list(DEFAULT_ORDER)
    return [i for i in ids if i in PROVIDERS]


def configured():
    return [PROVIDERS[i] for i in order() if PROVIDERS[i].configured()]
