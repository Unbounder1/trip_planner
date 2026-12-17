#!/usr/bin/env python3
"""Tests for live city guides + photos (server/guide_providers.py). No real network: every upstream (MediaWiki for
Wikipedia/Wikivoyage/Commons, Wikidata, Overpass, OpenTripMap, Foursquare, Google Places, Unsplash) is a fake local
HTTP server, wired in through the env-overridable base URLs.

    python3 -m unittest server/test_guides_live.py -v

`FakeUpstream` is also used by the Playwright test tests/test_guides_live.py.
"""
import base64
import json
import os
import sqlite3
import sys
import tempfile
import shutil
import threading
import time
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEhgHAuqKZmQAAAABJRU5ErkJggg==")
LISBON = (38.7223, -9.1393)

WIKITEXT = """{{pagebanner|Lisbon banner.jpg}}
'''Lisbon''' is the hilly, coastal capital city of [[Portugal]]. Trams rattle up steep lanes and the light is famous.

It is a great base for day trips to [[Sintra]].

==Understand==
===Climate===
Lisbon has mild, rainy winters and hot, dry summers, so pack a light jacket from November to March.

==Get around==
Lisbon has an efficient public transport network of metro, trams, buses and ferries. A rechargeable Navegante card works on all of them.

Walking is pleasant but hilly; wear good shoes.

==See==
In Alfama the major sights include [[Lisbon/Alfama#Q636780|St. George's Castle]].
* {{see | name=Belém Tower | alt=Torre de Belém | url=https://www.torrebelem.gov.pt/ | lat=38.6916 | long=-9.2160 | hours=10:00-18:30 | price=€8 | wikidata=Q127589 | content=A 16th-century fortified tower at the mouth of the Tagus, {{m|30}} tall. A UNESCO site. }}
* {{see | name=Jerónimos Monastery | lat=38.6979 | long=-9.2063 | price=Free on Sundays | image=Jeronimos monastery.jpg | content=Manueline masterpiece; the cloister is stunning. }}
* {{see | name=Museu Nacional do Azulejo | lat=38.7244 | long=-9.1136 | wikidata=Q1131442 | content=Museum of [[azulejo]] tiles in a former convent. }}
* {{see | name=Miradouro de Santa Luzia | lat=38.7117 | long=-9.1302 | price=Free | content=Viewpoint over Alfama's rooftops. }}
* {{see | name=Far Away Sight | lat=40.5 | long=-3.7 | content=This one is in Madrid and must be dropped. }}

==Do==
* {{do | name=Tram 28 | lat=38.7139 | long=-9.1334 | content=Ride the historic yellow tram through Alfama. }}

==Eat==
===Budget===
* {{eat | name=Time Out Market | lat=38.7069 | long=-9.1459 | hours=10:00-24:00 | content=Food hall with stalls from top chefs. }}
* {{eat | name=Pastéis de Belém | lat=38.6975 | long=-9.2032 | content=The original custard tarts since 1837. }}
===Splurge===
* {{eat | name=Belcanto | lat=38.7103 | long=-9.1418 | url=https://belcanto.pt | content=Two-Michelin-star modern Portuguese. }}

==Stay safe==
Lisbon is generally safe, but pickpockets work Tram 28 and the Baixa. Keep bags zipped.

==Respect==
Portuguese is spoken here, not Spanish; a few words of Portuguese are appreciated.
"""


class FakeUpstream:
    """One local HTTP server pretending to be every upstream. Paths: /wp /wv /wd /commons /overpass /otm /fsq /google
    /unsplash /img. Counts requests per path; `fail` / `slow` / `status` let tests inject failures."""

    def __init__(self):
        self.hits = {}
        self.fail = set()        # path prefixes that return 500
        self.slow = {}           # prefix -> seconds
        self.status = {}         # prefix -> (code, headers)
        self.headers_seen = {}   # prefix -> last headers
        self.lock = threading.Lock()
        up = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.route(None)

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                self.route(self.rfile.read(n) if n else b"")

            def route(self, body):
                u = urllib.parse.urlsplit(self.path)
                q = dict(urllib.parse.parse_qsl(u.query))
                if body and self.headers.get("Content-Type", "").startswith("application/x-www-form-urlencoded"):
                    q.update(dict(urllib.parse.parse_qsl(body.decode())))
                prefix = "/" + u.path.strip("/").split("/")[0]
                with up.lock:
                    up.hits[prefix] = up.hits.get(prefix, 0) + 1
                    up.headers_seen[prefix] = dict(self.headers)
                if prefix in up.slow:
                    time.sleep(up.slow[prefix])
                if prefix in up.status:
                    code, hdrs = up.status[prefix]
                    self.send_response(code)
                    for k, v in hdrs.items():
                        self.send_header(k, v)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if prefix in up.fail:
                    self.send_response(500); self.send_header("Content-Length", "0"); self.end_headers()
                    return
                if prefix == "/img":
                    self.send_response(200); self.send_header("Content-Type", "image/png")
                    self.send_header("Content-Length", str(len(PNG))); self.end_headers(); self.wfile.write(PNG)
                    return
                try:
                    payload = up.answer(prefix, u.path, q, body, self.headers)
                except Exception as e:  # pragma: no cover - test helper
                    payload = {"error": str(e)}
                data = json.dumps(payload).encode()
                self.send_response(200); self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.httpd.daemon_threads = True
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def env(self):
        b = self.base
        return {"GUIDE_WIKIPEDIA_API": b + "/wp/api.php", "GUIDE_WIKIVOYAGE_API": b + "/wv/api.php",
                "GUIDE_WIKIDATA_API": b + "/wd/api.php", "GUIDE_COMMONS_API": b + "/commons/api.php",
                "GUIDE_OVERPASS_URL": b + "/overpass/api/interpreter", "OPENTRIPMAP_API": b + "/otm/0.1",
                "FOURSQUARE_API": b + "/fsq", "GOOGLE_PLACES_API": b + "/google/v1", "UNSPLASH_API": b + "/unsplash",
                "GUIDE_MIN_INTERVAL": "0", "GUIDE_TIMEOUT": "5"}

    def img(self, name):
        return "%s/img/%s" % (self.base, urllib.parse.quote(name.replace(" ", "_")))

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def total(self):
        return sum(self.hits.values())

    # ── fake responses ──
    def answer(self, prefix, path, q, body, headers):
        if prefix == "/wp":
            return self.wikipedia(q)
        if prefix == "/wv":
            if q.get("page") == "Lisbon":
                return {"parse": {"title": "Lisbon", "wikitext": WIKITEXT}}
            return {"error": {"code": "missingtitle", "info": "The page you specified doesn't exist."}}
        if prefix == "/wd":
            ents = {}
            for qid in q.get("ids", "").split("|"):
                if qid == "Q127589":
                    ents[qid] = {"claims": {"P18": [{"mainsnak": {"datavalue": {"value": "Belem tower.jpg"}}}],
                                            "P625": [{"mainsnak": {"datavalue": {"value": {"latitude": 38.6916, "longitude": -9.2160}}}}]},
                                 "sitelinks": {"enwiki": {"title": "Belém Tower"}}}
                elif qid == "Q636780":
                    ents[qid] = {"claims": {"P18": [{"mainsnak": {"datavalue": {"value": "Castelo sao jorge.jpg"}}}],
                                            "P625": [{"mainsnak": {"datavalue": {"value": {"latitude": 38.7139, "longitude": -9.1335}}}}]},
                                 "sitelinks": {"enwiki": {"title": "São Jorge Castle"}}, "descriptions": {"en": {"value": "castle in Lisbon"}}}
                elif qid:
                    ents[qid] = {"claims": {}, "sitelinks": {}}
            return {"entities": ents}
        if prefix == "/commons":
            pages = []
            for t in q.get("titles", "").split("|"):
                name = t[5:] if t.startswith("File:") else t
                pages.append({"title": t, "imageinfo": [{
                    "url": self.img(name), "thumburl": self.img(name),
                    "descriptionurl": "https://commons.wikimedia.org/wiki/" + urllib.parse.quote(t.replace(" ", "_")),
                    "extmetadata": {"Artist": {"value": "<a href='x'>Jane Photographer</a>"}, "LicenseShortName": {"value": "CC BY-SA 4.0"}}}]})
            return {"query": {"pages": pages}}
        if prefix == "/overpass":
            assert "amenity" in q.get("data", "")
            return {"elements": [
                {"type": "node", "id": 1, "lat": 38.711, "lon": -9.139, "tags": {"name": "Cervejaria Ramiro", "cuisine": "seafood", "website": "https://cervejariaramiro.pt", "opening_hours": "Tu-Su 12:00-24:00", "wikidata": "Q1"}},
                {"type": "way", "id": 2, "center": {"lat": 38.712, "lon": -9.140}, "tags": {"name": "Tasca do Chico", "cuisine": "portuguese"}},
                {"type": "node", "id": 3, "lat": 38.713, "lon": -9.141, "tags": {"name": "Time Out Market", "cuisine": "international"}},
            ]}
        if prefix == "/otm":
            assert q.get("apikey") == "otm-test-key"
            return [{"name": "Oceanário de Lisboa", "point": {"lat": 38.7635, "lon": -9.0937}, "kinds": "museums,aquariums", "rate": 7, "xid": "W1", "wikidata": "Q99"}]
        if prefix == "/fsq":
            assert headers.get("Authorization") == "Bearer fsq-test-key"
            return {"results": [{"name": "A Cevicheria", "latitude": 38.716, "longitude": -9.148, "categories": [{"name": "Peruvian Restaurant"}], "fsq_place_id": "f1"}]}
        if prefix == "/google":
            assert headers.get("X-Goog-Api-Key") == "g-test-key"
            if path.endswith("/media"):
                return {"photoUri": self.img("google-photo.jpg")}
            return {"places": [{"id": "g1", "displayName": {"text": "LX Factory"}, "location": {"latitude": 38.7036, "longitude": -9.1785},
                                "rating": 4.6, "userRatingCount": 5000, "editorialSummary": {"text": "Creative hub in an old factory."},
                                "googleMapsUri": "https://maps.google.com/?cid=1",
                                "photos": [{"name": "places/g1/photos/p1", "authorAttributions": [{"displayName": "Sam"}]}]}]}
        if prefix == "/unsplash":
            assert headers.get("Authorization") == "Client-ID us-test-key"
            return {"results": [{"urls": {"regular": self.img("unsplash.jpg"), "small": self.img("unsplash-s.jpg")},
                                 "user": {"name": "Ana Lens", "links": {"html": "https://unsplash.com/@ana"}}}]}
        return {}

    def wikipedia(self, q):
        if q.get("generator") == "geosearch":
            return {"query": {"pages": [
                {"title": "Lisbon Oceanarium", "description": "public aquarium in Lisbon, Portugal", "length": 30000, "pageimage": "Oceanario.jpg",
                 "thumbnail": {"source": self.img("Oceanario.jpg")}, "coordinates": [{"lat": 38.7635, "lon": -9.0937}],
                 "fullurl": "https://en.wikipedia.org/wiki/Lisbon_Oceanarium", "pageprops": {"wikibase_item": "Q99"}},
                {"title": "Rossio railway station", "description": "railway station in Lisbon", "length": 90000, "pageimage": "Rossio.jpg",
                 "thumbnail": {"source": self.img("Rossio.jpg")}, "coordinates": [{"lat": 38.714, "lon": -9.141}]},
                {"title": "Carmo Convent", "description": "ruined medieval convent and archaeological museum", "length": 20000, "pageimage": "Carmo.jpg",
                 "thumbnail": {"source": self.img("Carmo.jpg")}, "coordinates": [{"lat": 38.7120, "lon": -9.1405}],
                 "fullurl": "https://en.wikipedia.org/wiki/Carmo_Convent"},
            ]}}
        if q.get("generator") == "search":
            s = q.get("gsrsearch", "").lower()
            if "belém" in s or "belem" in s:
                return {"query": {"pages": [{"index": 1, "title": "Belém Tower", "pageimage": "Belem tower.jpg", "thumbnail": {"source": self.img("Belem tower.jpg")},
                                             "coordinates": [{"lat": 38.6916, "lon": -9.2160}], "fullurl": "https://en.wikipedia.org/wiki/Bel%C3%A9m_Tower"}]}}
            if True:  # like real search, something always comes back (the city page)
                return {"query": {"pages": [{"index": 1, "title": "Lisbon", "pageimage": "Lisbon view.jpg", "thumbnail": {"source": self.img("Lisbon view.jpg")},
                                             "coordinates": [{"lat": 38.7253, "lon": -9.15}], "fullurl": "https://en.wikipedia.org/wiki/Lisbon"}]}}
        if q.get("prop") == "extracts":
            return {"query": {"pages": [{"title": t, "extract": "%s is a well-known landmark. It draws many visitors." % t} for t in q.get("titles", "").split("|")]}}
        title = q.get("titles")
        if title == "Lisbon":
            return {"query": {"pages": [{"title": "Lisbon", "extract": "Lisbon is the capital and largest city of Portugal. It sits on seven hills above the Tagus.",
                                         "description": "capital and largest city of Portugal", "pageimage": "Lisbon view.jpg",
                                         "coordinates": [{"lat": 38.7253, "lon": -9.15}], "fullurl": "https://en.wikipedia.org/wiki/Lisbon",
                                         "pageprops": {"wikibase_item": "Q597"}}]}}
        return {"query": {"pages": [{"title": title, "missing": True}]}}


# ───────────────────────────── server harness ─────────────────────────────
GUIDE_ENV_KEYS = ["OPENTRIPMAP_KEY", "FOURSQUARE_KEY", "GOOGLE_PLACES_KEY", "UNSPLASH_KEY"]


class GuideCase(unittest.TestCase):
    keys = {}

    @classmethod
    def setUpClass(cls):
        import tripboard_server as tb
        tb.logging.getLogger("tripboard").setLevel(tb.logging.CRITICAL)
        cls.tb = tb
        cls.up = FakeUpstream()
        cls._saved = {k: os.environ.get(k) for k in list(cls.up.env()) + GUIDE_ENV_KEYS}
        os.environ.update(cls.up.env())
        for k in GUIDE_ENV_KEYS:
            os.environ.pop(k, None)
        os.environ.update(cls.keys)
        cls.tmp = tempfile.mkdtemp(prefix="tripboard-guides-")
        cls.cfg = tb.Config(host="127.0.0.1", port=0, data_dir=os.path.join(cls.tmp, "data"), static_root=cls.tmp, keepalive=1.0,
                            load_extensions=False, load_guides=True, allow_signup=True, public_url="", admin_emails={"admin@example.com"})
        cls.httpd, cls.app = tb.make_server(cls.cfg)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        cls._n = 0

    @classmethod
    def tearDownClass(cls):
        cls.tb.shutdown(cls.httpd, cls.app)
        cls.httpd.server_close()
        cls.up.stop()
        for k, v in cls._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.svc = self.app.guides
        self.assertIsNotNone(self.svc, "guide_providers didn't load")
        self.svc.cache.clear()
        self.svc.http.cooldown.clear()
        self.svc.http.next_at.clear()
        self.svc.user_hits.clear()
        self.up.fail.clear(); self.up.slow.clear(); self.up.status.clear(); self.up.hits.clear()

    def user(self, email=None):
        from test_server import Client
        type(self)._n += 1
        c = Client(self.port, "10.9.%d.%d" % (self._n // 250, self._n % 250))
        r = c.post("/api/auth/signup", {"name": "Ann", "email": email or "ann%d@example.com" % self._n, "password": "correct horse"})
        self.assertEqual(r.status, 201, r.json)
        return c

    def lisbon(self, c, **extra):
        q = dict(name="Lisbon", lat=LISBON[0], lng=LISBON[1])
        q.update(extra)
        return c.get("/api/guide?" + urllib.parse.urlencode(q))


class GuideTests(GuideCase):
    def test_requires_sign_in_and_get(self):
        from test_server import Client
        anon = Client(self.port)
        self.assertEqual(anon.get("/api/guide?name=Lisbon").status, 401)
        self.assertEqual(anon.get("/api/photos?q=Lisbon").status, 401)
        c = self.user()
        self.assertEqual(c.post("/api/guide?name=Lisbon", {}).status, 405)
        self.assertEqual(c.get("/api/guide").status, 400)
        self.assertEqual(c.get("/api/guide?name=Lisbon&lat=abc&lng=1").status, 400)
        self.assertEqual(self.up.total(), 0, "no upstream calls for rejected requests")

    def test_lisbon_guide_shape(self):
        c = self.user()
        r = self.lisbon(c)
        self.assertEqual(r.status, 200, r.json)
        g = r.json
        self.assertTrue(g["live"] and g["found"])
        self.assertFalse(g["partial"], g["providers"])
        self.assertEqual(g["city"], "Lisbon")
        self.assertEqual(g["tagline"], "Capital and largest city of Portugal")
        self.assertIn("seven hills", g["summary"])
        self.assertIn("hilly, coastal capital", g["summary"])  # Wikivoyage lead
        self.assertTrue(g["image"].endswith("/img/Lisbon_view.jpg"))
        self.assertEqual(g["imageCredit"]["author"], "Jane Photographer")
        self.assertEqual(g["imageCredit"]["license"], "CC BY-SA 4.0")
        names = [p["name"] for p in g["places"]]
        for n in ("Belém Tower", "Jerónimos Monastery", "Museu Nacional do Azulejo", "St. George's Castle", "Lisbon Oceanarium", "Carmo Convent", "Tram 28"):
            self.assertIn(n, names)
        self.assertNotIn("Far Away Sight", names)               # > 60 km from the stop
        self.assertNotIn("Rossio railway station", names)        # not a sight
        self.assertNotIn("Lisbon", names)                        # the city itself
        bt = next(p for p in g["places"] if p["name"] == "Belém Tower")
        self.assertEqual((bt["lat"], bt["lng"]), (38.6916, -9.216))
        self.assertTrue(bt["image"].endswith("/img/Belem_tower.jpg"))  # via Wikidata P18 + Commons
        self.assertEqual(bt["imageCredit"]["source"], "Wikimedia Commons")
        self.assertEqual(bt["ticket"], "€8")
        self.assertIn("30 m tall", bt["summary"])
        self.assertEqual(bt["url"], "https://www.torrebelem.gov.pt/")
        self.assertEqual(next(p for p in g["places"] if p["name"] == "Miradouro de Santa Luzia")["priceUsd"], 0)
        self.assertEqual(next(p for p in g["places"] if p["name"] == "Museu Nacional do Azulejo")["category"], "museum")
        castle = next(p for p in g["places"] if p["name"] == "St. George's Castle")
        self.assertIn("well-known landmark", castle["summary"])  # Wikipedia intro via the Wikidata sitelink
        self.assertTrue(all(p["image"] for p in g["places"][:5]), "photo cards first")
        food = {f["name"]: f for f in g["food"]}
        self.assertEqual(food["Time Out Market"]["price"], "$")
        self.assertEqual(food["Belcanto"]["price"], "$$$")
        self.assertEqual(food["Cervejaria Ramiro"]["cuisine"], "Seafood")
        self.assertEqual(food["Cervejaria Ramiro"]["source"], "OpenStreetMap")
        self.assertEqual(sum(1 for f in g["food"] if f["name"] == "Time Out Market"), 1, "deduped across providers")
        self.assertIn("Navegante", g["gettingAround"])
        self.assertTrue(any("pickpockets" in m for m in g["mustKnow"]))
        self.assertTrue(any("Portuguese" in m for m in g["mustKnow"]))
        self.assertIn("mild, rainy winters", g["weather"]["summary"])
        srcs = " ".join(s["name"] + " " + s.get("license", "") for s in g["sources"])
        for s in ("Wikipedia: Lisbon", "Wikivoyage: Lisbon", "CC BY-SA 4.0", "Wikimedia Commons", "OpenStreetMap contributors", "ODbL"):
            self.assertIn(s, srcs)
        ua = self.up.headers_seen["/wp"]["User-Agent"]
        self.assertIn("Tripboard", ua)

    def test_cache_and_ttl(self):
        c = self.user()
        self.assertEqual(self.lisbon(c).status, 200)
        n = self.up.total()
        self.assertGreater(n, 5)
        r = self.lisbon(c)
        self.assertEqual(r.status, 200)
        self.assertEqual(self.up.total(), n, "second request is served from the cache")
        self.assertGreater(len(r.json["places"]), 5)
        db = sqlite3.connect(self.svc.cache.path)
        rows = db.execute("SELECT key, expires - created FROM cache").fetchall()
        self.assertTrue(rows)
        self.assertTrue(all(abs(ttl - 14 * 86400) < 5 for _k, ttl in rows), rows)
        db.execute("UPDATE cache SET expires = 0 WHERE key LIKE 'wikivoyage:%'")
        db.commit(); db.close()
        self.lisbon(c)
        self.assertEqual(self.up.hits.get("/wv"), 2, "expired provider is fetched again, the others are not")
        self.assertEqual(self.up.hits.get("/overpass"), 1)

    def test_failed_provider_gives_partial_guide_and_is_not_cached(self):
        c = self.user()
        self.up.fail.add("/overpass")
        r = self.lisbon(c)
        self.assertEqual(r.status, 200)
        self.assertTrue(r.json["partial"])
        self.assertEqual(r.json["providers"]["overpass"], "error")
        self.assertTrue(r.json["places"])
        self.assertNotIn("Cervejaria Ramiro", [f["name"] for f in r.json["food"]])
        self.up.fail.clear()
        r = self.lisbon(c)
        self.assertFalse(r.json["partial"])
        self.assertIn("Cervejaria Ramiro", [f["name"] for f in r.json["food"]])

    def test_slow_provider_does_not_block_and_is_cached_later(self):
        c = self.user()
        self.up.slow["/overpass"] = 1.5
        old = self.svc.budget
        self.svc.budget = 0.6
        try:
            t = time.time()
            r = self.lisbon(c)
            self.assertLess(time.time() - t, 1.4)
            self.assertEqual(r.json["providers"]["overpass"], "pending")
            self.assertTrue(r.json["partial"])
            time.sleep(1.4)
            r = self.lisbon(c)
            self.assertEqual(r.json["providers"]["overpass"], "ok")
            self.assertEqual(self.up.hits["/overpass"], 1)
        finally:
            self.svc.budget = old

    def test_rate_limited_upstream_backs_off(self):
        c = self.user()
        self.up.status["/wv"] = (429, {"Retry-After": "120"})
        r = self.lisbon(c)
        self.assertEqual(r.json["providers"]["wikivoyage"], "error")
        self.assertTrue(r.json["places"], "Wikipedia still gives places")
        self.lisbon(c)
        self.assertEqual(self.up.hits["/wv"], 1, "no new request to a host that asked us to slow down")

    def test_unknown_city(self):
        c = self.user()
        r = c.get("/api/guide?name=Atlantis")
        self.assertEqual(r.status, 200)
        self.assertFalse(r.json["found"])
        self.assertEqual(r.json["places"], [])
        self.assertNotIn("nearby", r.json["providers"])  # no coordinates: no geosearch/Overpass

    def test_per_user_limit_on_new_guides(self):
        c = self.user()
        old = self.svc.user_limit
        self.svc.user_limit = 2
        try:
            self.assertEqual(c.get("/api/guide?name=A1").status, 200)
            self.assertEqual(c.get("/api/guide?name=A2").status, 200)
            self.assertEqual(c.get("/api/guide?name=A3").status, 429)
            self.assertEqual(c.get("/api/guide?name=A1").status, 200, "cached guides are never limited")
        finally:
            self.svc.user_limit = old

    def test_photos(self):
        c = self.user()
        r = c.get("/api/photos?" + urllib.parse.urlencode({"q": "Belém Tower", "lat": 38.69, "lng": -9.21}))
        self.assertEqual(r.status, 200)
        ph = r.json["photos"][0]
        self.assertTrue(ph["url"].endswith("/img/Belem_tower.jpg"))
        self.assertEqual(ph["credit"]["author"], "Jane Photographer")
        self.assertEqual(ph["title"], "Belém Tower")
        # Same name far away (wrong place) → nothing
        r = c.get("/api/photos?" + urllib.parse.urlencode({"q": "Belém Tower", "lat": 10, "lng": 10}))
        self.assertEqual(r.json["photos"], [])
        # Search hit whose title shares no word with the query → nothing
        r = c.get("/api/photos?" + urllib.parse.urlencode({"q": "Dinner at Joes", "lat": 38.72, "lng": -9.14}))
        self.assertEqual(r.json["photos"], [])
        n = self.up.total()
        c.get("/api/photos?" + urllib.parse.urlencode({"q": "Belém Tower", "lat": 38.69, "lng": -9.21}))
        self.assertEqual(self.up.total(), n, "photos are cached")

    def test_status_admin_only_and_no_keys_leak(self):
        c = self.user()
        self.assertEqual(c.get("/api/guide/status").status, 403)
        a = self.user("admin@example.com")
        self.lisbon(a)
        r = a.get("/api/guide/status")
        self.assertEqual(r.status, 200)
        ids = {p["id"]: p for p in r.json["providers"]}
        self.assertTrue(ids["wikivoyage"]["enabled"])
        self.assertFalse(ids["google"]["enabled"])
        self.assertEqual(ids["google"]["needsKey"], "GOOGLE_PLACES_KEY")
        self.assertIn("wikipedia", r.json["cache"]["byProvider"])
        self.assertGreater(r.json["requests"], 0)
        self.assertEqual(a.get("/api/guide/status?clear=1").status, 200)
        self.assertEqual(a.get("/api/guide/status").json["cache"]["byProvider"], {})


class OptionalProviderTests(GuideCase):
    keys = {"OPENTRIPMAP_KEY": "otm-test-key", "FOURSQUARE_KEY": "fsq-test-key", "GOOGLE_PLACES_KEY": "g-test-key", "UNSPLASH_KEY": "us-test-key"}

    def test_keyed_providers_add_places_food_and_photos(self):
        c = self.user()
        r = self.lisbon(c)
        self.assertEqual(r.status, 200)
        g = r.json
        self.assertFalse(g["partial"], g["providers"])
        names = [p["name"] for p in g["places"]]
        self.assertIn("LX Factory", names)
        lx = next(p for p in g["places"] if p["name"] == "LX Factory")
        self.assertEqual(lx["rating"], 4.6)
        self.assertTrue(lx["image"].endswith("google-photo.jpg"))
        self.assertEqual(lx["imageCredit"]["author"], "Sam")
        self.assertIn("Lisbon Oceanarium", names)
        self.assertNotIn("Oceanário de Lisboa", names, "OpenTripMap duplicate (same Wikidata id) dropped")
        self.assertIn("A Cevicheria", [f["name"] for f in g["food"]])
        srcs = " ".join(s["name"] for s in g["sources"])
        self.assertIn("Powered by Foursquare", srcs)
        self.assertIn("Google Maps", srcs)
        # Google content is never written to disk; keys never appear in the cache or in responses.
        db = sqlite3.connect(self.svc.cache.path)
        keys = [k for (k,) in db.execute("SELECT key FROM cache")]
        blob = " ".join(v for (v,) in db.execute("SELECT value FROM cache"))
        db.close()
        self.assertFalse([k for k in keys if k.startswith("google:")])
        for secret in self.keys.values():
            self.assertNotIn(secret, blob)
            self.assertNotIn(secret, json.dumps(g))
        a = self.user("admin@example.com")
        st = a.get("/api/guide/status").json
        self.assertTrue(all(p["enabled"] for p in st["providers"]))
        for secret in self.keys.values():
            self.assertNotIn(secret, json.dumps(st))

    def test_unsplash_for_place_without_wikimedia_photo(self):
        c = self.user()
        r = c.get("/api/photos?q=Somewhere+Unknown")
        self.assertTrue(r.json["photos"][0]["url"].endswith("unsplash.jpg"))
        self.assertEqual(r.json["photos"][0]["credit"]["source"], "Unsplash")
        self.assertEqual(r.json["photos"][0]["credit"]["author"], "Ana Lens")


class WikitextTests(unittest.TestCase):
    def test_listings_and_text(self):
        import guide_providers as gp
        ls = gp.parse_listings(WIKITEXT)
        bt = next(x for x in ls if x["name"] == "Belém Tower")
        self.assertEqual(bt["type"], "see")
        self.assertEqual(bt["wikidata"], "Q127589")
        self.assertEqual(bt["lat"], 38.6916)
        self.assertIn("30 m tall", bt["content"])
        jm = next(x for x in ls if x["name"] == "Jerónimos Monastery")
        self.assertEqual(jm["image"], "Jeronimos monastery.jpg")
        self.assertEqual(gp.wiki_to_text("A [[File:x.jpg|thumb|a [[b]] c]]'''bold''' [[Foo|bar]] [https://x.y link] {{m|28}}<ref>r</ref>"), "A bold bar link 28 m")
        tree = gp.section_tree(WIKITEXT)
        self.assertIn("eat", tree)
        self.assertEqual([s for s, _ in tree["eat"]], ["", "Budget", "Splurge"])
        self.assertEqual(gp.paragraphs(tree["get around"][0][1], 1)[0][:20], "Lisbon has an effici")
        nested = gp.parse_listings("{{eat|name=X {{!}} Y|content=a {{m|5}} b|lat=1|long=2}}")
        self.assertEqual(nested[0]["content"], "a 5 m b")


if __name__ == "__main__":
    unittest.main()
