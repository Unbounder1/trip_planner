"""Hotel photos & details (and Xotelo prices) on top of the `hotels` table. Used by admin_jobs.py. Stdlib only.

Why: most rows in `hotels` come from OpenStreetMap (names and coordinates, no photos). Two free sources add photos,
stars and ratings, and are merged INTO the existing rows (OSM rows are kept, never duplicated when names match):

    liteapi  LiteAPI hotel content (GET /data/hotels; real data even with a free sandbox key). Fetched per area cell
             (CELL_DEG grid) when the trip app asks /api/hotels?bbox= for a small area, cached HOTEL_CONTENT_TTL_DAYS
             (30). Also an admin job ("Add photos & details (LiteAPI)").
    xotelo   Xotelo /list for a TripAdvisor location (gNNN): up to XOTELO_LIST_MAX (300) hotels with a photo, a
             rating and coordinates, cached 7 days. The location comes from an admin mapping (area_locations,
             source 'admin'), else Wikidata (a city's TripAdvisor ID, P3134); results and misses are cached 7 days.
             Xotelo /rates gives live per-night offers (Booking.com, Agoda, ...) for those hotels: see `xotelo_live`.

Matching (`match_score`): names are folded (accents, case, full-width), common words (hotel, inn, 酒店, 宾馆, ...)
are dropped, Latin words are tokens and CJK runs become character pairs; the score is token overlap. A strong match
(>= 0.65) may be up to MATCH_STRONG_M (400 m) away, a weaker one (>= 0.34) up to MATCH_WEAK_M (150 m). The nearest
best-scoring row that the same source hasn't already claimed wins; otherwise the hotel is inserted as a new row
(provider = source, ext_id = the source's id).

Environment (all optional)
    HOTEL_CONTENT=0               turns the on-read enrichment off (admin jobs still work)
    HOTEL_CONTENT_TTL_DAYS        LiteAPI area cells are re-fetched after this many days (default 30)
    HOTEL_CONTENT_USER_LIMIT      on-read content fetches per user per hour (default 30)
    HOTEL_CONTENT_GLOBAL_LIMIT    on-read content fetches per hour for the whole server (default 300)
    XOTELO_LIST_MAX               hotels listed per TripAdvisor location (default 300)
    XOTELO_RATES_PER_REQUEST      hotels priced per live lookup (default 25)
    XOTELO_RATE_PER_SEC           Xotelo /rates calls per second, server-wide (default 2)
    XOTELO_HOURLY_LIMIT           Xotelo /rates calls per hour, server-wide (default 600)
    XOTELO_WAIT                   seconds a live lookup may take before answering with `pending` (default 4)
"""
import json
import math
import os
import re
import secrets
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor, wait as futures_wait
from datetime import datetime, timezone

import hotel_providers as hp

CELL_DEG = 0.25
MAX_AREA_KM = 60.0
LOCATION_TTL = 7 * 86400
XOTELO_LIST_TTL = 7 * 86400
XOTELO_RATE_TTL = 6 * 3600
MATCH_STRONG, MATCH_WEAK = 0.65, 0.34
MATCH_STRONG_M, MATCH_WEAK_M = 400.0, 150.0
CROSS_SCRIPT_M = 35.0   # same building: a Chinese-only OSM name and an English provider name, nothing else that close


def _is_cjk(ch):
    o = ord(ch)
    return 0x3040 <= o <= 0x30FF or 0x3400 <= o <= 0x9FFF or 0xAC00 <= o <= 0xD7AF or 0xF900 <= o <= 0xFAFF


def cross_script(a, b):
    """True when one name is mostly CJK and the other has no CJK at all (so name similarity can't work)."""
    def cjk_share(x):
        x = [ch for ch in str(x or "") if not ch.isspace()]
        return (sum(1 for ch in x if _is_cjk(ch)) / len(x)) if x else 0.0
    sa, sb = cjk_share(a), cjk_share(b)
    return (sa >= 0.5 and sb == 0) or (sb >= 0.5 and sa == 0)
ADMIN_LOCATION_KM = 60.0   # an admin mapping covers stops this close to its point
CACHED_LOCATION_KM = 30.0  # a cached Wikidata answer (or miss) covers stops this close

SCHEMA = """
CREATE TABLE IF NOT EXISTS hotel_content_cells (
  provider TEXT NOT NULL, cell TEXT NOT NULL, fetched_at REAL NOT NULL, count INTEGER NOT NULL DEFAULT 0, error TEXT,
  PRIMARY KEY (provider, cell));
CREATE TABLE IF NOT EXISTS area_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, lat REAL NOT NULL, lng REAL NOT NULL, location_key TEXT,
  source TEXT NOT NULL, ref TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS area_locations_geo ON area_locations(lat, lng);
"""


def _env_num(name, default, lo=None, hi=None):
    try:
        v = float(os.environ.get(name))
    except (TypeError, ValueError):
        return default
    if not math.isfinite(v) or (lo is not None and v < lo) or (hi is not None and v > hi):
        return default
    return v


def enabled():
    return (os.environ.get("HOTEL_CONTENT") or "1").strip().lower() not in ("0", "false", "no", "off")


def content_ttl():
    return _env_num("HOTEL_CONTENT_TTL_DAYS", 30.0, 0, 3650) * 86400


def _now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def haversine_m(lat1, lng1, lat2, lng2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371008.8 * math.asin(min(1.0, math.sqrt(a)))


# ───────────────────────────── name matching ─────────────────────────────
STOP_WORDS = {"hotel", "hotels", "the", "a", "an", "and", "by", "of", "at", "hostel", "hostels", "motel", "resort", "resorts", "inn",
              "suites", "suite", "apartment", "apartments", "apartmenthotel", "guest", "house", "guesthouse", "homestay", "lodge", "b",
              "bnb", "boutique", "residence", "residences", "serviced", "international", "hôtel", "hotell", "albergo", "hostal", "&"}
# Longest first, so 大酒店 goes before 酒店.
CJK_STOP = sorted(["大酒店", "国际酒店", "酒店", "宾馆", "饭店", "大饭店", "旅馆", "旅店", "客栈", "公寓", "民宿", "青年旅舍", "青年旅馆", "旅舍",
                   "招待所", "度假村", "精品", "连锁", "分店", "店", "ホテル", "旅館", "호텔"], key=len, reverse=True)
_CJK = re.compile(r"[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]+")


def name_tokens(name):
    """Folded tokens of a hotel name: Latin/digit words minus STOP_WORDS, CJK runs as character pairs."""
    s = unicodedata.normalize("NFKC", str(name or ""))
    s = unicodedata.normalize("NFKD", s).lower()
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = unicodedata.normalize("NFKC", s)
    for w in CJK_STOP:
        s = s.replace(w, " ")
    toks = set()
    for run in _CJK.findall(s):
        if len(run) == 1:
            toks.add(run)
        toks.update(run[i:i + 2] for i in range(len(run) - 1))
    latin = _CJK.sub(" ", s)
    latin = re.sub(r"[^\w\s]", " ", latin, flags=re.UNICODE).replace("_", " ")
    toks.update(t for t in latin.split() if t not in STOP_WORDS)
    return toks


def name_score(a, b):
    """0..1 similarity of two hotel names (token overlap; a name contained in the other scores 0.8)."""
    ta, tb = name_tokens(a), name_tokens(b)
    if not ta or not tb:
        ra, rb = str(a or "").strip().lower(), str(b or "").strip().lower()
        return 1.0 if ra and ra == rb else 0.0
    inter = len(ta & tb)
    if not inter:
        return 0.0
    jac = inter / float(len(ta | tb))
    small = ta if len(ta) <= len(tb) else tb
    contained = inter == len(small) and (len(small) >= 2 or len(next(iter(small))) >= 4)
    return max(jac, 0.8 if contained else 0.0)


def match_score(item, row):
    """Best score between a source hotel's name and a stored row's name / local name."""
    return max(name_score(item.get("name"), row["name"]), name_score(item.get("name"), row["name_local"]) if row["name_local"] else 0.0)


def is_match(score, meters):
    return (score >= MATCH_STRONG and meters <= MATCH_STRONG_M) or (score >= MATCH_WEAK and meters <= MATCH_WEAK_M)


# ───────────────────────────── merge into `hotels` ─────────────────────────────
FILL = ("stars", "rating", "url", "address", "brand", "images")


def _empty(v):
    return v in (None, "", [], "[]")


def merge_content(c, provider, items, job_id=None):
    """Merge normalized hotels from a content source into `hotels` inside transaction `c`. Returns (new, updated)."""
    new = updated = 0
    now = _now_iso()
    for it in items:
        row, same = None, False
        ref = c.execute("SELECT hotel_id FROM hotel_refs WHERE provider = ? AND ext_id = ?", (provider, it["ext_id"])).fetchone()
        if ref:
            row = c.execute("SELECT * FROM hotels WHERE id = ?", (ref["hotel_id"],)).fetchone()
        if row is None:
            dlat = MATCH_STRONG_M / 111000.0
            dlng = dlat / max(0.05, math.cos(math.radians(it["lat"])))
            best, cross = None, []
            for cand in c.execute("SELECT * FROM hotels WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?",
                                  (it["lat"] - dlat, it["lat"] + dlat, it["lng"] - dlng, it["lng"] + dlng)):
                m = haversine_m(it["lat"], it["lng"], cand["lat"], cand["lng"])
                sc = match_score(it, cand)
                if not is_match(sc, m):
                    # Names in different scripts ("城市便捷酒店" vs "City Comfort Inn") can't be compared: remember
                    # very close ones; used only when exactly one sits within CROSS_SCRIPT_M (see below).
                    if m <= CROSS_SCRIPT_M and cross_script(it.get("name"), cand["name"]) and not (cand["name_local"] and not cross_script(it.get("name"), cand["name_local"])):
                        cross.append((m, cand))
                    continue
                if c.execute("SELECT 1 FROM hotel_refs WHERE provider = ? AND hotel_id = ? AND ext_id != ?",
                             (provider, cand["id"], it["ext_id"])).fetchone():
                    continue  # already the match of another hotel from this source
                key = (-sc, m)
                if best is None or key < best[0]:
                    best = (key, cand)
            if best is None and len(cross) == 1:
                cand = cross[0][1]
                if not c.execute("SELECT 1 FROM hotel_refs WHERE provider = ? AND hotel_id = ? AND ext_id != ?",
                                 (provider, cand["id"], it["ext_id"])).fetchone():
                    best = ((0, cross[0][0]), cand)
            row = best[1] if best else None
        else:
            same = row["provider"] == provider and row["ext_id"] == it["ext_id"]
        vals = {"stars": it.get("stars"), "rating": it.get("rating"), "url": it.get("url"), "address": it.get("address"),
                "brand": it.get("brand"), "images": json.dumps(it.get("images") or [])}
        if row is None:
            hid = "h_%s" % secrets.token_urlsafe(9).replace("-", "x").replace("_", "y")
            c.execute("INSERT INTO hotels(id, provider, ext_id, name, name_local, kind, lat, lng, stars, rating, brand, url, phone, address,"
                      " price_usd, price_date, images, job_id, created_at, updated_at) VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,NULL,?,NULL,NULL,?,?,?,?)",
                      (hid, provider, it["ext_id"], it["name"], it.get("kind") or "hotel", it["lat"], it["lng"], vals["stars"], vals["rating"],
                       vals["brand"], vals["url"], vals["address"], vals["images"], job_id, now, now))
            new += 1
        else:
            hid = row["id"]
            ch = {}
            for k in FILL:
                nv = vals[k]
                if _empty(nv):
                    continue
                if (same or _empty(row[k])) and nv != row[k]:
                    ch[k] = nv
            if same and it.get("name") and it["name"] != row["name"]:
                ch["name"] = it["name"]
            if ch:
                ch["updated_at"] = now
                c.execute("UPDATE hotels SET %s WHERE id = ?" % ", ".join("%s = ?" % k for k in ch), list(ch.values()) + [hid])
                updated += 1
        c.execute("INSERT OR REPLACE INTO hotel_refs(provider, ext_id, hotel_id) VALUES (?,?,?)", (provider, it["ext_id"], hid))
    return new, updated


# ───────────────────────────── area cells ─────────────────────────────
def area_km(b):
    w, s, e, n = b
    h = (n - s) * 111.2
    wd = (e - w) * 111.2 * math.cos(math.radians((s + n) / 2))
    return max(h, wd)


def cells_for_bbox(b, deg=CELL_DEG):
    w, s, e, n = b
    if w > e:
        return []
    out = []
    for iy in range(int(math.floor(s / deg)), int(math.floor((n - 1e-9) / deg)) + 1):
        for ix in range(int(math.floor(w / deg)), int(math.floor((e - 1e-9) / deg)) + 1):
            out.append((iy, ix))
    return out


def cell_bounds(cell, deg=CELL_DEG):
    iy, ix = cell
    return (ix * deg, iy * deg, (ix + 1) * deg, (iy + 1) * deg)


def cell_id(cell):
    return "%d,%d" % cell


# ───────────────────────────── the service ─────────────────────────────
class ContentService:
    def __init__(self, admin, limits, limit_exceeded):
        self.a = admin
        self.store = admin.store
        self.log = admin.log
        self.limits, self.LimitExceeded = limits, limit_exceeded
        self.lock = threading.RLock()  # RLock: a Future's done-callback may run in the submitting thread
        self.inflight = {}             # task key -> threading.Thread / Future
        self.pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="xotelo-rates")
        self.rate_lock = threading.Lock()
        self.rate_next = 0.0
        self.rate_calls = 0
        self.stats = {"liteCells": 0, "xoteloLists": 0, "xoteloRates": 0, "errors": 0}
        c = self.store.connect()
        try:
            c.executescript(SCHEMA)
        finally:
            c.close()

    def shutdown(self):
        try:
            self.pool.shutdown(wait=False, cancel_futures=True)
        except TypeError:  # Python < 3.9
            self.pool.shutdown(wait=False)

    # ── limits ──
    def _limit(self, user_key):
        if user_key:
            self.limits.check_and_hit("content:u:" + user_key, int(_env_num("HOTEL_CONTENT_USER_LIMIT", 30, 0, 1e6)))
        self.limits.check_and_hit("content:global", int(_env_num("HOTEL_CONTENT_GLOBAL_LIMIT", 300, 0, 1e7)))

    # ── cell bookkeeping ──
    def _fresh(self, provider, cell, ttl):
        with self.store.read() as c:
            r = c.execute("SELECT fetched_at FROM hotel_content_cells WHERE provider = ? AND cell = ?", (provider, cell)).fetchone()
        return r is not None and r["fetched_at"] > time.time() - ttl

    def _mark(self, provider, cell, count, error=None, retry_s=None):
        at = time.time()
        if error is not None:  # retry failures after `retry_s` (default 1 h), not after the full TTL
            ttl = content_ttl() if provider == "liteapi" else XOTELO_LIST_TTL
            at = time.time() - ttl + (retry_s or 3600)
        with self.store.tx() as c:
            c.execute("INSERT OR REPLACE INTO hotel_content_cells(provider, cell, fetched_at, count, error) VALUES (?,?,?,?,?)",
                      (provider, cell, at, count, error))

    def _run_once(self, key, fn, *args):
        """Start fn(*args) in a thread unless the same task is already running. Returns the thread."""
        with self.lock:
            t = self.inflight.get(key)
            if t is not None and t.is_alive():
                return t

            def run():
                try:
                    fn(*args)
                except Exception:
                    self.stats["errors"] += 1
                    self.log.exception("hotel content: %s failed", key)
                finally:
                    with self.lock:
                        if self.inflight.get(key) is threading.current_thread():
                            self.inflight.pop(key, None)
            t = threading.Thread(target=run, name="hotel-content", daemon=True)
            self.inflight[key] = t
            t.start()
            return t

    # ── LiteAPI content per cell ──
    def fetch_lite_cell(self, cell):
        w, s, e, n = cell_bounds(cell)
        clat, clng = (s + n) / 2, (w + e) / 2
        radius = haversine_m(clat, clng, n, e) * 1.02
        try:
            items, _total = hp.hotels_in_area(clat, clng, radius, limit=int(_env_num("LITEAPI_CONTENT_MAX", 1000, 1, 10000)), timeout=20)
        except hp.ProviderError as ex:
            self.stats["errors"] += 1
            self.log.warning("hotel content: LiteAPI cell %s failed: %s", cell_id(cell), ex)
            self._mark("liteapi", cell_id(cell), 0, str(ex)[:200])
            return 0
        items = [h for h in items if s <= h["lat"] < n and w <= h["lng"] < e]
        with self.store.tx() as c:
            merge_content(c, "liteapi", items)
        self._mark("liteapi", cell_id(cell), len(items))
        self.stats["liteCells"] += 1
        return len(items)

    # ── on read: make sure a small area has photos & details ──
    def ensure_bbox(self, b, user_key=None, wait=2.5):
        """Called by GET /api/hotels?bbox=. Starts background fetches for missing content in a small area and waits up
        to `wait` seconds for them. Never raises."""
        if not enabled():
            return 0
        try:
            if b[0] > b[2] or area_km(b) > MAX_AREA_KM:
                return 0
            tasks = []
            if hp.LiteApiProvider.configured():
                ttl = content_ttl()
                for cell in cells_for_bbox(b):
                    if not self._fresh("liteapi", cell_id(cell), ttl):
                        tasks.append(("liteapi:" + cell_id(cell), self.fetch_lite_cell, (cell,)))
            if hp.PROVIDERS["xotelo"].configured():
                loc = self.resolve_location(None, (b[1] + b[3]) / 2, (b[0] + b[2]) / 2, allow_lookup=False)
                if loc and not self._fresh("xotelo", loc[0], XOTELO_LIST_TTL):
                    tasks.append(("xotelo:" + loc[0], self.fetch_xotelo_list, (loc[0],)))
            threads = []
            for key, fn, args in tasks:
                with self.lock:
                    running = key in self.inflight and self.inflight[key].is_alive()
                if not running:
                    try:
                        self._limit(user_key)
                    except self.LimitExceeded:
                        continue
                threads.append(self._run_once(key, fn, *args))
            end = time.time() + wait
            for t in threads:
                t.join(max(0.0, end - time.time()))
            return len(threads)
        except Exception:
            self.log.exception("hotel content: ensure_bbox failed")
            return 0

    # ── TripAdvisor locations (for Xotelo) ──
    def _nearest(self, c, lat, lng, km, where, params=()):
        d = km / 111.0
        rows = c.execute("SELECT * FROM area_locations WHERE lat BETWEEN ? AND ? AND " + where, (lat - d, lat + d) + tuple(params)).fetchall()
        rows = [(haversine_m(lat, lng, r["lat"], r["lng"]), r) for r in rows]
        rows = [x for x in rows if x[0] <= km * 1000]
        return min(rows, key=lambda x: x[0])[1] if rows else None

    def resolve_location(self, name, lat, lng, allow_lookup=True):
        """(location_key, label) for a place, or None. Admin mapping, then the 7-day cache, then Wikidata."""
        now = time.time()
        with self.store.read() as c:
            r = self._nearest(c, lat, lng, ADMIN_LOCATION_KM, "source = 'admin' AND location_key IS NOT NULL")
            if r:
                return r["location_key"], r["name"]
            r = self._nearest(c, lat, lng, CACHED_LOCATION_KM, "source IN ('wikidata', 'miss') AND updated_at > ?", (now - LOCATION_TTL,))
        if r:
            return (r["location_key"], r["name"]) if r["source"] == "wikidata" else None
        if not allow_lookup or not name:
            return None
        clean = re.sub(r"\s+", " ", str(name)).strip()
        tries = [clean] + [p.strip() for p in re.split(r"[·,(/|–-]", clean) if p.strip() and p.strip() != clean][:2]
        found = None
        try:
            for t in tries:
                found = hp.wikidata_location_key(t, lat, lng, timeout=4)
                if found:
                    break
        except hp.ProviderError as ex:
            self.log.warning("hotel content: Wikidata lookup for %r failed: %s", clean, ex)
            return None  # not cached: try again next time
        with self.store.tx() as c:
            if found:
                c.execute("INSERT INTO area_locations(name, lat, lng, location_key, source, ref, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                          (found[2], lat, lng, found[0], "wikidata", found[1], now, now))
            else:
                c.execute("INSERT INTO area_locations(name, lat, lng, location_key, source, ref, created_at, updated_at) VALUES (?,?,?,NULL,?,NULL,?,?)",
                          (clean[:80], lat, lng, "miss", now, now))
        return (found[0], found[2]) if found else None

    def locations(self):
        now = time.time()
        with self.store.read() as c:
            rows = c.execute("SELECT * FROM area_locations WHERE source = 'admin' OR updated_at > ? ORDER BY source, name",
                             (now - LOCATION_TTL,)).fetchall()
            lists = {r["cell"]: r for r in c.execute("SELECT * FROM hotel_content_cells WHERE provider = 'xotelo'")}
        out = []
        for r in rows:
            lr = lists.get(r["location_key"]) if r["location_key"] else None
            out.append({"id": r["id"], "name": r["name"], "lat": r["lat"], "lng": r["lng"], "locationKey": r["location_key"], "source": r["source"],
                        "ref": r["ref"], "updatedAt": datetime.fromtimestamp(r["updated_at"], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "hotels": lr["count"] if lr else None, "listError": lr["error"] if lr else None})
        return {"locations": [x for x in out if x["source"] != "miss"], "needed": [x for x in out if x["source"] == "miss"]}

    def set_location(self, text, name=None, lat=None, lng=None):
        """Admin mapping from a pasted TripAdvisor URL or gNNN. Without coordinates they are taken from the location's
        hotels on Xotelo (median). Raises ValueError with a user-facing message."""
        key = hp.parse_location_key(text)
        if not key:
            raise ValueError("Paste the city's TripAdvisor URL or its location id (like g294217).")
        name = (re.sub(r"\s+", " ", str(name or "")).strip() or hp.location_name_from_url(text) or key)[:80]
        if lat is None or lng is None:
            try:
                items, _ = hp.PROVIDERS["xotelo"].list(key, limit=30, timeout=10)
            except hp.ProviderError as ex:
                raise ValueError("Xotelo didn't answer for %s (%s). Add the coordinates by hand or try again." % (key, ex))
            if not items:
                raise ValueError("Xotelo has no hotels for %s. Check the location id." % key)
            lats, lngs = sorted(h["lat"] for h in items), sorted(h["lng"] for h in items)
            lat, lng = lats[len(lats) // 2], lngs[len(lngs) // 2]
        now = time.time()
        with self.store.tx() as c:
            # The mapping replaces cached answers and misses nearby.
            d = CACHED_LOCATION_KM / 111.0
            for r in c.execute("SELECT * FROM area_locations WHERE source != 'admin' AND lat BETWEEN ? AND ?", (lat - d, lat + d)).fetchall():
                if haversine_m(lat, lng, r["lat"], r["lng"]) <= ADMIN_LOCATION_KM * 1000:
                    c.execute("DELETE FROM area_locations WHERE id = ?", (r["id"],))
            c.execute("DELETE FROM area_locations WHERE source = 'admin' AND location_key = ?", (key,))
            cur = c.execute("INSERT INTO area_locations(name, lat, lng, location_key, source, ref, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                            (name, lat, lng, key, "admin", None, now, now))
            return cur.lastrowid

    def delete_location(self, lid):
        with self.store.tx() as c:
            return c.execute("DELETE FROM area_locations WHERE id = ?", (lid,)).rowcount

    # ── Xotelo hotel list ──
    def fetch_xotelo_list(self, key, max_n=None, first_page_only=False):
        """Hotels of a TripAdvisor location into `hotels` (provider 'xotelo'). Returns how many were listed."""
        max_n = int(max_n or _env_num("XOTELO_LIST_MAX", 300, 1, 5000))
        prov = hp.PROVIDERS["xotelo"]
        got, offset = 0, 0
        while got < max_n:
            page = min(100, max_n - got)
            try:
                items, total = prov.list(key, limit=page, offset=offset, timeout=8)
            except hp.ProviderError as ex:
                self.stats["errors"] += 1
                self.log.warning("hotel content: Xotelo list %s failed: %s", key, ex)
                if not got:
                    self._mark("xotelo", key, 0, str(ex)[:200])
                break
            with self.store.tx() as c:
                merge_content(c, "xotelo", items)
            got += len(items)
            offset += page
            if first_page_only or len(items) < page or offset >= total:
                break
        if got and not first_page_only:
            self._mark("xotelo", key, got)
            self.stats["xoteloLists"] += 1
        return got

    def _xotelo_near(self, q):
        dlat = q.radius_km / 111.0
        dlng = dlat / max(0.05, math.cos(math.radians(q.lat)))
        with self.store.read() as c:
            rows = c.execute("SELECT h.*, r.ext_id AS xkey FROM hotel_refs r JOIN hotels h ON h.id = r.hotel_id WHERE r.provider = 'xotelo'"
                             " AND h.lat BETWEEN ? AND ? AND h.lng BETWEEN ? AND ?",
                             (q.lat - dlat, q.lat + dlat, q.lng - dlng, q.lng + dlng)).fetchall()
        out = []
        for r in rows:
            m = haversine_m(q.lat, q.lng, r["lat"], r["lng"])
            if m <= q.radius_km * 1000:
                out.append((m, r))
        # Best-rated first, then nearest
        out.sort(key=lambda x: (-(x[1]["rating"] or 0), x[0]))
        return [r for _, r in out]

    # ── Xotelo rates ──
    @staticmethod
    def rate_key(hotel_key, q):
        return "xotelo|%s|%s|%s|%d|%s" % (hotel_key, q.checkin, q.checkout, q.adults, q.currency)

    def _rate_cached(self, key):
        with self.store.read() as c:
            return c.execute("SELECT result, created_at FROM hotel_live_cache WHERE key = ? AND created_at > ?",
                             (key, time.time() - XOTELO_RATE_TTL)).fetchone()

    def _rate_slot(self):
        """Server-wide spacing (XOTELO_RATE_PER_SEC) and hourly cap for /rates. False when the hour's budget is used."""
        try:
            self.limits.check_and_hit("xotelo:rates", int(_env_num("XOTELO_HOURLY_LIMIT", 600, 0, 1e6)))
        except self.LimitExceeded:
            return False
        gap = 1.0 / max(0.1, _env_num("XOTELO_RATE_PER_SEC", 2.0, 0.1, 50))
        with self.rate_lock:
            now = time.time()
            at = max(now, self.rate_next)
            self.rate_next = at + gap
        if at > now:
            time.sleep(at - now)
        return True

    def _fetch_rate(self, hotel_key, q, key):
        if self.a.stopping.is_set() or not self._rate_slot():
            return None
        try:
            offers = hp.PROVIDERS["xotelo"].rates(hotel_key, q.checkin, q.checkout, q.adults, q.currency, timeout=6)
        except hp.ProviderError as ex:
            self.stats["errors"] += 1
            self.log.warning("hotel content: Xotelo rates %s failed: %s", hotel_key, ex)
            return None
        self.stats["xoteloRates"] += 1
        with self.store.tx() as c:
            c.execute("INSERT OR REPLACE INTO hotel_live_cache(key, provider, query, result, count, created_at, hits) VALUES (?,?,?,?,?,?,0)",
                      (key, "xotelo", json.dumps(dict(q.as_dict(), hotel=hotel_key)), json.dumps(offers), len(offers), time.time()))
        return offers

    def xotelo_live(self, q, user_key=None, budget=None):
        """Live per-night offers for the best-rated Xotelo hotels in the query's circle.
        Returns (hotels, pending, oldest_cached_at, all_cached). Raises hp.ProviderError (try the next provider) or
        LimitExceeded (the caller's own limit)."""
        budget = _env_num("XOTELO_WAIT", 4.0, 0, 30) if budget is None else budget
        deadline = time.time() + budget  # the whole lookup (location, list, rates); the trip app gives up after 6 s
        if q.currency not in hp.XOTELO_CURRENCIES:
            raise hp.ProviderError("doesn't price in %s" % q.currency)
        loc = self.resolve_location(q.q, q.lat, q.lng)
        if not loc:
            raise hp.ProviderError("needs a TripAdvisor location for %s (Admin → Server → Xotelo locations)" % (q.q or "this area"))
        key = loc[0]
        cands = self._xotelo_near(q)
        if not self._fresh("xotelo", key, XOTELO_LIST_TTL):
            if not cands:
                self.fetch_xotelo_list(key, first_page_only=True)
                cands = self._xotelo_near(q)
            self._run_once("xotelo:" + key, self.fetch_xotelo_list, key)
        if not cands:
            raise hp.ProviderError("no TripAdvisor hotels listed near here for %s" % (loc[1] or key))
        cands = cands[:int(_env_num("XOTELO_RATES_PER_REQUEST", 25, 1, 200))]
        offers, missing, oldest = {}, [], None
        for r in cands:
            k = self.rate_key(r["xkey"], q)
            row = self._rate_cached(k)
            if row is not None:
                offers[r["id"]] = json.loads(row["result"])
                oldest = row["created_at"] if oldest is None else min(oldest, row["created_at"])
            else:
                missing.append((r, k))
        futs = {}
        if missing:
            self._limit_live(user_key)
            for r, k in missing:
                with self.lock:
                    f = self.inflight.get(k)
                    if f is None or not hasattr(f, "done"):
                        f = self.pool.submit(self._fetch_rate, r["xkey"], q, k)
                        self.inflight[k] = f
                        f.add_done_callback(lambda _f, k=k: self._forget(k, _f))
                futs[r["id"]] = f
            futures_wait(list(futs.values()), timeout=max(0.3, deadline - time.time()))
        pending = 0
        for hid, f in futs.items():
            if f.done() and not f.cancelled() and f.exception() is None and f.result() is not None:
                offers[hid] = f.result()
            elif not f.done():
                pending += 1
        nights = q.nights
        out = []
        for r in cands:
            o = offers.get(r["id"])
            if not o:
                continue
            pn = round(o[0]["rate"], 2)
            out.append({"ext_id": r["xkey"], "hotelId": r["id"], "name": r["name"], "lat": r["lat"], "lng": r["lng"], "stars": r["stars"],
                        "rating": r["rating"], "reviews": None, "perNight": pn, "total": round(pn * nights, 2), "currency": q.currency,
                        "images": json.loads(r["images"] or "[]"), "url": r["url"], "address": r["address"],
                        "offers": [{"name": x["name"], "rate": x["rate"]} for x in o]})
        return out, pending, (oldest if not futs else time.time()), not futs

    def _forget(self, k, f):
        with self.lock:
            if self.inflight.get(k) is f:
                self.inflight.pop(k, None)

    def _limit_live(self, user_key):
        """Uncached Xotelo price lookups count like the other live lookups (HOTEL_LIVE_USER_LIMIT / _GLOBAL_LIMIT)."""
        if user_key:
            self.limits.check_and_hit("u:" + user_key, int(_env_num("HOTEL_LIVE_USER_LIMIT", 20, 0, 1e6)))
        self.limits.check_and_hit("global", int(_env_num("HOTEL_LIVE_GLOBAL_LIMIT", 200, 0, 1e7)))

    def status(self):
        with self.store.read() as c:
            q = lambda sql, *p: c.execute(sql, p).fetchone()[0]  # noqa: E731
            cells = q("SELECT COUNT(*) FROM hotel_content_cells WHERE provider = 'liteapi' AND error IS NULL")
            lists = q("SELECT COUNT(*) FROM hotel_content_cells WHERE provider = 'xotelo' AND error IS NULL")
        loc = self.locations()
        return {"enabled": enabled(), "liteapiContent": hp.LiteApiProvider.configured(), "liteCells": cells, "xoteloLists": lists,
                "locations": len(loc["locations"]), "needed": len(loc["needed"]), "ttlDays": content_ttl() / 86400, "stats": dict(self.stats)}
