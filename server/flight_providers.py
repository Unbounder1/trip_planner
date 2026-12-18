"""Live flight options for Tripboard: real one-way fares for a route and a date (stdlib only).

Routes (wired by tripboard_server.py; signed-in users only, GET only):
    GET /api/flights?from=SZX&to=HRB&date=2027-01-07&adults=5&currency=USD
        -> {flights: [{airline, logo, flightNumbers, depart, arrive, durationMin, stops, stopAirports, price, currency,
                       perPerson: true, bookingUrl, provider, cheapest?, fastest?}],
            provider, providerName, cachedAt, cached, note, links: [{label, url}], from, to, date, adults, currency}
        No provider configured -> {flights: [], needsKey: true, env: [...], note, links}
        Every answer (unless FLIGHT_ROUTES=0) also has the airlines that fly the route, from Wikipedia (no key):
            routes: [{airline, iata?, seasonal, charter, listedAt: [IATA...], links: {googleFlights, airline?}}] | null,
            routesSource: {name: "Wikipedia", url, license: "CC BY-SA 4.0"}, routesSources: [{airport, title, url}]
        (server/flight_routes.py; routes is null with routesNote when the lookup failed or ran out of time).
    GET /api/flights/status[?clear=1]   admins: providers, cache stats, limits, recent errors (clear=1 empties the cache)
    Admins may add &provider=<id>&fresh=1 to /api/flights (the admin console's test lookup).

Providers, tried in FLIGHT_PROVIDERS order (default "serpapi,travelpayouts"); only those with a key run. The first one
that returns at least one flight answers; an error or an empty answer moves on to the next.
    serpapi        SerpApi Google Flights: GET {SERPAPI_URL}?engine=google_flights&departure_id&arrival_id&outbound_date
                   &type=2&adults=1&currency&hl[&gl]&api_key. Env SERPAPI_KEY (the same key as the hotel fallback),
                   SERPAPI_URL (default https://serpapi.com/search.json), SERPAPI_HL / SERPAPI_GL.
                   Asked for ONE adult, so `price` is a per-person fare (Google shows the party's total otherwise).
    travelpayouts  Travelpayouts / Aviasales Data API: GET {TRAVELPAYOUTS_URL}/aviasales/v3/prices_for_dates?origin
                   &destination&departure_at&one_way=true&currency&sorting=price&limit=30 with header X-Access-Token.
                   Env TRAVELPAYOUTS_TOKEN, TRAVELPAYOUTS_URL (default https://api.travelpayouts.com),
                   TRAVELPAYOUTS_MARKER (optional affiliate marker added to the Aviasales links).
                   Prices are cached fares Aviasales users found in the last days (per person); no arrival times.

Answers are cached in DATA_DIR/flights.sqlite3 for FLIGHTS_TTL_HOURS (default 6) per route + date + travelers +
currency. Limits on uncached lookups: FLIGHTS_USER_LIMIT per user per hour (default 20; then 429) and
FLIGHTS_GLOBAL_LIMIT for the whole server per hour (default 100; then an empty answer with a note). FLIGHTS_TIMEOUT
(seconds per provider request, default 10). Keys are read at request time and never returned or logged.
FLIGHT_ROUTES=0 turns the Wikipedia airline list off; FLIGHT_ROUTES_BUDGET (seconds a request waits for it, default 12),
FLIGHT_ROUTES_USER_LIMIT (uncached airport lookups per user per hour, default 60), FLIGHT_ROUTES_TTL_DAYS (default 30).
"""
import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from datetime import date, datetime, timedelta

import flight_routes

VERSION = "1"
_svc = None


def init(ext_ctx):
    """Called by tripboard_server.load_flights(); returns the service (has .owns(path) and .handle(...))."""
    global _svc
    _svc = FlightService(ext_ctx)
    return _svc


def _env(name, default=None):
    v = os.environ.get(name)
    return v.strip() if v and v.strip() else default


def _int_env(name, default):
    try:
        return int(float(_env(name, default)))
    except (TypeError, ValueError):
        return int(default)


class ProviderError(Exception):
    pass


# ───────────────────────────── query + links ─────────────────────────────
IATA = re.compile(r"^[A-Z]{3}$")


class FlightQuery:
    def __init__(self, origin, dest, day, adults=1, currency="USD"):
        self.origin, self.dest, self.date, self.adults, self.currency = origin, dest, day, adults, currency

    def key(self):
        return "%s-%s|%s|%d|%s" % (self.origin, self.dest, self.date, self.adults, self.currency)


def parse_query(q, today=None):
    """Validate the request's query dict; raises ValueError with a message for the user."""
    o = str(q.get("from") or "").strip().upper()
    d = str(q.get("to") or "").strip().upper()
    if not IATA.match(o) or not IATA.match(d):
        raise ValueError("Add ?from= and ?to= as 3-letter airport codes (e.g. SZX, HRB).")
    if o == d:
        raise ValueError("From and to are the same airport.")
    try:
        day = datetime.strptime(str(q.get("date") or ""), "%Y-%m-%d").date()
    except ValueError:
        raise ValueError("Add ?date=YYYY-MM-DD.")
    today = today or date.today()
    if day < today - timedelta(days=1) or day > today + timedelta(days=366):
        raise ValueError("The date must be between today and a year from now.")
    try:
        adults = int(q.get("adults") or 1)
    except ValueError:
        raise ValueError("adults must be a number.")
    if not 1 <= adults <= 9:
        raise ValueError("adults must be 1 to 9.")
    cur = str(q.get("currency") or "USD").strip().upper()
    if not re.match(r"^[A-Z]{3}$", cur):
        raise ValueError("currency must be a 3-letter code (e.g. USD).")
    return FlightQuery(o, d, day.isoformat(), adults, cur)


def google_flights_url(o, d, day, airline=None):
    q = "Flights from %s to %s on %s" % (o, d, day) + (" on %s" % airline if airline else "")
    return "https://www.google.com/travel/flights?q=" + urllib.parse.quote(q)


def search_links(fq):
    """Search pages for the route and date: always shown next to (or instead of) live options."""
    return [
        {"label": "Google Flights", "url": google_flights_url(fq.origin, fq.dest, fq.date)},
        {"label": "Trip.com", "url": "https://www.trip.com/flights/showfarefirst?dcity=%s&acity=%s&ddate=%s&triptype=ow&class=y&quantity=%d"
         % (fq.origin.lower(), fq.dest.lower(), fq.date, fq.adults)},
        {"label": "Kiwi.com", "url": "https://www.kiwi.com/en/search/results/%s/%s/%s/no-return/?adults=%d&sortBy=price"
         % (fq.origin.lower(), fq.dest.lower(), fq.date, fq.adults)},
    ]


# A few airline names for Travelpayouts (it gives IATA codes only); unknown codes are shown as the code.
AIRLINES = {
    "CA": "Air China", "CZ": "China Southern", "MU": "China Eastern", "HU": "Hainan Airlines", "ZH": "Shenzhen Airlines",
    "3U": "Sichuan Airlines", "MF": "Xiamen Airlines", "FM": "Shanghai Airlines", "9C": "Spring Airlines", "HO": "Juneyao Air",
    "SC": "Shandong Airlines", "KN": "China United", "GS": "Tianjin Airlines", "8L": "Lucky Air", "JD": "Capital Airlines",
    "EU": "Chengdu Airlines", "G5": "China Express", "PN": "West Air", "BK": "Okay Airways", "TV": "Tibet Airlines",
    "GJ": "Loong Air", "DZ": "Donghai Airlines", "NS": "Hebei Airlines", "QW": "Qingdao Airlines", "AQ": "9 Air",
    "CX": "Cathay Pacific", "HX": "Hong Kong Airlines", "UO": "HK Express", "NX": "Air Macau", "BR": "EVA Air", "CI": "China Airlines",
    "SQ": "Singapore Airlines", "TR": "Scoot", "NH": "ANA", "JL": "Japan Airlines", "KE": "Korean Air", "OZ": "Asiana",
    "TG": "Thai Airways", "VN": "Vietnam Airlines", "AK": "AirAsia", "MH": "Malaysia Airlines", "EK": "Emirates", "QR": "Qatar Airways",
    "UA": "United", "AA": "American", "DL": "Delta", "AC": "Air Canada", "BA": "British Airways", "LH": "Lufthansa",
    "AF": "Air France", "KL": "KLM", "TP": "TAP Air Portugal", "IB": "Iberia", "FR": "Ryanair", "U2": "easyJet", "VY": "Vueling",
    "AZ": "ITA Airways", "LX": "Swiss", "TK": "Turkish Airlines", "QF": "Qantas", "NZ": "Air New Zealand",
}


def _airline_key(name):
    s = re.sub(r"[^a-z0-9]", "", (name or "").lower())
    return re.sub(r"(airlines|airline|airways|aviation|lines|air)$", "", s) or s


AIRLINE_ALIASES = {"XiamenAir": "MF", "China Southern Airlines": "CZ", "China Eastern Airlines": "MU", "Air China": "CA",
                   "Hainan Airlines": "HU", "LJ Air": "LT", "Ruili Airlines": "DR", "Juneyao Airlines": "HO",
                   "China United Airlines": "KN", "Okay Airways": "BK", "Chongqing Airlines": "OQ", "Urumqi Air": "UQ",
                   "Air Guilin": "GT", "GX Airlines": "GX", "Hong Kong Express": "UO", "Colorful Guizhou Airlines": "GY",
                   "Kunming Airlines": "KY", "Tibet Airlines": "TV", "Jiangxi Air": "RY", "Tianjin Airlines": "GS",
                   "Suparna Airlines": "Y8", "Fuzhou Airlines": "FU", "Grand China Air": "CN", "Beijing Capital Airlines": "JD"}
_AIRLINE_CODES = None


def airline_code(name):
    """Best-effort IATA code for an airline name from Wikipedia (None when unsure)."""
    global _AIRLINE_CODES
    if name in AIRLINE_ALIASES:
        return AIRLINE_ALIASES[name]
    if _AIRLINE_CODES is None:
        _AIRLINE_CODES = {_airline_key(v): k for k, v in AIRLINES.items()}
        _AIRLINE_CODES.update({_airline_key(k): v for k, v in AIRLINE_ALIASES.items()})
    return _AIRLINE_CODES.get(_airline_key(name))


# ───────────────────────────── HTTP ─────────────────────────────
class Fetcher:
    def __init__(self):
        contact = _env("GUIDE_CONTACT") or _env("PUBLIC_URL") or "self-hosted"
        self.ua = "Tripboard/%s (self-hosted group trip planner; %s) python-urllib" % (VERSION, contact)
        self.count = 0
        self.errors = deque(maxlen=20)

    def get_json(self, url, params, headers=None, secrets=()):
        full = url + ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
        h = {"User-Agent": self.ua, "Accept": "application/json"}
        h.update(headers or {})
        self.count += 1
        timeout = float(_env("FLIGHTS_TIMEOUT", "10"))
        try:
            with urllib.request.urlopen(urllib.request.Request(full, headers=h), timeout=timeout) as r:
                payload = r.read(8 * 1024 * 1024)
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                body = json.loads(e.read(65536).decode("utf-8", "replace"))
                detail = scrub(str(body.get("error") or body.get("message") or ""), secrets)[:160] if isinstance(body, dict) else ""
            except Exception:
                pass
            raise ProviderError(scrub("HTTP %d%s" % (e.code, ": " + detail if detail else ""), secrets))
        except Exception as e:  # timeouts, DNS, refused: never echo the URL (it may hold a key)
            raise ProviderError(scrub(type(e).__name__ + ": " + str(getattr(e, "reason", "") or e), secrets)[:160])
        try:
            return json.loads(payload.decode("utf-8"))
        except ValueError:
            raise ProviderError("not JSON")


def scrub(msg, secrets):
    for s in secrets:
        if s:
            msg = msg.replace(s, "***")
            msg = msg.replace(urllib.parse.quote(s, safe=""), "***")
    return msg


# ───────────────────────────── providers ─────────────────────────────
def _minutes(v):
    try:
        return int(round(float(v)))
    except (TypeError, ValueError):
        return None


class SerpApiProvider:
    id, name = "serpapi", "Google Flights (SerpApi)"
    env = ("SERPAPI_KEY",)
    signup = "https://serpapi.com/users/sign_up"
    detail = "Google Flights results via SerpApi: times, stops, airlines, prices. Free plan: 250 searches a month (shared with hotels)."

    @staticmethod
    def key():
        return _env("SERPAPI_KEY")

    def configured(self):
        return bool(self.key())

    def search(self, fq, http):
        params = {"engine": "google_flights", "departure_id": fq.origin, "arrival_id": fq.dest, "outbound_date": fq.date,
                  "type": "2", "adults": "1", "currency": fq.currency, "hl": _env("SERPAPI_HL", "en"), "api_key": self.key()}
        if _env("SERPAPI_GL"):
            params["gl"] = _env("SERPAPI_GL")
        data = http.get_json(_env("SERPAPI_URL", "https://serpapi.com/search.json"), params, secrets=(self.key(),))
        return self.parse(data, fq)

    @staticmethod
    def parse(data, fq):
        if not isinstance(data, dict):
            raise ProviderError("unexpected answer")
        if data.get("error") and not (data.get("best_flights") or data.get("other_flights")):
            err = str(data["error"])
            if re.search(r"hasn't returned any results|no results", err, re.I):
                return []
            raise ProviderError(err[:160])
        book = (data.get("search_metadata") or {}).get("google_flights_url") or google_flights_url(fq.origin, fq.dest, fq.date)
        out = []
        for it in (data.get("best_flights") or []) + (data.get("other_flights") or []):
            segs = [s for s in (it.get("flights") or []) if isinstance(s, dict)]
            price = it.get("price")
            if not segs or not isinstance(price, (int, float)) or price <= 0:
                continue
            first, last = segs[0], segs[-1]
            dep = str((first.get("departure_airport") or {}).get("time") or "").replace(" ", "T")[:16]
            arr = str((last.get("arrival_airport") or {}).get("time") or "").replace(" ", "T")[:16]
            names = []
            for s in segs:
                if s.get("airline") and s["airline"] not in names:
                    names.append(s["airline"])
            lays = [l for l in (it.get("layovers") or []) if isinstance(l, dict)]
            dur = _minutes(it.get("total_duration"))
            if dur is None:
                parts = [_minutes(s.get("duration")) for s in segs] + [_minutes(l.get("duration")) for l in lays]
                dur = sum(p for p in parts if p) or None
            out.append({
                "airline": " / ".join(names) or "Flight",
                "logo": it.get("airline_logo") or first.get("airline_logo") or None,
                "flightNumbers": [re.sub(r"\s+", " ", str(s["flight_number"])).strip() for s in segs if s.get("flight_number")],
                "depart": dep or None, "arrive": arr or None, "durationMin": dur,
                "stops": len(lays) if lays else len(segs) - 1,
                "stopAirports": [l.get("id") or l.get("name") for l in lays if l.get("id") or l.get("name")],
                "price": round(float(price), 2), "currency": fq.currency, "perPerson": True,
                "bookingUrl": book, "provider": SerpApiProvider.id,
            })
        return out


class TravelpayoutsProvider:
    id, name = "travelpayouts", "Aviasales (Travelpayouts)"
    env = ("TRAVELPAYOUTS_TOKEN",)
    signup = "https://www.travelpayouts.com/"
    detail = "Cheapest fares Aviasales users found in the last days (cached, not live); departure time, stops and a booking link. Free."

    @staticmethod
    def key():
        return _env("TRAVELPAYOUTS_TOKEN")

    def configured(self):
        return bool(self.key())

    def search(self, fq, http):
        params = {"origin": fq.origin, "destination": fq.dest, "departure_at": fq.date, "one_way": "true",
                  "currency": fq.currency.lower(), "sorting": "price", "limit": "30", "unique": "false"}
        base = _env("TRAVELPAYOUTS_URL", "https://api.travelpayouts.com").rstrip("/")
        data = http.get_json(base + "/aviasales/v3/prices_for_dates", params, headers={"X-Access-Token": self.key()}, secrets=(self.key(),))
        return self.parse(data, fq)

    @staticmethod
    def parse(data, fq):
        if not isinstance(data, dict):
            raise ProviderError("unexpected answer")
        if data.get("success") is False:
            raise ProviderError(str(data.get("error") or "request failed")[:160])
        marker = _env("TRAVELPAYOUTS_MARKER")
        out = []
        for t in data.get("data") or []:
            if not isinstance(t, dict):
                continue
            price = t.get("price") or t.get("value")
            dep = str(t.get("departure_at") or "")
            if not isinstance(price, (int, float)) or price <= 0 or not dep.startswith(fq.date):
                continue
            code = str(t.get("airline") or "").upper()
            num = str(t.get("flight_number") or "").strip()
            link = str(t.get("link") or "")
            if link.startswith("/"):
                link = "https://www.aviasales.com" + link
            elif not link.startswith("https://"):
                link = ""
            if link and marker:
                link += ("&" if "?" in link else "?") + "marker=" + urllib.parse.quote(marker)
            transfers = t.get("transfers")
            out.append({
                "airline": AIRLINES.get(code, code or "Flight"),
                "logo": ("https://pics.avs.io/64/64/%s.png" % code) if re.match(r"^[A-Z0-9]{2}$", code) else None,
                "flightNumbers": [code + num] if code and num else [],
                "depart": dep[:16], "arrive": None,
                "durationMin": _minutes(t.get("duration_to") or t.get("duration")),
                "stops": int(transfers) if isinstance(transfers, (int, float)) else 0,
                "stopAirports": [],
                "price": round(float(price), 2), "currency": fq.currency, "perPerson": True,
                "bookingUrl": link or google_flights_url(fq.origin, fq.dest, fq.date), "provider": TravelpayoutsProvider.id,
            })
        return out


PROVIDERS = {p.id: p for p in (SerpApiProvider(), TravelpayoutsProvider())}
NOTES = {
    "serpapi": "Live Google Flights prices per person, one way, economy. Check the final price on the booking site.",
    "travelpayouts": "Recent fares Aviasales users found (cached, may have changed), per person, one way. Check on the booking site.",
}


def finish(flights):
    """Sort by price (then duration), drop duplicates, flag the cheapest and the fastest; at most 20."""
    seen, out = set(), []
    for f in sorted(flights, key=lambda f: (f["price"], f.get("durationMin") or 10 ** 6, f.get("depart") or "")):
        k = (tuple(f.get("flightNumbers") or ()) or f.get("airline"), f.get("depart"))
        if k in seen:
            continue
        seen.add(k)
        out.append(dict(f))
    out = out[:20]
    if out:
        out[0]["cheapest"] = True
        timed = [f for f in out if f.get("durationMin")]
        if timed:
            min(timed, key=lambda f: (f["durationMin"], f["price"]))["fastest"] = True
    return out


# ───────────────────────────── cache + limits ─────────────────────────────
class Cache:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.hits = 0
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with self._conn() as c:
            c.execute("CREATE TABLE IF NOT EXISTS flight_cache (key TEXT PRIMARY KEY, provider TEXT, value TEXT NOT NULL, "
                      "created REAL NOT NULL, expires REAL NOT NULL)")
            c.execute("CREATE TABLE IF NOT EXISTS route_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, "
                      "created REAL NOT NULL, expires REAL NOT NULL)")

    def _conn(self):
        return sqlite3.connect(self.path, timeout=10)

    def get(self, key):
        with self.lock:
            c = self._conn()
            try:
                row = c.execute("SELECT value, created, expires FROM flight_cache WHERE key=?", (key,)).fetchone()
            finally:
                c.close()
        if row and row[2] > time.time():
            self.hits += 1
            return json.loads(row[0]), row[1]
        return None

    def put(self, key, provider, value, ttl):
        with self.lock:
            c = self._conn()
            try:
                now = time.time()
                c.execute("INSERT OR REPLACE INTO flight_cache (key, provider, value, created, expires) VALUES (?,?,?,?,?)",
                          (key, provider, json.dumps(value, ensure_ascii=False), now, now + ttl))
                c.execute("DELETE FROM flight_cache WHERE expires < ?", (now - 86400,))
                c.commit()
            finally:
                c.close()
            return now

    def stats(self):
        with self.lock:
            c = self._conn()
            try:
                n, fresh = c.execute("SELECT count(*), coalesce(sum(expires > ?), 0) FROM flight_cache", (time.time(),)).fetchone()
            finally:
                c.close()
        return {"entries": n, "fresh": fresh, "hits": self.hits, "bytes": os.path.getsize(self.path) if os.path.exists(self.path) else 0}

    def clear(self):
        with self.lock:
            c = self._conn()
            try:
                n = c.execute("DELETE FROM flight_cache").rowcount
                c.execute("DELETE FROM route_cache")
                c.commit()
            finally:
                c.close()
        return n


class RouteCache:
    """Wikipedia airport data (flight_routes.py), in the same sqlite file as the flight answers: get(key) / put(key, value, ttl)."""

    def __init__(self, cache):
        self.c = cache

    def get(self, key):
        with self.c.lock:
            c = self.c._conn()
            try:
                row = c.execute("SELECT value FROM route_cache WHERE key=? AND expires > ?", (key, time.time())).fetchone()
            finally:
                c.close()
        return json.loads(row[0]) if row else None

    def put(self, key, value, ttl):
        with self.c.lock:
            c = self.c._conn()
            try:
                now = time.time()
                c.execute("INSERT OR REPLACE INTO route_cache (key, value, created, expires) VALUES (?,?,?,?)",
                          (key, json.dumps(value, ensure_ascii=False), now, now + ttl))
                c.execute("DELETE FROM route_cache WHERE expires < ?", (now - 86400,))
                c.commit()
            finally:
                c.close()

    def count(self):
        with self.c.lock:
            c = self.c._conn()
            try:
                return c.execute("SELECT count(*) FROM route_cache WHERE key LIKE 'airport:%' AND expires > ?", (time.time(),)).fetchone()[0]
            finally:
                c.close()


class Window:
    """Hits in the last hour, per key."""

    def __init__(self):
        self.lock = threading.Lock()
        self.q = {}

    def count(self, key):
        with self.lock:
            d = self.q.get(key)
            now = time.time()
            while d and d[0] < now - 3600:
                d.popleft()
            return len(d) if d else 0

    def add(self, key):
        with self.lock:
            self.q.setdefault(key, deque()).append(time.time())

    def oldest(self, key):
        with self.lock:
            d = self.q.get(key)
            return d[0] if d else time.time()


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


# ───────────────────────────── service ─────────────────────────────
class FlightService:
    def __init__(self, ext):
        self.ext = ext
        self.log = ext.log
        self.cache = Cache(os.path.join(ext.data_dir, "flights.sqlite3"))
        self.http = Fetcher()
        self.limits = Window()
        self.inflight = {}
        self.inflight_lock = threading.Lock()
        self.route_cache = RouteCache(self.cache)
        self.route_finder = flight_routes.RouteFinder(self.http, self.route_cache, self.log)

    @staticmethod
    def owns(path):
        return path == "/api/flights" or path.startswith("/api/flights/")

    # read at call time so an admin can change the environment and restart
    @staticmethod
    def order():
        ids = [x.strip().lower() for x in (_env("FLIGHT_PROVIDERS", "serpapi,travelpayouts")).split(",")]
        return [i for i in dict.fromkeys(ids) if i in PROVIDERS]

    def providers(self):
        return [{"id": p.id, "name": p.name, "configured": p.configured(), "env": list(p.env), "signup": p.signup, "detail": p.detail,
                 "inOrder": p.id in self.order()} for p in PROVIDERS.values()]

    def status(self):
        return {"providers": self.providers(), "order": self.order(), "cache": self.cache.stats(),
                "ttlHours": self.ttl() / 3600, "lookupsLastHour": self.limits.count("*"),
                "userLimit": _int_env("FLIGHTS_USER_LIMIT", 20), "globalLimit": _int_env("FLIGHTS_GLOBAL_LIMIT", 100),
                "requests": self.http.count, "recentErrors": list(self.http.errors)[-10:],
                "routes": {"enabled": flight_routes.enabled(), "source": "Wikipedia", "airportsCached": self.route_cache.count()}}

    @staticmethod
    def ttl():
        try:
            return max(0.0, float(_env("FLIGHTS_TTL_HOURS", "6"))) * 3600
        except ValueError:
            return 6 * 3600.0

    def handle(self, handler, method, path, query, user):
        e = self.ext
        if method != "GET":
            raise e.ApiError(405, "method_not_allowed", "Method not allowed.")
        admin = e.is_admin(user)
        if path == "/api/flights/status":
            if not admin:
                raise e.ApiError(403, "not_admin", "Admins only. Add your email to ADMIN_EMAILS on the server.")
            out = self.status()
            if query.get("clear") == "1":
                out["cleared"] = self.cache.clear()
                out["cache"] = self.cache.stats()
            e.json_response(handler, 200, out)
            return True
        if path != "/api/flights":
            return False
        try:
            fq = parse_query(query)
        except ValueError as ex:
            raise e.ApiError(400, "bad_request", str(ex))
        only = (query.get("provider") or "").strip().lower() if admin else ""
        fresh = admin and query.get("fresh") == "1"
        e.json_response(handler, 200, self.lookup(fq, user["id"], only=only or None, fresh=fresh))
        return True

    def lookup(self, fq, user_id, only=None, fresh=False):
        routes = self._routes_async(fq, user_id)
        out = self._lookup(fq, user_id, only, fresh)
        if routes is not None:
            out.update(routes())
        return out

    # ── airlines on the route (Wikipedia; no key) ──
    def _routes_async(self, fq, user_id):
        """Start the Wikipedia lookup next to the priced search; returns a function that waits (bounded) for it."""
        if not flight_routes.enabled():
            return None
        box = {}

        def run():
            try:
                box["ans"] = self.routes(fq, user_id)
            except Exception as ex:  # network / parse trouble: the answer just has no airline list
                msg = str(ex)[:160]
                self.http.errors.append({"provider": "wikipedia", "error": msg, "at": iso(time.time())})
                self.log.warning("flights: route lookup %s-%s failed: %s", fq.origin, fq.dest, msg)
                box["err"] = msg

        t = threading.Thread(target=run, name="flight-routes", daemon=True)
        t.start()
        started = time.time()

        def wait():
            try:
                budget = float(_env("FLIGHT_ROUTES_BUDGET", "12"))
            except ValueError:
                budget = 12.0
            t.join(max(0.0, budget - (time.time() - started)))
            if "ans" in box:
                return box["ans"]
            return {"routes": None, "routesNote": "Airline list unavailable right now." if "err" in box else "Still looking up airlines; try again shortly."}

        return wait

    def routes(self, fq, user_id):
        cached = all(self.route_cache.get("airport:" + c) is not None for c in (fq.origin, fq.dest))
        if not cached:
            lim = _int_env("FLIGHT_ROUTES_USER_LIMIT", 60)
            if self.limits.count("r:%s" % user_id) >= lim:
                return {"routes": None, "routesNote": "Too many airline lookups this hour. Try again later."}
            self.limits.add("r:%s" % user_id)
        r = self.route_finder.routes(fq.origin, fq.dest)
        sites = {}
        arts = [x["article"] for x in r["routes"] if x.get("article")]
        if arts:
            try:
                sites = self.route_finder.websites(arts)
            except Exception as ex:  # websites are a nicety
                self.log.info("flights: airline websites failed: %s", ex)
        out = []
        for x in r["routes"]:
            links = {"googleFlights": google_flights_url(fq.origin, fq.dest, fq.date, x["airline"])}
            if sites.get(x.get("article")):
                links["airline"] = sites[x["article"]]
            item = {"airline": x["airline"], "seasonal": x["seasonal"], "charter": x["charter"], "listedAt": x["listedAt"], "links": links}
            code = airline_code(x["airline"])
            if code:
                item["iata"] = code
            if x.get("article"):
                item["wiki"] = flight_routes.article_url(x["article"])
            out.append(item)
        return {"routes": out, "routesSource": r["source"], "routesSources": r["sources"]}

    def _lookup(self, fq, user_id, only=None, fresh=False):
        base = {"from": fq.origin, "to": fq.dest, "date": fq.date, "adults": fq.adults, "currency": fq.currency, "links": search_links(fq)}
        order = [only] if only else self.order()
        active = [PROVIDERS[i] for i in order if i in PROVIDERS and PROVIDERS[i].configured()]
        if not active:
            env = sorted({v for i in (order or PROVIDERS) if i in PROVIDERS for v in PROVIDERS[i].env})
            return dict(base, flights=[], provider=None, needsKey=True, env=env,
                        note="Live flight prices need a free SerpApi or Travelpayouts key: set %s on the server and restart." % " or ".join(env))
        key = (only + ":" if only else "") + fq.key()
        if not fresh:
            hit = self.cache.get(key)
            if hit:
                return dict(base, **dict(hit[0], cached=True, cachedAt=iso(hit[1])))
        # one upstream lookup per key at a time: a second identical request waits for the first one's answer
        with self.inflight_lock:
            ev = self.inflight.get(key)
            owner = ev is None
            if owner:
                ev = self.inflight[key] = threading.Event()
        if not owner:
            ev.wait(float(_env("FLIGHTS_TIMEOUT", "10")) * (len(active) + 1))
            hit = self.cache.get(key)
            if hit:
                return dict(base, **dict(hit[0], cached=True, cachedAt=iso(hit[1])))
        try:
            return dict(base, **self._fetch(fq, key, active, user_id))
        finally:
            if owner:
                with self.inflight_lock:
                    self.inflight.pop(key, None)
                ev.set()

    def _fetch(self, fq, key, active, user_id):
        ulimit, glimit = _int_env("FLIGHTS_USER_LIMIT", 20), _int_env("FLIGHTS_GLOBAL_LIMIT", 100)
        if self.limits.count("u:%s" % user_id) >= ulimit:
            wait = int(max(60, self.limits.oldest("u:%s" % user_id) + 3600 - time.time()))
            raise self.ext.ApiError(429, "rate_limited", "Too many flight searches this hour. Try again later.", retryAfter=wait)
        if self.limits.count("*") >= glimit:
            return {"flights": [], "provider": None, "limited": True,
                    "note": "This server has used its flight searches for this hour. Try again later, or use the search links."}
        self.limits.add("u:%s" % user_id)
        self.limits.add("*")
        errors, empty_from = [], None
        for p in active:
            try:
                flights = finish(p.search(fq, self.http))
            except ProviderError as ex:
                msg = scrub(str(ex), [x.key() for x in PROVIDERS.values()])
                self.http.errors.append({"provider": p.id, "error": msg, "at": iso(time.time())})
                self.log.warning("flights: %s failed for %s: %s", p.id, fq.key(), msg)
                errors.append({"provider": p.id, "message": msg})
                continue
            except Exception as ex:  # a parser bug must not take the request down
                self.log.exception("flights: %s crashed", p.id)
                errors.append({"provider": p.id, "message": type(ex).__name__})
                continue
            if flights:
                ans = {"flights": flights, "provider": p.id, "providerName": p.name, "note": NOTES.get(p.id, ""), "errors": errors}
                ans["cachedAt"] = iso(self.cache.put(key, p.id, ans, self.ttl()))
                ans["cached"] = False
                return ans
            empty_from = empty_from or p
        if empty_from is not None:  # answered, just nothing for that day: cache it too (saves the quota)
            ans = {"flights": [], "provider": empty_from.id, "providerName": empty_from.name, "errors": errors,
                   "note": "No flights found for this day. Try the search links."}
            ans["cachedAt"] = iso(self.cache.put(key, empty_from.id, ans, self.ttl()))
            ans["cached"] = False
            return ans
        return {"flights": [], "provider": None, "unavailable": True, "errors": errors,
                "note": "Live flight prices are unavailable right now. Try the search links."}
