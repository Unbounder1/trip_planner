#!/usr/bin/env python3
"""Tests for live hotel prices (server/hotel_providers.py + the live section of server/admin_jobs.py).

    python3 -m unittest -v server/test_hotels_live.py

A real Tripboard server on a random port (temporary DATA_DIR) plus ONE fake upstream on localhost that answers as
LiteAPI (/lite/hotels/rates), SerpApi (/serp/search.json) and Overpass (/interpreter). No real network access.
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
import hotel_providers as hp  # noqa: E402
from test_server import Client, make_plan  # noqa: E402

tb.logging.getLogger("tripboard").setLevel(tb.logging.CRITICAL)
ADMIN = "live-admin@example.com"
CENTER = (31.2304, 121.4737)  # Shanghai
CI = (date.today() + timedelta(days=30)).isoformat()
CO = (date.today() + timedelta(days=33)).isoformat()
ENV_KEYS = ("LITEAPI_KEY", "LITEAPI_URL", "SERPAPI_KEY", "SERPAPI_URL", "OVERPASS_URL", "OVERPASS_DELAY", "HOTEL_LIVE_PROVIDERS",
            "HOTEL_LIVE_TTL_HOURS", "HOTEL_LIVE_USER_LIMIT", "HOTEL_LIVE_GLOBAL_LIMIT", "HOTEL_LIVE_OSM", "HOTEL_LIVE_REFRESH_HOURS",
            "XOTELO", "XOTELO_URL", "WIKIDATA_API_URL", "HOTEL_CONTENT")


def lite_response(body):
    lat, lng = body["latitude"], body["longitude"]
    return {"data": [
        {"hotelId": "lp1", "roomTypes": [{"offerId": "o1", "offerRetailRate": {"amount": 450.0, "currency": body["currency"]}},
                                         {"offerId": "o2", "offerRetailRate": {"amount": 390.0, "currency": body["currency"]}}]},
        {"hotelId": "lp2", "roomTypes": [{"offerId": "o3", "rates": [{"retailRate": {"total": [{"amount": 270.0, "currency": body["currency"]}]}}]}]},
        {"hotelId": "lp-nodata", "roomTypes": [{"offerRetailRate": {"amount": 1}}]},  # no hotel data: skipped
    ], "hotels": [
        {"id": "lp1", "name": "Bund Riverside Hotel", "main_photo": "https://img.example/lp1.jpg", "latitude": lat + 0.01, "longitude": lng,
         "rating": 8.9, "stars": 5, "review_count": 1200, "address": "1 Zhongshan Rd"},
        {"id": "lp2", "name": "Jing'an Budget Inn", "thumbnail": "https://img.example/lp2.jpg", "latitude": lat - 0.01, "longitude": lng + 0.01,
         "rating": 7.4, "stars": 3},
    ]}


def serp_response(q):
    lat, lng = CENTER
    return {"properties": [
        {"name": "Google Grand Shanghai", "gps_coordinates": {"latitude": lat + 0.005, "longitude": lng}, "overall_rating": 4.6, "reviews": 900,
         "extracted_hotel_class": 4, "rate_per_night": {"lowest": "$120", "extracted_lowest": 120}, "total_rate": {"extracted_lowest": 360},
         "images": [{"thumbnail": "https://img.example/g1t.jpg", "original_image": "https://img.example/g1.jpg"}], "property_token": "tokG1",
         "link": "https://hotel.example/g1"},
        {"name": "Shanghai Motel, Texas", "gps_coordinates": {"latitude": 30.0, "longitude": -95.0}, "rate_per_night": {"extracted_lowest": 50}},
        {"name": "No price lodge", "gps_coordinates": {"latitude": lat, "longitude": lng + 0.003}, "hotel_class": "2-star hotel"},
    ]}


class FakeUpstream(BaseHTTPRequestHandler):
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
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        if self.path == "/lite/hotels/rates":
            st["lite"].append({"body": json.loads(body), "key": self.headers.get("X-API-Key")})
            if st.get("lite_status"):
                return self._send(st["lite_status"], {"error": {"code": 4000, "message": "boom"}})
            if self.headers.get("X-API-Key") != "lite-test-key":
                return self._send(401, {"error": {"code": 401, "message": "invalid api key"}})
            if st.get("lite_empty"):
                return self._send(200, {"error": {"code": 2001, "message": "no availability found"}})
            return self._send(200, lite_response(json.loads(body)))
        if self.path == "/interpreter":
            st["overpass"].append(urllib.parse.parse_qs(body)["data"][0])
            lat, lng = CENTER
            return self._send(200, {"elements": [
                {"type": "node", "id": 11, "lat": lat + 0.002, "lon": lng + 0.002, "tags": {"tourism": "hotel", "name": "OSM Peace Hotel", "stars": "4"}},
                {"type": "node", "id": 12, "lat": lat - 0.003, "lon": lng, "tags": {"tourism": "hostel", "name": "OSM Hostel"}},
            ]})
        self._send(404, {})

    def do_GET(self):
        st = self.state
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == "/serp/search.json":
            st["serp"].append(q)
            if q.get("api_key") != "serp-test-key":
                return self._send(401, {"error": "Invalid API key."})
            return self._send(200, serp_response(q))
        self._send(404, {})


class LiveCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tripboard-live-test-")
        cls.st = {"lite": [], "serp": [], "overpass": []}
        FakeUpstream.state = cls.st
        cls.up = ThreadingHTTPServer(("127.0.0.1", 0), FakeUpstream)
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
        cls.joe = cls.signup("joe-live@example.com", "Joe")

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
        os.environ.update({"OVERPASS_URL": self.up_url + "/interpreter", "OVERPASS_DELAY": "0",
                           "LITEAPI_URL": self.up_url + "/lite", "SERPAPI_URL": self.up_url + "/serp/search.json",
                           "XOTELO": "0", "XOTELO_URL": self.up_url + "/xotelo", "WIKIDATA_API_URL": self.up_url + "/wikidata"})
        self.st.pop("lite_status", None)
        self.st.pop("lite_empty", None)
        for k in self.st:
            self.st[k].clear()
        self.live.limits = aj.SlidingWindow()
        self.live.cache_clear()
        with self.app.store.tx() as c:
            c.execute("DELETE FROM hotels")
            c.execute("DELETE FROM hotel_refs")

    @property
    def live(self):
        return aj._admin.live

    def path(self, **kw):
        p = {"lat": CENTER[0], "lng": CENTER[1], "radiusKm": 5, "checkin": CI, "checkout": CO, "adults": 2, "currency": "USD", "q": "Shanghai"}
        p.update(kw)
        return "/api/hotels/live?" + urllib.parse.urlencode({k: v for k, v in p.items() if v is not None})

    def db(self):
        c = sqlite3.connect(self.app.store.path)
        c.row_factory = sqlite3.Row
        return c


class PureTests(unittest.TestCase):
    def test_parse_live_query(self):
        q = aj.parse_live_query({"lat": "31.2", "lng": "121.4", "checkin": CI, "checkout": CO, "currency": "cny", "q": "  Shang   hai "})
        self.assertEqual((q.nights, q.currency, q.adults, q.radius_km, q.q), (3, "CNY", 2, 5.0, "Shang hai"))
        bad = [{}, {"lat": 1, "lng": 2}, {"lat": 91, "lng": 0, "checkin": CI, "checkout": CO},
               {"lat": 1, "lng": 2, "checkin": CO, "checkout": CI}, {"lat": 1, "lng": 2, "checkin": "2020-01-01", "checkout": "2020-01-03"},
               {"lat": 1, "lng": 2, "checkin": CI, "checkout": CO, "radiusKm": 99}, {"lat": 1, "lng": 2, "checkin": CI, "checkout": CO, "currency": "US$"},
               {"lat": 1, "lng": 2, "checkin": CI, "checkout": (date.today() + timedelta(days=90)).isoformat()}]
        for d in bad:
            with self.assertRaises(ValueError, msg=d):
                aj.parse_live_query(d)

    def test_cache_key_rounds_area(self):
        a = aj.parse_live_query({"lat": 31.2304, "lng": 121.4737, "checkin": CI, "checkout": CO})
        b = aj.parse_live_query({"lat": 31.2314, "lng": 121.4701, "checkin": CI, "checkout": CO, "q": "x"})
        self.assertEqual(aj.live_cache_key("liteapi", a), aj.live_cache_key("liteapi", b))
        self.assertNotEqual(aj.live_cache_key("serpapi", a), aj.live_cache_key("serpapi", b))  # SerpApi searches by text
        c = aj.parse_live_query({"lat": 31.2304, "lng": 121.4737, "checkin": CI, "checkout": CO, "currency": "EUR"})
        self.assertNotEqual(aj.live_cache_key("liteapi", a), aj.live_cache_key("liteapi", c))

    def test_parsers(self):
        q = hp.LiveQuery(CENTER[0], CENTER[1], 5, CI, CO, currency="USD")
        body = hp.LiteApiProvider().request_body(q)
        self.assertEqual((body["radius"], body["occupancies"], body["includeHotelData"]), (5000, [{"adults": 2}], True))
        lite = hp.LiteApiProvider.parse(lite_response(body), q)
        self.assertEqual([(h["name"], h["perNight"], h["total"]) for h in lite],
                         [("Bund Riverside Hotel", 130.0, 390.0), ("Jing'an Budget Inn", 90.0, 270.0)])
        self.assertEqual(lite[0]["images"], ["https://img.example/lp1.jpg"])
        self.assertEqual(hp.LiteApiProvider.parse({"error": {"code": 2001, "message": "none"}}, q), [])
        with self.assertRaises(hp.ProviderError):
            hp.LiteApiProvider.parse({"error": {"code": 4002, "message": "bad"}}, q)
        serp = hp.SerpApiProvider.parse(serp_response({}), q)
        self.assertEqual([h["name"] for h in serp], ["Google Grand Shanghai", "No price lodge"])  # Texas dropped
        self.assertEqual((serp[0]["perNight"], serp[0]["total"], serp[0]["stars"], serp[0]["url"]), (120, 360, 4, "https://hotel.example/g1"))
        self.assertEqual((serp[1]["perNight"], serp[1]["stars"]), (None, 2))


class AuthTests(LiveCase):
    def test_auth_and_admin_only(self):
        self.assertEqual(Client(self.port).get(self.path()).status, 401)
        for m, p in (("GET", "/api/admin/live"), ("POST", "/api/admin/live/test"), ("DELETE", "/api/admin/live/cache"), ("POST", "/api/admin/live/refresh")):
            r = self.joe.request(m, p, {} if m == "POST" else None)
            self.assertEqual(r.status, 403, p)
        self.assertEqual(self.joe.get(self.path(lat=None)).status, 400)

    def test_users_cannot_pick_provider_or_bypass_cache(self):
        os.environ["LITEAPI_KEY"] = "lite-test-key"
        r = self.joe.get(self.path(provider="osm", fresh="1"))
        self.assertEqual((r.status, r.json["provider"]), (200, "liteapi"))
        r = self.joe.get(self.path(provider="osm", fresh="1"))
        self.assertTrue(r.json["cached"])
        self.assertEqual(len(self.st["lite"]), 1)


class ProviderTests(LiveCase):
    def test_no_keys_falls_back_to_osm_once_per_area(self):
        r = self.joe.get(self.path())
        self.assertEqual(r.status, 200, r.json)
        j = r.json
        self.assertEqual((j["provider"], j["live"]), ("osm", False))
        self.assertEqual(sorted(h["name"] for h in j["hotels"]), ["OSM Hostel", "OSM Peace Hotel"])
        self.assertIsNone(j["hotels"][0]["perNight"])
        self.assertEqual(len(self.st["overpass"]), 1)
        self.joe.get(self.path(checkin=CI, checkout=(date.today() + timedelta(days=35)).isoformat()))
        self.assertEqual(len(self.st["overpass"]), 1, "Overpass is asked once per area")
        os.environ["HOTEL_LIVE_OSM"] = "0"
        r = self.joe.get(self.path(lat=CENTER[0] + 1))
        self.assertEqual((r.json["provider"], r.json["count"], len(self.st["overpass"])), ("osm", 0, 1))

    def test_liteapi_prices_cache_and_merge(self):
        os.environ["LITEAPI_KEY"] = "lite-test-key"
        r = self.joe.get(self.path())
        j = r.json
        self.assertEqual((r.status, j["provider"], j["live"], j["cached"], j["nights"]), (200, "liteapi", True, False, 3))
        self.assertEqual(self.st["lite"][0]["key"], "lite-test-key")
        self.assertEqual(self.st["lite"][0]["body"]["checkin"], CI)
        h = {x["name"]: x for x in j["hotels"]}
        self.assertEqual((h["Bund Riverside Hotel"]["perNight"], h["Bund Riverside Hotel"]["total"], h["Bund Riverside Hotel"]["priceUsd"]), (130.0, 390.0, 130.0))
        self.assertTrue(h["Bund Riverside Hotel"]["hotelId"])
        self.assertTrue(j["cachedAt"].endswith("Z"))
        # Same area (a few hundred metres away) and dates: from the cache, no upstream call
        r2 = self.joe.get(self.path(lat=CENTER[0] + 0.002))
        self.assertEqual((r2.json["cached"], r2.json["provider"], len(self.st["lite"])), (True, "liteapi", 1))
        # Merged into the hotels table: the bbox API and the coverage map see them, with the USD price
        b = "%f,%f,%f,%f" % (CENTER[1] - 0.1, CENTER[0] - 0.1, CENTER[1] + 0.1, CENTER[0] + 0.1)
        rows = {x["name"]: x for x in self.joe.get("/api/hotels?bbox=" + b).json["hotels"]}
        self.assertEqual((rows["Bund Riverside Hotel"]["priceUsd"], rows["Bund Riverside Hotel"]["provider"]), (130.0, "liteapi"))
        self.assertEqual(rows["Bund Riverside Hotel"]["priceDate"], CI)
        # Other currency: new upstream call, price kept out of the USD column
        r3 = self.joe.get(self.path(currency="CNY"))
        self.assertEqual((r3.json["currency"], r3.json["hotels"][0]["currency"], r3.json["hotels"][0]["priceUsd"]), ("CNY", "CNY", None))
        self.assertEqual(len(self.st["lite"]), 2)

    def test_ttl_expiry_refetches(self):
        os.environ["LITEAPI_KEY"] = "lite-test-key"
        self.joe.get(self.path())
        self.joe.get(self.path())
        self.assertEqual(len(self.st["lite"]), 1)
        with self.db() as c:
            c.execute("UPDATE hotel_live_cache SET created_at = created_at - 7 * 3600")
        r = self.joe.get(self.path())
        self.assertEqual((r.json["cached"], len(self.st["lite"])), (False, 2))
        os.environ["HOTEL_LIVE_TTL_HOURS"] = "0"
        self.joe.get(self.path())
        self.assertEqual(len(self.st["lite"]), 3, "TTL 0 = no cache")

    def test_failover_to_serpapi_then_osm(self):
        os.environ.update({"LITEAPI_KEY": "lite-test-key", "SERPAPI_KEY": "serp-test-key"})
        self.st["lite_status"] = 500
        j = self.joe.get(self.path()).json
        self.assertEqual((j["provider"], j["providerName"]), ("serpapi", "Google Hotels (SerpApi)"))
        self.assertEqual(j["errors"][0]["provider"], "liteapi")
        self.assertEqual(self.st["serp"][0]["q"], "Shanghai")
        self.assertEqual(self.st["serp"][0]["check_in_date"], CI)
        self.assertEqual(j["hotels"][0]["images"], ["https://img.example/g1.jpg"])
        # No availability anywhere -> OSM fallback
        self.st.pop("lite_status")
        self.st["lite_empty"] = True
        os.environ["SERPAPI_KEY"] = "wrong"
        j = self.joe.get(self.path(lat=CENTER[0] + 0.5)).json
        self.assertEqual(j["provider"], "osm")
        msgs = " ".join(e["message"] for e in j["errors"])
        self.assertIn("no hotels with prices", msgs)
        self.assertIn("API key was rejected", msgs)

    def test_provider_order_env(self):
        os.environ.update({"LITEAPI_KEY": "lite-test-key", "SERPAPI_KEY": "serp-test-key", "HOTEL_LIVE_PROVIDERS": "serpapi,liteapi"})
        self.assertEqual(self.joe.get(self.path()).json["provider"], "serpapi")
        self.assertEqual(len(self.st["lite"]), 0)


class LimitTests(LiveCase):
    def test_user_and_global_limits(self):
        os.environ.update({"LITEAPI_KEY": "lite-test-key", "HOTEL_LIVE_USER_LIMIT": "2", "HOTEL_LIVE_GLOBAL_LIMIT": "3"})
        for i in range(2):
            self.assertEqual(self.joe.get(self.path(lat=CENTER[0] + i)).status, 200)
        self.assertEqual(self.joe.get(self.path()).status, 200, "cache hits are free")
        r = self.joe.get(self.path(lat=CENTER[0] + 5))
        self.assertEqual((r.status, r.json["code"]), (429, "rate_limited"))
        self.assertGreater(r.json["retryAfter"], 0)
        # Another user still has their own allowance, until the server-wide limit: then the free fallback answers
        self.assertEqual(self.admin.get(self.path(lat=CENTER[0] + 6)).json["provider"], "liteapi")
        j = self.admin.get(self.path(lat=CENTER[0] + 7)).json
        self.assertEqual(j["provider"], "osm")
        self.assertIn("server-wide", j["errors"][0]["message"])


class AdminTests(LiveCase):
    def test_status_test_lookup_clear_and_refresh(self):
        s = self.admin.get("/api/admin/live").json
        self.assertEqual(s["active"], "osm")
        p = {x["id"]: x for x in s["providers"]}
        self.assertFalse(p["liteapi"]["configured"])
        self.assertIn("LITEAPI_KEY", p["liteapi"]["detail"])
        self.assertTrue(p["liteapi"]["signup"].startswith("https://"))
        os.environ["LITEAPI_KEY"] = "lite-test-key"
        s = self.admin.get("/api/admin/live").json
        self.assertEqual(s["active"], "liteapi")
        self.assertNotIn("lite-test-key", json.dumps(s), "never echo keys")
        body = {"lat": CENTER[0], "lng": CENTER[1], "radiusKm": 5, "checkin": CI, "checkout": CO, "adults": 2}
        r = self.admin.post("/api/admin/live/test", body)
        self.assertEqual((r.status, r.json["provider"], r.json["count"]), (200, "liteapi", 2))
        self.assertIn("ms", r.json)
        self.assertTrue(self.admin.post("/api/admin/live/test", body).json["cached"])
        self.assertGreaterEqual(self.admin.get("/api/admin/live").json["cache"]["hits"], 1)
        self.assertFalse(self.admin.post("/api/admin/live/test", dict(body, fresh=True)).json["cached"])
        self.assertEqual(self.admin.post("/api/admin/live/test", dict(body, provider="osm")).json["provider"], "osm")
        self.assertEqual(self.admin.post("/api/admin/live/test", dict(body, provider="nope")).status, 400)
        st = self.admin.get("/api/admin/live").json["cache"]
        self.assertGreaterEqual(st["entries"], 2)
        r = self.admin.delete("/api/admin/live/cache")
        self.assertGreaterEqual(r.json["deleted"], 1)
        self.assertEqual(self.admin.get("/api/admin/live").json["cache"]["entries"], 0)

        # Scheduled refresh: upcoming stops of trips on the server
        plan = make_plan("plan_live", stays=[
            {"id": "s1", "name": "Shanghai", "lat": CENTER[0], "lng": CENTER[1], "checkin": CI, "checkout": CO},
            {"id": "s2", "name": "Past", "lat": 10, "lng": 10, "checkin": "2020-01-01", "checkout": "2020-01-02"},
            {"id": "s3", "name": "No coords", "checkin": CI, "checkout": CO}], currency="USD", rooms=1)
        self.assertEqual(self.joe.post("/api/plans", {"plan": plan}).status, 201)
        qs = self.live.trip_queries()
        self.assertEqual([(q.q, q.adults) for q in qs], [("Shanghai", 2)])
        n = len(self.st["lite"])
        self.assertEqual(self.admin.post("/api/admin/live/refresh", {}).status, 202)
        t0 = time.time()
        while time.time() - t0 < 5 and (self.live.refresh_state["running"] or self.live.refresh_state["lastRun"] is None):
            time.sleep(0.05)
        self.assertEqual(self.live.refresh_state["lastLookups"], 1)
        self.assertEqual(len(self.st["lite"]), n + 1)
        # The trip app's own lookup for that stop now comes from the cache
        self.assertTrue(self.joe.get(self.path()).json["cached"])


if __name__ == "__main__":
    unittest.main()
