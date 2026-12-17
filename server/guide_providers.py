"""Live city guides and place photos for Tripboard (no API keys needed by default).

Routes (wired by tripboard_server.py; signed-in users only, GET only):
    GET /api/guide?name=Lisbon&lat=38.72&lng=-9.14&lang=en   -> guide object (shape of data/guides/SCHEMA.md)
    GET /api/photos?q=Belém Tower&lat=..&lng=..               -> {"photos": [{url, thumb, title, page, credit}]}
    GET /api/guide/status                                       -> admins: configured providers + cache stats

Default providers (no key): Wikipedia + Wikivoyage (MediaWiki API), Wikidata, Wikimedia Commons, OpenStreetMap
Overpass. Optional providers switch on when their key is in the environment:
    OPENTRIPMAP_KEY   extra sights with a popularity rate         https://dev.opentripmap.org/
    FOURSQUARE_KEY    restaurants/cafés (Places API, service key)  https://foursquare.com/developers/
    GOOGLE_PLACES_KEY top sights with ratings + photos (paid)      https://developers.google.com/maps/documentation/places/web-service
    UNSPLASH_KEY      city photo when Wikimedia has none           https://unsplash.com/developers

Each provider's result is cached on its own row in DATA_DIR/guides.sqlite3 with its own TTL (GUIDE_CACHE_DAYS, default
14 days). Google content is never written to disk (its terms forbid caching beyond place IDs): it is kept in memory
for one hour. A provider that is slow or fails leaves the guide partial ("partial": true); its thread keeps running and
caches its result for the next request. Requests carry a descriptive User-Agent and are spaced per host.

Upstream base URLs are overridable for tests / self-hosted mirrors: GUIDE_WIKIPEDIA_API, GUIDE_WIKIVOYAGE_API
(may contain "{lang}"), GUIDE_WIKIDATA_API, GUIDE_COMMONS_API, GUIDE_OVERPASS_URL, OPENTRIPMAP_API, FOURSQUARE_API,
GOOGLE_PLACES_API, UNSPLASH_API. GUIDE_MIN_INTERVAL (seconds between requests to one host, default 0.2; Overpass
uses at least 1 s), GUIDE_TIMEOUT (per request, default 10), GUIDE_BUDGET (seconds a guide request waits, default 12).
"""
import json
import math
import os
import re
import sqlite3
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import deque

VERSION = "1"
ext = None
_svc = None


def init(ext_ctx):
    """Called by tripboard_server.load_guides(); returns the service (has .owns(path) and .handle(...))."""
    global ext, _svc
    ext = ext_ctx
    _svc = GuideService(ext_ctx.data_dir, log=ext_ctx.log)
    _svc.ext = ext_ctx
    return _svc


def _env(name, default=None):
    v = os.environ.get(name)
    return v.strip() if v and v.strip() else default


def _clean(s, n=None):
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    if n and len(s) > n:
        s = s[: n - 1].rsplit(" ", 1)[0] + "…"
    return s


def norm(s):
    s = str(s or "").lower()
    s = re.sub(r"[̀-ͯ]", "", unicodedata.normalize("NFKD", s))
    return re.sub(r"[^a-z0-9一-鿿]+", "", s)


def km(a_lat, a_lng, b_lat, b_lng):
    r = math.radians
    h = math.sin(r(b_lat - a_lat) / 2) ** 2 + math.cos(r(a_lat)) * math.cos(r(b_lat)) * math.sin(r(b_lng - a_lng) / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(min(1.0, h)))


def first_sentences(text, n=2, limit=320):
    text = _clean(text)
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(])", text)
    return _clean(" ".join(parts[:n]), limit)


# ───────────────────────────── Wikitext helpers ─────────────────────────────
def _split_top(s, sep="|"):
    """Split on `sep` outside {{ }} and [[ ]]."""
    out, depth_t, depth_l, cur, i = [], 0, 0, [], 0
    while i < len(s):
        two = s[i:i + 2]
        if two == "{{":
            depth_t += 1; cur.append(two); i += 2; continue
        if two == "}}" and depth_t:
            depth_t -= 1; cur.append(two); i += 2; continue
        if two == "[[":
            depth_l += 1; cur.append(two); i += 2; continue
        if two == "]]" and depth_l:
            depth_l -= 1; cur.append(two); i += 2; continue
        if s[i] == sep and not depth_t and not depth_l:
            out.append("".join(cur)); cur = []; i += 1; continue
        cur.append(s[i]); i += 1
    out.append("".join(cur))
    return out


def iter_templates(text):
    """Yield (start, end, inner) for each top-level {{...}} in text."""
    i, n = 0, len(text)
    while i < n:
        j = text.find("{{", i)
        if j < 0:
            return
        depth, k = 0, j
        while k < n:
            if text.startswith("{{", k):
                depth += 1; k += 2
            elif text.startswith("}}", k):
                depth -= 1; k += 2
                if depth == 0:
                    break
            else:
                k += 1
        if depth:
            return
        yield j, k, text[j + 2:k - 2]
        i = k


def _strip_brackets(text, opener="[[File:", alt=("[[Image:", "[[file:", "[[image:")):
    for op in (opener,) + alt:
        while True:
            j = text.find(op)
            if j < 0:
                break
            depth, k = 0, j
            while k < len(text):
                if text.startswith("[[", k):
                    depth += 1; k += 2
                elif text.startswith("]]", k):
                    depth -= 1; k += 2
                    if depth == 0:
                        break
                else:
                    k += 1
            text = text[:j] + text[k:]
    return text


_UNIT_TPL = {"m": "m", "km": "km", "ft": "ft", "mi": "mi", "km2": "km²", "kg": "kg"}


def wiki_to_text(text):
    """Very small wikitext → plain text converter (enough for Wikivoyage prose and listing content)."""
    if not text:
        return ""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = re.sub(r"<ref[^>]*/>", "", text)
    text = re.sub(r"<ref[^>]*>.*?</ref>", "", text, flags=re.S)
    text = _strip_brackets(text)
    out, last = [], 0
    for a, b, inner in list(iter_templates(text)):
        out.append(text[last:a])
        parts = [p.strip() for p in _split_top(inner)]
        name = parts[0].strip().lower() if parts else ""
        args = [p for p in parts[1:] if "=" not in p]
        if name in _UNIT_TPL and args:
            out.append("%s %s" % (args[0], _UNIT_TPL[name]))
        elif name in ("convert", "cvt") and len(args) >= 2:
            out.append("%s %s" % (args[0], args[1]))
        elif name in ("lang", "lang-zh", "native") and args:
            out.append(args[-1])
        elif name in ("ipa", "audio"):
            pass
        elif name in ("smaller", "small", "nowrap", "nobr", "w", "nowiki") and args:
            out.append(args[-1])
        last = b
    out.append(text[last:])
    text = "".join(out)
    text = re.sub(r"\[\[(?:[^\]|]*\|)?([^\]]*)\]\]", r"\1", text)
    text = re.sub(r"\[https?://[^\s\]]+\s+([^\]]+)\]", r"\1", text)
    text = re.sub(r"\[https?://[^\]]+\]", "", text)
    text = re.sub(r"'{2,}", "", text)
    text = re.sub(r"<[^>]+>", "", text)
    text = text.replace("&nbsp;", " ").replace("&ndash;", "–").replace("&mdash;", "—").replace("&amp;", "&")
    text = re.sub(r"^[*#:;]+\s*", "", text, flags=re.M)
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


def split_sections(text):
    """[(level, title, body)] for every heading; body excludes subsections. Plus a level-0 lead section."""
    heads = list(re.finditer(r"^(={2,6})\s*(.*?)\s*\1\s*$", text, re.M))
    out = [(0, "", text[: heads[0].start()] if heads else text)]
    for i, m in enumerate(heads):
        end = heads[i + 1].start() if i + 1 < len(heads) else len(text)
        title = wiki_to_text(m.group(2))
        out.append((len(m.group(1)), title, text[m.end():end]))
    return out


def section_tree(text):
    """{lower level-2 title: [(sub_title_path, body), ...]} keeping subsection bodies under their level-2 parent."""
    tree, cur, sub = {}, None, ""
    for level, title, body in split_sections(text):
        if level == 2:
            cur = title.lower(); sub = ""
            tree.setdefault(cur, []).append(("", body))
        elif level > 2 and cur is not None:
            sub = title if level == 3 else sub
            tree[cur].append((sub, body))
    return tree


def paragraphs(body, n=2, limit=600):
    """First n prose paragraphs (skips listings, images, templates-only lines)."""
    out = []
    body = re.sub(r"^\s*(\{\{[^{}\n]*\}\}|\[\[(File|Image):[^\n]*\]\])\s*$", "", body or "", flags=re.M | re.I)
    for block in re.split(r"\n\s*\n", body):
        b = block.strip()
        if not b or b.startswith(("{{", "[[File:", "[[Image:", "*", "#", "|", "{|", "<!--")):
            # allow a bullet list of plain tips
            if b.startswith("*") and "{{" not in b:
                for line in b.splitlines():
                    t = wiki_to_text(line)
                    if len(t) > 30:
                        out.append(_clean(t, limit))
                    if len(out) >= n:
                        return out
            continue
        t = wiki_to_text(b)
        if len(t) > 40:
            out.append(_clean(t, limit))
        if len(out) >= n:
            break
    return out


LISTING_TYPES = {"see", "do", "eat", "drink", "buy", "sleep", "listing", "marker", "go"}


def parse_listings(body):
    out = []
    for _a, _b, inner in iter_templates(body):
        parts = _split_top(inner)
        typ = parts[0].strip().lower()
        if typ not in LISTING_TYPES:
            continue
        kv = {}
        for p in parts[1:]:
            if "=" in p:
                k, v = p.split("=", 1)
                kv[k.strip().lower()] = v.strip()
        if typ in ("listing", "marker"):
            typ = (kv.get("type") or "see").lower()
        name = wiki_to_text(kv.get("name", ""))
        if not name:
            continue
        def num(k):
            try:
                v = float(kv.get(k) or "")
                return v if math.isfinite(v) else None
            except ValueError:
                return None
        url = kv.get("url") or ""
        out.append({
            "type": typ, "name": _clean(name, 90), "alt": wiki_to_text(kv.get("alt", "")),
            "lat": num("lat"), "lng": num("long") if kv.get("long") else num("lon"),
            "url": url if url.startswith(("http://", "https://")) else None,
            "content": wiki_to_text(kv.get("content") or kv.get("description") or ""),
            "hours": wiki_to_text(kv.get("hours", "")), "price": wiki_to_text(kv.get("price", "")),
            "address": wiki_to_text(kv.get("address", "")),
            "wikidata": kv.get("wikidata") if re.match(r"^Q\d+$", kv.get("wikidata") or "") else None,
            "image": (kv.get("image") or "").replace("File:", "").strip() or None,
            "wikipedia": kv.get("wikipedia") or None,
        })
    return out


# ───────────────────────────── HTTP client ─────────────────────────────
class Fetcher:
    """urllib with a User-Agent, per-host spacing, timeouts, and a request counter (for status)."""

    def __init__(self):
        contact = _env("GUIDE_CONTACT") or _env("PUBLIC_URL") or "self-hosted"
        self.ua = "Tripboard/%s (self-hosted group trip planner; %s) python-urllib" % (VERSION, contact)
        self.min_interval = float(_env("GUIDE_MIN_INTERVAL", "0.2"))
        self.timeout = float(_env("GUIDE_TIMEOUT", "10"))
        self.lock = threading.Lock()
        self.next_at = {}
        self.cooldown = {}
        self.count = 0
        self.errors = deque(maxlen=20)

    def _wait(self, host, interval):
        with self.lock:
            now = time.time()
            if self.cooldown.get(host, 0) > now:  # rate-limited recently: fail fast instead of queueing
                raise RuntimeError("%s asked us to slow down; retrying after %ds" % (host, self.cooldown[host] - now))
            at = max(now, self.next_at.get(host, 0))
            self.next_at[host] = at + interval
        if at > now:
            time.sleep(at - now)

    def get(self, url, params=None, headers=None, data=None, interval=None, timeout=None, raw=False):
        if params:
            url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
        sp = urllib.parse.urlsplit(url)
        host = sp.netloc + "/" + sp.path.strip("/").split("/")[0]  # host + first path segment (one key per API)
        self._wait(host, self.min_interval if interval is None else interval)
        h = {"User-Agent": self.ua, "Accept": "application/json"}
        h.update(headers or {})
        body = None
        if data is not None:
            body = data if isinstance(data, bytes) else json.dumps(data).encode()
        req = urllib.request.Request(url, data=body, headers=h, method="POST" if body is not None else "GET")
        self.count += 1
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                payload = r.read(8 * 1024 * 1024)
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):  # back off this host (honour Retry-After, default 60 s)
                try:
                    wait = min(3600.0, float(e.headers.get("Retry-After") or 60))
                except (TypeError, ValueError):
                    wait = 60.0
                with self.lock:
                    self.next_at[host] = max(self.next_at.get(host, 0), time.time() + wait)
                    self.cooldown[host] = time.time() + wait
            self.errors.append({"host": host, "error": str(e)[:200], "at": time.time()})
            raise
        except Exception as e:
            self.errors.append({"host": host, "error": str(e)[:200], "at": time.time()})
            raise
        return payload if raw else json.loads(payload.decode("utf-8"))


# ───────────────────────────── Cache ─────────────────────────────
class Cache:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.mem = {}  # key -> (expires, value) for content that must not be persisted
        self._init = False

    def _conn(self):
        if not self._init:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
        c = sqlite3.connect(self.path, timeout=10)
        if not self._init:
            c.execute("CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, created REAL NOT NULL, expires REAL NOT NULL)")
            self._init = True
        return c

    def get(self, key):
        now = time.time()
        m = self.mem.get(key)
        if m:
            if m[0] > now:
                return m[1]
            self.mem.pop(key, None)
        with self.lock:
            c = self._conn()
            try:
                row = c.execute("SELECT value, expires FROM cache WHERE key=?", (key,)).fetchone()
            finally:
                c.close()
        if row and row[1] > now:
            return json.loads(row[0])
        return None

    def put(self, key, value, ttl, memory_only=False):
        if memory_only:
            self.mem[key] = (time.time() + ttl, value)
            if len(self.mem) > 500:
                for k in sorted(self.mem, key=lambda k: self.mem[k][0])[:100]:
                    self.mem.pop(k, None)
            return
        with self.lock:
            c = self._conn()
            try:
                now = time.time()
                c.execute("INSERT OR REPLACE INTO cache (key, value, created, expires) VALUES (?,?,?,?)",
                          (key, json.dumps(value, ensure_ascii=False), now, now + ttl))
                if secrets_roll() < 0.02:
                    c.execute("DELETE FROM cache WHERE expires < ?", (now,))
                c.commit()
            finally:
                c.close()

    def stats(self):
        with self.lock:
            c = self._conn()
            try:
                now = time.time()
                rows = c.execute("SELECT substr(key, 1, instr(key, ':') - 1) AS p, count(*), sum(expires > ?), max(created) "
                                 "FROM cache GROUP BY p", (now,)).fetchall()
            finally:
                c.close()
        size = os.path.getsize(self.path) if os.path.exists(self.path) else 0
        return {"bytes": size, "memoryEntries": len(self.mem),
                "byProvider": {r[0]: {"entries": r[1], "fresh": r[2] or 0,
                                      "lastFetched": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(r[3])) if r[3] else None}
                               for r in rows}}

    def clear(self):
        with self.lock:
            c = self._conn()
            try:
                c.execute("DELETE FROM cache"); c.commit()
            finally:
                c.close()
        self.mem.clear()


def secrets_roll():
    return int.from_bytes(os.urandom(2), "big") / 65536


# ───────────────────────────── Providers ─────────────────────────────
SIGHT_WORDS = re.compile(
    r"museum|cathedral|church|basilica|chapel|monastery|convent|abbey|temple|shrine|mosque|synagogue|pagoda|palace|"
    r"castle|fort|fortress|citadel|tower|monument|memorial|statue|square|plaza|piazza|park|garden|zoo|aquarium|"
    r"bridge|market|gallery|theat|opera|landmark|viewpoint|lookout|beach|lake|mountain|waterfall|island|old town|"
    r"historic|heritage|ruins|archaeolog|tomb|mausoleum|arch|gate|street|neighbo|quarter|promenade|lighthouse|"
    r"stadium|attraction|amusement|cable car|funicular|nature reserve|national park|botanical|observatory|library|"
    r"concert hall|university", re.I)
NOT_SIGHT = re.compile(r"station|airport|school|hospital|company|bank|hotel|parish|municipality|freguesia|district of|"
                       r"electoral|constituency|football club|sports club|newspaper|road\b|highway|metro line|bus |"
                       r"neighbourhood in|civil parish|census|human settlement|^street in|business", re.I)
CATEGORY_RULES = [
    ("museum", re.compile(r"museum|museu|museo|mus[eé]e|gallery|galeria", re.I)),
    ("nature", re.compile(r"park|garden|beach|lake|mountain|waterfall|island|nature|botanical|zoo|aquarium", re.I)),
    ("shopping", re.compile(r"market|shopping|mall|bazaar", re.I)),
    ("nightlife", re.compile(r"bar\b|club|nightlife|fado|pub", re.I)),
    ("experience", re.compile(r"tour|cable car|funicular|tram|cruise|show|theat|opera|concert|stadium", re.I)),
]


SIGHT_NAME = re.compile(r"cathedral|church|castle|castel|castillo|chateau|château|palace|pala[cz]|pal[aá]cio|monastery|mosteiro|"
                        r"pantheon|pante[aã]o|tower|torre|monument|square|pra[cç]a|plaza|piazza|igreja|iglesia|miradouro|"
                        r"viewpoint|mirador|temple|shrine|mosque|fort\b|gate|bridge|ponte|lift|elevador", re.I)


def categorize(*texts, default="sight"):
    """The name decides first (sight words win), then the first sentence of each description."""
    for i, t in enumerate(texts):
        t = first_sentences(t or "", 1)
        if not t:
            continue
        for cat, rx in CATEGORY_RULES:
            if rx.search(t):
                return cat
        if i == 0 and SIGHT_NAME.search(t):
            return default
    return default


class GuideService:
    def __init__(self, data_dir, log=None):
        import logging
        self.log = log or logging.getLogger("tripboard.guides")
        self.ext = None
        self.cache = Cache(os.path.join(data_dir, "guides.sqlite3"))
        self.http = Fetcher()
        self.ttl = float(_env("GUIDE_CACHE_DAYS", "14")) * 86400
        self.budget = float(_env("GUIDE_BUDGET", "12"))
        self.inflight = {}
        self.inflight_lock = threading.Lock()
        self.user_hits = {}
        self.user_limit = int(_env("GUIDE_USER_LIMIT", "60"))  # uncached builds per user per 10 min
        self.urls = {
            "wikipedia": _env("GUIDE_WIKIPEDIA_API", "https://{lang}.wikipedia.org/w/api.php"),
            "wikivoyage": _env("GUIDE_WIKIVOYAGE_API", "https://{lang}.wikivoyage.org/w/api.php"),
            "wikidata": _env("GUIDE_WIKIDATA_API", "https://www.wikidata.org/w/api.php"),
            "commons": _env("GUIDE_COMMONS_API", "https://commons.wikimedia.org/w/api.php"),
            "overpass": _env("GUIDE_OVERPASS_URL", "https://overpass-api.de/api/interpreter"),
            "opentripmap": _env("OPENTRIPMAP_API", "https://api.opentripmap.com/0.1"),
            "foursquare": _env("FOURSQUARE_API", "https://places-api.foursquare.com"),
            "google": _env("GOOGLE_PLACES_API", "https://places.googleapis.com/v1"),
            "unsplash": _env("UNSPLASH_API", "https://api.unsplash.com"),
        }

    # keys are read at call time so an admin can set them and restart; never returned by the API
    @staticmethod
    def key(name):
        return _env(name)

    def providers(self):
        return [
            {"id": "wikipedia", "name": "Wikipedia", "enabled": True, "needsKey": False, "gives": "summary, photos, nearby landmarks"},
            {"id": "wikivoyage", "name": "Wikivoyage", "enabled": True, "needsKey": False, "gives": "See/Do/Eat listings, getting around, stay safe"},
            {"id": "wikidata", "name": "Wikidata + Commons", "enabled": True, "needsKey": False, "gives": "coordinates, photos, photo credits"},
            {"id": "overpass", "name": "OpenStreetMap (Overpass)", "enabled": True, "needsKey": False, "gives": "restaurants with cuisine"},
            {"id": "opentripmap", "name": "OpenTripMap", "enabled": bool(self.key("OPENTRIPMAP_KEY")), "needsKey": "OPENTRIPMAP_KEY", "gives": "more sights, popularity"},
            {"id": "foursquare", "name": "Foursquare Places", "enabled": bool(self.key("FOURSQUARE_KEY")), "needsKey": "FOURSQUARE_KEY", "gives": "restaurants and cafés"},
            {"id": "google", "name": "Google Places (New)", "enabled": bool(self.key("GOOGLE_PLACES_KEY")), "needsKey": "GOOGLE_PLACES_KEY", "gives": "ratings, photos (not cached)"},
            {"id": "unsplash", "name": "Unsplash", "enabled": bool(self.key("UNSPLASH_KEY")), "needsKey": "UNSPLASH_KEY", "gives": "city photos"},
        ]

    def url(self, which, lang="en"):
        return self.urls[which].replace("{lang}", lang)

    # ── routing ──
    @staticmethod
    def owns(path):
        return path in ("/api/guide", "/api/photos", "/api/guide/status") or path.startswith("/api/guide/")

    def handle(self, handler, method, path, query, user, ctx_ext=None):
        e = ctx_ext or self.ext
        if method != "GET":
            raise e.ApiError(405, "method_not_allowed", "Method not allowed.")
        if path == "/api/guide/status":
            if not e.is_admin(user):
                raise e.ApiError(403, "not_admin", "Admins only. Add your email to ADMIN_EMAILS on the server.")
            if query.get("clear") == "1":
                self.cache.clear()
            e.json_response(handler, 200, self.status())
            return True
        if path == "/api/guide":
            name, lat, lng, lang = self._args(query, e)
            if not name:
                raise e.ApiError(400, "bad_request", "Add ?name=<city>.")
            e.json_response(handler, 200, self.guide(name, lat, lng, lang, user_id=user["id"]))
            return True
        if path == "/api/photos":
            q, lat, lng, lang = self._args(query, e, key="q")
            if not q:
                raise e.ApiError(400, "bad_request", "Add ?q=<place>.")
            e.json_response(handler, 200, {"photos": self.photos(q, lat, lng, lang)})
            return True
        return False

    @staticmethod
    def _args(query, e, key="name"):
        name = _clean(query.get(key) or "", 120)
        lang = (query.get("lang") or "en").lower()
        if not re.match(r"^[a-z]{2,3}$", lang):
            lang = "en"
        lat = lng = None
        try:
            if query.get("lat") not in (None, "") and query.get("lng") not in (None, ""):
                lat, lng = float(query["lat"]), float(query["lng"])
                if not (-90 <= lat <= 90 and -180 <= lng <= 180) or not (math.isfinite(lat) and math.isfinite(lng)):
                    lat = lng = None
        except ValueError:
            raise e.ApiError(400, "bad_request", "lat/lng must be numbers.")
        return name, lat, lng, lang

    def status(self):
        return {"providers": self.providers(), "cache": self.cache.stats(), "ttlDays": self.ttl / 86400,
                "requests": self.http.count, "recentErrors": list(self.http.errors)[-10:],
                "userAgent": self.http.ua}

    # ── cached provider calls ──
    def cached(self, provider, key, fn, ttl=None, memory_only=False):
        ck = "%s:%s" % (provider, key)
        v = self.cache.get(ck)
        if v is not None:
            return v
        with self.inflight_lock:
            ev = self.inflight.get(ck)
            owner = ev is None
            if owner:
                ev = self.inflight[ck] = threading.Event()
        if not owner:
            ev.wait(self.http.timeout * 3)
            v = self.cache.get(ck)
            if v is None:
                raise RuntimeError("%s: no result" % provider)
            return v
        try:
            v = fn()
            self.cache.put(ck, v, ttl or self.ttl, memory_only=memory_only)
            return v
        finally:
            with self.inflight_lock:
                self.inflight.pop(ck, None)
            ev.set()

    def _rate(self, user_id):
        now = time.time()
        q = self.user_hits.setdefault(user_id, deque())
        while q and q[0] < now - 600:
            q.popleft()
        if len(q) >= self.user_limit:
            return False
        q.append(now)
        return True

    # ── guide ──
    def guide(self, name, lat, lng, lang="en", user_id=None):
        city = _clean(re.split(r"[·,(]", name)[0]) or name
        where = "" if lat is None else "%.2f,%.2f" % (lat, lng)
        base = "%s|%s|%s" % (lang, norm(city), where)
        jobs = {
            "wikipedia": lambda: self.cached("wikipedia", base, lambda: self.wp_city(city, lat, lng, lang)),
            "wikivoyage": lambda: self.cached("wikivoyage", base, lambda: self.wv_city(city, lang)),
        }
        if lat is not None:
            jobs["nearby"] = lambda: self.cached("nearby", base, lambda: self.wp_nearby(lat, lng, lang))
            jobs["overpass"] = lambda: self.cached("overpass", base, lambda: self.osm_food(lat, lng))
            if self.key("OPENTRIPMAP_KEY"):
                jobs["opentripmap"] = lambda: self.cached("opentripmap", base, lambda: self.otm(lat, lng, lang))
            if self.key("FOURSQUARE_KEY"):
                jobs["foursquare"] = lambda: self.cached("foursquare", base, lambda: self.fsq(lat, lng), ttl=min(self.ttl, 7 * 86400))
            if self.key("GOOGLE_PLACES_KEY"):
                jobs["google"] = lambda: self.cached("google", base, lambda: self.google(city, lat, lng, lang), ttl=3600, memory_only=True)
        if user_id is not None and not all(self.cache.get("%s:%s" % (k, base)) is not None for k in jobs):
            if not self._rate(user_id):
                raise self.ext.ApiError(429, "rate_limited", "Too many new guides at once. Try again in a few minutes.", retryAfter=120)
        results, status = self._run(jobs)
        g = self.assemble(name, city, lat, lng, lang, results, status)
        return g

    def _run(self, jobs):
        results, status, threads = {}, {}, []

        def run(k, fn):
            try:
                results[k] = fn()
                status[k] = "ok"
            except Exception as e:  # noqa: one provider failing must not break the guide
                status[k] = "error"
                self.log.info("guide provider %s failed: %s", k, e)

        for k, fn in jobs.items():
            t = threading.Thread(target=run, args=(k, fn), name="guide-" + k, daemon=True)
            t.start(); threads.append((k, t))
        deadline = time.time() + self.budget
        for k, t in threads:
            t.join(max(0.0, deadline - time.time()))
            if t.is_alive():
                status[k] = "pending"
        return dict(results), dict(status)

    # Wikipedia: summary, description, image, coordinates of the city article.
    def wp_city(self, city, lat, lng, lang):
        params = {"action": "query", "format": "json", "formatversion": "2", "redirects": "1", "titles": city,
                  "prop": "extracts|pageimages|description|coordinates|pageprops|info", "exintro": "1", "explaintext": "1",
                  "exsentences": "6", "piprop": "original|name", "inprop": "url", "ppprop": "disambiguation|wikibase_item"}
        d = self.http.get(self.url("wikipedia", lang), params)
        pages = (d.get("query") or {}).get("pages") or []
        p = pages[0] if pages else {}
        if p.get("missing") or (p.get("pageprops") or {}).get("disambiguation") is not None:
            return {"found": False}
        coords = (p.get("coordinates") or [{}])[0]
        if lat is not None and coords.get("lat") is not None and km(lat, lng, coords["lat"], coords["lon"]) > 150:
            return {"found": False, "reason": "far"}
        img = None
        if p.get("pageimage"):
            img = self.commons_images([p["pageimage"]], lang=lang).get(p["pageimage"])
        if not img and (p.get("original") or {}).get("source"):
            img = {"url": p["original"]["source"], "thumb": p["original"]["source"], "credit": {"source": "Wikipedia", "url": p.get("fullurl")}}
        return {"found": True, "title": p.get("title"), "extract": p.get("extract") or "", "description": p.get("description") or "",
                "url": p.get("fullurl") or "https://%s.wikipedia.org/wiki/%s" % (lang, urllib.parse.quote((p.get("title") or city).replace(" ", "_"))),
                "image": img, "lat": coords.get("lat"), "lng": coords.get("lon"),
                "wikidata": (p.get("pageprops") or {}).get("wikibase_item")}

    # Wikipedia geosearch: notable landmarks around the city centre, with photos.
    def wp_nearby(self, lat, lng, lang):
        params = {"action": "query", "format": "json", "formatversion": "2", "generator": "geosearch",
                  "ggscoord": "%f|%f" % (lat, lng), "ggsradius": "10000", "ggslimit": "60",
                  "prop": "pageimages|description|coordinates|info|pageprops", "piprop": "thumbnail|name", "pithumbsize": "800",
                  "pilimit": "max", "colimit": "max", "inprop": "url", "ppprop": "wikibase_item"}
        d = self.http.get(self.url("wikipedia", lang), params)
        out = []
        for p in (d.get("query") or {}).get("pages") or []:
            desc = p.get("description") or ""
            title = p.get("title") or ""
            if NOT_SIGHT.search(desc) or not (SIGHT_WORDS.search(desc) or SIGHT_WORDS.search(title)):
                continue
            if not p.get("thumbnail"):
                continue
            c = (p.get("coordinates") or [{}])[0]
            out.append({"name": title, "description": desc, "length": p.get("length") or 0, "lat": c.get("lat"), "lng": c.get("lon"),
                        "file": p.get("pageimage"), "thumb": p["thumbnail"]["source"], "url": p.get("fullurl"),
                        "wikidata": (p.get("pageprops") or {}).get("wikibase_item")})
        out.sort(key=lambda x: -x["length"])
        out = out[:16]
        # short intros for the top ones (extracts allow 20 per request)
        if out:
            ex = self.http.get(self.url("wikipedia", lang), {"action": "query", "format": "json", "formatversion": "2",
                                                              "prop": "extracts", "exintro": "1", "explaintext": "1", "exsentences": "2",
                                                              "exlimit": "20", "titles": "|".join(x["name"] for x in out)})
            ext_by = {p.get("title"): p.get("extract") for p in (ex.get("query") or {}).get("pages") or []}
            for x in out:
                x["extract"] = ext_by.get(x["name"]) or ""
        credits = self.commons_images([x["file"] for x in out if x.get("file")], lang=lang)
        for x in out:
            c = credits.get(x.get("file") or "")
            if c:
                x["image"] = c
        return out

    # Wikivoyage: listings + practical text.
    def wv_city(self, city, lang):
        d = self._wv_wikitext(city, lang)
        if not d:
            return {"found": False}
        title, text = d
        tree = section_tree(text)
        listings = self._listings(tree)
        districts_used = []
        if sum(x["type"] == "see" for x in listings) < 4 or sum(x["type"] == "eat" for x in listings) < 3:
            links = []
            for sec in ("see", "districts", "eat"):
                for _sub, body in tree.get(sec, []):
                    for m in re.finditer(r"\[\[(%s/[^\]|#]+)" % re.escape(title), body):
                        if m.group(1) not in links:
                            links.append(m.group(1))
            for dt in links[:2]:
                try:
                    dd = self._wv_wikitext(dt, lang)
                except Exception:
                    continue
                if dd:
                    districts_used.append(dd[0])
                    listings += self._listings(section_tree(dd[1]), district=dd[0].split("/", 1)[-1])
        featured = []  # editors' highlight links in prose: [[Lisbon/Alfama#Q432290|Lisbon Cathedral]]
        for _sub, body in tree.get("see", []) + tree.get("do", []):
            for m in re.finditer(r"\[\[[^\]|]*#(Q\d+)\|([^\]]+)\]\]", body):
                featured.append({"wikidata": m.group(1), "name": wiki_to_text(m.group(2))})
        def first(sec, n=2):
            for name in sec:
                for _sub, body in tree.get(name, []):
                    ps = paragraphs(body, n)
                    if ps:
                        return ps
            return []
        climate = []
        for level, t, body in split_sections(text):
            if t.lower() in ("climate", "weather", "when to go"):
                climate = paragraphs(body, 1, 400)
                break
        banner = None
        for _a, _b, inner in iter_templates(text[:4000]):
            parts = _split_top(inner)
            if parts and parts[0].strip().lower() == "pagebanner" and len(parts) > 1 and "=" not in parts[1]:
                banner = parts[1].strip().replace("File:", "") or None
        lead = paragraphs(split_sections(text)[0][2], 2)
        return {"found": True, "title": title, "url": "https://%s.wikivoyage.org/wiki/%s" % (lang, urllib.parse.quote(title.replace(" ", "_"))),
                "lead": lead, "listings": listings, "featured": featured[:12], "districts": districts_used,
                "getAround": first(["get around"], 2), "staySafe": first(["stay safe"], 3), "respect": first(["respect"], 1),
                "connect": first(["connect", "cope"], 1), "climate": climate, "banner": banner}

    def _wv_wikitext(self, title, lang):
        d = self.http.get(self.url("wikivoyage", lang), {"action": "parse", "page": title, "prop": "wikitext", "redirects": "1",
                                                          "format": "json", "formatversion": "2"})
        if d.get("error") or not d.get("parse"):
            return None
        text = d["parse"].get("wikitext") or ""
        if isinstance(text, dict):
            text = text.get("*", "")
        if re.match(r"\s*#REDIRECT", text, re.I) or not text.strip():
            return None
        return d["parse"].get("title") or title, text

    @staticmethod
    def _listings(tree, district=None):
        out = []
        for sec in ("see", "do", "eat", "drink", "buy"):
            for sub, body in tree.get(sec, []):
                for x in parse_listings(body):
                    if x["type"] not in ("see", "do", "eat", "drink"):
                        continue
                    x["section"] = sec
                    x["sub"] = sub
                    x["district"] = district
                    out.append(x)
        return out

    def commons_images(self, files, lang="en"):
        """{file name: {url, thumb, credit}} with author + license from Commons (or the local wiki for non-Commons)."""
        files = [f for f in dict.fromkeys(f for f in files if f)][:50]
        if not files:
            return {}
        d = self.http.get(self.url("commons"), {"action": "query", "format": "json", "formatversion": "2", "prop": "imageinfo",
                                                 "iiprop": "url|extmetadata", "iiurlwidth": "800",
                                                 "iiextmetadatafilter": "Artist|LicenseShortName|LicenseUrl|AttributionRequired",
                                                 "titles": "|".join("File:" + f for f in files)})
        q = d.get("query") or {}
        names = {n.get("to"): n.get("from") for n in q.get("normalized") or []}
        out = {}
        for p in q.get("pages") or []:
            ii = (p.get("imageinfo") or [None])[0]
            if not ii:
                continue
            md = ii.get("extmetadata") or {}
            artist = re.sub(r"<[^>]+>", "", (md.get("Artist") or {}).get("value") or "").strip()
            title = p.get("title") or ""
            fname = names.get(title, title)
            fname = fname[5:] if fname.startswith("File:") else fname
            rec = {"url": ii.get("thumburl") or ii.get("url"), "thumb": ii.get("thumburl") or ii.get("url"),
                   "credit": {"author": _clean(artist, 80) or None, "license": (md.get("LicenseShortName") or {}).get("value"),
                              "source": "Wikimedia Commons", "url": ii.get("descriptionurl")}}
            out[fname] = rec
            out[fname.replace(" ", "_")] = rec
            out[fname.replace("_", " ")] = rec
        return out

    def wikidata(self, qids):
        """{QID: {lat, lng, image(file), enwiki}}"""
        qids = list(dict.fromkeys(q for q in qids if q))[:50]
        if not qids:
            return {}
        d = self.http.get(self.url("wikidata"), {"action": "wbgetentities", "format": "json", "ids": "|".join(qids),
                                                  "props": "claims|sitelinks|labels|descriptions", "languages": "en",
                                                  "sitefilter": "enwiki"})
        out = {}
        for q, ent in (d.get("entities") or {}).items():
            cl = ent.get("claims") or {}
            def val(p):
                try:
                    return cl[p][0]["mainsnak"]["datavalue"]["value"]
                except (KeyError, IndexError, TypeError):
                    return None
            co = val("P625") or {}
            out[q] = {"lat": co.get("latitude"), "lng": co.get("longitude"), "image": val("P18"),
                      "enwiki": ((ent.get("sitelinks") or {}).get("enwiki") or {}).get("title"),
                      "label": ((ent.get("labels") or {}).get("en") or {}).get("value"),
                      "description": ((ent.get("descriptions") or {}).get("en") or {}).get("value")}
        return out

    # OpenStreetMap restaurants with a cuisine near the centre.
    def osm_food(self, lat, lng):
        q = ('[out:json][timeout:20];(node["amenity"="restaurant"]["name"]["cuisine"](around:2500,%f,%f);'
             'way["amenity"="restaurant"]["name"]["cuisine"](around:2500,%f,%f););out center tags 300;') % (lat, lng, lat, lng)
        d = self.http.get(self.url("overpass"), data=urllib.parse.urlencode({"data": q}).encode(),
                          headers={"Content-Type": "application/x-www-form-urlencoded"},
                          interval=max(1.0, self.http.min_interval), timeout=max(self.http.timeout, 25))
        out = []
        for el in d.get("elements") or []:
            t = el.get("tags") or {}
            la, lo = el.get("lat", (el.get("center") or {}).get("lat")), el.get("lon", (el.get("center") or {}).get("lon"))
            if la is None:
                continue
            score = sum(1 for k in ("wikidata", "website", "opening_hours", "phone", "contact:website", "name:en") if t.get(k)) + (2 if t.get("wikidata") else 0)
            cuisine = ", ".join(c.replace("_", " ").strip().title() for c in t.get("cuisine", "").split(";")[:2] if c.strip())
            out.append({"name": t.get("name:en") or t.get("name"), "localName": t.get("name") if t.get("name:en") and t.get("name:en") != t.get("name") else None,
                        "cuisine": cuisine, "lat": la, "lng": lo, "hours": t.get("opening_hours"),
                        "url": t.get("website") or t.get("contact:website"), "osm": "%s/%s" % (el.get("type"), el.get("id")),
                        "score": score, "dist": km(lat, lng, la, lo)})
        out.sort(key=lambda x: (-x["score"], x["dist"]))
        seen, picked, cuisines = set(), [], {}
        for x in out:  # variety: at most 2 per cuisine
            k = norm(x["name"])
            if k in seen or cuisines.get(x["cuisine"], 0) >= 2:
                continue
            seen.add(k); cuisines[x["cuisine"]] = cuisines.get(x["cuisine"], 0) + 1
            picked.append(x)
            if len(picked) >= 10:
                break
        return picked

    # Optional: OpenTripMap
    def otm(self, lat, lng, lang):
        d = self.http.get("%s/%s/places/radius" % (self.url("opentripmap"), lang if lang in ("en", "ru") else "en"),
                          {"radius": "10000", "lon": lng, "lat": lat, "kinds": "interesting_places", "rate": "3", "format": "json",
                           "limit": "30", "apikey": self.key("OPENTRIPMAP_KEY")})
        out = []
        for p in d if isinstance(d, list) else []:
            if not p.get("name"):
                continue
            pt = p.get("point") or {}
            out.append({"name": p["name"], "lat": pt.get("lat"), "lng": pt.get("lon"), "kinds": p.get("kinds") or "",
                        "rate": p.get("rate"), "wikidata": p.get("wikidata"), "xid": p.get("xid")})
        return out

    # Optional: Foursquare Places (new API, service key as Bearer)
    def fsq(self, lat, lng):
        d = self.http.get(self.url("foursquare") + "/places/search",
                          {"ll": "%f,%f" % (lat, lng), "radius": "3000", "fsq_category_ids": "4d4b7105d754a06374d81259", "limit": "20",
                           "sort": "POPULARITY"},
                          headers={"Authorization": "Bearer " + self.key("FOURSQUARE_KEY"), "X-Places-Api-Version": "2025-06-17"})
        out = []
        for p in d.get("results") or []:
            cats = [c.get("name") for c in p.get("categories") or [] if c.get("name")]
            out.append({"name": p.get("name"), "lat": p.get("latitude"), "lng": p.get("longitude"),
                        "cuisine": ", ".join(cats[:2]).replace(" Restaurant", ""), "url": p.get("website"),
                        "area": (p.get("location") or {}).get("locality"), "id": p.get("fsq_place_id") or p.get("fsq_id")})
        return out

    # Optional: Google Places (New) Text Search + photo URIs. Memory-only cache (Google terms).
    def google(self, city, lat, lng, lang):
        key = self.key("GOOGLE_PLACES_KEY")
        body = {"textQuery": "top sights in %s" % city, "languageCode": lang, "maxResultCount": 12,
                "locationBias": {"circle": {"center": {"latitude": lat, "longitude": lng}, "radius": 20000.0}}}
        fields = "places.id,places.displayName,places.location,places.rating,places.userRatingCount,places.editorialSummary,places.googleMapsUri,places.photos"
        d = self.http.get(self.url("google") + "/places:searchText", data=body,
                          headers={"Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": fields})
        out = []
        for i, p in enumerate(d.get("places") or []):
            img = None
            ph = (p.get("photos") or [None])[0]
            if ph and i < 8:
                try:
                    m = self.http.get("%s/%s/media" % (self.url("google"), ph["name"]), {"maxWidthPx": "800", "skipHttpRedirect": "true"},
                                      headers={"X-Goog-Api-Key": key})
                    authors = ", ".join(a.get("displayName", "") for a in ph.get("authorAttributions") or [] if a.get("displayName"))
                    if m.get("photoUri"):
                        img = {"url": m["photoUri"], "thumb": m["photoUri"], "credit": {"author": authors or None, "source": "Google Maps", "url": p.get("googleMapsUri")}}
                except Exception:
                    img = None
            loc = p.get("location") or {}
            out.append({"name": (p.get("displayName") or {}).get("text"), "lat": loc.get("latitude"), "lng": loc.get("longitude"),
                        "rating": p.get("rating"), "ratings": p.get("userRatingCount"),
                        "summary": (p.get("editorialSummary") or {}).get("text"), "url": p.get("googleMapsUri"), "image": img})
        return out

    # Optional: Unsplash (hotlink, attribute photographer + Unsplash)
    def unsplash(self, q):
        d = self.http.get(self.url("unsplash") + "/search/photos", {"query": q, "per_page": "1", "orientation": "landscape", "content_filter": "high"},
                          headers={"Authorization": "Client-ID " + self.key("UNSPLASH_KEY"), "Accept-Version": "v1"})
        for r in d.get("results") or []:
            u = r.get("user") or {}
            ref = "?utm_source=tripboard&utm_medium=referral"
            return {"url": (r.get("urls") or {}).get("regular"), "thumb": (r.get("urls") or {}).get("small"),
                    "credit": {"author": u.get("name"), "authorUrl": ((u.get("links") or {}).get("html") or "") + ref,
                               "source": "Unsplash", "url": "https://unsplash.com/" + ref, "license": "Unsplash License"}}
        return None

    # ── assemble ──
    def assemble(self, name, city, lat, lng, lang, R, status):
        wp = R.get("wikipedia") or {}
        wv = R.get("wikivoyage") or {}
        nearby = R.get("nearby") or []
        listings = wv.get("listings") or []

        # Wikidata + Commons for Wikivoyage entries (coordinates and photos), cached as their own provider row.
        qids = [x["wikidata"] for x in listings if x.get("wikidata")] + [f["wikidata"] for f in wv.get("featured") or []]
        files = [x["image"] for x in listings if x.get("image")]
        wd, imgs, intros = {}, {}, {}
        if qids or files:
            k = "%s|%s" % (lang, norm(city))
            try:
                def fetch():
                    wdd = self.wikidata(qids)
                    ims = self.commons_images(files + [v["image"] for v in wdd.values() if v.get("image")], lang=lang)
                    titles = [v["enwiki"] for v in wdd.values() if v.get("enwiki")][:20]
                    intros = {}
                    if titles and lang == "en":
                        ex = self.http.get(self.url("wikipedia", lang), {"action": "query", "format": "json", "formatversion": "2", "redirects": "1",
                                                                          "prop": "extracts", "exintro": "1", "explaintext": "1", "exsentences": "2",
                                                                          "exlimit": "20", "titles": "|".join(titles)})
                        qq = ex.get("query") or {}
                        back = {r.get("to"): r.get("from") for r in (qq.get("redirects") or []) + (qq.get("normalized") or [])}
                        for pg in qq.get("pages") or []:
                            if pg.get("extract"):
                                intros[back.get(pg.get("title"), pg.get("title"))] = pg["extract"]
                                intros[pg.get("title")] = pg["extract"]
                    return {"wd": wdd, "img": ims, "intro": intros}
                both = self.cached("wikidata", k, fetch)
                wd, imgs, intros = both.get("wd") or {}, both.get("img") or {}, both.get("intro") or {}
                status["wikidata"] = "ok"
            except Exception as e:
                status["wikidata"] = "error"
                self.log.info("wikidata failed: %s", e)

        def img_for(x):
            if x.get("image") and imgs.get(x["image"]):
                return imgs[x["image"]]
            w = wd.get(x.get("wikidata") or "") or {}
            if w.get("image") and imgs.get(w["image"]):
                return imgs[w["image"]]
            return None

        near_by_name = {norm(n["name"]): n for n in nearby}
        places, seen = [], set()

        def add_place(p, *aliases):
            keys = {norm(p["name"])} | {norm(a) for a in aliases if a}
            keys.discard("")
            if not keys or keys & seen or (wp.get("title") and norm(wp.get("title")) in keys):
                return
            seen.update(keys)
            places.append(p)

        for x in [l for l in listings if l["type"] in ("see", "do")]:
            w = wd.get(x.get("wikidata") or "") or {}
            nb = near_by_name.get(norm(x["name"])) or (near_by_name.get(norm(w.get("enwiki"))) if w.get("enwiki") else None)
            im = img_for(x) or (nb or {}).get("image")
            la, lo = x.get("lat") or w.get("lat") or (nb or {}).get("lat"), x.get("lng") or w.get("lng") or (nb or {}).get("lng")
            if lat is not None and la is not None and km(lat, lng, la, lo) > 60:
                continue
            add_place({"name": x["name"], "category": "experience" if x["type"] == "do" and categorize(x["name"], x["content"]) == "sight" else categorize(x["name"], x["content"]),
                       "summary": first_sentences(x["content"], 2) or (nb or {}).get("extract") and first_sentences(nb["extract"], 2) or "",
                       "whyGo": None, "hours": x.get("hours") or None, "ticket": x.get("price") or None,
                       "priceUsd": 0 if re.match(r"^\s*free\b", x.get("price") or "", re.I) else None,
                       "lat": la, "lng": lo, "image": (im or {}).get("thumb"), "imageCredit": (im or {}).get("credit"),
                       "url": x.get("url") or (nb or {}).get("url") or ("https://en.wikipedia.org/wiki/" + urllib.parse.quote(w["enwiki"].replace(" ", "_")) if w.get("enwiki") else None),
                       "area": x.get("district"), "source": "Wikivoyage", "_rank": 2 if im else 1}, x.get("wikidata"), w.get("enwiki"))
        for f in wv.get("featured") or []:
            w = wd.get(f["wikidata"]) or {}
            nb = near_by_name.get(norm(w.get("enwiki") or f["name"]))
            if lat is not None and w.get("lat") is not None and km(lat, lng, w["lat"], w["lng"]) > 60:
                continue
            im = (imgs.get(w.get("image") or "") if w.get("image") else None) or (nb or {}).get("image")
            add_place({"name": f["name"], "category": categorize(f["name"], w.get("description")),
                       "summary": first_sentences(intros.get(w.get("enwiki") or "") or (nb or {}).get("extract") or w.get("description") or "", 2),
                       "lat": w.get("lat"), "lng": w.get("lng"), "image": (im or {}).get("thumb"), "imageCredit": (im or {}).get("credit"),
                       "url": (nb or {}).get("url") or ("https://en.wikipedia.org/wiki/" + urllib.parse.quote(w["enwiki"].replace(" ", "_")) if w.get("enwiki") else None),
                       "source": "Wikivoyage", "_rank": 3 if im else 1}, f["wikidata"], w.get("enwiki"))
        for g in R.get("google") or []:
            if g.get("name"):
                add_place({"name": g["name"], "category": categorize(g["name"], g.get("summary")), "summary": g.get("summary") or "",
                           "lat": g.get("lat"), "lng": g.get("lng"), "image": (g.get("image") or {}).get("thumb"),
                           "imageCredit": (g.get("image") or {}).get("credit"), "url": g.get("url"), "rating": g.get("rating"),
                           "ratings": g.get("ratings"), "source": "Google", "_rank": 4})
        for n in nearby:
            add_place({"name": n["name"], "category": categorize(n["name"], n.get("description")),
                       "summary": first_sentences(n.get("extract") or n.get("description") or "", 2),
                       "lat": n.get("lat"), "lng": n.get("lng"), "image": (n.get("image") or {}).get("thumb") or n.get("thumb"),
                       "imageCredit": (n.get("image") or {}).get("credit") or {"source": "Wikipedia", "url": n.get("url")},
                       "url": n.get("url"), "source": "Wikipedia", "_rank": 2}, n.get("wikidata"))
        for o in R.get("opentripmap") or []:
            add_place({"name": o["name"], "category": categorize(o.get("kinds", "").replace(",", " ")), "summary": "",
                       "lat": o.get("lat"), "lng": o.get("lng"), "image": None, "url": "https://opentripmap.com/en/card/" + o["xid"] if o.get("xid") else None,
                       "source": "OpenTripMap", "_rank": 0 + (o.get("rate") or 0) / 10}, o.get("wikidata"))
        # Photo-first, then source rank; keep listing order inside a rank.
        places = [p for _i, p in sorted(enumerate(places), key=lambda t: (-(1 if t[1].get("image") else 0), -t[1]["_rank"], t[0]))][:18]
        for p in places:
            p.pop("_rank", None)

        price_of = {"budget": "$", "cheap": "$", "mid-range": "$$", "mid range": "$$", "moderate": "$$", "splurge": "$$$", "expensive": "$$$", "upscale": "$$$"}
        food, fseen = [], set()

        def add_food(f):
            k = norm(f["name"])
            if not k or k in fseen:
                return
            fseen.add(k)
            food.append(f)

        for x in [l for l in listings if l["type"] == "eat"]:
            w = wd.get(x.get("wikidata") or "") or {}
            im = img_for(x)
            if lat is not None and (x.get("lat") or w.get("lat")) is not None and km(lat, lng, x.get("lat") or w.get("lat"), x.get("lng") or w.get("lng")) > 60:
                continue
            add_food({"name": x["name"], "localName": x.get("alt") or None, "cuisine": None,
                      "price": price_of.get((x.get("sub") or "").lower().strip()), "area": x.get("district") or None,
                      "summary": first_sentences(x["content"], 2), "lat": x.get("lat") or w.get("lat"), "lng": x.get("lng") or w.get("lng"),
                      "hours": x.get("hours") or None, "url": x.get("url"), "image": (im or {}).get("thumb"),
                      "imageCredit": (im or {}).get("credit"), "source": "Wikivoyage"})
            if len(food) >= 8:
                break
        for f in R.get("foursquare") or []:
            if f.get("name") and len(food) < 12:
                add_food({"name": f["name"], "cuisine": f.get("cuisine"), "area": f.get("area"), "summary": "", "lat": f.get("lat"),
                          "lng": f.get("lng"), "url": f.get("url"), "source": "Foursquare"})
        for f in R.get("overpass") or []:
            if len(food) >= 12:
                break
            add_food({"name": f["name"], "localName": f.get("localName"), "cuisine": f.get("cuisine"), "summary": "",
                      "lat": f.get("lat"), "lng": f.get("lng"), "hours": f.get("hours"),
                      "url": f.get("url") or "https://www.openstreetmap.org/" + f["osm"], "source": "OpenStreetMap"})

        must = []
        for t in (wv.get("staySafe") or []) + (wv.get("respect") or []) + (wv.get("connect") or []):
            must.append(first_sentences(t, 3, 360))
        summary_paras = []
        if wp.get("extract"):
            summary_paras.append(first_sentences(wp["extract"], 4, 700))
        if wv.get("lead"):
            summary_paras.append(first_sentences(wv["lead"][0], 3, 500))
        hero = wp.get("image")
        if not hero and self.key("UNSPLASH_KEY"):
            try:
                hero = self.cached("unsplash", norm(city), lambda: self.unsplash(city), ttl=86400)
                status["unsplash"] = "ok"
            except Exception:
                status["unsplash"] = "error"
        if not hero and places:
            p0 = next((p for p in places if p.get("image")), None)
            if p0:
                hero = {"url": p0["image"], "thumb": p0["image"], "credit": p0.get("imageCredit")}

        sources = []
        if wp.get("found"):
            sources.append({"name": "Wikipedia: " + (wp.get("title") or city), "url": wp.get("url"), "license": "CC BY-SA 4.0"})
        if wv.get("found"):
            sources.append({"name": "Wikivoyage: " + wv.get("title", city), "url": wv.get("url"), "license": "CC BY-SA 4.0"})
            for dname in wv.get("districts") or []:
                sources.append({"name": "Wikivoyage: " + dname, "url": "https://%s.wikivoyage.org/wiki/%s" % (lang, urllib.parse.quote(dname.replace(" ", "_"))), "license": "CC BY-SA 4.0"})
        if any(p.get("imageCredit", {}) and (p.get("imageCredit") or {}).get("source") == "Wikimedia Commons" for p in places) or (hero or {}).get("credit", {}).get("source") == "Wikimedia Commons":
            sources.append({"name": "Photos: Wikimedia Commons (credits on each photo)", "url": "https://commons.wikimedia.org/", "license": "various free licenses"})
        if any(f.get("source") == "OpenStreetMap" for f in food):
            sources.append({"name": "Restaurants: © OpenStreetMap contributors", "url": "https://www.openstreetmap.org/copyright", "license": "ODbL"})
        if R.get("opentripmap"):
            sources.append({"name": "OpenTripMap", "url": "https://opentripmap.com", "license": "ODbL / CC BY-SA"})
        if R.get("foursquare"):
            sources.append({"name": "Powered by Foursquare", "url": "https://foursquare.com"})
        if R.get("google"):
            sources.append({"name": "Google Maps", "url": "https://maps.google.com"})
        if (hero or {}).get("credit", {}).get("source") == "Unsplash":
            sources.append({"name": "Photo: %s on Unsplash" % (hero["credit"].get("author") or "Unsplash"), "url": hero["credit"].get("authorUrl") or hero["credit"]["url"]})

        weather = {"summary": first_sentences(wv["climate"][0], 2, 300)} if wv.get("climate") else None
        tagline = _clean(wp.get("description") or "", 70) or None
        if tagline:
            tagline = tagline[0].upper() + tagline[1:]
        partial = any(v != "ok" for v in status.values())
        return {"stayId": None, "city": wp.get("title") or wv.get("title") or city, "live": True,
                "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "tagline": tagline, "summary": "\n\n".join(summary_paras), "image": (hero or {}).get("url"),
                "imageCredit": (hero or {}).get("credit"), "weather": weather,
                "gettingAround": " ".join(wv.get("getAround") or []) or None, "mustKnow": [m for m in must if m][:6],
                "places": places, "food": food[:12], "sources": sources, "partial": partial, "providers": status,
                "found": bool(wp.get("found") or wv.get("found") or places or food)}

    # ── photos ──
    def photos(self, q, lat, lng, lang="en"):
        where = "" if lat is None else "%.3f,%.3f" % (lat, lng)
        key = "%s|%s|%s" % (lang, norm(q), where)
        res = self.cached("photos", key, lambda: self._photos(q, lat, lng, lang))
        if not res and self.key("UNSPLASH_KEY") and lat is None:
            try:
                u = self.cached("unsplash", norm(q), lambda: self.unsplash(q), ttl=86400)
                res = [u] if u else []
            except Exception:
                res = []
        return res or []

    def _photos(self, q, lat, lng, lang):
        params = {"action": "query", "format": "json", "formatversion": "2", "generator": "search", "gsrsearch": q, "gsrlimit": "5",
                  "prop": "pageimages|coordinates|info", "piprop": "thumbnail|name", "pithumbsize": "800", "inprop": "url"}
        d = self.http.get(self.url("wikipedia", lang), params)
        pages = sorted((d.get("query") or {}).get("pages") or [], key=lambda p: p.get("index", 99))
        qtok = {t for t in re.findall(r"[a-z0-9一-鿿]{4,}", norm_spaces(q))}
        pick = None
        for p in pages:
            if not p.get("thumbnail") or not p.get("pageimage"):
                continue
            c = (p.get("coordinates") or [{}])[0]
            if lat is not None:
                if c.get("lat") is None or km(lat, lng, c["lat"], c["lon"]) > 30:
                    continue
            ttok = set(re.findall(r"[a-z0-9一-鿿]{4,}", norm_spaces(p.get("title"))))
            if qtok and ttok and not (qtok & ttok):
                continue
            pick = p
            break
        if not pick:
            return []
        im = self.commons_images([pick["pageimage"]], lang=lang).get(pick["pageimage"])
        rec = im or {"url": pick["thumbnail"]["source"], "thumb": pick["thumbnail"]["source"], "credit": {"source": "Wikipedia", "url": pick.get("fullurl")}}
        rec = dict(rec, title=pick.get("title"), page=pick.get("fullurl"))
        return [rec]


def norm_spaces(s):
    s = unicodedata.normalize("NFKD", str(s or "").lower())
    return re.sub(r"[̀-ͯ]", "", s)
