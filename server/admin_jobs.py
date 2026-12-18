"""Tripboard admin extension: hotel-data jobs, scripts, backups, users and server stats.

Loaded by tripboard_server.py (see its "Extension hook" docstring): the server calls `init(ext)` at startup,
`handle(handler, method, path, query, body, user)` for every /api/admin* and /api/hotels request (already
authenticated, admin-checked and CSRF-checked), and `shutdown()` on graceful shutdown.

Python 3.9+ standard library only. Outbound HTTP uses urllib.

Hotel jobs
    An area (circle around a point, rectangle, country bounding box, or the whole world) is split into grid tiles
    (default 0.5 degrees, aligned to a global grid). One background worker thread processes one job at a time,
    one tile at a time, with a pause between requests. Tiles that time out or return too much are split into 4.
    Job and tile state live in SQLite, so jobs survive restarts (unfinished jobs resume automatically).

Providers
    osm      OpenStreetMap via the Overpass API (OVERPASS_URL, default overpass-api.de). Free, worldwide, no prices.
    amadeus  Amadeus Self-Service Hotel List + Hotel Search (AMADEUS_KEY, AMADEUS_SECRET, AMADEUS_ENV=test|production).
    import   Upload a JSON file shaped like data/hotels-*.json.
    liteapi  "Add photos & details (LiteAPI)": LiteAPI hotel content for the area (LITEAPI_KEY, a sandbox key is fine),
             merged into the existing rows by name + distance (hotel_content.py); unmatched hotels are added.

Photos & details on read (hotel_content.py)
    GET /api/hotels?bbox= for an area up to ~60 km across first makes sure that area's LiteAPI content (0.25° cells,
    30 days) and Xotelo list (per TripAdvisor location, 7 days) are in the database: missing parts are fetched in a
    background thread; the request waits at most ~2.5 s and the next request gets the rest.

Environment (all optional)
    OVERPASS_URL      Overpass interpreter URL. Set it to a self-hosted instance for country/world-scale runs.
    OVERPASS_DELAY    Seconds between Overpass requests (default 2; never below 2 for the public instance).
    OVERPASS_TIMEOUT  Overpass [timeout:] per tile query in seconds (default 90).
    OVERPASS_BACKOFF  Base backoff in seconds after 429/5xx (default 15).
    AMADEUS_KEY / AMADEUS_SECRET / AMADEUS_ENV / AMADEUS_URL (override the API base, e.g. for tests).

Live prices (GET /api/hotels/live, any signed-in user; providers in hotel_providers.py; see docs/HOTEL_DATA.md)
    A point + radius + dates -> hotels with prices from the first configured priced provider (LiteAPI, then SerpApi
    Google Hotels), else the no-key fallback: hotels already in the database near the point, topped up with one
    on-demand Overpass query (OpenStreetMap, no prices). Results are cached in SQLite (hotel_live_cache) per
    provider + area (~1 km grid) + dates + guests + currency, and merged into the hotels table so /api/hotels and the
    coverage map benefit too. Uncached upstream lookups are rate limited per user and server-wide.
    LITEAPI_KEY / LITEAPI_URL / LITEAPI_NATIONALITY, SERPAPI_KEY / SERPAPI_URL / SERPAPI_GL / SERPAPI_HL, XOTELO / XOTELO_URL
    HOTEL_LIVE_PROVIDERS       order of priced providers (default "liteapi,xotelo,serpapi"; a LiteAPI sandbox key is
                               never used for prices, only for photos & details)
    HOTEL_LIVE_TTL_HOURS       cache lifetime (default 6)
    HOTEL_LIVE_USER_LIMIT      uncached lookups per user per hour (default 20)
    HOTEL_LIVE_GLOBAL_LIMIT    uncached lookups per hour for the whole server (default 200)
    HOTEL_LIVE_OSM             1 (default) / 0: on-demand Overpass fallback when the database has few hotels nearby
    HOTEL_LIVE_REFRESH_HOURS   0 (default, off) or N: every N hours, look up prices for upcoming stops of all trips
    HOTEL_LIVE_REFRESH_MAX     max stops per scheduled refresh (default 40)
"""
import json
import math
import os
import platform
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from datetime import date, datetime, timedelta, timezone

import hotel_content as hc
import hotel_providers as hp

USER_AGENT = "Tripboard-admin/1.0"
HOTEL_KINDS = ("hotel", "hostel", "guest_house", "motel", "apartment")
DEFAULT_OVERPASS = "https://overpass-api.de/api/interpreter"
DEDUPE_METERS = 80.0
MIN_TILE_DEG = 0.02
MAX_TILES_PER_JOB = 300000
LOG_KEEP_PER_JOB = 2000
WORLD_BBOX = (-180.0, -60.0, 180.0, 85.0)

SCRIPTS = {
    "build": {"title": "Rebuild data bundle", "file": "build.py",
              "description": "Runs python3 build.py: bundles data/*.json into data/bundle.js for the trip app."},
    "images": {"title": "Refresh place images", "file": "fetch_place_images.py",
               "description": "Runs python3 fetch_place_images.py: fetches sight and city photos from Wikipedia."},
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS admin_jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, provider TEXT, title TEXT NOT NULL, area TEXT, params TEXT,
  status TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT, started_at TEXT, finished_at TEXT, updated_at TEXT,
  tiles_total INTEGER NOT NULL DEFAULT 0, tiles_done INTEGER NOT NULL DEFAULT 0, tiles_failed INTEGER NOT NULL DEFAULT 0,
  hotels_found INTEGER NOT NULL DEFAULT 0, hotels_new INTEGER NOT NULL DEFAULT 0, hotels_updated INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0, message TEXT);
CREATE INDEX IF NOT EXISTS admin_jobs_status ON admin_jobs(status, created_at);
CREATE TABLE IF NOT EXISTS admin_job_tiles (
  job_id TEXT NOT NULL, idx INTEGER NOT NULL, w REAL NOT NULL, s REAL NOT NULL, e REAL NOT NULL, n REAL NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  found INTEGER NOT NULL DEFAULT 0, new INTEGER NOT NULL DEFAULT 0, error TEXT, updated_at TEXT,
  PRIMARY KEY (job_id, idx));
CREATE INDEX IF NOT EXISTS admin_job_tiles_status ON admin_job_tiles(job_id, status, idx);
CREATE INDEX IF NOT EXISTS admin_job_tiles_geo ON admin_job_tiles(s, w);
CREATE TABLE IF NOT EXISTS admin_job_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, at TEXT NOT NULL, level TEXT NOT NULL, line TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS admin_job_log_job ON admin_job_log(job_id, id);
CREATE TABLE IF NOT EXISTS hotels (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, ext_id TEXT NOT NULL, name TEXT NOT NULL, name_local TEXT, kind TEXT,
  lat REAL NOT NULL, lng REAL NOT NULL, stars REAL, rating REAL, brand TEXT, url TEXT, phone TEXT, address TEXT,
  price_usd REAL, price_date TEXT, images TEXT, job_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hotels_lat ON hotels(lat, lng);
CREATE INDEX IF NOT EXISTS hotels_lng ON hotels(lng, lat);
CREATE INDEX IF NOT EXISTS hotels_job ON hotels(job_id);
CREATE INDEX IF NOT EXISTS hotels_provider ON hotels(provider, ext_id);
CREATE TABLE IF NOT EXISTS hotel_refs (
  provider TEXT NOT NULL, ext_id TEXT NOT NULL, hotel_id TEXT NOT NULL, PRIMARY KEY (provider, ext_id));
CREATE INDEX IF NOT EXISTS hotel_refs_hotel ON hotel_refs(hotel_id);
CREATE TABLE IF NOT EXISTS hotel_live_cache (
  key TEXT PRIMARY KEY, provider TEXT NOT NULL, query TEXT NOT NULL, result TEXT NOT NULL, count INTEGER NOT NULL,
  created_at REAL NOT NULL, hits INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS hotel_live_cache_created ON hotel_live_cache(created_at);
"""


# ───────────────────────────── pure helpers (tested directly) ─────────────────────────────
def _r6(x):
    return round(float(x), 6)


def parse_bbox(s):
    """'minLng,minLat,maxLng,maxLat' (or a list) -> tuple of floats. minLng > maxLng means it crosses 180."""
    parts = s.split(",") if isinstance(s, str) else list(s or [])
    if len(parts) != 4:
        raise ValueError("bbox needs 4 numbers: minLng,minLat,maxLng,maxLat")
    w, s_, e, n = (float(p) for p in parts)
    if not all(math.isfinite(v) for v in (w, s_, e, n)):
        raise ValueError("bbox numbers must be finite")
    if not (-90 <= s_ <= 90 and -90 <= n <= 90 and s_ < n):
        raise ValueError("bbox latitudes must be within -90..90 with minLat < maxLat")
    if not (-180 <= w <= 180 and -180 <= e <= 180) or w == e:
        raise ValueError("bbox longitudes must be within -180..180")
    return (w, s_, e, n)


def unwrap_bbox(b):
    """Split a bbox that crosses the antimeridian into two plain ones."""
    w, s, e, n = b
    if w > e:
        return [(w, s, 180.0, n), (-180.0, s, e, n)]
    return [(w, s, e, n)]


def circle_bbox(lat, lng, radius_km):
    dlat = radius_km / 111.32
    dlng = radius_km / (111.32 * max(0.01, math.cos(math.radians(lat))))
    s, n = max(-90.0, lat - dlat), min(90.0, lat + dlat)
    if dlng >= 180:
        return (-180.0, s, 180.0, n)
    w, e = lng - dlng, lng + dlng
    if w < -180:
        w += 360
    if e > 180:
        e -= 360
    return (_r6(w), _r6(s), _r6(e), _r6(n))


def area_bboxes(area):
    """Normalize an area dict to a list of non-wrapping bboxes (w, s, e, n). Raises ValueError."""
    if not isinstance(area, dict):
        raise ValueError("Pick an area first.")
    t = area.get("type")
    if t == "world":
        return [WORLD_BBOX]
    if t == "circle":
        lat, lng, r = float(area.get("lat")), float(area.get("lng")), float(area.get("radiusKm"))
        if not (-90 <= lat <= 90 and -180 <= lng <= 180) or not (0.1 <= r <= 500):
            raise ValueError("The circle needs a valid center and a radius between 0.1 and 500 km.")
        return unwrap_bbox(circle_bbox(lat, lng, r))
    if t in ("bbox", "country"):
        return unwrap_bbox(parse_bbox(area.get("bbox")))
    raise ValueError("Unknown area type (use circle, bbox, country or world).")


def in_area(area, lat, lng):
    """Exact membership test (circle areas are round; others are their bboxes)."""
    if area.get("type") == "circle":
        return haversine_m(lat, lng, float(area["lat"]), float(area["lng"])) <= float(area["radiusKm"]) * 1000
    for w, s, e, n in area_bboxes(area):
        if s <= lat <= n and w <= lng <= e:
            return True
    return False


def split_into_tiles(bbox, size):
    """Grid-aligned tiles (multiples of `size` degrees) covering bbox, clipped to it. Returns [(w, s, e, n)]."""
    w, s, e, n = bbox
    if w > e:
        out = []
        for b in unwrap_bbox(bbox):
            out.extend(split_into_tiles(b, size))
        return out
    size = float(size)
    tiles = []
    gy = math.floor(s / size + 1e-9)
    while gy * size < n - 1e-9:
        ts, tn = max(s, gy * size), min(n, (gy + 1) * size)
        gx = math.floor(w / size + 1e-9)
        while gx * size < e - 1e-9:
            tw, te = max(w, gx * size), min(e, (gx + 1) * size)
            if te - tw > 1e-7 and tn - ts > 1e-7:
                tiles.append((_r6(tw), _r6(ts), _r6(te), _r6(tn)))
            gx += 1
        gy += 1
    return tiles


def subdivide(tile):
    """Split a tile into 4 quarters (SW, SE, NW, NE)."""
    w, s, e, n = tile
    mx, my = _r6((w + e) / 2), _r6((s + n) / 2)
    return [(w, s, mx, my), (mx, s, e, my), (w, my, mx, n), (mx, my, e, n)]


def haversine_m(lat1, lng1, lat2, lng2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371008.8 * math.asin(min(1.0, math.sqrt(a)))


_STOP = {"hotel", "hotels", "the", "a", "an", "and", "by", "of", "at", "hostel", "motel", "resort", "inn", "suites",
         "apartment", "apartments", "guest", "house", "guesthouse"}


def normalize_name(name):
    s = unicodedata.normalize("NFKD", str(name or "")).lower()
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = re.sub(r"[^\w\s]", " ", s, flags=re.UNICODE).replace("_", " ")
    toks = [t for t in s.split() if t not in _STOP]
    return " ".join(toks)


def names_match(a, b):
    na, nb = normalize_name(a), normalize_name(b)
    if not na or not nb:
        # Names made only of stop words ("Hotel") are compared raw.
        return bool(a) and bool(b) and str(a).strip().lower() == str(b).strip().lower()
    if na == nb:
        return True
    short, long_ = (na, nb) if len(na) <= len(nb) else (nb, na)
    if len(short) >= 4 and short in long_:
        return True
    ta, tb = set(na.split()), set(nb.split())
    return len(ta & tb) / float(len(ta | tb)) >= 0.6


def same_hotel(a, b, meters=DEDUPE_METERS):
    """Same provider + ext id, or matching names less than `meters` apart."""
    if a.get("provider") and a.get("provider") == b.get("provider") and a.get("ext_id") and a.get("ext_id") == b.get("ext_id"):
        return True
    return haversine_m(a["lat"], a["lng"], b["lat"], b["lng"]) < meters and names_match(a.get("name"), b.get("name"))


MERGE_FIELDS = ("name_local", "kind", "stars", "rating", "brand", "url", "phone", "address", "price_usd", "price_date", "images")


def merge_record(old, new, same_source):
    """Merge `new` into `old` (dicts). Same source (provider + ext id): new non-empty values win. Otherwise (a
    name + distance match, or another provider) only fill gaps, except prices, which are time-sensitive, so the
    latest one wins."""
    out = dict(old)
    for k in MERGE_FIELDS:
        nv = new.get(k)
        if nv in (None, "", []):
            continue
        if same_source or out.get(k) in (None, "", []) or k in ("price_usd", "price_date"):
            out[k] = nv
    if same_source and new.get("name"):
        out["name"] = new["name"]
    return out


def dedupe(records, meters=DEDUPE_METERS):
    """In-memory dedupe of a list of records (dicts with provider, ext_id, name, lat, lng)."""
    out, by_ext, grid = [], {}, {}
    cell = 0.001  # ~111 m; neighbours checked so any pair < 80 m is found

    def key(lat, lng):
        return (int(math.floor(lat / cell)), int(math.floor(lng / cell)))

    for r in records:
        k = (r.get("provider"), r.get("ext_id"))
        if r.get("ext_id") and k in by_ext:
            i = by_ext[k]
            out[i] = merge_record(out[i], r, True)
            continue
        gy, gx = key(r["lat"], r["lng"])
        hit = None
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for i in grid.get((gy + dy, gx + dx), ()):
                    if same_hotel(out[i], r, meters):
                        hit = i
                        break
                if hit is not None:
                    break
            if hit is not None:
                break
        if hit is not None:
            out[hit] = merge_record(out[hit], r, False)
        else:
            hit = len(out)
            out.append(dict(r))
            grid.setdefault((gy, gx), []).append(hit)
        if r.get("ext_id"):
            by_ext[k] = hit
    return out


def _num(v, lo=None, hi=None):
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(x) or (lo is not None and x < lo) or (hi is not None and x > hi):
        return None
    return x


def _stars(v):
    if v is None:
        return None
    m = re.match(r"^\s*(\d(?:[.,]\d)?)", str(v))
    return _num(m.group(1).replace(",", "."), 0, 7) if m else None


def _url(v):
    v = (str(v).strip() if v else "")
    if not v:
        return None
    if v.lower().startswith("www."):
        v = "https://" + v
    if not re.match(r"^https?://[^\s<>\"']+$", v, re.I):
        return None
    return v[:500]


def _text(v, n=200):
    v = str(v).strip() if v is not None else ""
    return v[:n] or None


def parse_overpass(data):
    """Overpass JSON -> list of hotel records (unnamed places are skipped)."""
    out = []
    for el in (data or {}).get("elements") or []:
        tags = el.get("tags") or {}
        if el.get("type") == "node":
            lat, lng = el.get("lat"), el.get("lon")
        else:
            c = el.get("center") or {}
            lat, lng = c.get("lat"), c.get("lon")
        lat, lng = _num(lat, -90, 90), _num(lng, -180, 180)
        name = tags.get("name:en") or tags.get("name") or tags.get("brand")
        if lat is None or lng is None or not name:
            continue
        addr = ", ".join(x for x in [
            " ".join(x for x in (tags.get("addr:housenumber"), tags.get("addr:street")) if x),
            tags.get("addr:city"), tags.get("addr:postcode"), tags.get("addr:country")] if x)
        local = tags.get("name") if tags.get("name") and tags.get("name") != name else None
        out.append({
            "provider": "osm", "ext_id": "%s/%s" % (el.get("type"), el.get("id")), "name": _text(name),
            "name_local": _text(local), "kind": _text(tags.get("tourism"), 30), "lat": lat, "lng": lng,
            "stars": _stars(tags.get("stars")), "rating": None, "brand": _text(tags.get("brand"), 100),
            "url": _url(tags.get("website") or tags.get("contact:website") or tags.get("url")),
            "phone": _text(tags.get("phone") or tags.get("contact:phone"), 60), "address": _text(addr, 300),
            "price_usd": None, "price_date": None, "images": [],
        })
    return out


def map_import_record(h, meta=None):
    """One hotel from a data/hotels-*.json style file -> record (or None if it has no name/coords)."""
    meta = meta or {}
    if not isinstance(h, dict):
        return None
    lat = _num(h.get("lat", h.get("latitude")), -90, 90)
    lng = _num(h.get("lng", h.get("lon", h.get("longitude"))), -180, 180)
    name = _text(h.get("name"))
    if lat is None or lng is None or not name:
        return None
    ext = h.get("portalHotelId") or h.get("hotelId") or h.get("id")
    if not ext:
        import hashlib
        ext = hashlib.sha1(("%s|%.5f|%.5f" % (name, lat, lng)).encode("utf-8")).hexdigest()[:16]
    nights = _num(h.get("nights") or meta.get("nights"), 1, 365)
    price = _num(h.get("perNightUsd"), 0, 1e6)
    if price is None and _num(h.get("totalUsd"), 0, 1e7) is not None:
        price = round(float(h["totalUsd"]) / (nights or 1), 2)
    chain = h.get("chain")
    brand = h.get("brand") or (chain if chain and str(chain).lower() != "independent" else None)
    imgs = [u for u in (_url(x) for x in (h.get("images") or []) if isinstance(x, str)) if u][:12]
    return {
        "provider": "import", "ext_id": str(ext)[:120], "name": name, "name_local": None,
        "kind": _text((h.get("propertyType") or "hotel"), 30), "lat": lat, "lng": lng,
        "stars": _stars(h.get("stars")), "rating": _num(h.get("rating"), 0, 10), "brand": _text(brand, 100),
        "url": _url(h.get("url")), "phone": _text(h.get("phone"), 60), "address": _text(h.get("address") or h.get("area"), 300),
        "price_usd": price, "price_date": _text(h.get("checkin") or meta.get("checkin"), 20), "images": imgs,
    }


def parse_import(doc):
    """A whole import file: {hotels:[...], checkin, nights, ...} or a bare list. Returns (records, skipped)."""
    if isinstance(doc, list):
        items, meta = doc, {}
    elif isinstance(doc, dict) and isinstance(doc.get("hotels"), list):
        items, meta = doc["hotels"], doc
    else:
        raise ValueError("The file must be a list of hotels or an object with a \"hotels\" list.")
    recs = [map_import_record(h, meta) for h in items]
    good = [r for r in recs if r]
    return good, len(recs) - len(good)


def overpass_query(tile, timeout):
    w, s, e, n = tile
    rx = "^(%s)$" % "|".join(HOTEL_KINDS)
    bb = "%.6f,%.6f,%.6f,%.6f" % (s, w, n, e)
    return ('[out:json][timeout:%d];\n(\n  node["tourism"~"%s"](%s);\n  way["tourism"~"%s"](%s);\n);\nout center tags;'
            % (timeout, rx, bb, rx, bb))


def estimate_job(area, tile_deg, provider):
    tiles = 0
    for w, s, e, n in area_bboxes(area):
        nx = math.floor(e / tile_deg - 1e-9) - math.floor(w / tile_deg + 1e-9) + 1
        ny = math.floor(n / tile_deg - 1e-9) - math.floor(s / tile_deg + 1e-9) + 1
        tiles += max(1, int(nx)) * max(1, int(ny))
    per = {"osm": overpass_delay() + 3.0, "amadeus": 2.5, "import": 0, "liteapi": 2.0}.get(provider, 3.0)
    return tiles, int(tiles * per)


# ───────────────────────────── providers ─────────────────────────────
class TileResult:
    def __init__(self, records=None, split=False, error=None, note=None):
        self.records, self.split, self.error, self.note = records or [], split, error, note


class Interrupted(Exception):
    pass


def overpass_url():
    return (os.environ.get("OVERPASS_URL") or "").strip() or DEFAULT_OVERPASS


def overpass_delay():
    custom = bool((os.environ.get("OVERPASS_URL") or "").strip())
    d = _num(os.environ.get("OVERPASS_DELAY"), 0, 3600)
    if d is None:
        d = 0.5 if custom else 2.0
    return d if custom else max(2.0, d)


def _http(url, data=None, headers=None, timeout=60, method=None):
    h = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read()


class OverpassProvider:
    key = "osm"

    def __init__(self, job_log, wait):
        self.url = overpass_url()
        self.delay = overpass_delay()
        self.timeout = int(_num(os.environ.get("OVERPASS_TIMEOUT"), 5, 900) or 90)
        self.backoff = _num(os.environ.get("OVERPASS_BACKOFF"), 0, 600)
        if self.backoff is None:
            self.backoff = 15.0
        self.max_results = int(_num(os.environ.get("OVERPASS_MAX_RESULTS"), 10, 10 ** 7) or 20000)
        self.log, self.wait = job_log, wait

    def fetch_tile(self, tile, area, params, can_split):
        q = overpass_query(tile, self.timeout)
        body = urllib.parse.urlencode({"data": q}).encode()
        gateway_fails = 0
        for attempt in range(6):
            try:
                _, raw = _http(self.url, body, {"Content-Type": "application/x-www-form-urlencoded"}, timeout=self.timeout + 30)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    pause = min(600, self.backoff * (2 ** attempt))
                    self.log("Overpass says too many requests (429); waiting %.0f s" % pause, "warn")
                    self.wait(pause)
                    continue
                if e.code in (502, 503, 504):
                    gateway_fails += 1
                    if gateway_fails >= 2 and can_split:
                        return TileResult(split=True, note="Overpass %d twice" % e.code)
                    pause = min(600, self.backoff * (2 ** attempt))
                    self.log("Overpass %d (busy or timed out); retrying in %.0f s" % (e.code, pause), "warn")
                    self.wait(pause)
                    continue
                if e.code == 400:
                    return TileResult(error="Overpass rejected the query (400)")
                return TileResult(error="Overpass HTTP %d" % e.code)
            except (urllib.error.URLError, OSError) as e:
                reason = getattr(e, "reason", e)
                pause = min(300, max(1.0, self.backoff) * (attempt + 1))
                self.log("Network error talking to Overpass (%s); retrying in %.0f s" % (reason, pause), "warn")
                self.wait(pause)
                continue
            try:
                data = json.loads(raw.decode("utf-8"))
            except ValueError:
                return TileResult(error="Overpass returned something that isn't JSON")
            remark = str(data.get("remark") or "")
            if "runtime error" in remark.lower() or "timed out" in remark.lower() or "out of memory" in remark.lower():
                if can_split:
                    return TileResult(split=True, note="Overpass: %s" % remark[:120])
                return TileResult(error="Overpass: %s" % remark[:200])
            els = data.get("elements") or []
            if len(els) >= self.max_results and can_split:
                return TileResult(split=True, note="%d results (>= %d)" % (len(els), self.max_results))
            return TileResult(parse_overpass(data))
        return TileResult(error="Overpass kept failing after several retries")


def amadeus_configured():
    return bool(os.environ.get("AMADEUS_KEY") and os.environ.get("AMADEUS_SECRET"))


def amadeus_base():
    if os.environ.get("AMADEUS_URL"):
        return os.environ["AMADEUS_URL"].rstrip("/")
    return "https://api.amadeus.com" if (os.environ.get("AMADEUS_ENV") or "").lower() == "production" else "https://test.api.amadeus.com"


class AmadeusProvider:
    """Hotel List (by geocode) + Hotel Search v3 (offers with prices for given dates)."""
    key = "amadeus"
    delay = 0.25

    def __init__(self, job_log, wait):
        self.base = amadeus_base()
        self.log, self.wait = job_log, wait
        self.token, self.token_exp = None, 0

    def _token(self):
        if self.token and time.time() < self.token_exp - 60:
            return self.token
        body = urllib.parse.urlencode({"grant_type": "client_credentials", "client_id": os.environ.get("AMADEUS_KEY", ""),
                                       "client_secret": os.environ.get("AMADEUS_SECRET", "")}).encode()
        _, raw = _http(self.base + "/v1/security/oauth2/token", body, {"Content-Type": "application/x-www-form-urlencoded"}, 30)
        d = json.loads(raw.decode("utf-8"))
        self.token, self.token_exp = d["access_token"], time.time() + int(d.get("expires_in") or 1799)
        return self.token

    def _get(self, path, params):
        url = "%s%s?%s" % (self.base, path, urllib.parse.urlencode(params))
        for attempt in range(5):
            try:
                _, raw = _http(url, headers={"Authorization": "Bearer " + self._token()}, timeout=60)
                return json.loads(raw.decode("utf-8"))
            except urllib.error.HTTPError as e:
                if e.code == 401 and attempt == 0:
                    self.token = None
                    continue
                if e.code == 429 or e.code >= 500:
                    self.log("Amadeus HTTP %d; retrying" % e.code, "warn")
                    self.wait(min(60, 2 * (2 ** attempt)))
                    continue
                try:
                    detail = json.loads(e.read().decode("utf-8")).get("errors", [{}])[0]
                except Exception:
                    detail = {}
                if e.code == 400 and str(detail.get("code")) in ("895", "3664"):  # nothing found / no rooms
                    return {"data": []}
                raise RuntimeError("Amadeus HTTP %d: %s" % (e.code, detail.get("detail") or detail.get("title") or ""))
        raise RuntimeError("Amadeus kept failing")

    def fetch_tile(self, tile, area, params, can_split):
        w, s, e, n = tile
        clat, clng = (s + n) / 2, (w + e) / 2
        radius = min(300, max(1, int(math.ceil(haversine_m(clat, clng, n, e) / 1000.0))))
        try:
            d = self._get("/v1/reference-data/locations/hotels/by-geocode",
                          {"latitude": "%.5f" % clat, "longitude": "%.5f" % clng, "radius": radius, "radiusUnit": "KM",
                           "hotelSource": "ALL"})
        except Exception as ex:
            return TileResult(error=str(ex)[:300])
        recs = {}
        for h in d.get("data") or []:
            g = h.get("geoCode") or {}
            lat, lng = _num(g.get("latitude"), -90, 90), _num(g.get("longitude"), -180, 180)
            if lat is None or lng is None or not (s <= lat <= n and w <= lng <= e) or not h.get("hotelId") or not h.get("name"):
                continue
            recs[h["hotelId"]] = {
                "provider": "amadeus", "ext_id": h["hotelId"], "name": _text(str(h["name"]).title() if str(h["name"]).isupper() else h["name"]),
                "name_local": None, "kind": "hotel", "lat": lat, "lng": lng, "stars": _stars(h.get("rating")), "rating": None,
                "brand": _text(h.get("chainCode"), 20), "url": None, "phone": None,
                "address": _text((h.get("address") or {}).get("countryCode"), 300), "price_usd": None, "price_date": None, "images": [],
            }
        ci, co = params.get("checkIn"), params.get("checkOut")
        if ci and co and recs:
            nights = max(1, (date.fromisoformat(co) - date.fromisoformat(ci)).days)
            ids = list(recs)
            for i in range(0, len(ids), 20):
                chunk = ids[i:i + 20]
                try:
                    od = self._get("/v3/shopping/hotel-offers", {"hotelIds": ",".join(chunk), "checkInDate": ci, "checkOutDate": co,
                                                                 "adults": int(params.get("adults") or 1), "currency": "USD",
                                                                 "bestRateOnly": "true"})
                except Exception as ex:
                    self.log("Offers for %d hotels failed: %s" % (len(chunk), ex), "warn")
                    continue
                for item in od.get("data") or []:
                    hid = (item.get("hotel") or {}).get("hotelId")
                    offers = item.get("offers") or []
                    if hid not in recs or not offers:
                        continue
                    pr = offers[0].get("price") or {}
                    total = _num(pr.get("total"), 0, 1e7)
                    if total is not None and (pr.get("currency") or "USD") == "USD":
                        recs[hid]["price_usd"] = round(total / nights, 2)
                        recs[hid]["price_date"] = ci
                self.wait(self.delay)
        return TileResult(list(recs.values()))


class LiteContentProvider:
    """Admin job "Add photos & details (LiteAPI)": hotel content per tile (merged by hotel_content.merge_content)."""
    key = "liteapi"
    delay = 0.5  # sandbox: 5 requests/s; one tile can be a few pages

    def fetch_tile(self, tile, area, params, can_split):
        w, s, e, n = tile
        clat, clng = (s + n) / 2, (w + e) / 2
        radius = haversine_m(clat, clng, n, e) * 1.02
        cap = int(_num(os.environ.get("LITEAPI_TILE_MAX"), 100, 100000) or 3000)
        try:
            items, total = hp.hotels_in_area(clat, clng, radius, limit=cap, timeout=30)
        except hp.ProviderError as ex:
            return TileResult(error=str(ex))
        if total > len(items) and can_split:
            return TileResult(split=True, note="%d hotels, more than the %d per request" % (total, cap))
        recs = [dict(h, provider="liteapi") for h in items if s <= h["lat"] <= n and w <= h["lng"] <= e]
        return TileResult(recs)


class ImportProvider:
    key = "import"
    delay = 0

    def __init__(self, path):
        self.path = path

    def fetch_tile(self, tile, area, params, can_split):
        with open(self.path, encoding="utf-8") as f:
            doc = json.load(f)
        recs, skipped = parse_import(doc)
        return TileResult(recs, note="%d skipped (no name or coordinates)" % skipped if skipped else None)


# ───────────────────────────── live prices ─────────────────────────────
def _env_num(name, default, lo=None, hi=None):
    v = _num(os.environ.get(name), lo, hi)
    return default if v is None else v


def live_ttl_seconds():
    return _env_num("HOTEL_LIVE_TTL_HOURS", 6.0, 0, 24 * 30) * 3600


def live_osm_enabled():
    return (os.environ.get("HOTEL_LIVE_OSM") or "1").strip().lower() not in ("0", "false", "no", "off")


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
OSM_AREA_TTL = 7 * 86400  # an on-demand Overpass lookup for an area is repeated at most weekly


def parse_live_query(d, today=None):
    """Query-string / JSON dict -> hp.LiveQuery. Raises ValueError with a user-facing message."""
    today = today or date.today()
    lat, lng = _num(d.get("lat"), -90, 90), _num(d.get("lng"), -180, 180)
    if lat is None or lng is None:
        raise ValueError("lat and lng are required.")
    r = _num(d.get("radiusKm") or 5, 0.5, 50)  # the hotel list asks for a circle covering the map view (<= 50 km)
    if r is None:
        raise ValueError("radiusKm must be between 0.5 and 50.")
    ci, co = str(d.get("checkin") or ""), str(d.get("checkout") or "")
    if not (DATE_RE.match(ci) and DATE_RE.match(co)):
        raise ValueError("checkin and checkout are required (YYYY-MM-DD).")
    try:
        din, dout = date.fromisoformat(ci), date.fromisoformat(co)
    except ValueError:
        raise ValueError("checkin and checkout must be real dates.")
    if dout <= din or (dout - din).days > 30:
        raise ValueError("checkout must be 1 to 30 nights after checkin.")
    if din < today - timedelta(days=1):
        raise ValueError("Those dates are in the past.")
    if din > today + timedelta(days=500):
        raise ValueError("Those dates are too far ahead.")
    adults = _num(d.get("adults") or 2, 1, 12)
    limit = _num(d.get("limit") or 50, 1, 100)
    cur = str(d.get("currency") or "USD").upper()
    if adults is None or limit is None or not re.match(r"^[A-Z]{3}$", cur):
        raise ValueError("adults must be 1-12, limit 1-100 and currency a 3-letter code.")
    q = re.sub(r"\s+", " ", str(d.get("q") or "")).strip()[:100] or None
    return hp.LiveQuery(lat, lng, r, ci, co, adults=int(adults), currency=cur, q=q, limit=int(limit))


def live_cache_key(provider, q):
    parts = [provider, "%.2f" % q.lat, "%.2f" % q.lng, "%.1f" % q.radius_km]
    if provider != "osm":
        parts += [q.checkin, q.checkout, str(q.adults), q.currency]
    if provider == "serpapi":
        parts.append((q.q or "").lower())
    return "|".join(parts)


class LimitExceeded(Exception):
    def __init__(self, retry_after, scope):
        Exception.__init__(self, scope)
        self.retry_after, self.scope = retry_after, scope


class SlidingWindow:
    """N events per window per key (in memory)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.hits = {}

    def check_and_hit(self, key, limit, window=3600.0):
        now = time.time()
        with self.lock:
            dq = self.hits.setdefault(key, deque())
            while dq and dq[0] <= now - window:
                dq.popleft()
            if len(dq) >= limit:
                raise LimitExceeded(max(1, int(dq[0] + window - now) + 1), key)
            dq.append(now)

    def count(self, key, window=3600.0):
        now = time.time()
        with self.lock:
            return sum(1 for t in self.hits.get(key, ()) if t > now - window)


class LiveService:
    """On-demand hotel prices: cache -> priced providers in order -> OSM / database fallback."""

    def __init__(self, admin):
        self.a = admin
        self.limits = SlidingWindow()
        self.key_locks, self.key_locks_lock = {}, threading.Lock()
        self.osm_lock = threading.Lock()
        self.osm_last = 0.0
        self.refresh_state = {"running": False, "lastRun": None, "lastStops": 0, "lastLookups": 0, "lastErrors": 0, "message": None}
        self.fetch_count = 0  # upstream calls (for stats)

    # ── cache ──
    def _key_lock(self, key):
        with self.key_locks_lock:
            if len(self.key_locks) > 500:
                self.key_locks = {k: v for k, v in self.key_locks.items() if v.locked()}
            return self.key_locks.setdefault(key, threading.Lock())

    def cache_get(self, key, ttl):
        with self.a.store.read() as c:
            r = c.execute("SELECT * FROM hotel_live_cache WHERE key = ? AND created_at > ?", (key, time.time() - ttl)).fetchone()
        if r is None:
            return None
        with self.a.store.tx() as c:
            c.execute("UPDATE hotel_live_cache SET hits = hits + 1 WHERE key = ?", (key,))
        return r

    def cache_put(self, key, provider, q, hotels):
        with self.a.store.tx() as c:
            c.execute("INSERT OR REPLACE INTO hotel_live_cache(key, provider, query, result, count, created_at, hits) VALUES (?,?,?,?,?,?,0)",
                      (key, provider, json.dumps(q.as_dict()), json.dumps(hotels), len(hotels), time.time()))
            # Keep the table small: expired rows older than a day past their TTL go.
            c.execute("DELETE FROM hotel_live_cache WHERE created_at < ?", (time.time() - max(live_ttl_seconds(), OSM_AREA_TTL) - 86400,))

    def cache_stats(self):
        ttl = live_ttl_seconds()
        with self.a.store.read() as c:
            rows = c.execute("SELECT provider, COUNT(*) AS n, SUM(count) AS hotels, SUM(hits) AS hits, MAX(created_at) AS newest,"
                             " SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS fresh FROM hotel_live_cache GROUP BY provider",
                             (time.time() - ttl,)).fetchall()
        by = [{"provider": r["provider"], "entries": r["n"], "fresh": r["fresh"], "hotels": r["hotels"] or 0, "hits": r["hits"] or 0,
               "newest": _iso(r["newest"])} for r in rows]
        return {"entries": sum(x["entries"] for x in by), "fresh": sum(x["fresh"] for x in by), "hits": sum(x["hits"] for x in by),
                "byProvider": by}

    def cache_clear(self):
        with self.a.store.tx() as c:
            return c.execute("DELETE FROM hotel_live_cache").rowcount

    # ── limits ──
    def _limit(self, user_key):
        if user_key:
            self.limits.check_and_hit("u:" + user_key, int(_env_num("HOTEL_LIVE_USER_LIMIT", 20, 0, 1e6)))
        self.limits.check_and_hit("global", int(_env_num("HOTEL_LIVE_GLOBAL_LIMIT", 200, 0, 1e7)))

    # ── merge into the hotels table ──
    def merge(self, provider, q, hotels):
        recs = []
        for h in hotels:
            usd = h.get("perNight") if h.get("currency") == "USD" else None
            recs.append({"provider": provider, "ext_id": h["ext_id"], "name": h["name"], "name_local": None, "kind": "hotel",
                         "lat": h["lat"], "lng": h["lng"], "stars": h.get("stars"), "rating": h.get("rating"), "brand": None,
                         "url": h.get("url"), "phone": None, "address": h.get("address"), "price_usd": usd,
                         "price_date": q.checkin if usd is not None else None, "images": h.get("images") or []})
        if not recs:
            return {}
        ids = {}
        with self.a.store.tx() as c:
            self.a.upsert(c, recs, None)
            for r in recs:
                ref = c.execute("SELECT hotel_id FROM hotel_refs WHERE provider = ? AND ext_id = ?", (provider, r["ext_id"])).fetchone()
                if ref:
                    ids[r["ext_id"]] = ref["hotel_id"]
        return ids

    # ── the lookup ──
    def lookup(self, q, user_key=None, provider=None, fresh=False):
        """Returns the response dict. Raises LimitExceeded (-> 429) when the caller's own limit is used up."""
        ttl = live_ttl_seconds()
        chain = [hp.PROVIDERS[provider]] if provider in hp.PROVIDERS else ([] if provider == "osm" else hp.configured())
        errors, pending = [], 0
        for p in chain:
            if not p.configured():
                errors.append({"provider": p.id, "message": "not configured"})
                continue
            if p.id == "xotelo":
                try:
                    hotels, n_pending, at, cached = self.a.content.xotelo_live(q, user_key)
                except hp.ProviderError as e:
                    errors.append({"provider": p.id, "message": str(e)[:200]})
                    continue
                except LimitExceeded as e:
                    if e.scope == "global":
                        errors.append({"provider": p.id, "message": "server-wide hourly limit reached"})
                        break
                    raise
                except Exception as e:
                    self.a.log.exception("live hotels: xotelo crashed")
                    errors.append({"provider": p.id, "message": "unexpected error: %s" % type(e).__name__})
                    continue
                if hotels:
                    return self._response(p.id, p.name, True, hotels, q, at, cached, errors, n_pending)
                pending += n_pending
                errors.append({"provider": p.id, "message": "still checking prices (%d hotels)" % n_pending if n_pending else
                               "no hotels with prices for these dates here"})
                continue
            key = live_cache_key(p.id, q)
            row = None if fresh else self.cache_get(key, ttl)
            if row is None:
                with self._key_lock(key):
                    row = None if fresh else self.cache_get(key, ttl)  # someone else may have just fetched it
                    if row is None:
                        try:
                            self._limit(user_key)
                        except LimitExceeded as e:
                            if e.scope == "global":
                                errors.append({"provider": p.id, "message": "server-wide hourly limit reached"})
                                break
                            raise
                        self.fetch_count += 1
                        try:
                            hotels = p.search(q)
                        except hp.ProviderError as e:
                            self.a.log.warning("live hotels: %s failed: %s", p.id, e)
                            errors.append({"provider": p.id, "message": str(e)[:200]})
                            continue
                        except Exception as e:  # a parser bug must not break the trip app
                            self.a.log.exception("live hotels: %s crashed", p.id)
                            errors.append({"provider": p.id, "message": "unexpected error: %s" % type(e).__name__})
                            continue
                        ids = self.merge(p.id, q, hotels)
                        for h in hotels:
                            h["hotelId"] = ids.get(h["ext_id"])
                        self.cache_put(key, p.id, q, hotels)
                        row = {"result": json.dumps(hotels), "created_at": time.time(), "_fresh": True}
            hotels = json.loads(row["result"])
            if hotels:
                return self._response(p.id, p.name, True, hotels, q, row["created_at"], not isinstance(row, dict), errors)
            errors.append({"provider": p.id, "message": "no hotels with prices for these dates here"})
        hotels, at = self.fallback(q, user_key, errors)
        return self._response("osm", "OpenStreetMap", False, hotels, q, at, False, errors, pending)

    def _response(self, pid, name, live, hotels, q, created_at, cached, errors, pending=0):
        out = []
        for h in hotels[:q.limit]:
            out.append({"id": "%s:%s" % (pid, h["ext_id"]), "hotelId": h.get("hotelId"), "name": h["name"], "lat": h["lat"], "lng": h["lng"],
                        "stars": h.get("stars"), "rating": h.get("rating"), "reviews": h.get("reviews"),
                        "perNight": h.get("perNight"), "total": h.get("total"), "currency": h.get("currency") or q.currency,
                        "priceUsd": h.get("perNight") if (h.get("currency") or q.currency) == "USD" else None,
                        "images": h.get("images") or [], "url": h.get("url"), "address": h.get("address"), "provider": pid})
            if h.get("offers"):
                out[-1]["offers"] = h["offers"]
        # pending: prices still being fetched in the background (Xotelo); ask again in a few seconds for more.
        return {"hotels": out, "count": len(out), "provider": pid, "providerName": name, "live": live, "cached": bool(cached),
                "cachedAt": _iso(created_at), "nights": q.nights, "currency": q.currency, "query": q.as_dict(), "errors": errors,
                "pending": int(pending or 0)}

    # ── no-key fallback: database + on-demand Overpass ──
    def _db_near(self, q):
        b = circle_bbox(q.lat, q.lng, q.radius_km)
        lc, lp = _lng_clause(b)
        with self.a.store.read() as c:
            rows = c.execute("SELECT * FROM hotels WHERE lat BETWEEN ? AND ? AND " + lc, [b[1], b[3]] + lp).fetchall()
        rows = [r for r in rows if haversine_m(q.lat, q.lng, r["lat"], r["lng"]) <= q.radius_km * 1000]
        rows.sort(key=lambda r: (r["stars"] is None, -(r["stars"] or 0), haversine_m(q.lat, q.lng, r["lat"], r["lng"])))
        return rows

    def fallback(self, q, user_key, errors):
        # Photos & details for the area first (shares the in-flight fetch with a parallel /api/hotels?bbox= request).
        self.a.content.ensure_bbox(circle_bbox(q.lat, q.lng, q.radius_km), user_key)
        rows = self._db_near(q)
        at = time.time()
        if len(rows) < 5 and live_osm_enabled():
            key = live_cache_key("osm", q)
            if self.cache_get(key, OSM_AREA_TTL) is None:
                with self._key_lock(key):
                    if self.cache_get(key, OSM_AREA_TTL) is None:
                        try:
                            self._limit(user_key)
                            n = self._overpass_area(q)
                            self.cache_put(key, "osm", q, [{"n": n}])
                            rows = self._db_near(q)
                        except LimitExceeded as e:
                            errors.append({"provider": "osm", "message": "hourly lookup limit reached (%s)" % ("server" if e.scope == "global" else "you")})
                        except Exception as e:
                            self.a.log.warning("live hotels: Overpass fallback failed: %s", e)
                            errors.append({"provider": "osm", "message": str(e)[:200]})
        hotels = []
        for r in rows[:q.limit]:
            # Stored prices are only shown when they are for the same check-in and in USD (no conversion here).
            same = r["price_usd"] is not None and r["price_date"] == q.checkin and q.currency == "USD"
            pn = r["price_usd"] if same else None
            hotels.append({"ext_id": r["ext_id"], "hotelId": r["id"], "name": r["name"], "lat": r["lat"], "lng": r["lng"], "stars": r["stars"],
                           "rating": r["rating"], "perNight": pn, "total": round(pn * q.nights, 2) if pn is not None else None,
                           "currency": "USD", "images": json.loads(r["images"] or "[]"), "url": r["url"], "address": r["address"]})
        return hotels, at

    def _overpass_area(self, q):
        """One Overpass query for the circle's bbox (serialized server-wide, spaced by OVERPASS_DELAY); at most 20 km
        around the centre, so a zoomed-out map view never asks Overpass for a whole region."""
        b = circle_bbox(q.lat, q.lng, min(q.radius_km, 20.0))
        with self.osm_lock:
            wait = self.osm_last + overpass_delay() - time.time()
            if wait > 0:
                time.sleep(min(wait, 10))
            try:
                timeout = 25
                body = urllib.parse.urlencode({"data": overpass_query(b, timeout)}).encode()
                _, raw = _http(overpass_url(), body, {"Content-Type": "application/x-www-form-urlencoded"}, timeout=timeout + 5)
            except urllib.error.HTTPError as e:
                raise RuntimeError("Overpass HTTP %d" % e.code)
            except (urllib.error.URLError, OSError) as e:
                raise RuntimeError("can't reach Overpass (%s)" % getattr(e, "reason", e))
            finally:
                self.osm_last = time.time()
        recs = parse_overpass(json.loads(raw.decode("utf-8")))
        if recs:
            with self.a.store.tx() as c:
                self.a.upsert(c, recs, None)
        return len(recs)

    # ── scheduled refresh for stops of upcoming trips ──
    def trip_queries(self, today=None, max_n=None):
        today = today or date.today()
        max_n = int(max_n or _env_num("HOTEL_LIVE_REFRESH_MAX", 40, 1, 10000))
        seen, out = set(), []
        with self.a.store.read() as c:
            docs = [r["doc"] for r in c.execute("SELECT doc FROM plans ORDER BY updated_at DESC")]
        for raw in docs:
            try:
                doc = json.loads(raw)
            except ValueError:
                continue
            members = [m for m in (doc.get("members") or []) if isinstance(m, dict) and m.get("role") != "viewer"]
            travelers = len(members) or int(_num(doc.get("people"), 1, 99) or 2)
            rooms = int(_num(doc.get("rooms"), 1, 30) or max(1, math.ceil(travelers / 2.0)))
            adults = max(1, min(12, int(math.ceil(travelers / float(rooms)))))
            for s in doc.get("stays") or []:
                if not isinstance(s, dict):
                    continue
                try:
                    q = parse_live_query({"lat": s.get("lat"), "lng": s.get("lng"), "checkin": s.get("checkin"), "checkout": s.get("checkout"),
                                          "adults": adults, "currency": doc.get("currency") or "USD", "q": s.get("name")}, today)
                except (ValueError, TypeError):
                    continue
                if date.fromisoformat(q.checkin) < today:
                    continue
                k = live_cache_key("any", q) + "|" + (q.q or "")
                if k in seen:
                    continue
                seen.add(k)
                out.append(q)
                if len(out) >= max_n:
                    return out
        return out

    def refresh_trips(self):
        st = self.refresh_state
        if st["running"]:
            return False
        st.update(running=True, message=None)
        stops = lookups = errs = 0
        try:
            for q in self.trip_queries():
                if self.a.stopping.is_set():
                    break
                stops += 1
                try:
                    before = self.fetch_count
                    r = self.lookup(q)
                    lookups += self.fetch_count - before
                    errs += 1 if (r["errors"] and not r["live"]) else 0
                except LimitExceeded:
                    errs += 1
                    break
            st["message"] = "Checked %d stop%s, %d new lookup%s." % (stops, "" if stops == 1 else "s", lookups, "" if lookups == 1 else "s")
        except Exception as e:
            self.a.log.exception("live hotels: refresh failed")
            st["message"] = "Failed: %s" % e
        finally:
            st.update(running=False, lastRun=_now(), lastStops=stops, lastLookups=lookups, lastErrors=errs)
        return True

    def refresh_loop(self):
        while not self.a.stopping.is_set():
            hours = _env_num("HOTEL_LIVE_REFRESH_HOURS", 0, 0, 24 * 30)
            if hours <= 0:
                self.a.stopping.wait(300)
                continue
            if self.a.stopping.wait(min(hours * 3600, 60) if self.refresh_state["lastRun"] is None else hours * 3600):
                break
            self.refresh_trips()


def _iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if ts else None


# ───────────────────────────── admin core ─────────────────────────────
def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(s):
    try:
        return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()
    except Exception:
        return None


def _new_id(prefix):
    return "%s_%s" % (prefix, secrets.token_urlsafe(9).replace("-", "x").replace("_", "y"))


class Admin:
    def __init__(self, ext):
        self.ext = ext
        self.store = ext.store
        self.log = ext.log
        self.root = ext.project_root
        self.data_dir = ext.data_dir
        self.backup_dir = os.path.join(self.data_dir, "backups")
        self.import_dir = os.path.join(self.data_dir, "admin-imports")
        self.stopping = threading.Event()
        self.wake = threading.Event()
        self.interrupt = set()        # job ids the worker should stop working on (pause/cancel)
        self.lock = threading.Lock()
        self.pending_logs = []
        self.run_stats = {}           # job_id -> {"t0":, "done":, "current":}
        self.procs = {}               # script job id -> Popen
        self.threads = []
        c = self.store.connect()
        try:
            c.executescript(SCHEMA)
        finally:
            c.close()
        with self.store.tx() as c:
            c.execute("UPDATE admin_job_tiles SET status = 'pending' WHERE status = 'running'")
            for r in c.execute("SELECT id FROM admin_jobs WHERE kind IN ('script','backup') AND status IN ('queued','running')").fetchall():
                c.execute("UPDATE admin_jobs SET status = 'failed', message = ?, finished_at = ? WHERE id = ?",
                          ("The server restarted while this was running.", _now(), r["id"]))
            resumed = [r["id"] for r in c.execute("SELECT id FROM admin_jobs WHERE kind IN ('hotels','import') AND status = 'running'")]
        for jid in resumed:
            self.job_log(jid, "Server restarted: resuming where the job left off.")
        self.live = LiveService(self)
        self.content = hc.ContentService(self, self.live.limits, LimitExceeded)
        self._start(self._worker, "admin-worker")
        self._start(self._log_flusher, "admin-log")
        self._start(self.live.refresh_loop, "hotel-live-refresh")

    def _start(self, fn, name, *args):
        t = threading.Thread(target=fn, args=args, name=name, daemon=True)
        t.start()
        self.threads.append(t)
        return t

    def shutdown(self):
        self.stopping.set()
        self.wake.set()
        self.content.shutdown()
        for jid, p in list(self.procs.items()):
            try:
                p.terminate()
            except Exception:
                pass
        for t in self.threads:
            t.join(timeout=3)
        self.flush_logs()

    # ── logs ──
    def job_log(self, job_id, line, level="info"):
        with self.lock:
            self.pending_logs.append((job_id, _now(), level, str(line)[:2000]))
        if level in ("warn", "error"):
            self.log.info("job %s: %s", job_id, line)

    def flush_logs(self):
        with self.lock:
            batch, self.pending_logs = self.pending_logs, []
        if not batch:
            return
        try:
            with self.store.tx() as c:
                c.executemany("INSERT INTO admin_job_log(job_id, at, level, line) VALUES (?,?,?,?)", batch)
                for jid in {b[0] for b in batch}:
                    r = c.execute("SELECT MAX(id) AS m FROM admin_job_log WHERE job_id = ?", (jid,)).fetchone()
                    if r["m"]:
                        c.execute("DELETE FROM admin_job_log WHERE job_id = ? AND id <= ?", (jid, r["m"] - LOG_KEEP_PER_JOB))
        except Exception:
            self.log.exception("admin log flush failed")

    def _log_flusher(self):
        while not self.stopping.wait(0.7):
            self.flush_logs()

    # ── job helpers ──
    def _job_row(self, c, jid):
        return c.execute("SELECT * FROM admin_jobs WHERE id = ?", (jid,)).fetchone()

    def job_json(self, r, c=None, since=None, with_log=False):
        j = {
            "id": r["id"], "kind": r["kind"], "provider": r["provider"], "title": r["title"],
            "area": json.loads(r["area"]) if r["area"] else None, "params": json.loads(r["params"]) if r["params"] else {},
            "status": r["status"], "createdAt": r["created_at"], "startedAt": r["started_at"], "finishedAt": r["finished_at"],
            "updatedAt": r["updated_at"],
            "tiles": {"total": r["tiles_total"], "done": r["tiles_done"], "failed": r["tiles_failed"],
                      "pending": max(0, r["tiles_total"] - r["tiles_done"] - r["tiles_failed"])},
            "hotels": {"found": r["hotels_found"], "new": r["hotels_new"], "updated": r["hotels_updated"]},
            "errors": r["errors"], "message": r["message"], "etaSeconds": None, "current": None,
        }
        st = self.run_stats.get(r["id"])
        if r["status"] == "running" and st:
            j["current"] = st.get("current")
            remaining = j["tiles"]["pending"]
            if st["done"] > 0:
                j["etaSeconds"] = int((time.time() - st["t0"]) / st["done"] * remaining)
            elif r["kind"] == "hotels":
                j["etaSeconds"] = int(remaining * (overpass_delay() + 3))
        if with_log and c is not None:
            if since:
                rows = c.execute("SELECT * FROM admin_job_log WHERE job_id = ? AND id > ? ORDER BY id LIMIT 500", (r["id"], since)).fetchall()
            else:
                rows = c.execute("SELECT * FROM (SELECT * FROM admin_job_log WHERE job_id = ? ORDER BY id DESC LIMIT 200) ORDER BY id",
                                 (r["id"],)).fetchall()
            j["log"] = [{"id": x["id"], "at": x["at"], "level": x["level"], "line": x["line"]} for x in rows]
        return j

    def create_hotel_job(self, user, provider, area, tile_deg, params, title):
        if provider not in ("osm", "amadeus", "liteapi"):
            raise ValueError("Unknown provider.")
        if provider == "liteapi" and not hp.LiteApiProvider.configured():
            raise ValueError("LiteAPI isn't set up: set LITEAPI_KEY on the server (a free sandbox key is enough for photos & details).")
        if provider == "amadeus" and not amadeus_configured():
            raise ValueError("Amadeus isn't set up: set AMADEUS_KEY and AMADEUS_SECRET on the server.")
        if provider == "amadeus":
            ci, co = params.get("checkIn"), params.get("checkOut")
            if ci or co:
                try:
                    if date.fromisoformat(co) <= date.fromisoformat(ci):
                        raise ValueError
                except Exception:
                    raise ValueError("Check-out must be a date after check-in (YYYY-MM-DD).")
        tiles = []
        for b in area_bboxes(area):
            tiles.extend(split_into_tiles(b, tile_deg))
            if len(tiles) > MAX_TILES_PER_JOB:
                raise ValueError("That's more than %d tiles. Use a bigger tile size." % MAX_TILES_PER_JOB)
        if not tiles:
            raise ValueError("That area is empty.")
        jid = _new_id("job")
        now = _now()
        with self.store.tx() as c:
            c.execute("INSERT INTO admin_jobs(id, kind, provider, title, area, params, status, created_at, created_by, updated_at, tiles_total)"
                      " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                      (jid, "hotels", provider, title, json.dumps(area), json.dumps(dict(params, tileDeg=tile_deg)), "queued", now,
                       user["id"], now, len(tiles)))
            c.executemany("INSERT INTO admin_job_tiles(job_id, idx, w, s, e, n, depth, status, updated_at) VALUES (?,?,?,?,?,?,0,'pending',?)",
                          [(jid, i, t[0], t[1], t[2], t[3], now) for i, t in enumerate(tiles)])
        self.job_log(jid, "Job created: %d tile%s of %.2f° via %s." % (len(tiles), "" if len(tiles) == 1 else "s", tile_deg,
                                                                            "OpenStreetMap (Overpass: %s)" % overpass_url() if provider == "osm" else
                                                                            "LiteAPI photos & details" if provider == "liteapi" else "Amadeus"))
        self.wake.set()
        return jid

    def create_import_job(self, user, filename, doc):
        recs, skipped = parse_import(doc)
        if not recs:
            raise ValueError("No hotels with a name and coordinates were found in that file.")
        lats, lngs = [r["lat"] for r in recs], [r["lng"] for r in recs]
        bbox = [min(lngs), min(lats), max(lngs), max(lats)]
        if bbox[0] == bbox[2]:
            bbox[2] += 1e-5
        if bbox[1] == bbox[3]:
            bbox[3] += 1e-5
        jid = _new_id("job")
        os.makedirs(self.import_dir, mode=0o700, exist_ok=True)
        path = os.path.join(self.import_dir, jid + ".json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        now = _now()
        fname = re.sub(r"[^\w.\- ]", "_", str(filename or "upload.json"))[:120]
        with self.store.tx() as c:
            c.execute("INSERT INTO admin_jobs(id, kind, provider, title, area, params, status, created_at, created_by, updated_at, tiles_total)"
                      " VALUES (?,?,?,?,?,?,?,?,?,?,1)",
                      (jid, "import", "import", "Import %s" % fname, json.dumps({"type": "bbox", "bbox": [_r6(x) for x in bbox], "label": fname}),
                       json.dumps({"filename": fname, "records": len(recs), "skipped": skipped}), "queued", now, user["id"], now))
            c.execute("INSERT INTO admin_job_tiles(job_id, idx, w, s, e, n, depth, status, updated_at) VALUES (?,0,?,?,?,?,0,'pending',?)",
                      (jid, bbox[0], bbox[1], bbox[2], bbox[3], now))
        self.job_log(jid, "Uploaded %s: %d hotels (%d skipped)." % (fname, len(recs), skipped))
        self.wake.set()
        return jid

    # ── storage ──
    def upsert(self, c, recs, job_id):
        """Insert/merge records. Returns (new, updated)."""
        new = updated = 0
        now = _now()
        for r in recs:
            row = None
            ref = c.execute("SELECT hotel_id FROM hotel_refs WHERE provider = ? AND ext_id = ?", (r["provider"], r["ext_id"])).fetchone()
            if ref:
                row = c.execute("SELECT * FROM hotels WHERE id = ?", (ref["hotel_id"],)).fetchone()
            if row is None:
                dlat = 0.0008
                dlng = dlat / max(0.05, math.cos(math.radians(r["lat"])))
                for cand in c.execute("SELECT * FROM hotels WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?",
                                      (r["lat"] - dlat, r["lat"] + dlat, r["lng"] - dlng, r["lng"] + dlng)):
                    if haversine_m(r["lat"], r["lng"], cand["lat"], cand["lng"]) < DEDUPE_METERS and names_match(r["name"], cand["name"]):
                        row = cand
                        break
            if row is None:
                hid = _new_id("h")
                c.execute("INSERT INTO hotels(id, provider, ext_id, name, name_local, kind, lat, lng, stars, rating, brand, url, phone, address,"
                          " price_usd, price_date, images, job_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                          (hid, r["provider"], r["ext_id"], r["name"], r.get("name_local"), r.get("kind"), r["lat"], r["lng"], r.get("stars"),
                           r.get("rating"), r.get("brand"), r.get("url"), r.get("phone"), r.get("address"), r.get("price_usd"),
                           r.get("price_date"), json.dumps(r.get("images") or []), job_id, now, now))
                new += 1
            else:
                hid = row["id"]
                old = dict(row)
                old["images"] = json.loads(old["images"] or "[]")
                m = merge_record(old, r, row["provider"] == r["provider"] and row["ext_id"] == r["ext_id"])
                if any(m.get(k) != old.get(k) for k in MERGE_FIELDS + ("name",)):
                    c.execute("UPDATE hotels SET name=?, name_local=?, kind=?, stars=?, rating=?, brand=?, url=?, phone=?, address=?,"
                              " price_usd=?, price_date=?, images=?, updated_at=? WHERE id = ?",
                              (m["name"], m.get("name_local"), m.get("kind"), m.get("stars"), m.get("rating"), m.get("brand"), m.get("url"),
                               m.get("phone"), m.get("address"), m.get("price_usd"), m.get("price_date"), json.dumps(m.get("images") or []),
                               now, hid))
                updated += 1
            c.execute("INSERT OR REPLACE INTO hotel_refs(provider, ext_id, hotel_id) VALUES (?,?,?)", (r["provider"], r["ext_id"], hid))
        return new, updated

    # ── worker ──
    def _should_stop(self, jid):
        return self.stopping.is_set() or jid in self.interrupt

    def _wait_fn(self, jid):
        def wait(seconds):
            end = time.time() + seconds
            while time.time() < end:
                if self._should_stop(jid):
                    raise Interrupted()
                time.sleep(min(0.25, max(0.0, end - time.time())))
        return wait

    def _next_job(self):
        with self.store.read() as c:
            return c.execute("SELECT * FROM admin_jobs WHERE kind IN ('hotels','import') AND status IN ('running','queued') "
                             "ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, created_at LIMIT 1").fetchone()

    def _worker(self):
        while not self.stopping.is_set():
            try:
                job = self._next_job()
            except Exception:
                self.log.exception("admin worker: reading jobs failed")
                job = None
            if job is None:
                self.wake.wait(5)
                self.wake.clear()
                continue
            try:
                self._run_job(job)
            except Exception as e:
                self.log.exception("admin job %s crashed", job["id"])
                self.job_log(job["id"], "Job crashed: %s" % e, "error")
                with self.store.tx() as c:
                    c.execute("UPDATE admin_jobs SET status = 'failed', message = ?, finished_at = ?, updated_at = ? WHERE id = ?",
                              ("Crashed: %s" % str(e)[:300], _now(), _now(), job["id"]))
            finally:
                self.run_stats.pop(job["id"], None)
                self.flush_logs()

    def _run_job(self, job):
        jid = job["id"]
        self.interrupt.discard(jid)
        now = _now()
        with self.store.tx() as c:
            c.execute("UPDATE admin_jobs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?",
                      (now, now, jid))
        area = json.loads(job["area"]) if job["area"] else {}
        params = json.loads(job["params"]) if job["params"] else {}
        wait = self._wait_fn(jid)

        def jlog(line, level="info"):
            self.job_log(jid, line, level)

        if job["kind"] == "import":
            provider = ImportProvider(os.path.join(self.import_dir, jid + ".json"))
        elif job["provider"] == "liteapi":
            if not hp.LiteApiProvider.configured():
                raise RuntimeError("LITEAPI_KEY is no longer set")
            provider = LiteContentProvider()
        elif job["provider"] == "amadeus":
            if not amadeus_configured():
                raise RuntimeError("AMADEUS_KEY / AMADEUS_SECRET are no longer set")
            provider = AmadeusProvider(jlog, wait)
        else:
            provider = OverpassProvider(jlog, wait)
        jlog("Started." if not job["started_at"] else "Running.")
        stats = self.run_stats[jid] = {"t0": time.time(), "done": 0, "current": None}
        last_request = 0.0
        while True:
            if self._should_stop(jid):
                return  # paused/cancelled/stopping: status was set by the caller
            with self.store.read() as c:
                st = c.execute("SELECT status FROM admin_jobs WHERE id = ?", (jid,)).fetchone()
                if st is None or st["status"] != "running":
                    return
                tile = c.execute("SELECT * FROM admin_job_tiles WHERE job_id = ? AND status = 'pending' ORDER BY idx LIMIT 1", (jid,)).fetchone()
            if tile is None:
                break
            t = (tile["w"], tile["s"], tile["e"], tile["n"])
            stats["current"] = {"idx": tile["idx"], "bbox": list(t)}
            gap = getattr(provider, "delay", 0) - (time.time() - last_request)
            try:
                if gap > 0 and last_request:
                    wait(gap)
                with self.store.tx() as c:
                    c.execute("UPDATE admin_job_tiles SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE job_id = ? AND idx = ?",
                              (_now(), jid, tile["idx"]))
                can_split = (t[2] - t[0]) / 2 >= MIN_TILE_DEG and (t[3] - t[1]) / 2 >= MIN_TILE_DEG and job["kind"] != "import"
                res = provider.fetch_tile(t, area, params, can_split)
            except Interrupted:
                with self.store.tx() as c:
                    c.execute("UPDATE admin_job_tiles SET status = 'pending' WHERE job_id = ? AND idx = ?", (jid, tile["idx"]))
                return
            except Exception as e:
                res = TileResult(error="%s: %s" % (type(e).__name__, str(e)[:300]))
            last_request = time.time()
            label = "Tile %d [%.3f,%.3f → %.3f,%.3f]" % (tile["idx"], t[0], t[1], t[2], t[3])
            now = _now()
            if res.split:
                kids = subdivide(t)
                with self.store.tx() as c:
                    mx = c.execute("SELECT MAX(idx) AS m FROM admin_job_tiles WHERE job_id = ?", (jid,)).fetchone()["m"]
                    c.execute("UPDATE admin_job_tiles SET status = 'split', error = ?, updated_at = ? WHERE job_id = ? AND idx = ?",
                              (res.note, now, jid, tile["idx"]))
                    c.executemany("INSERT INTO admin_job_tiles(job_id, idx, w, s, e, n, depth, status, updated_at) VALUES (?,?,?,?,?,?,?,'pending',?)",
                                  [(jid, mx + 1 + i, k[0], k[1], k[2], k[3], tile["depth"] + 1, now) for i, k in enumerate(kids)])
                    c.execute("UPDATE admin_jobs SET tiles_total = tiles_total + 3, updated_at = ? WHERE id = ?", (now, jid))
                jlog("%s split into 4 smaller tiles (%s)." % (label, res.note or "too big"), "warn")
                continue
            if res.error:
                with self.store.tx() as c:
                    c.execute("UPDATE admin_job_tiles SET status = 'failed', error = ?, updated_at = ? WHERE job_id = ? AND idx = ?",
                              (res.error, now, jid, tile["idx"]))
                    c.execute("UPDATE admin_jobs SET tiles_failed = tiles_failed + 1, errors = errors + 1, updated_at = ? WHERE id = ?", (now, jid))
                jlog("%s failed: %s" % (label, res.error), "error")
                stats["done"] += 1
                continue
            recs = [r for r in res.records if job["kind"] == "import" or in_area(area, r["lat"], r["lng"])]
            content = job["provider"] == "liteapi"
            recs = recs if content else dedupe(recs)
            new = upd = 0
            for i in range(0, max(1, len(recs)), 500):
                chunk = recs[i:i + 500]
                with self.store.tx() as c:
                    n_, u_ = hc.merge_content(c, "liteapi", chunk, jid) if content else self.upsert(c, chunk, jid)
                    new, upd = new + n_, upd + u_
                    if i + 500 >= len(recs):
                        c.execute("UPDATE admin_job_tiles SET status = 'done', found = ?, new = ?, error = NULL, updated_at = ? "
                                  "WHERE job_id = ? AND idx = ?", (len(recs), new, now, jid, tile["idx"]))
                        c.execute("UPDATE admin_jobs SET tiles_done = tiles_done + 1, hotels_found = hotels_found + ?, hotels_new = hotels_new + ?,"
                                  " hotels_updated = hotels_updated + ?, updated_at = ? WHERE id = ?", (len(recs), new, upd, now, jid))
            stats["done"] += 1
            jlog("%s: %d hotel%s (%d new, %d merged)%s." % (label, len(recs), "" if len(recs) == 1 else "s", new, upd,
                                                          "; " + res.note if res.note else ""))
        with self.store.tx() as c:
            r = self._job_row(c, jid)
            msg = "Finished: %d hotels found, %d new." % (r["hotels_found"], r["hotels_new"])
            if r["tiles_failed"]:
                msg += " %d tile%s failed (use Retry failed)." % (r["tiles_failed"], "" if r["tiles_failed"] == 1 else "s")
            c.execute("UPDATE admin_jobs SET status = 'done', finished_at = ?, updated_at = ?, message = ? WHERE id = ?", (_now(), _now(), msg, jid))
        jlog(msg)
        if job["kind"] == "import":
            try:
                os.remove(os.path.join(self.import_dir, jid + ".json"))
            except OSError:
                pass

    def control(self, jid, action):
        with self.store.tx() as c:
            r = self._job_row(c, jid)
            if r is None:
                raise self.ext.ApiError(404, "not_found", "No such job.")
            st, now = r["status"], _now()
            if r["kind"] in ("script", "backup"):
                if action != "cancel" or st not in ("running", "queued"):
                    raise self.ext.ApiError(409, "bad_state", "Only a running script can be cancelled.")
                c.execute("UPDATE admin_jobs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?", (now, now, jid))
                p = self.procs.get(jid)
                if p:
                    p.terminate()
                return
            if action == "pause":
                if st not in ("running", "queued"):
                    raise self.ext.ApiError(409, "bad_state", "Only a queued or running job can be paused.")
                c.execute("UPDATE admin_jobs SET status = 'paused', updated_at = ? WHERE id = ?", (now, jid))
                self.interrupt.add(jid)
            elif action == "resume":
                if st != "paused":
                    raise self.ext.ApiError(409, "bad_state", "Only a paused job can be resumed.")
                c.execute("UPDATE admin_jobs SET status = 'queued', updated_at = ? WHERE id = ?", (now, jid))
                self.interrupt.discard(jid)
            elif action == "cancel":
                if st not in ("running", "queued", "paused"):
                    raise self.ext.ApiError(409, "bad_state", "This job has already ended.")
                c.execute("UPDATE admin_jobs SET status = 'cancelled', finished_at = ?, updated_at = ?, message = ? WHERE id = ?",
                          (now, now, "Cancelled.", jid))
                self.interrupt.add(jid)
            elif action == "retry":
                n = c.execute("UPDATE admin_job_tiles SET status = 'pending', error = NULL WHERE job_id = ? AND status IN ('failed','pending')",
                              (jid,)).rowcount
                if not n:
                    raise self.ext.ApiError(409, "bad_state", "Nothing left to retry.")
                if st == "running":
                    raise self.ext.ApiError(409, "bad_state", "The job is still running.")
                c.execute("UPDATE admin_jobs SET status = 'queued', tiles_failed = 0, finished_at = NULL, message = NULL, updated_at = ? WHERE id = ?",
                          (now, jid))
                self.interrupt.discard(jid)
            else:
                raise self.ext.ApiError(404, "not_found", "Unknown action.")
        self.job_log(jid, {"pause": "Paused.", "resume": "Resumed.", "cancel": "Cancelled.", "retry": "Retrying unfinished and failed tiles."}[action])
        self.wake.set()

    # ── scripts & backups ──
    def start_script(self, user, key):
        s = SCRIPTS.get(key)
        if not s:
            raise self.ext.ApiError(404, "not_found", "Unknown script.")
        path = s.get("path") or os.path.join(self.root, s["file"])
        if not os.path.isfile(path):
            raise self.ext.ApiError(404, "not_found", "%s isn't on this server." % s["file"])
        with self.store.tx() as c:
            busy = c.execute("SELECT id FROM admin_jobs WHERE kind = 'script' AND provider = ? AND status IN ('queued','running')", (key,)).fetchone()
            if busy:
                raise self.ext.ApiError(409, "busy", "That script is already running.")
            jid, now = _new_id("job"), _now()
            c.execute("INSERT INTO admin_jobs(id, kind, provider, title, status, created_at, created_by, started_at, updated_at, params)"
                      " VALUES (?,?,?,?,?,?,?,?,?,?)", (jid, "script", key, s["title"], "running", now, user["id"], now, now,
                                                        json.dumps({"file": s["file"]})))
        self._start(self._run_script, "admin-script", jid, path, s)
        return jid

    def _run_script(self, jid, path, s):
        self.job_log(jid, "$ python3 %s" % s["file"])
        t0 = time.time()
        status, msg = "failed", None
        try:
            env = dict(os.environ, PYTHONUNBUFFERED="1")
            p = subprocess.Popen([sys.executable, "-u", path], cwd=os.path.dirname(path), stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, env=env, text=True, errors="replace", bufsize=1)
            self.procs[jid] = p
            killer = threading.Timer(float(s.get("timeout", 1800)), p.kill)
            killer.daemon = True
            killer.start()
            for line in p.stdout:
                self.job_log(jid, line.rstrip("\n"))
            rc = p.wait()
            p.stdout.close()
            killer.cancel()
            status = "done" if rc == 0 else "failed"
            msg = "Finished in %.1f s." % (time.time() - t0) if rc == 0 else "Exited with code %d after %.1f s." % (rc, time.time() - t0)
        except Exception as e:
            msg = "Couldn't run the script: %s" % e
        finally:
            self.procs.pop(jid, None)
        self.job_log(jid, msg, "info" if status == "done" else "error")
        with self.store.tx() as c:
            c.execute("UPDATE admin_jobs SET status = CASE WHEN status = 'cancelled' THEN 'cancelled' ELSE ? END, finished_at = ?,"
                      " updated_at = ?, message = ?, errors = ? WHERE id = ?", (status, _now(), _now(), msg, 0 if status == "done" else 1, jid))
        self.flush_logs()

    def start_backup(self, user):
        jid, now = _new_id("job"), _now()
        with self.store.tx() as c:
            c.execute("INSERT INTO admin_jobs(id, kind, provider, title, status, created_at, created_by, started_at, updated_at)"
                      " VALUES (?,?,?,?,?,?,?,?,?)", (jid, "backup", "backup", "Back up database", "running", now, user["id"], now, now))
        self._start(self._run_backup, "admin-backup", jid)
        return jid

    def _run_backup(self, jid):
        os.makedirs(self.backup_dir, mode=0o700, exist_ok=True)
        name = "tripboard-%s.sqlite3" % datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        dest = os.path.join(self.backup_dir, name)
        self.job_log(jid, "Writing a consistent copy of the database to backups/%s ..." % name)
        t0 = time.time()
        try:
            self.store.backup(dest + ".part")
            os.replace(dest + ".part", dest)
            try:
                os.chmod(dest, 0o600)
            except OSError:
                pass
            msg, status = "Backup saved: %s (%s) in %.1f s." % (name, _fmt_bytes(os.path.getsize(dest)), time.time() - t0), "done"
        except Exception as e:
            msg, status = "Backup failed: %s" % e, "failed"
        self.job_log(jid, msg, "info" if status == "done" else "error")
        with self.store.tx() as c:
            c.execute("UPDATE admin_jobs SET status = ?, finished_at = ?, updated_at = ?, message = ? WHERE id = ?",
                      (status, _now(), _now(), msg, jid))
        self.flush_logs()

    def list_backups(self):
        out = []
        if os.path.isdir(self.backup_dir):
            for n in sorted(os.listdir(self.backup_dir), reverse=True):
                if BACKUP_RE.match(n):
                    st = os.stat(os.path.join(self.backup_dir, n))
                    out.append({"name": n, "size": st.st_size, "createdAt": datetime.fromtimestamp(st.st_mtime, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                                "url": "/api/admin/backups/" + n})
        return out


BACKUP_RE = re.compile(r"^tripboard-[0-9]{8}-[0-9]{6}\.sqlite3$")


def _fmt_bytes(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return ("%d %s" if unit == "B" else "%.1f %s") % (n, unit)
        n /= 1024.0


# ───────────────────────────── HTTP routes ─────────────────────────────
_admin = None
ROUTES = []


def route(method, pattern):
    def deco(fn):
        ROUTES.append((method, re.compile("^" + pattern + "$"), fn))
        return fn
    return deco


def init(ext):
    global _admin
    if _admin is not None:
        try:
            _admin.shutdown()
        except Exception:
            pass
    _admin = Admin(ext)


def shutdown():
    global _admin
    if _admin is not None:
        _admin.shutdown()
        _admin = None


def handle(handler, method, path, query, body, user):
    a = _admin
    if a is None:
        return False
    for m, rx, fn in ROUTES:
        mt = rx.match(path)
        if mt and m == method:
            req = Req(a, handler, query, body, user)
            res = fn(req, **mt.groupdict())
            if res is True:
                return True
            status, payload = res if isinstance(res, tuple) else (200, res)
            a.ext.json_response(handler, status, payload)
            return True
    if any(rx.match(path) for _, rx, _ in ROUTES):
        raise a.ext.ApiError(405, "method_not_allowed", "Method not allowed.")
    return False


class Req:
    def __init__(self, admin, handler, query, body, user):
        self.a, self.handler, self.query, self.body, self.user = admin, handler, query, body, user
        self.ApiError = admin.ext.ApiError

    def json(self):
        if not self.body:
            return {}
        ct = (self.handler.headers.get("Content-Type") or "").lower()
        if not ct.startswith("application/json"):
            raise self.ApiError(415, "json_required", "Send JSON with Content-Type: application/json.")
        try:
            d = json.loads(self.body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):
            raise self.ApiError(400, "invalid_json", "The request body is not valid JSON.")
        if not isinstance(d, dict):
            raise self.ApiError(400, "invalid_json", "The request body must be a JSON object.")
        return d

    def bad(self, msg, code="bad_request"):
        return self.ApiError(400, code, msg)


def _bbox_q(req, required=True):
    raw = req.query.get("bbox")
    if not raw:
        if required:
            raise req.bad("Add ?bbox=minLng,minLat,maxLng,maxLat.", "bad_bbox")
        return None
    try:
        return parse_bbox(raw)
    except ValueError as e:
        raise req.bad(str(e), "bad_bbox")


def _lng_clause(b, col="lng"):
    w, s, e, n = b
    if w > e:
        return "(%s >= ? OR %s <= ?)" % (col, col), [w, e]
    return "%s BETWEEN ? AND ?" % col, [w, e]


def _hotel_public(r):
    return {"id": r["id"], "name": r["name"], "lat": r["lat"], "lng": r["lng"], "stars": r["stars"], "brand": r["brand"],
            "url": r["url"], "phone": r["phone"], "priceUsd": r["price_usd"], "priceDate": r["price_date"],
            "images": json.loads(r["images"] or "[]"), "provider": r["provider"], "kind": r["kind"], "address": r["address"],
            "rating": r["rating"], "nameLocal": r["name_local"]}


@route("GET", r"/api/hotels")
def r_public_hotels(req):
    b = _bbox_q(req)
    try:
        limit = max(1, min(500, int(req.query.get("limit") or 200)))
    except ValueError:
        raise req.bad("limit must be a number.")
    req.a.content.ensure_bbox(b, req.user["id"] if req.user else None)
    w, s, e, n = b
    clat = (s + n) / 2
    clng = (w + e) / 2 if w <= e else ((w + e + 360) / 2 if (w + e + 360) / 2 <= 180 else (w + e - 360) / 2)
    k = math.cos(math.radians(clat)) ** 2
    lc, lp = _lng_clause(b)
    # sort=near (the hotel list following the map view): nearest the view's centre first, so a capped answer still
    # covers the middle of the map; default: best rated first.
    order = "" if req.query.get("sort") == "near" else "(stars IS NULL), stars DESC, "
    sql = ("SELECT * FROM hotels WHERE lat BETWEEN ? AND ? AND " + lc +
           " ORDER BY " + order + "((lat - ?) * (lat - ?) + (lng - ?) * (lng - ?) * ?) LIMIT ?")
    with req.a.store.read() as c:
        rows = c.execute(sql, [s, n] + lp + [clat, clat, clng, clng, k, limit]).fetchall()
    return {"hotels": [_hotel_public(r) for r in rows], "count": len(rows), "limit": limit}


@route("GET", r"/api/admin/overview")
def r_overview(req):
    a = req.a
    with a.store.read() as c:
        q = lambda sql, *p: c.execute(sql, p).fetchone()[0]  # noqa: E731
        users, disabled = q("SELECT COUNT(*) FROM users"), q("SELECT COUNT(*) FROM users WHERE disabled = 1")
        plans, versions = q("SELECT COUNT(*) FROM plans"), q("SELECT COUNT(*) FROM plan_versions")
        hotels = q("SELECT COUNT(*) FROM hotels")
        priced = q("SELECT COUNT(*) FROM hotels WHERE price_usd IS NOT NULL")
        photos = q(PHOTOS_SQL)
        by_provider = {r[0]: r[1] for r in c.execute("SELECT provider, COUNT(*) FROM hotels GROUP BY provider")}
        live_hotels = sum(n for p, n in by_provider.items() if p in hp.PROVIDERS)
        jobs = {r[0]: r[1] for r in c.execute("SELECT status, COUNT(*) FROM admin_jobs GROUP BY status")}
        running = c.execute("SELECT * FROM admin_jobs WHERE status = 'running' ORDER BY created_at LIMIT 5").fetchall()
        active7 = q("SELECT COUNT(*) FROM users WHERE COALESCE(last_seen_at, created_at) >= ?",
                    datetime.fromtimestamp(time.time() - 7 * 86400, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S"))
    db = sum(os.path.getsize(a.store.path + sfx) for sfx in ("", "-wal", "-shm") if os.path.exists(a.store.path + sfx))
    try:
        du = shutil.disk_usage(a.data_dir)
        disk = {"free": du.free, "total": du.total}
    except OSError:
        disk = None
    return {
        "version": a.ext.version, "python": platform.python_version(), "uptimeSeconds": int(time.time() - a.ext.started_at),
        "startedAt": datetime.fromtimestamp(a.ext.started_at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "users": users, "disabledUsers": disabled, "activeUsers7d": active7, "plans": plans, "planVersions": versions,
        "hotels": hotels, "hotelsWithPrice": priced, "hotelsWithPhotos": photos, "hotelsLive": live_hotels, "hotelsByProvider": by_provider, "jobs": jobs,
        "running": [a.job_json(r) for r in running], "dbBytes": db, "disk": disk, "dataDir": a.data_dir,
        "allowSignup": a.ext.allow_signup(), "admins": sorted(a.ext.config.admin_emails), "backups": len(a.list_backups()),
        "overpassUrl": overpass_url(), "overpassDelay": overpass_delay(), "amadeus": amadeus_configured(),
        "live": _live_summary(), "guides": _guides_summary(a),
    }


def _live_summary():
    """For the admin status strip and Configuration card: is any live hotel price provider configured?"""
    on = hp.configured()
    return {"on": bool(on), "active": on[0].name if on else None,
            "providers": [{"id": p.id, "name": p.name, "configured": p.configured(), "env": list(p.env)} for p in hp.PROVIDERS.values()]}


def _guides_summary(a):
    """Live guides & photos (server/guide_providers.py): on unless GUIDES=0 or the module is missing."""
    g = getattr(a.ext.app, "guides", None)
    if g is None:
        return {"on": False, "sources": []}
    try:
        provs = [p for p in g.providers() if p.get("enabled")]
    except Exception:
        provs = []
    # Short names for the strip, the main free sources first; Wikidata/Commons (photo credits) goes with Wikipedia.
    first = {"wikivoyage": 0, "wikipedia": 1, "overpass": 2}
    provs = sorted((p for p in provs if p["id"] != "wikidata"), key=lambda p: first.get(p["id"], 9))
    return {"on": True, "sources": [{"overpass": "OpenStreetMap"}.get(p["id"], p["name"]) for p in provs]}


@route("GET", r"/api/admin/providers")
def r_providers(req):
    custom = bool((os.environ.get("OVERPASS_URL") or "").strip())
    return {"providers": [
        {"id": "osm", "name": "OpenStreetMap (free, worldwide, no prices)", "available": True,
         "detail": "Overpass API at %s, %s s between requests%s." % (overpass_url(), overpass_delay(),
                                                                    " (self-hosted)" if custom else " (public instance: be gentle)"),
         "selfHosted": custom},
        {"id": "amadeus", "name": "Amadeus (closed to new users)", "available": amadeus_configured(),
         "detail": ("Using %s." % amadeus_base()) if amadeus_configured() else
         "Amadeus closed self-service sign-ups in July 2026; only existing Enterprise keys (AMADEUS_KEY/AMADEUS_SECRET) work. "
         "For live prices set LITEAPI_KEY or SERPAPI_KEY instead (Server tab)."},
        {"id": "liteapi", "name": "Add photos & details (LiteAPI)", "available": hp.LiteApiProvider.configured(),
         "detail": ("Adds photos, stars, ratings and addresses to the hotels already here (matched by name and distance) and adds "
                    "hotels that are missing. A free sandbox key is enough (its content is real; only its prices are fake). "
                    "Uses %s." % hp.LiteApiProvider.base()) if hp.LiteApiProvider.configured() else
         "Set LITEAPI_KEY on the server (free sandbox key: https://dashboard.liteapi.travel/) to add photos & details."},
        {"id": "import", "name": "Import JSON file", "available": True,
         "detail": "A file shaped like data/hotels-*.json: {checkin, nights, hotels:[{name, lat, lng, stars, totalUsd, perNightUsd, images, url}]}"},
    ]}


def _job_body(req):
    d = req.json()
    try:
        tile_deg = float(d.get("tileDeg") or 0.5)
    except (TypeError, ValueError):
        raise req.bad("tileDeg must be a number.")
    if not (0.05 <= tile_deg <= 10):
        raise req.bad("Tile size must be between 0.05 and 10 degrees.")
    area = d.get("area")
    try:
        area_bboxes(area)
    except (ValueError, TypeError, KeyError) as e:
        raise req.bad(str(e) if isinstance(e, ValueError) else "That area isn't valid.", "bad_area")
    return d, area, tile_deg


@route("POST", r"/api/admin/hotels/estimate")
def r_estimate(req):
    d, area, tile_deg = _job_body(req)
    provider = d.get("provider") or "osm"
    tiles, secs = estimate_job(area, tile_deg, provider)
    warnings = []
    if area.get("type") == "world":
        warnings.append("Whole world: tens of thousands of requests. On the public Overpass instance that's days of continuous "
                        "querying and likely to get your IP throttled. Point OVERPASS_URL at a self-hosted Overpass for this.")
    elif tiles > 400 and provider == "osm" and not (os.environ.get("OVERPASS_URL") or "").strip():
        warnings.append("Large area for the public Overpass instance. Consider a self-hosted Overpass (OVERPASS_URL).")
    if tiles > MAX_TILES_PER_JOB:
        warnings.append("Too many tiles (%d). Use a bigger tile size." % tiles)
    return {"tiles": tiles, "seconds": secs, "warnings": warnings, "bboxes": [list(b) for b in area_bboxes(area)]}


@route("GET", r"/api/admin/jobs")
def r_jobs(req):
    kind = req.query.get("kind")
    sql, p = "SELECT * FROM admin_jobs", []
    if kind:
        kinds = [k for k in kind.split(",") if k]
        sql += " WHERE kind IN (%s)" % ",".join("?" * len(kinds))
        p = kinds
    sql += " ORDER BY created_at DESC LIMIT 200"
    with req.a.store.read() as c:
        rows = c.execute(sql, p).fetchall()
    return {"jobs": [req.a.job_json(r) for r in rows]}


@route("POST", r"/api/admin/jobs")
def r_create_job(req):
    a = req.a
    d = req.json()
    kind = d.get("kind") or "hotels"
    try:
        if kind == "hotels":
            d, area, tile_deg = _job_body(req)
            params = {}
            for k in ("checkIn", "checkOut"):
                if d.get(k):
                    params[k] = str(d[k])[:10]
            if d.get("adults"):
                params["adults"] = max(1, min(9, int(d["adults"])))
            label = str(area.get("label") or area.get("type"))[:120]
            title = str(d.get("title") or "%s · %s" % ({"osm": "OpenStreetMap", "amadeus": "Amadeus", "liteapi": "Photos & details (LiteAPI)"}
                                                      .get(d.get("provider"), "?"), label))[:160]
            jid = a.create_hotel_job(req.user, d.get("provider") or "osm", area, tile_deg, params, title)
        elif kind == "import":
            jid = a.create_import_job(req.user, d.get("filename"), d.get("data"))
        elif kind == "script":
            jid = a.start_script(req.user, d.get("script"))
        elif kind == "backup":
            jid = a.start_backup(req.user)
        else:
            raise req.bad("Unknown job kind.")
    except ValueError as e:
        raise req.bad(str(e), "bad_job")
    a.flush_logs()
    with a.store.read() as c:
        return 201, {"job": a.job_json(a._job_row(c, jid), c, with_log=True)}


@route("GET", r"/api/admin/jobs/(?P<jid>[\w-]+)")
def r_job(req, jid):
    a = req.a
    try:
        since = int(req.query.get("since") or 0)
    except ValueError:
        since = 0
    with a.store.read() as c:
        r = a._job_row(c, jid)
        if r is None:
            raise req.ApiError(404, "not_found", "No such job.")
        j = a.job_json(r, c, since=since, with_log=True)
        j["tileStatus"] = {x[0]: x[1] for x in c.execute("SELECT status, COUNT(*) FROM admin_job_tiles WHERE job_id = ? GROUP BY status", (jid,))}
        j["hotelsInDb"] = c.execute("SELECT COUNT(*) FROM hotels WHERE job_id = ?", (jid,)).fetchone()[0]
    return {"job": j}


@route("POST", r"/api/admin/jobs/(?P<jid>[\w-]+)/(?P<action>pause|resume|cancel|retry)")
def r_job_control(req, jid, action):
    req.a.control(jid, action)
    return r_job(req, jid)


@route("DELETE", r"/api/admin/jobs/(?P<jid>[\w-]+)")
def r_job_delete(req, jid):
    with req.a.store.tx() as c:
        r = req.a._job_row(c, jid)
        if r is None:
            raise req.ApiError(404, "not_found", "No such job.")
        if r["status"] in ("running", "queued"):
            raise req.ApiError(409, "bad_state", "Pause or cancel the job first.")
        c.execute("DELETE FROM admin_job_tiles WHERE job_id = ?", (jid,))
        c.execute("DELETE FROM admin_job_log WHERE job_id = ?", (jid,))
        c.execute("DELETE FROM admin_jobs WHERE id = ?", (jid,))
    return {"ok": True}


def _delete_hotels(c, where, params):
    ids = [r[0] for r in c.execute("SELECT id FROM hotels WHERE " + where, params)]
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        ph = ",".join("?" * len(chunk))
        c.execute("DELETE FROM hotel_refs WHERE hotel_id IN (%s)" % ph, chunk)
        c.execute("DELETE FROM hotels WHERE id IN (%s)" % ph, chunk)
    return len(ids)


def _area_where(area):
    parts, params = [], []
    for b in area_bboxes(area):
        lc, lp = _lng_clause(b)
        parts.append("(lat BETWEEN ? AND ? AND %s)" % lc)
        params += [b[1], b[3]] + lp
    return "(" + " OR ".join(parts) + ")", params


@route("POST", r"/api/admin/jobs/(?P<jid>[\w-]+)/delete-hotels")
def r_job_delete_hotels(req, jid):
    d = req.json()
    scope = d.get("scope") or "area"
    with req.a.store.tx() as c:
        r = req.a._job_row(c, jid)
        if r is None or r["kind"] not in ("hotels", "import"):
            raise req.ApiError(404, "not_found", "No such hotel job.")
        if r["status"] == "running":
            raise req.ApiError(409, "bad_state", "Pause or cancel the job first.")
        if scope == "job":
            n = _delete_hotels(c, "job_id = ?", [jid])
        else:
            area = json.loads(r["area"])
            where, params = _area_where(area)
            if area.get("type") == "circle":
                ids = [x["id"] for x in c.execute("SELECT id, lat, lng FROM hotels WHERE " + where, params) if in_area(area, x["lat"], x["lng"])]
                n = 0
                for i in range(0, len(ids), 500):
                    chunk = ids[i:i + 500]
                    n += _delete_hotels(c, "id IN (%s)" % ",".join("?" * len(chunk)), chunk)
            else:
                n = _delete_hotels(c, where, params)
        c.execute("UPDATE admin_jobs SET message = ? WHERE id = ?", ("%d hotels deleted from this %s." % (n, "import" if scope == "job" else "area"), jid))
    req.a.job_log(jid, "Deleted %d hotels (%s)." % (n, "from this job" if scope == "job" else "inside the job's area"))
    return {"deleted": n}


@route("POST", r"/api/admin/hotels/delete")
def r_delete_area(req):
    d = req.json()
    try:
        b = parse_bbox(d.get("bbox"))
    except (ValueError, TypeError) as e:
        raise req.bad(str(e), "bad_bbox")
    where, params = _area_where({"type": "bbox", "bbox": list(b)})
    if d.get("provider"):
        where += " AND provider = ?"
        params.append(str(d["provider"]))
    with req.a.store.tx() as c:
        n = _delete_hotels(c, where, params)
    return {"deleted": n}


@route("GET", r"/api/admin/coverage")
def r_coverage(req):
    b = _bbox_q(req, required=False) or (-180.0, -90.0, 180.0, 90.0)
    jid = req.query.get("job")
    w, s, e, n = b
    where = "t.status != 'split' AND t.n >= ? AND t.s <= ?"
    p = [s, n]
    if w <= e:
        where += " AND t.e >= ? AND t.w <= ?"
        p += [w, e]
    if jid:
        where += " AND t.job_id = ?"
        p.append(jid)
    else:
        where += " AND t.job_id IN (SELECT id FROM admin_jobs WHERE kind = 'hotels')"
    with req.a.store.read() as c:
        cnt = c.execute("SELECT COUNT(*) FROM admin_job_tiles t WHERE " + where, p).fetchone()[0]
        if cnt <= 4000:
            rows = c.execute("SELECT t.w, t.s, t.e, t.n, t.status, t.found, t.job_id FROM admin_job_tiles t WHERE " + where, p).fetchall()
            tiles = [[r["w"], r["s"], r["e"], r["n"], r["status"], r["found"], r["job_id"]] for r in rows]
            return {"tiles": tiles, "aggregated": False, "count": cnt}
        cell = max(0.5, math.sqrt(max(1e-6, (min(e, 180) - max(w, -180)) * (n - s) / 3000.0)) if w <= e else 6.0)
        rows = c.execute("SELECT CAST((t.w + 180) / ? AS INT) gx, CAST((t.s + 90) / ? AS INT) gy, COUNT(*) total,"
                         " SUM(t.status = 'done') done, SUM(t.status = 'failed') failed, SUM(t.found) found"
                         " FROM admin_job_tiles t WHERE " + where + " GROUP BY gx, gy", [cell, cell] + p).fetchall()
    tiles = []
    for r in rows:
        tw, ts = r["gx"] * cell - 180, r["gy"] * cell - 90
        st = "done" if r["done"] == r["total"] else ("failed" if r["failed"] else ("partial" if r["done"] else "pending"))
        tiles.append([_r6(tw), _r6(ts), _r6(min(180, tw + cell)), _r6(min(90, ts + cell)), st, r["found"], None, r["done"] / float(r["total"])])
    return {"tiles": tiles, "aggregated": True, "count": cnt, "cell": cell}


@route("GET", r"/api/admin/hotels/density")
def r_density(req):
    b = _bbox_q(req)
    try:
        zoom = max(0.0, min(22.0, float(req.query.get("zoom") or 3)))
    except ValueError:
        zoom = 3.0
    w, s, e, n = b
    lc, lp = _lng_clause(b)
    with req.a.store.read() as c:
        if zoom >= 12:
            rows = c.execute("SELECT * FROM hotels WHERE lat BETWEEN ? AND ? AND " + lc + " ORDER BY (stars IS NULL), stars DESC LIMIT 3000",
                             [s, n] + lp).fetchall()
            return {"points": [{"id": r["id"], "lat": r["lat"], "lng": r["lng"], "name": r["name"], "stars": r["stars"],
                                "provider": r["provider"], "price": r["price_usd"], "url": r["url"], "kind": r["kind"]} for r in rows],
                    "clustered": False}
        cell = 360.0 / (2 ** zoom) / 6.0
        rows = c.execute("SELECT CAST((lat + 90) / ? AS INT) gy, CAST((lng + 180) / ? AS INT) gx, COUNT(*) n, AVG(lat) lat, AVG(lng) lng"
                         " FROM hotels WHERE lat BETWEEN ? AND ? AND " + lc + " GROUP BY gy, gx LIMIT 20000",
                         [cell, cell, s, n] + lp).fetchall()
    return {"clusters": [[_r6(r["lng"]), _r6(r["lat"]), r["n"]] for r in rows], "clustered": True, "cell": cell}


PHOTOS_SQL = "SELECT COUNT(*) FROM hotels WHERE images IS NOT NULL AND images NOT IN ('', '[]')"


@route("GET", r"/api/admin/hotels/stats")
def r_hotel_stats(req):
    with req.a.store.read() as c:
        total = c.execute("SELECT COUNT(*) FROM hotels").fetchone()[0]
        by_provider = [dict(provider=r[0], n=r[1]) for r in c.execute("SELECT provider, COUNT(*) FROM hotels GROUP BY provider ORDER BY 2 DESC")]
        by_kind = [dict(kind=r[0] or "?", n=r[1]) for r in c.execute("SELECT kind, COUNT(*) FROM hotels GROUP BY kind ORDER BY 2 DESC LIMIT 12")]
        by_stars = [dict(stars=r[0], n=r[1]) for r in c.execute("SELECT CAST(stars AS INT), COUNT(*) FROM hotels GROUP BY 1 ORDER BY 1")]
        by_job = [dict(job=r[0], title=r[1], n=r[2]) for r in c.execute(
            "SELECT h.job_id, j.title, COUNT(*) FROM hotels h LEFT JOIN admin_jobs j ON j.id = h.job_id GROUP BY h.job_id ORDER BY 3 DESC LIMIT 50")]
        priced = c.execute("SELECT COUNT(*) FROM hotels WHERE price_usd IS NOT NULL").fetchone()[0]
        photos = c.execute(PHOTOS_SQL).fetchone()[0]
        osm_photos = c.execute(PHOTOS_SQL + " AND provider = 'osm'").fetchone()[0]
    live = sum(r["n"] for r in by_provider if r["provider"] in hp.PROVIDERS)
    return {"total": total, "withPrice": priced, "live": live, "withPhotos": photos, "osmWithPhotos": osm_photos, "byProvider": by_provider, "byKind": by_kind, "byStars": by_stars, "byJob": by_job}


@route("GET", r"/api/admin/scripts")
def r_scripts(req):
    with req.a.store.read() as c:
        last = {r["provider"]: req.a.job_json(r) for r in c.execute(
            "SELECT * FROM admin_jobs WHERE kind IN ('script','backup') ORDER BY created_at")}
    return {"scripts": [{"id": k, "title": v["title"], "description": v["description"], "file": v["file"],
                         "available": os.path.isfile(v.get("path") or os.path.join(req.a.root, v["file"])), "last": last.get(k)}
                        for k, v in SCRIPTS.items()], "lastBackup": last.get("backup")}


@route("GET", r"/api/admin/backups")
def r_backups(req):
    return {"backups": req.a.list_backups(), "dir": req.a.backup_dir}


@route("GET", r"/api/admin/backups/(?P<name>[^/]+)")
def r_backup_download(req, name):
    if not BACKUP_RE.match(name):
        raise req.ApiError(404, "not_found", "No such backup.")
    path = os.path.join(req.a.backup_dir, name)
    if not os.path.isfile(path):
        raise req.ApiError(404, "not_found", "No such backup.")
    h = req.handler
    size = os.path.getsize(path)
    h.status_logged = 200
    h.send_response(200)
    h.send_header("Content-Type", "application/vnd.sqlite3")
    h.send_header("Content-Length", str(size))
    h.send_header("Content-Disposition", 'attachment; filename="%s"' % name)
    h.send_header("Cache-Control", "no-store")
    h.security_headers()
    h.end_headers()
    if h.command != "HEAD":
        with open(path, "rb") as f:
            shutil.copyfileobj(f, h.wfile, 64 * 1024)
    return True


@route("DELETE", r"/api/admin/backups/(?P<name>[^/]+)")
def r_backup_delete(req, name):
    path = os.path.join(req.a.backup_dir, name)
    if not BACKUP_RE.match(name) or not os.path.isfile(path):
        raise req.ApiError(404, "not_found", "No such backup.")
    os.remove(path)
    return {"ok": True}


@route("GET", r"/api/admin/users")
def r_users(req):
    a = req.a
    with a.store.read() as c:
        rows = c.execute("SELECT u.id, u.email, u.name, u.emoji, u.color, u.created_at, u.last_seen_at, u.disabled,"
                         " (SELECT COUNT(*) FROM access x WHERE x.user_id = u.id) AS trips,"
                         " (SELECT COUNT(*) FROM plans p WHERE p.owner_id = u.id) AS owned,"
                         " (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS sessions,"
                         " (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_session"
                         " FROM users u ORDER BY u.created_at", (int(time.time()),)).fetchall()
    return {"users": [{"id": r["id"], "email": r["email"], "name": r["name"], "emoji": r["emoji"], "color": r["color"],
                       "createdAt": r["created_at"], "lastSeenAt": _last_seen(r), "disabled": bool(r["disabled"]),
                       "trips": r["trips"], "ownedTrips": r["owned"], "sessions": r["sessions"], "admin": a.ext.is_admin(r),
                       "me": r["id"] == req.user["id"]} for r in rows],
            "allowSignup": a.ext.allow_signup()}


def _last_seen(r):
    """last_seen_at is refreshed at sign-in and once a day; a newer session start counts too."""
    seen = r["last_seen_at"]
    ls = r["last_session"]
    if isinstance(ls, (int, float)):
        ls = datetime.fromtimestamp(ls, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if ls and (not seen or str(ls) > str(seen)):
        return ls
    return seen


def _user_or_404(req, c, uid):
    r = c.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    if r is None:
        raise req.ApiError(404, "not_found", "No such user.")
    return r


@route("PATCH", r"/api/admin/users/(?P<uid>[\w-]+)")
def r_user_patch(req, uid):
    d = req.json()
    if "disabled" not in d:
        raise req.bad("Nothing to change.")
    on = bool(d["disabled"])
    if uid == req.user["id"] and on:
        raise req.ApiError(409, "self", "You can't turn off your own account.")
    with req.a.store.tx() as c:
        _user_or_404(req, c, uid)
        c.execute("UPDATE users SET disabled = ? WHERE id = ?", (1 if on else 0, uid))
        if on:
            c.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))
    req.a.log.info("admin %s %s user %s", req.user["email"], "disabled" if on else "enabled", uid)
    return {"ok": True, "disabled": on}


@route("POST", r"/api/admin/users/(?P<uid>[\w-]+)/reset")
def r_user_reset(req, uid):
    if uid == req.user["id"]:
        raise req.ApiError(409, "self", "Change your own password from your profile in the trip app.")
    alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    pw = "-".join("".join(secrets.choice(alphabet) for _ in range(4)) for _ in range(4))
    h = req.a.ext.hash_password(pw)
    with req.a.store.tx() as c:
        u = _user_or_404(req, c, uid)
        c.execute("UPDATE users SET pw_hash = ? WHERE id = ?", (h, uid))
        c.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))
    req.a.log.info("admin %s reset the password of user %s", req.user["email"], uid)
    return {"ok": True, "email": u["email"], "password": pw,
            "note": "Shown once. Their other sessions were signed out. Ask them to change it from their profile."}


@route("GET", r"/api/admin/settings")
def r_settings(req):
    return {"allowSignup": req.a.ext.allow_signup(), "allowSignupDefault": req.a.ext.config.allow_signup}


@route("PATCH", r"/api/admin/settings")
def r_settings_patch(req):
    d = req.json()
    if "allowSignup" in d:
        req.a.ext.set_allow_signup(bool(d["allowSignup"]))
    return r_settings(req)


# ───────────────────────────── live prices routes ─────────────────────────────
def _live_call(req, d, user_key, provider=None, fresh=False):
    try:
        q = parse_live_query(d)
    except ValueError as e:
        raise req.bad(str(e), "bad_query")
    try:
        return req.a.live.lookup(q, user_key=user_key, provider=provider, fresh=fresh)
    except LimitExceeded as e:
        raise req.ApiError(429, "rate_limited", "Too many hotel price lookups. Try again in %d minutes." % max(1, (e.retry_after + 59) // 60),
                           retryAfter=e.retry_after)


@route("GET", r"/api/hotels/live")
def r_hotels_live(req):
    admin = req.a.ext.is_admin(req.user)
    provider = req.query.get("provider") if admin else None
    return _live_call(req, req.query, req.user["id"], provider, fresh=admin and req.query.get("fresh") == "1")


def _live_status(a):
    provs = [{"id": p.id, "name": p.name, "configured": p.configured(), "env": list(p.env), "signup": p.signup, "detail": p.detail(),
              "priced": True, "inOrder": p.id in hp.order()} for p in hp.PROVIDERS.values()]
    provs.append({"id": "osm", "name": "OpenStreetMap (no key, no prices)", "configured": True, "env": [], "signup": None, "priced": False,
                  "inOrder": True, "detail": ("Fallback: hotels already in the database near the stop, topped up with one Overpass query per area "
                                              "(%s)." % overpass_url()) if live_osm_enabled() else
                  "Fallback: hotels already in the database near the stop (on-demand Overpass is off: HOTEL_LIVE_OSM=0)."})
    hours = _env_num("HOTEL_LIVE_REFRESH_HOURS", 0, 0, 24 * 30)
    return {"providers": provs, "order": hp.order() + ["osm"], "active": (hp.configured()[0].id if hp.configured() else "osm"),
            "ttlHours": live_ttl_seconds() / 3600, "userLimit": int(_env_num("HOTEL_LIVE_USER_LIMIT", 20, 0, 1e6)),
            "globalLimit": int(_env_num("HOTEL_LIVE_GLOBAL_LIMIT", 200, 0, 1e7)),
            "lookupsLastHour": a.live.limits.count("global"), "cache": a.live.cache_stats(),
            "refresh": dict(a.live.refresh_state, everyHours=hours, enabled=hours > 0, upcomingStops=len(a.live.trip_queries())),
            "content": a.content.status()}


@route("GET", r"/api/admin/live")
def r_live_status(req):
    return _live_status(req.a)


@route("POST", r"/api/admin/live/test")
def r_live_test(req):
    d = req.json()
    prov = d.get("provider") or None
    if prov and prov not in hp.PROVIDERS and prov != "osm":
        raise req.bad("Unknown provider.")
    t0 = time.time()
    res = _live_call(req, d, None, prov, fresh=bool(d.get("fresh")))
    res["ms"] = int((time.time() - t0) * 1000)
    return res


@route("DELETE", r"/api/admin/live/cache")
def r_live_cache_clear(req):
    n = req.a.live.cache_clear()
    req.a.log.info("admin %s cleared the live hotel cache (%d entries)", req.user["email"], n)
    return {"ok": True, "deleted": n}


@route("POST", r"/api/admin/live/refresh")
def r_live_refresh(req):
    a = req.a
    if a.live.refresh_state["running"]:
        return 409, {"error": "A refresh is already running.", "code": "busy"}
    a._start(a.live.refresh_trips, "hotel-live-refresh-now")
    return 202, {"ok": True, "refresh": dict(a.live.refresh_state, running=True)}


# ───────────────────────────── Xotelo locations (admin) ─────────────────────────────
@route("GET", r"/api/admin/xotelo/locations")
def r_xotelo_locations(req):
    return req.a.content.locations()


@route("POST", r"/api/admin/xotelo/locations")
def r_xotelo_location_set(req):
    d = req.json()
    lat, lng = _num(d.get("lat"), -90, 90), _num(d.get("lng"), -180, 180)
    try:
        lid = req.a.content.set_location(d.get("location"), d.get("name"), lat, lng)
    except ValueError as e:
        raise req.bad(str(e), "bad_location")
    req.a.log.info("admin %s set a TripAdvisor location (%s)", req.user["email"], hp.parse_location_key(d.get("location")))
    return 201, dict(req.a.content.locations(), id=lid)


@route("DELETE", r"/api/admin/xotelo/locations/(?P<lid>\d+)")
def r_xotelo_location_delete(req, lid):
    if not req.a.content.delete_location(int(lid)):
        raise req.ApiError(404, "not_found", "No such location.")
    return req.a.content.locations()
