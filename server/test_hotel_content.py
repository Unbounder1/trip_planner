#!/usr/bin/env python3
"""Tests for hotel photos & details (server/hotel_content.py) and Xotelo prices.

    python3 -m unittest -v server/test_hotel_content.py

A real Tripboard server on a random port (temporary DATA_DIR) plus ONE fake upstream on localhost that answers as
LiteAPI content (/lite/data/hotels) and rates (/lite/hotels/rates), Xotelo (/xotelo/list, /xotelo/rates) and Wikidata
(/wikidata). No real network access.
"""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tripboard_server as tb  # noqa: E402
import admin_jobs as aj  # noqa: E402
import hotel_content as hc  # noqa: E402
import hotel_providers as hp  # noqa: E402
from test_server import Client  # noqa: E402

tb.logging.getLogger("tripboard").setLevel(tb.logging.CRITICAL)
ADMIN = "content-admin@example.com"
NN = (22.817, 108.366)       # Nanning
HK = (22.30, 114.17)         # Hong Kong
SZ = (22.54, 114.06)         # Shenzhen
HRB = (45.75, 126.65)        # Harbin
KEY = "sand_secret-key-123"
CI = (date.today() + timedelta(days=30)).isoformat()
CO = (date.today() + timedelta(days=33)).isoformat()
ENV_KEYS = ("LITEAPI_KEY", "LITEAPI_URL", "SERPAPI_KEY", "SERPAPI_URL", "OVERPASS_URL", "OVERPASS_DELAY", "HOTEL_LIVE_PROVIDERS",
            "HOTEL_LIVE_TTL_HOURS", "HOTEL_LIVE_USER_LIMIT", "HOTEL_LIVE_GLOBAL_LIMIT", "HOTEL_LIVE_OSM", "HOTEL_LIVE_REFRESH_HOURS",
            "XOTELO", "XOTELO_URL", "WIKIDATA_API_URL", "HOTEL_CONTENT", "HOTEL_CONTENT_USER_LIMIT", "HOTEL_CONTENT_GLOBAL_LIMIT",
            "XOTELO_WAIT", "XOTELO_RATE_PER_SEC", "XOTELO_HOURLY_LIMIT", "GUIDE_CONTACT")


def off(lat, lng, north_m=0, east_m=0):
    import math
    return lat + north_m / 111195.0, lng + east_m / (111195.0 * math.cos(math.radians(lat)))


def lite_hotels():
    a = off(*NN, north_m=200)
    b = off(*NN, east_m=120)
    c = off(*NN, north_m=-300)
    d = off(*NN, east_m=3000)
    e = off(*NN, north_m=-1000)
    return [
        {"id": "lp1", "name": "Crowne Plaza Nanning City Center by IHG", "latitude": a[0], "longitude": a[1], "main_photo": "https://img.example/cp.jpg",
         "stars": 5, "rating": 9.1, "reviewCount": 37, "address": "148 Minzu Ave", "chain": "Crowne Plaza"},
        {"id": "lp2", "name": "Dibo Hotel", "latitude": b[0], "longitude": b[1], "main_photo": "https://img.example/dibo.jpg", "stars": 3, "rating": 8.0},
        {"id": "lp3", "name": "Holiday Inn Express Nanning Qingxiu", "latitude": c[0], "longitude": c[1], "thumbnail": "https://img.example/hix.jpg"},
        {"id": "lp4", "name": "Brand New Lite Hotel", "latitude": d[0], "longitude": d[1], "main_photo": "https://img.example/new.jpg", "stars": 4},
        {"id": "lp5", "name": "Already Pictured Hotel", "latitude": e[0], "longitude": e[1], "main_photo": "https://img.example/other.jpg", "rating": 7.0},
        {"id": "lp6", "name": "Deleted Hotel", "latitude": NN[0], "longitude": NN[1], "deletedAt": "2026-01-01"},
    ]


def xotelo_hotels(loc, center, n=3):
    out = []
    for i in range(n):
        lat, lng = off(*center, north_m=300 * i, east_m=100)
        out.append({"name": "%s Xotelo Hotel %d" % (loc, i), "key": "%s-d%d" % (loc, 1000 + i), "accommodation_type": "Hotel",
                    "url": "https://www.tripadvisor.com/Hotel_Review-%s-d%d-Reviews.html" % (loc, 1000 + i),
                    "review_summary": {"rating": 4.5 - i * 0.5, "count": 100 + i}, "geo": {"latitude": lat, "longitude": lng},
                    "image": "https://media.example/%s-%d.jpg" % (loc, i)})
    return out


WIKIDATA = {
    "Shenzhen": {"Q15174": {"P3134": "297415", "P625": SZ}, "Q999": {"P3134": "111", "P625": (40.0, -75.0)}},  # far one ignored
    "Harbin": {"Q42956": {"P625": HRB}},  # no TripAdvisor id
}


class Fake(BaseHTTPRequestHandler):
    state = None

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        st = self.state
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if self.path == "/lite/hotels/rates":
            st["lite_rates"].append(body)
            return self._send(200, {"data": [{"hotelId": "pr1", "roomTypes": [{"offerRetailRate": {"amount": 300, "currency": body["currency"]}}]}],
                                    "hotels": [{"id": "pr1", "name": "Production Priced", "latitude": body["latitude"], "longitude": body["longitude"]}]})
        self._send(404, {})

    def do_GET(self):
        st = self.state
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        st["ua"].append(self.headers.get("User-Agent"))
        if u.path == "/lite/data/hotels":
            st["lite"].append(dict(q, key=self.headers.get("X-API-Key")))
            if st.get("lite_delay"):
                time.sleep(st["lite_delay"])
            if self.headers.get("X-API-Key") != st.get("lite_key", KEY):
                return self._send(401, {"error": {"code": 401, "message": "invalid api key"}})
            lat, lng, r = float(q["latitude"]), float(q["longitude"]), float(q["radius"])
            hs = [h for h in lite_hotels() if hc.haversine_m(lat, lng, h["latitude"], h["longitude"]) <= r]
            off_, lim = int(q.get("offset") or 0), int(q.get("limit") or 200)
            return self._send(200, {"data": hs[off_:off_ + lim], "hotelIds": [h["id"] for h in hs], "total": len(hs)})
        if u.path == "/xotelo/list":
            st["xlist"].append(q)
            loc = q["location_key"]
            hs = st["xotelo"].get(loc)
            if hs is None:
                return self._send(200, {"error": {"status_code": 404, "message": "location not found"}, "result": None})
            off_, lim = int(q.get("offset") or 0), int(q.get("limit") or 30)
            return self._send(200, {"error": None, "result": {"total_count": len(hs), "limit": lim, "offset": off_, "list": hs[off_:off_ + lim]}})
        if u.path == "/xotelo/rates":
            st["xrates"].append(q)
            if st.get("rate_delay"):
                time.sleep(st["rate_delay"])
            i = int(q["hotel_key"].split("-d")[1]) - 1000
            if i == 2 and st.get("third_unavailable"):
                return self._send(200, {"error": None, "result": {"rates": []}})
            return self._send(200, {"error": None, "result": {"chk_in": q["chk_in"], "chk_out": q["chk_out"], "currency": q["currency"], "rates": [
                {"code": "BookingCom", "name": "Booking.com", "rate": 135 + i, "tax": None},
                {"code": "Agoda", "name": "Agoda.com", "rate": 124 + i, "tax": None},
                {"code": "WIHP", "name": "Official Site", "rate": 180 + i, "tax": None}]}})
        if u.path == "/wikidata":
            st["wd"].append(q)
            if q.get("action") == "wbsearchentities":
                return self._send(200, {"search": [{"id": qid} for qid in WIKIDATA.get(q["search"], {})]})
            ents = {}
            for name, items in WIKIDATA.items():
                for qid, p in items.items():
                    if qid in q["ids"].split("|"):
                        claims = {"P625": [{"mainsnak": {"datavalue": {"value": {"latitude": p["P625"][0], "longitude": p["P625"][1]}}}}]}
                        if p.get("P3134"):
                            claims["P3134"] = [{"mainsnak": {"datavalue": {"value": p["P3134"]}}}]
                        ents[qid] = {"claims": claims, "labels": {"en": {"value": name}}}
            return self._send(200, {"entities": ents})
        self._send(404, {})


class PureTests(unittest.TestCase):
    def test_name_score(self):
        s = hc.name_score
        self.assertGreaterEqual(s("Crowne Plaza Nanning City Center by IHG", "Crowne Plaza Nanning"), hc.MATCH_STRONG)
        self.assertEqual(s("Hôtel Le Café", "HOTEL LE CAFE"), 1.0)  # accents + case folded, "hotel" ignored
        self.assertGreaterEqual(s("南宁万达嘉华酒店", "万达嘉华酒店"), hc.MATCH_STRONG)  # CJK pairs, 酒店 ignored
        self.assertEqual(s("Home Inn", "Vienna Hotels"), 0.0)
        two = s("Holiday Inn Express Nanning Jiangnan", "Holiday Inn Express Nanning Qingxiu")
        self.assertTrue(hc.MATCH_WEAK <= two < hc.MATCH_STRONG, two)  # same chain, other branch: only very close counts
        self.assertTrue(hc.is_match(0.9, 390) and not hc.is_match(0.9, 450))
        self.assertTrue(hc.is_match(0.4, 140) and not hc.is_match(0.4, 200))

    def test_locations_and_parsers(self):
        self.assertEqual(hp.parse_location_key("https://www.tripadvisor.com/Tourism-g294217-Hong_Kong-Vacations.html"), "g294217")
        self.assertEqual(hp.parse_location_key(" g297415 "), "g297415")
        self.assertEqual(hp.parse_location_key("308272"), "g308272")
        self.assertIsNone(hp.parse_location_key("Hong Kong"))
        self.assertEqual(hp.location_name_from_url("https://www.tripadvisor.com/Hotels-g308272-Shanghai-Hotels.html"), "Shanghai")
        x = hp.XoteloProvider.parse_list_item(xotelo_hotels("g1", HK, 1)[0])
        self.assertEqual((x["ext_id"], x["rating"], x["images"]), ("g1-d1000", 9.0, ["https://media.example/g1-0.jpg"]))
        self.assertIsNone(hp.XoteloProvider.parse_list_item({"name": "x", "key": "bad", "geo": {"latitude": 1, "longitude": 2}}))
        lite = [hp._lite_content(h) for h in lite_hotels()]
        self.assertEqual(lite[0]["images"], ["https://img.example/cp.jpg"])
        self.assertEqual(lite[2]["images"], ["https://img.example/hix.jpg"])  # thumbnail when there's no main photo
        self.assertIsNone(lite[5])  # deleted

    def test_cells(self):
        self.assertEqual(hc.cells_for_bbox((108.3, 22.76, 108.45, 22.9)), [(91, 433)])
        self.assertEqual(len(hc.cells_for_bbox((108.2, 22.7, 108.45, 22.9))), 4)
        self.assertLess(hc.area_km((108.2, 22.7, 108.45, 22.9)), hc.MAX_AREA_KM)
        self.assertGreater(hc.area_km((108.0, 22.0, 109.0, 23.0)), hc.MAX_AREA_KM)

    def test_user_agent_has_contact(self):
        os.environ["GUIDE_CONTACT"] = "owner@example.com"
        try:
            self.assertIn("owner@example.com", hp.user_agent())
        finally:
            os.environ.pop("GUIDE_CONTACT", None)


class ContentCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tripboard-content-test-")
        cls.st = {"lite": [], "lite_rates": [], "xlist": [], "xrates": [], "wd": [], "ua": [], "xotelo": {}}
        Fake.state = cls.st
        cls.up = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=cls.up.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        cls.up_url = "http://127.0.0.1:%d" % cls.up.server_address[1]
        cls.env_backup = {k: os.environ.get(k) for k in ENV_KEYS}
        sys.modules["admin_jobs"] = aj
        cls.cfg = tb.Config(host="127.0.0.1", port=0, data_dir=os.path.join(cls.tmp, "data"), keepalive=1.0, load_extensions=True,
                            allow_signup=True, public_url="", secure_cookies=False, trust_proxy="auto", admin_emails={ADMIN},
                            signup_ip_limit=1000, login_fail_limit=1000, login_ip_limit=1000)
        cls.httpd, cls.app = tb.make_server(cls.cfg)
        assert cls.app.ext is aj, "admin_jobs not loaded"
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        cls.admin = cls.signup(ADMIN, "Ada")
        cls.joe = cls.signup("joe-content@example.com", "Joe")
        cls.kim = cls.signup("kim-content@example.com", "Kim")

    @classmethod
    def tearDownClass(cls):
        tb.shutdown(cls.httpd, cls.app)
        cls.httpd.server_close()
        cls.up.shutdown()
        cls.up.server_close()
        for k, v in cls.env_backup.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def signup(cls, email, name):
        c = Client(cls.port)
        r = c.post("/api/auth/signup", {"name": name, "email": email, "password": "correct horse"})
        assert r.status == 201, r.json
        return c

    def setUp(self):
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        os.environ.update({"OVERPASS_URL": self.up_url + "/interpreter", "OVERPASS_DELAY": "0", "HOTEL_LIVE_OSM": "0",
                           "LITEAPI_URL": self.up_url + "/lite", "XOTELO_URL": self.up_url + "/xotelo", "WIKIDATA_API_URL": self.up_url + "/wikidata",
                           "XOTELO": "0", "XOTELO_RATE_PER_SEC": "50"})
        for k in ("lite_delay", "rate_delay", "third_unavailable", "lite_key"):
            self.st.pop(k, None)
        for k, v in self.st.items():
            if isinstance(v, list):
                v.clear()
        self.st["xotelo"] = {}
        self.svc.limits.hits.clear()
        self.wait_idle()
        with self.app.store.tx() as c:
            for t in ("hotels", "hotel_refs", "hotel_live_cache", "hotel_content_cells", "area_locations"):
                c.execute("DELETE FROM " + t)

    @property
    def svc(self):
        return aj._admin.content

    def wait_idle(self, timeout=10):
        t0 = time.time()
        while time.time() - t0 < timeout:
            with self.svc.lock:
                busy = [k for k, t in self.svc.inflight.items() if (t.is_alive() if hasattr(t, "is_alive") else not t.done())]
            if not busy:
                return
            time.sleep(0.05)
        self.fail("background content fetches still running: %s" % busy)

    def db(self):
        c = sqlite3.connect(self.app.store.path)
        c.row_factory = sqlite3.Row
        return c

    def add_osm(self, name, lat, lng, name_local=None, images=None, stars=None):
        hid = "h_osm_%s" % abs(hash(name))
        with self.app.store.tx() as c:
            c.execute("INSERT INTO hotels(id, provider, ext_id, name, name_local, kind, lat, lng, stars, images, created_at, updated_at)"
                      " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (hid, "osm", "node/%s" % hid, name, name_local, "hotel", lat, lng, stars,
                                                            json.dumps(images or []), "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"))
            c.execute("INSERT INTO hotel_refs(provider, ext_id, hotel_id) VALUES ('osm', ?, ?)", ("node/%s" % hid, hid))
        return hid

    def bbox(self, center=NN, d=0.1):
        return "/api/hotels?bbox=%f,%f,%f,%f" % (center[1] - d, center[0] - d, center[1] + d, center[0] + d)

    def live(self, center, q, client=None, **kw):
        p = {"lat": center[0], "lng": center[1], "radiusKm": 5, "checkin": CI, "checkout": CO, "adults": 2, "currency": "USD", "q": q}
        p.update(kw)
        return (client or self.joe).get("/api/hotels/live?" + urllib.parse.urlencode(p))


class EnrichOnReadTests(ContentCase):
    def seed_nanning(self):
        return {
            "cp": self.add_osm("Crowne Plaza Nanning", *NN),
            "dibo": self.add_osm("Dibo Hotel", *NN, name_local="帝柏酒店"),
            "hix": self.add_osm("Holiday Inn Express Nanning Jiangnan", *NN),
            "pic": self.add_osm("Already Pictured Hotel", *off(*NN, north_m=-1000), images=["https://osm.example/own.jpg"]),
        }

    def test_no_key_does_nothing(self):
        self.seed_nanning()
        r = self.joe.get(self.bbox())
        self.assertEqual(r.status, 200)
        self.assertEqual(self.st["lite"], [])
        with self.db() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM hotel_content_cells").fetchone()[0], 0)
        os.environ.update({"LITEAPI_KEY": KEY, "HOTEL_CONTENT": "0"})
        self.joe.get(self.bbox())
        self.assertEqual(self.st["lite"], [], "HOTEL_CONTENT=0 turns it off")

    def test_matches_fill_gaps_and_insert_without_duplicates(self):
        ids = self.seed_nanning()
        os.environ["LITEAPI_KEY"] = KEY
        j = self.joe.get(self.bbox()).json
        self.assertGreaterEqual(len(self.st["lite"]), 1)
        self.assertEqual(self.st["lite"][0]["key"], KEY)
        self.wait_idle()
        j = self.joe.get(self.bbox()).json
        by = {h["id"]: h for h in j["hotels"]}
        names = sorted(h["name"] for h in j["hotels"])
        # OSM rows kept and enriched (name match within 400 m / 150 m)
        self.assertEqual(by[ids["cp"]]["images"], ["https://img.example/cp.jpg"])
        self.assertEqual((by[ids["cp"]]["stars"], by[ids["cp"]]["rating"], by[ids["cp"]]["address"], by[ids["cp"]]["provider"]),
                         (5, 9.1, "148 Minzu Ave", "osm"))
        self.assertEqual(by[ids["dibo"]]["images"], ["https://img.example/dibo.jpg"])
        # An OSM photo is not replaced; missing fields are filled
        self.assertEqual((by[ids["pic"]]["images"], by[ids["pic"]]["rating"]), (["https://osm.example/own.jpg"], 7.0))
        # Same chain, other branch 300 m away: not merged (weak name match only counts within 150 m) -> its own row
        self.assertEqual(by[ids["hix"]]["images"], [])
        self.assertIn("Holiday Inn Express Nanning Qingxiu", names)
        self.assertIn("Brand New Lite Hotel", names)
        self.assertNotIn("Deleted Hotel", names)
        self.assertEqual(len(names), len(set(names)), "no duplicates")
        self.assertEqual(len(names), 6)
        new = [h for h in j["hotels"] if h["name"] == "Brand New Lite Hotel"][0]
        self.assertEqual(new["provider"], "liteapi")
        with self.db() as c:
            self.assertEqual(c.execute("SELECT ext_id FROM hotels WHERE id = ?", (new["id"],)).fetchone()[0], "lp4")
        # Cached: no new upstream call, and a second merge doesn't duplicate anything
        n = len(self.st["lite"])
        self.joe.get(self.bbox())
        self.assertEqual(len(self.st["lite"]), n)
        with self.db() as c:
            c.execute("UPDATE hotel_content_cells SET fetched_at = fetched_at - 31 * 86400")
        self.joe.get(self.bbox())
        self.wait_idle()
        self.assertGreater(len(self.st["lite"]), n, "re-fetched after 30 days")
        self.assertEqual(len(self.joe.get(self.bbox()).json["hotels"]), 6)

    def test_background_fetch_does_not_block(self):
        self.add_osm("Crowne Plaza Nanning", *NN)
        os.environ["LITEAPI_KEY"] = KEY
        self.st["lite_delay"] = 3.5
        t0 = time.time()
        out = []
        ths = [threading.Thread(target=lambda: out.append(self.joe.get(self.bbox()).json)) for _ in range(3)]
        for t in ths:
            t.start()
        for t in ths:
            t.join()
        self.assertLess(time.time() - t0, 3.4, "answers after ~2.5 s at most")
        self.assertTrue(all(h["images"] == [] for j in out for h in j["hotels"]))
        self.wait_idle()
        cells = len(hc.cells_for_bbox(aj.parse_bbox(self.bbox()[len("/api/hotels?bbox="):])))
        self.assertEqual(len(self.st["lite"]), cells, "one fetch per cell even with parallel requests")
        j = self.joe.get(self.bbox()).json
        self.assertEqual([h["images"] for h in j["hotels"] if h["name"] == "Crowne Plaza Nanning"], [["https://img.example/cp.jpg"]])

    def test_big_area_is_skipped(self):
        os.environ["LITEAPI_KEY"] = KEY
        self.joe.get(self.bbox(d=0.6))
        self.assertEqual(self.st["lite"], [])

    def test_limits(self):
        os.environ.update({"LITEAPI_KEY": KEY, "HOTEL_CONTENT_USER_LIMIT": "1", "HOTEL_CONTENT_GLOBAL_LIMIT": "2"})
        one = "/api/hotels?bbox=108.30,22.76,108.40,22.84"  # a single 0.25° cell
        self.joe.get(one)
        self.wait_idle()
        self.assertEqual(len(self.st["lite"]), 1)
        self.joe.get(one.replace("108.30", "108.55").replace("108.40", "108.65"))
        self.wait_idle()
        self.assertEqual(len(self.st["lite"]), 1, "Joe's hourly allowance is used")
        self.kim.get(one.replace("108.30", "108.55").replace("108.40", "108.65"))
        self.wait_idle()
        self.assertEqual(len(self.st["lite"]), 2)
        self.admin.get(one.replace("108.30", "108.80").replace("108.40", "108.90"))
        self.wait_idle()
        self.assertEqual(len(self.st["lite"]), 2, "server-wide allowance is used")

    def test_key_never_leaked(self):
        os.environ["LITEAPI_KEY"] = KEY
        self.st["lite_key"] = "another"  # upstream rejects the key: errors must not echo it
        self.joe.get(self.bbox())
        self.wait_idle()
        texts = [self.joe.get(self.bbox()).body.decode()]
        for p in ("/api/admin/live", "/api/admin/providers", "/api/admin/overview", "/api/admin/xotelo/locations", "/api/admin/hotels/stats"):
            texts.append(self.admin.get(p).body.decode())
        for t in texts:
            self.assertNotIn(KEY, t)
        with self.db() as c:
            errs = [r[0] for r in c.execute("SELECT error FROM hotel_content_cells")]
        self.assertTrue(errs and all(KEY not in (e or "") for e in errs), errs)
        self.assertIn("rejected", errs[0])


class AdminJobTests(ContentCase):
    def test_photos_job_and_stats(self):
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "liteapi", "tileDeg": 0.25,
                                                "area": {"type": "circle", "lat": NN[0], "lng": NN[1], "radiusKm": 5}})
        self.assertEqual(r.status, 400, "needs LITEAPI_KEY")
        provs = {p["id"]: p for p in self.admin.get("/api/admin/providers").json["providers"]}
        self.assertFalse(provs["liteapi"]["available"])
        os.environ["LITEAPI_KEY"] = KEY
        self.assertTrue({p["id"]: p for p in self.admin.get("/api/admin/providers").json["providers"]}["liteapi"]["available"])
        cp = self.add_osm("Crowne Plaza Nanning", *NN)
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "liteapi", "tileDeg": 0.25,
                                                "area": {"type": "circle", "lat": NN[0], "lng": NN[1], "radiusKm": 5, "label": "Nanning"}})
        self.assertEqual(r.status, 201, r.json)
        jid = r.json["job"]["id"]
        self.assertIn("Photos & details", r.json["job"]["title"])
        t0 = time.time()
        while time.time() - t0 < 15:
            j = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            if j["status"] in ("done", "failed"):
                break
            time.sleep(0.1)
        self.assertEqual(j["status"], "done", j)
        self.assertEqual(j["hotels"]["updated"], 1)
        self.assertGreaterEqual(j["hotels"]["new"], 4)
        with self.db() as c:
            self.assertEqual(json.loads(c.execute("SELECT images FROM hotels WHERE id = ?", (cp,)).fetchone()[0]), ["https://img.example/cp.jpg"])
        st = self.admin.get("/api/admin/hotels/stats").json
        self.assertEqual((st["osmWithPhotos"], st["withPhotos"] >= 5), (1, True))
        self.assertEqual(self.admin.get("/api/admin/overview").json["hotelsWithPhotos"], st["withPhotos"])


class XoteloTests(ContentCase):
    def setUp(self):
        super().setUp()
        os.environ["XOTELO"] = "1"
        self.st["xotelo"] = {"g294217": xotelo_hotels("g294217", HK), "g297415": xotelo_hotels("g297415", SZ)}

    def test_admin_mapping_list_and_live_prices(self):
        self.assertEqual(self.admin.post("/api/admin/xotelo/locations", {"location": "Hong Kong"}).status, 400)
        self.assertEqual(self.joe.post("/api/admin/xotelo/locations", {"location": "g294217"}).status, 403)
        r = self.admin.post("/api/admin/xotelo/locations", {"location": "https://www.tripadvisor.com/Tourism-g294217-Hong_Kong-Vacations.html"})
        self.assertEqual(r.status, 201, r.json)
        loc = r.json["locations"][0]
        self.assertEqual((loc["locationKey"], loc["name"], loc["source"]), ("g294217", "Hong Kong", "admin"))
        self.assertLess(hc.haversine_m(loc["lat"], loc["lng"], HK[0], HK[1]), 1000, "coordinates from the location's hotels")
        hk_osm = self.add_osm("Hong Kong Xotelo Hotel 0", *off(*HK, east_m=150))  # will gain the photo
        j = self.live(HK, "Hong Kong").json
        self.assertEqual((j["provider"], j["providerName"], j["live"], j["pending"]), ("xotelo", "Xotelo (TripAdvisor partners)", True, 0))
        self.assertEqual(len(j["hotels"]), 3)
        best = j["hotels"][0]
        self.assertEqual(best["hotelId"], hk_osm, "best rated first; the OSM row is reused")
        self.assertEqual((best["perNight"], best["total"], best["currency"]), (124, 372, "USD"))
        self.assertEqual([o["name"] for o in best["offers"]], ["Agoda.com", "Booking.com", "Official Site"])
        self.assertEqual(best["images"], ["https://media.example/g294217-0.jpg"])
        self.assertEqual(self.st["xrates"][0]["rooms"], "1")
        self.assertEqual((self.st["xrates"][0]["chk_in"], self.st["xrates"][0]["adults"]), (CI, "2"))
        # Cached per hotel + dates + guests + currency
        n = len(self.st["xrates"])
        j2 = self.live(HK, "Hong Kong").json
        self.assertEqual((j2["provider"], j2["cached"], len(self.st["xrates"])), ("xotelo", True, n))
        self.live(HK, "Hong Kong", currency="EUR")
        self.assertEqual(len(self.st["xrates"]), 2 * n)
        # Unsupported currency: next provider (here the OSM fallback)
        j3 = self.live(HK, "Hong Kong", currency="SGD").json
        self.assertEqual(j3["provider"], "osm")
        self.assertIn("SGD", j3["errors"][0]["message"])
        # The list is fetched once a week; bbox reads also get the photos
        self.wait_idle()
        lists = len(self.st["xlist"])
        b = self.joe.get(self.bbox(HK, 0.05)).json
        self.assertEqual(len(self.st["xlist"]), lists)
        self.assertEqual([h["images"] for h in b["hotels"] if h["id"] == hk_osm], [["https://media.example/g294217-0.jpg"]])
        self.assertTrue(all("Tripboard/" in ua for ua in self.st["ua"]))
        # Delete the mapping
        self.assertEqual(self.admin.delete("/api/admin/xotelo/locations/%d" % loc["id"]).json["locations"], [])

    def test_wikidata_resolution_and_misses(self):
        j = self.live(SZ, "Shenzhen").json
        self.assertEqual(j["provider"], "xotelo", j)
        self.assertEqual(self.st["xlist"][0]["location_key"], "g297415")
        wd = len(self.st["wd"])
        self.live(SZ, "Shenzhen", adults=3)
        self.assertEqual(len(self.st["wd"]), wd, "Wikidata answer cached")
        # Harbin: no TripAdvisor id on Wikidata -> a miss, listed for the admin, cached too
        j = self.live(HRB, "Harbin").json
        self.assertEqual(j["provider"], "osm")
        self.assertIn("needs a TripAdvisor location for Harbin", " ".join(e["message"] for e in j["errors"]))
        wd = len(self.st["wd"])
        self.live(HRB, "Harbin")
        self.assertEqual(len(self.st["wd"]), wd, "misses are cached")
        locs = self.admin.get("/api/admin/xotelo/locations").json
        self.assertEqual([x["name"] for x in locs["needed"]], ["Harbin"])
        self.assertEqual([(x["name"], x["locationKey"], x["source"]) for x in locs["locations"]], [("Shenzhen", "g297415", "wikidata")])
        self.assertEqual(self.admin.get("/api/admin/live").json["content"]["needed"], 1)
        # The admin fills it in: the miss goes away and Harbin gets prices
        self.st["xotelo"]["g297447"] = xotelo_hotels("g297447", HRB)
        r = self.admin.post("/api/admin/xotelo/locations", {"location": "g297447", "name": "Harbin", "lat": HRB[0], "lng": HRB[1]})
        self.assertEqual(r.status, 201)
        self.assertEqual(r.json["needed"], [])
        self.assertEqual(self.live(HRB, "Harbin").json["provider"], "xotelo")
        # Old misses expire after 7 days
        with self.db() as c:
            c.execute("UPDATE area_locations SET updated_at = updated_at - 8 * 86400 WHERE source != 'admin'")
        self.assertEqual(self.admin.get("/api/admin/xotelo/locations").json["locations"][0]["source"], "admin")

    def test_sandbox_key_is_content_only_production_key_prices(self):
        self.admin.post("/api/admin/xotelo/locations", {"location": "g294217", "name": "Hong Kong", "lat": HK[0], "lng": HK[1]})
        os.environ["LITEAPI_KEY"] = KEY  # sandbox
        j = self.live(HK, "Hong Kong").json
        self.assertEqual(j["provider"], "xotelo")
        self.assertEqual(self.st["lite_rates"], [], "sandbox prices are fake: never asked")
        self.assertEqual(self.admin.get("/api/admin/live").json["active"], "xotelo")
        os.environ["LITEAPI_KEY"] = "prod-key"
        j = self.live(HK, "Hong Kong", adults=1).json
        self.assertEqual((j["provider"], len(self.st["lite_rates"])), ("liteapi", 1))

    def test_partial_answer_with_pending_then_complete(self):
        self.admin.post("/api/admin/xotelo/locations", {"location": "g294217", "name": "Hong Kong", "lat": HK[0], "lng": HK[1]})
        os.environ["XOTELO_WAIT"] = "0.3"
        self.st["rate_delay"] = 0.8
        j = self.live(HK, "Hong Kong").json
        self.assertEqual((j["provider"], j["pending"]), ("osm", 3), j)  # nothing priced yet: fallback, but more is coming
        self.wait_idle()
        j = self.live(HK, "Hong Kong").json
        self.assertEqual((j["provider"], j["pending"], j["count"]), ("xotelo", 0, 3))
        self.assertEqual(len(self.st["xrates"]), 3, "the background fetches were reused")
        # Some cached, some still coming
        os.environ["XOTELO_WAIT"] = "0.3"
        with self.db() as c:
            c.execute("DELETE FROM hotel_live_cache WHERE key LIKE '%d1002%'")
        j = self.live(HK, "Hong Kong").json
        self.assertEqual((j["provider"], j["count"], j["pending"]), ("xotelo", 2, 1))
        self.wait_idle()

    def test_no_availability_and_rate_limits(self):
        self.admin.post("/api/admin/xotelo/locations", {"location": "g294217", "name": "Hong Kong", "lat": HK[0], "lng": HK[1]})
        self.st["third_unavailable"] = True
        j = self.live(HK, "Hong Kong").json
        self.assertEqual(j["count"], 2, "hotels without offers are left out")
        # Server-wide hourly cap on /rates calls
        with self.db() as c:
            c.execute("DELETE FROM hotel_live_cache")
        self.svc.limits.hits.clear()
        os.environ["XOTELO_HOURLY_LIMIT"] = "1"
        n = len(self.st["xrates"])
        j = self.live(HK, "Hong Kong").json
        self.assertEqual(len(self.st["xrates"]) - n, 1)
        self.assertEqual(j["count"], 1)
        # Per-user live limit applies to uncached lookups
        with self.db() as c:
            c.execute("DELETE FROM hotel_live_cache")
        self.svc.limits.hits.clear()
        os.environ.update({"XOTELO_HOURLY_LIMIT": "600", "HOTEL_LIVE_USER_LIMIT": "1"})
        self.assertEqual(self.live(HK, "Hong Kong").status, 200)
        with self.db() as c:
            c.execute("DELETE FROM hotel_live_cache")
        r = self.live(HK, "Hong Kong")
        self.assertEqual((r.status, r.json["code"]), (429, "rate_limited"))
        self.assertEqual(self.live(HK, "Hong Kong", client=self.kim).status, 200)

    def test_xotelo_off(self):
        os.environ["XOTELO"] = "0"
        self.live(SZ, "Shenzhen")
        self.assertEqual((self.st["wd"], self.st["xlist"]), ([], []))


if __name__ == "__main__":
    unittest.main()


class CrossScriptMatchTests(ContentCase):
    """A Chinese-only OSM name and an English provider name for the same building merge; anything ambiguous doesn't."""

    def item(self, name, lat, lng, ext):
        return {"ext_id": ext, "name": name, "lat": lat, "lng": lng, "stars": 4, "rating": 8.8,
                "images": ["https://img.example/%s.jpg" % ext], "url": None, "address": None, "brand": None}

    def test_single_close_cross_script_hotel_merges(self):
        hid = self.add_osm("城市便捷酒店", 22.81700, 108.36600)
        with self.app.store.tx() as c:
            new, upd = hc.merge_content(c, "liteapi", [self.item("City Comfort Inn Nanning", 22.81710, 108.36610, "L1")])
        self.assertEqual((new, upd), (0, 1))
        row = self.db().execute("SELECT images, stars FROM hotels WHERE id = ?", (hid,)).fetchone()
        self.assertIn("L1.jpg", row["images"])
        self.assertEqual(self.db().execute("SELECT count(*) FROM hotels").fetchone()[0], 1)

    def test_ambiguous_or_far_cross_script_stays_separate(self):
        self.add_osm("城市便捷酒店", 22.81700, 108.36600)
        self.add_osm("维也纳酒店", 22.81705, 108.36615)          # two Chinese-named hotels both within 35 m: ambiguous
        self.add_osm("锦江之星", 22.82000, 108.37000)             # far away
        with self.app.store.tx() as c:
            new, _ = hc.merge_content(c, "liteapi", [self.item("City Comfort Inn Nanning", 22.81710, 108.36610, "L2")])
        self.assertEqual(new, 1)
        self.assertFalse(hc.cross_script("Holiday Inn", "Hilton"))
        self.assertTrue(hc.cross_script("南宁万达嘉华酒店", "Wanda Realm Nanning"))
