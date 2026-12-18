#!/usr/bin/env python3
"""Tests for the admin extension (server/admin_jobs.py). Run from the project root:

    python3 -m unittest -v server/test_admin.py

Starts a real Tripboard server (with the real admin_jobs module) on a random port with a temporary DATA_DIR and
ADMIN_EMAILS, plus fake Overpass and Amadeus servers on localhost (no real network access).
"""
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tripboard_server as tb  # noqa: E402
import admin_jobs as aj  # noqa: E402
from test_server import Client  # noqa: E402

tb.logging.getLogger("tripboard").setLevel(tb.logging.CRITICAL)
ADMIN = "admin@example.com"


# ───────────────────────────── fake upstream APIs ─────────────────────────────
class FakeUpstream(BaseHTTPRequestHandler):
    """Overpass: tiles wider than 0.3 degrees answer with a timeout remark (forces a split); the very first request
    gets a 429. Amadeus: token, hotel list by geocode and offers."""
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
        if self.path.startswith("/interpreter"):
            with st["lock"]:
                st["active"] += 1
                st["max_active"] = max(st["max_active"], st["active"])
                st["requests"].append(body)
                st["agents"].add(self.headers.get("User-Agent"))
                first = len(st["requests"]) == 1
            try:
                time.sleep(st.get("latency", 0))
                if first and st.get("first_429"):
                    return self._send(429, {"error": "slow down"})
                q = urllib.parse.parse_qs(body)["data"][0]
                s, w, n, e = (float(x) for x in re.search(r"\(([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\)", q).groups())
                if e - w > 0.3:
                    return self._send(200, {"elements": [], "remark": "runtime error: Query timed out in \"query\" at line 3 after 90 seconds."})
                els = [el for el in st["elements"] if s <= el.get("lat", el.get("center", {}).get("lat", 999)) <= n
                       and w <= el.get("lon", el.get("center", {}).get("lon", 999)) <= e]
                return self._send(200, {"version": 0.6, "elements": els})
            finally:
                with st["lock"]:
                    st["active"] -= 1
        if self.path == "/v1/security/oauth2/token":
            q = urllib.parse.parse_qs(body)
            if q.get("client_id") == ["k"] and q.get("client_secret") == ["s"]:
                return self._send(200, {"access_token": "tok", "expires_in": 1799})
            return self._send(401, {"error": "invalid_client"})
        self._send(404, {})

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if self.headers.get("Authorization") != "Bearer tok":
            return self._send(401, {"errors": [{"code": 38190}]})
        if u.path == "/v1/reference-data/locations/hotels/by-geocode":
            lat, lng = float(q["latitude"]), float(q["longitude"])
            return self._send(200, {"data": [
                {"hotelId": "AMSTA001", "name": "AMADEUS TEST GRAND", "chainCode": "XX", "geoCode": {"latitude": lat + 0.01, "longitude": lng + 0.01},
                 "address": {"countryCode": "CN"}, "rating": 5},
                {"hotelId": "AMSTA002", "name": "Tiny Inn", "geoCode": {"latitude": lat - 0.01, "longitude": lng}},
            ]})
        if u.path == "/v3/shopping/hotel-offers":
            ids = q["hotelIds"].split(",")
            return self._send(200, {"data": [{"hotel": {"hotelId": i}, "available": True,
                                              "offers": [{"price": {"currency": "USD", "total": "300.00"}}]} for i in ids if i == "AMSTA001"]})
        self._send(404, {})


def osm_elements():
    return [
        {"type": "node", "id": 1, "lat": 45.7721, "lon": 126.6131, "tags": {"tourism": "hotel", "name": "Grand Harbin Hotel", "name:en": "Grand Harbin Hotel",
                                                                           "stars": "5", "website": "https://grand.example", "phone": "+86 1", "addr:street": "Central St", "addr:housenumber": "1"}},
        # the same hotel mapped again as a building 30 m away: merged
        {"type": "way", "id": 2, "center": {"lat": 45.7723, "lon": 126.6133}, "tags": {"tourism": "hotel", "name": "Grand Harbin"}},
        {"type": "node", "id": 3, "lat": 45.70, "lon": 126.70, "tags": {"tourism": "hostel", "name": "Snow Hostel", "website": "javascript:alert(1)"}},
        {"type": "node", "id": 4, "lat": 45.80, "lon": 126.80, "tags": {"tourism": "hotel"}},  # unnamed: skipped
        {"type": "node", "id": 5, "lat": 45.60, "lon": 126.55, "tags": {"tourism": "guest_house", "name": "Far Guest House", "stars": "3S"}},
    ]


IMPORT_DOC = {"stayId": "testcity", "city": "Test City", "checkin": "2027-01-07", "nights": 3, "hotels": [
    {"name": "Alpha Hotel", "lat": 10.001, "lng": 20.001, "stars": 4, "totalUsd": 300, "perNightUsd": 100, "portalHotelId": "A1",
     "images": ["https://img.example/a.jpg", "javascript:x"], "url": "https://alpha.example", "rating": 8.6, "chain": "Hilton"},
    {"name": "Alpha Hotel ", "lat": 10.0011, "lng": 20.0012, "stars": 4, "portalHotelId": "A1-dup"},  # 15 m away, same name: merged
    {"name": "Beta Inn", "lat": 10.01, "lng": 20.02, "stars": 2, "totalUsd": 90, "portalHotelId": "B2", "chain": "Independent"},
    {"name": "No Coords", "stars": 5},
]}


class AdminCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tripboard-admin-test-")
        cls.up_state = {"lock": threading.Lock(), "active": 0, "max_active": 0, "requests": [], "agents": set(),
                        "elements": osm_elements(), "first_429": True, "latency": 0}
        FakeUpstream.state = cls.up_state
        cls.up = ThreadingHTTPServer(("127.0.0.1", 0), FakeUpstream)
        threading.Thread(target=cls.up.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        up_url = "http://127.0.0.1:%d" % cls.up.server_address[1]
        cls.env_backup = {k: os.environ.get(k) for k in ("OVERPASS_URL", "OVERPASS_DELAY", "OVERPASS_BACKOFF", "AMADEUS_KEY",
                                                         "AMADEUS_SECRET", "AMADEUS_URL")}
        os.environ.update({"OVERPASS_URL": up_url + "/interpreter", "OVERPASS_DELAY": "0", "OVERPASS_BACKOFF": "0.05",
                           "AMADEUS_KEY": "k", "AMADEUS_SECRET": "s", "AMADEUS_URL": up_url})
        script = os.path.join(cls.tmp, "hello_script.py")
        with open(script, "w") as f:
            f.write("import sys\nprint('hello from script')\nprint('line two')\nsys.exit(0)\n")
        aj.SCRIPTS["hello"] = {"title": "Hello", "file": "hello_script.py", "path": script, "description": "test"}
        sys.modules["admin_jobs"] = aj  # test_server's fake module may have replaced it
        cls.cfg = tb.Config(host="127.0.0.1", port=0, data_dir=os.path.join(cls.tmp, "data"), keepalive=1.0, load_extensions=True,
                            allow_signup=True, public_url="", secure_cookies=False, trust_proxy="auto", admin_emails={ADMIN},
                            signup_ip_limit=1000, login_fail_limit=1000, login_ip_limit=1000)
        cls.httpd, cls.app = tb.make_server(cls.cfg)
        assert cls.app.ext is aj, "admin_jobs not loaded"
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        cls.admin = cls.signup(ADMIN, "Ada Admin")
        cls.joe = cls.signup("joe@example.com", "Joe")

    @classmethod
    def tearDownClass(cls):
        tb.shutdown(cls.httpd, cls.app)
        cls.httpd.server_close()
        cls.up.shutdown()
        cls.up.server_close()
        aj.SCRIPTS.pop("hello", None)
        for k, v in cls.env_backup.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def signup(cls, email, name, password="correct horse"):
        c = Client(cls.port)
        r = c.post("/api/auth/signup", {"name": name, "email": email, "password": password})
        assert r.status == 201, r.json
        c.user = r.json["user"]
        return c

    def wait_job(self, jid, until=("done", "failed", "cancelled"), timeout=20):
        t0 = time.time()
        while time.time() - t0 < timeout:
            j = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            if j["status"] in until:
                return j
            time.sleep(0.05)
        self.fail("job %s still %s" % (jid, j["status"]))

    def wait_log(self, jid, needle, timeout=5):
        """Job log lines are flushed by a background thread (~0.7 s); wait until `needle` shows up."""
        t0 = time.time()
        while True:
            j = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            lines = " ".join(l["line"] for l in j["log"])
            if needle in lines or time.time() - t0 > timeout:
                return lines
            time.sleep(0.1)

    def db(self):
        c = sqlite3.connect(self.app.store.path)
        c.row_factory = sqlite3.Row
        return c


class PermissionTests(AdminCase):
    def test_admin_only(self):
        self.assertTrue(self.admin.get("/api/me").json["user"].get("admin"))
        for path in ("/api/admin/overview", "/api/admin/users", "/api/admin/jobs", "/api/admin/backups"):
            r = self.joe.get(path)
            self.assertEqual((r.status, r.json["code"]), (403, "not_admin"), path)
            self.assertEqual(Client(self.port).get(path).status, 401)
            self.assertEqual(self.admin.get(path).status, 200, path)
        self.assertEqual(self.joe.post("/api/admin/jobs", {"kind": "backup"}).status, 403)
        self.assertEqual(self.admin.post("/api/admin/jobs", {"kind": "backup"}, csrf=False).status, 403)
        self.assertEqual(Client(self.port).get("/api/hotels?bbox=0,0,1,1").status, 401)
        self.assertEqual(self.joe.get("/api/hotels?bbox=0,0,1,1").status, 200)
        self.assertEqual(self.admin.get("/api/admin/nope").status, 404)
        r = self.admin.request("POST", "/api/admin/jobs", raw=b'{"kind":"backup"}', headers={"Content-Type": "text/plain"})
        self.assertEqual(r.status, 415)

    def test_admin_static_served(self):
        r = Client(self.port).get("/admin/")
        self.assertEqual(r.status, 200)
        self.assertIn(b"Tripboard Ops", r.body)
        self.assertEqual(Client(self.port).get("/admin/admin.js").status, 200)
        self.assertEqual(Client(self.port).get("/server/admin_jobs.py").status, 404)


class PureTests(unittest.TestCase):
    def test_tile_splitter(self):
        self.assertEqual(aj.split_into_tiles((126.587, 45.754, 126.639, 45.79), 0.5), [(126.587, 45.754, 126.639, 45.79)])
        tiles = aj.split_into_tiles((-1.2, -0.3, 1.3, 0.7), 0.5)
        self.assertEqual(len(tiles), 6 * 3)
        # grid aligned and clipped: inner edges are multiples of 0.5
        self.assertIn((-1.0, 0.0, -0.5, 0.5), tiles)
        self.assertIn((-1.2, -0.3, -1.0, 0.0), tiles)
        area = sum((t[2] - t[0]) * (t[3] - t[1]) for t in tiles)
        self.assertAlmostEqual(area, 2.5 * 1.0, places=6)
        # antimeridian
        t = aj.split_into_tiles((179.5, 0, -179.5, 0.5), 0.5)
        self.assertEqual(t, [(179.5, 0.0, 180.0, 0.5), (-180.0, 0.0, -179.5, 0.5)])
        self.assertEqual(len(aj.split_into_tiles(aj.WORLD_BBOX, 2)), 180 * 73)
        self.assertEqual(aj.subdivide((0, 0, 1, 1)), [(0, 0, 0.5, 0.5), (0.5, 0, 1, 0.5), (0, 0.5, 0.5, 1), (0.5, 0.5, 1, 1)])
        self.assertEqual(aj.estimate_job({"type": "bbox", "bbox": [-1.2, -0.3, 1.3, 0.7]}, 0.5, "osm")[0], 18)
        with self.assertRaises(ValueError):
            aj.parse_bbox("1,2,3")
        with self.assertRaises(ValueError):
            aj.parse_bbox("0,10,1,5")
        self.assertEqual(len(aj.area_bboxes({"type": "circle", "lat": 0, "lng": 179.99, "radiusKm": 10})), 2)

    def test_dedupe(self):
        self.assertAlmostEqual(aj.haversine_m(0, 0, 0, 0.001), 111.2, delta=0.5)
        self.assertTrue(aj.names_match("Shangri-La Hotel, Harbin", "Shangri-La Harbin"))
        self.assertTrue(aj.names_match("Hôtel du Lac", "Hotel du Lac"))
        self.assertFalse(aj.names_match("Home Inn", "Hanting Hotel"))
        self.assertTrue(aj.names_match("哈尔滨香格里拉大酒店", "哈尔滨香格里拉大酒店"))
        recs = [
            {"provider": "osm", "ext_id": "node/1", "name": "Grand Hotel", "lat": 45.0, "lng": 126.0, "stars": None, "url": None},
            {"provider": "osm", "ext_id": "node/1", "name": "Grand Hotel", "lat": 45.0, "lng": 126.0, "stars": 4.0},       # same id
            {"provider": "import", "ext_id": "X", "name": "The Grand", "lat": 45.0004, "lng": 126.0, "url": "https://g.example"},  # 44 m
            {"provider": "osm", "ext_id": "node/2", "name": "Grand Hotel", "lat": 45.001, "lng": 126.0},                    # 111 m: different
            {"provider": "osm", "ext_id": "node/3", "name": "Other Hotel", "lat": 45.0, "lng": 126.0001},                   # close but other name
        ]
        out = aj.dedupe(recs)
        self.assertEqual(len(out), 3)
        self.assertEqual(out[0]["stars"], 4.0)
        self.assertEqual(out[0]["url"], "https://g.example")

    def test_parsers(self):
        recs = aj.parse_overpass({"elements": osm_elements()})
        self.assertEqual([r["ext_id"] for r in recs], ["node/1", "way/2", "node/3", "node/5"])
        self.assertEqual((recs[0]["stars"], recs[0]["url"], recs[0]["address"]), (5.0, "https://grand.example", "1 Central St"))
        self.assertIsNone(recs[2]["url"])  # javascript: URL dropped
        self.assertEqual(recs[3]["stars"], 3.0)
        r = aj.map_import_record(IMPORT_DOC["hotels"][0], IMPORT_DOC)
        self.assertEqual((r["price_usd"], r["brand"], r["images"], r["rating"], r["price_date"]),
                         (100.0, "Hilton", ["https://img.example/a.jpg"], 8.6, "2027-01-07"))
        r = aj.map_import_record(IMPORT_DOC["hotels"][2], IMPORT_DOC)
        self.assertEqual((r["price_usd"], r["brand"]), (30.0, None))
        self.assertIsNone(aj.map_import_record(IMPORT_DOC["hotels"][3], IMPORT_DOC))
        q = aj.overpass_query((126.5, 45.5, 127, 46), 90)
        self.assertIn('node["tourism"~"^(hotel|hostel|guest_house|motel|apartment)$"](45.500000,126.500000,46.000000,127.000000)', q)
        self.assertIn("out center tags;", q)


class ImportTests(AdminCase):
    def test_import_job_and_public_api(self):
        r = self.admin.post("/api/admin/jobs", {"kind": "import", "filename": "hotels-test.json", "data": IMPORT_DOC})
        self.assertEqual(r.status, 201, r.json)
        j = self.wait_job(r.json["job"]["id"])
        self.assertEqual(j["status"], "done", j)
        self.assertEqual((j["hotels"]["found"], j["hotels"]["new"]), (2, 2))  # dup merged in-batch, no-coords skipped
        # running it again merges instead of duplicating
        j2 = self.wait_job(self.admin.post("/api/admin/jobs", {"kind": "import", "filename": "again.json", "data": IMPORT_DOC}).json["job"]["id"])
        self.assertEqual((j2["hotels"]["new"], j2["hotels"]["updated"]), (0, 2))
        r = self.joe.get("/api/hotels?bbox=19.9,9.9,20.1,10.1&limit=10")
        self.assertEqual(r.status, 200)
        hs = r.json["hotels"]
        self.assertEqual([h["name"] for h in hs], ["Alpha Hotel", "Beta Inn"])  # stars desc
        a = hs[0]
        self.assertEqual((a["priceUsd"], a["stars"], a["provider"], a["url"], a["images"]),
                         (100.0, 4.0, "import", "https://alpha.example", ["https://img.example/a.jpg"]))
        self.assertEqual(set(a) >= {"id", "name", "lat", "lng", "stars", "brand", "url", "phone", "priceUsd", "images", "provider"}, True)
        self.assertEqual(self.joe.get("/api/hotels?bbox=0,0,1,1").json["hotels"], [])
        self.assertEqual(len(self.joe.get("/api/hotels?bbox=19.9,9.9,20.1,10.1&limit=1").json["hotels"]), 1)
        self.assertEqual(self.joe.get("/api/hotels?bbox=nope").status, 400)
        self.assertEqual(self.joe.get("/api/hotels").status, 400)
        # density + stats
        d = self.admin.get("/api/admin/hotels/density?bbox=19,9,21,11&zoom=4").json
        self.assertEqual(sum(c[2] for c in d["clusters"]), 2)
        d = self.admin.get("/api/admin/hotels/density?bbox=19,9,21,11&zoom=14").json
        self.assertEqual(len(d["points"]), 2)
        st = self.admin.get("/api/admin/hotels/stats").json
        self.assertGreaterEqual(st["total"], 2)
        # delete hotels from this import
        r = self.admin.post("/api/admin/jobs/%s/delete-hotels" % j["id"], {"scope": "job"})
        self.assertEqual(r.json["deleted"], 2)
        self.assertEqual(self.joe.get("/api/hotels?bbox=19.9,9.9,20.1,10.1").json["hotels"], [])
        with self.db() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM hotel_refs h JOIN hotels x ON x.id = h.hotel_id").fetchone()[0], 0)

    def test_bad_import(self):
        r = self.admin.post("/api/admin/jobs", {"kind": "import", "filename": "x.json", "data": {"nope": 1}})
        self.assertEqual(r.status, 400)
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "osm", "area": {"type": "bbox", "bbox": [1, 2]}})
        self.assertEqual((r.status, r.json["code"]), (400, "bad_area"))


class OverpassTests(AdminCase):
    def test_overpass_job_with_split_backoff_and_dedupe(self):
        area = {"type": "bbox", "bbox": [126.5, 45.5, 127.0, 46.0], "label": "Harbin test"}
        est = self.admin.post("/api/admin/hotels/estimate", {"area": area, "provider": "osm", "tileDeg": 0.5}).json
        self.assertEqual(est["tiles"], 1)
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "osm", "area": area, "tileDeg": 0.5})
        self.assertEqual(r.status, 201, r.json)
        j = self.wait_job(r.json["job"]["id"])
        self.assertEqual(j["status"], "done", j)
        self.assertEqual(j["tiles"], {"total": 4, "done": 4, "failed": 0, "pending": 0})  # 1 split into 4
        self.assertEqual((j["hotels"]["found"], j["hotels"]["new"]), (3, 3))  # node+way merged, unnamed skipped
        lines = self.wait_log(j["id"], "split into 4")
        self.assertIn("429", lines)
        self.assertIn("split into 4", lines)
        st = self.up_state
        self.assertEqual(st["max_active"], 1)
        self.assertEqual(st["agents"], {"Tripboard-admin/1.0"})
        self.assertEqual(len(st["requests"]), 6)  # 429 + retry (timeout remark) + 4 children
        hs = self.joe.get("/api/hotels?bbox=126.5,45.5,127,46").json["hotels"]
        self.assertEqual([h["name"] for h in hs], ["Grand Harbin Hotel", "Far Guest House", "Snow Hostel"])
        self.assertEqual((hs[0]["provider"], hs[0]["url"], hs[0]["phone"]), ("osm", "https://grand.example", "+86 1"))
        cov = self.admin.get("/api/admin/coverage?job=%s&bbox=126,45,127.5,46.5" % j["id"]).json
        self.assertEqual(sorted(t[4] for t in cov["tiles"]), ["done"] * 4)
        # circle areas keep only hotels inside the circle
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "osm", "tileDeg": 0.25,
                                                "area": {"type": "circle", "lat": 45.772, "lng": 126.613, "radiusKm": 2, "label": "Central"}})
        j2 = self.wait_job(r.json["job"]["id"])
        self.assertEqual((j2["status"], j2["hotels"]["found"], j2["hotels"]["new"], j2["hotels"]["updated"]), ("done", 1, 0, 1))
        # delete this area's hotels (circle)
        r = self.admin.post("/api/admin/jobs/%s/delete-hotels" % j2["id"], {"scope": "area"})
        self.assertEqual(r.json["deleted"], 1)
        r = self.admin.post("/api/admin/hotels/delete", {"bbox": [126.5, 45.5, 127, 46]})
        self.assertEqual(r.json["deleted"], 2)

    def test_amadeus_provider(self):
        provs = {p["id"]: p for p in self.admin.get("/api/admin/providers").json["providers"]}
        self.assertTrue(provs["amadeus"]["available"])
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "amadeus", "tileDeg": 0.5, "checkIn": "2027-01-07",
                                                "checkOut": "2027-01-10", "area": {"type": "bbox", "bbox": [10.0, 50.0, 10.5, 50.5]}})
        self.assertEqual(r.status, 201, r.json)
        j = self.wait_job(r.json["job"]["id"])
        self.assertEqual((j["status"], j["hotels"]["new"]), ("done", 2), j)
        hs = self.joe.get("/api/hotels?bbox=10,50,10.5,50.5").json["hotels"]
        grand = [h for h in hs if h["name"] == "Amadeus Test Grand"][0]
        self.assertEqual((grand["priceUsd"], grand["stars"], grand["provider"]), (100.0, 5.0, "amadeus"))
        r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "amadeus", "checkIn": "2027-01-07", "checkOut": "2027-01-01",
                                                "area": {"type": "bbox", "bbox": [10.0, 50.0, 10.5, 50.5]}})
        self.assertEqual(r.status, 400)


class ControlTests(AdminCase):
    def test_pause_resume_cancel_and_restart(self):
        self.up_state["latency"] = 0.05
        self.up_state["first_429"] = False
        try:
            area = {"type": "bbox", "bbox": [30.0, 30.0, 31.0, 31.0]}
            r = self.admin.post("/api/admin/jobs", {"kind": "hotels", "provider": "osm", "area": area, "tileDeg": 0.1})
            jid = r.json["job"]["id"]
            self.assertEqual(r.json["job"]["tiles"]["total"], 100)
            t0 = time.time()
            while self.admin.get("/api/admin/jobs/" + jid).json["job"]["tiles"]["done"] < 3 and time.time() - t0 < 10:
                time.sleep(0.05)
            r = self.admin.post("/api/admin/jobs/%s/pause" % jid)
            self.assertEqual(r.status, 200, r.json)
            time.sleep(0.4)
            j1 = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            self.assertEqual(j1["status"], "paused")
            time.sleep(0.3)
            j2 = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            self.assertEqual(j1["tiles"]["done"], j2["tiles"]["done"])
            self.assertLess(j2["tiles"]["done"], 100)
            self.assertEqual(self.admin.post("/api/admin/jobs/%s/pause" % jid).status, 409)

            # simulate a crash mid-tile, then a restart: the job resumes on its own
            with self.db() as c:
                c.execute("UPDATE admin_jobs SET status = 'running' WHERE id = ?", (jid,))
                c.execute("UPDATE admin_job_tiles SET status = 'running' WHERE job_id = ? AND idx = (SELECT MIN(idx) FROM admin_job_tiles "
                          "WHERE job_id = ? AND status = 'pending')", (jid, jid))
            aj.init(tb.ExtContext(self.app))
            t0 = time.time()
            while self.admin.get("/api/admin/jobs/" + jid).json["job"]["tiles"]["done"] <= j2["tiles"]["done"] + 2 and time.time() - t0 < 10:
                time.sleep(0.05)
            j3 = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            self.assertEqual(j3["status"], "running")
            t0 = time.time()
            while "resuming" not in " ".join(l["line"] for l in j3["log"]) and time.time() - t0 < 5:
                time.sleep(0.1)
                j3 = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            self.assertIn("resuming", " ".join(l["line"] for l in j3["log"]))

            r = self.admin.post("/api/admin/jobs/%s/cancel" % jid)
            self.assertEqual(r.status, 200)
            time.sleep(0.3)
            j4 = self.admin.get("/api/admin/jobs/" + jid).json["job"]
            self.assertEqual(j4["status"], "cancelled")
            self.assertLess(j4["tiles"]["done"], 100)
            # retry the rest, then let it finish
            self.up_state["latency"] = 0
            self.assertEqual(self.admin.post("/api/admin/jobs/%s/retry" % jid).status, 200)
            j5 = self.wait_job(jid)
            self.assertEqual((j5["status"], j5["tiles"]["done"]), ("done", 100))
            self.assertEqual(self.admin.delete("/api/admin/jobs/" + jid).status, 200)
            self.assertEqual(self.admin.get("/api/admin/jobs/" + jid).status, 404)
        finally:
            self.up_state["latency"] = 0


class ScriptUserTests(AdminCase):
    def test_script_and_backup(self):
        scripts = {s["id"]: s for s in self.admin.get("/api/admin/scripts").json["scripts"]}
        self.assertIn("build", scripts)
        self.assertTrue(scripts["hello"]["available"])
        r = self.admin.post("/api/admin/jobs", {"kind": "script", "script": "hello"})
        self.assertEqual(r.status, 201, r.json)
        j = self.wait_job(r.json["job"]["id"])
        self.assertEqual(j["status"], "done")
        self.assertIn("hello from script", [l["line"] for l in j["log"]])
        self.assertEqual(self.admin.post("/api/admin/jobs", {"kind": "script", "script": "rm -rf"}).status, 404)
        r = self.admin.post("/api/admin/jobs", {"kind": "backup"})
        j = self.wait_job(r.json["job"]["id"])
        self.assertEqual(j["status"], "done", j)
        bs = self.admin.get("/api/admin/backups").json["backups"]
        self.assertEqual(len(bs), 1)
        r = self.admin.get(bs[0]["url"])
        self.assertEqual(r.status, 200)
        self.assertTrue(r.body.startswith(b"SQLite format 3"))
        self.assertIn("attachment", r.getheader("Content-Disposition"))
        self.assertEqual(self.joe.get(bs[0]["url"]).status, 403)
        self.assertEqual(self.admin.get("/api/admin/backups/..%2Ftripboard.sqlite3").status, 404)
        self.assertEqual(self.admin.delete(bs[0]["url"]).status, 200)
        self.assertEqual(self.admin.get("/api/admin/backups").json["backups"], [])

    def test_users_and_settings(self):
        bob = self.signup("bob@example.com", "Bob")
        bob.post("/api/plans", {"plan": {"id": "p_bob", "name": "Bob trip", "stays": [], "events": []}})
        users = {u["email"]: u for u in self.admin.get("/api/admin/users").json["users"]}
        self.assertTrue(users[ADMIN]["admin"] and users[ADMIN]["me"])
        self.assertEqual(users["bob@example.com"]["trips"], 1)
        bid = users["bob@example.com"]["id"]
        # disable: sessions die and sign-in is refused
        self.assertEqual(self.admin.patch("/api/admin/users/" + bid, {"disabled": True}).status, 200)
        self.assertEqual(bob.get("/api/me").status, 401)
        self.assertEqual(Client(self.port).post("/api/auth/login", {"email": "bob@example.com", "password": "correct horse"}).status, 403)
        self.assertEqual(self.admin.patch("/api/admin/users/" + bid, {"disabled": False}).status, 200)
        self.assertEqual(self.admin.patch("/api/admin/users/" + self.admin.user["id"], {"disabled": True}).status, 409)
        # reset password
        r = self.admin.post("/api/admin/users/%s/reset" % bid)
        self.assertEqual(r.status, 200)
        pw = r.json["password"]
        self.assertGreaterEqual(len(pw), 16)
        self.assertEqual(Client(self.port).post("/api/auth/login", {"email": "bob@example.com", "password": "correct horse"}).status, 401)
        self.assertEqual(Client(self.port).post("/api/auth/login", {"email": "bob@example.com", "password": pw}).status, 200)
        self.assertEqual(self.admin.post("/api/admin/users/nope/reset").status, 404)
        # sign-up toggle
        self.assertEqual(self.admin.patch("/api/admin/settings", {"allowSignup": False}).json["allowSignup"], False)
        r = Client(self.port).post("/api/auth/signup", {"name": "X", "email": "x@example.com", "password": "correct horse"})
        self.assertEqual(r.status, 403)
        self.assertEqual(self.admin.patch("/api/admin/settings", {"allowSignup": True}).json["allowSignup"], True)
        o = self.admin.get("/api/admin/overview").json
        self.assertGreaterEqual(o["users"], 3)
        self.assertIn("dbBytes", o)
        self.assertGreater(o["dbBytes"], 0)


class AdminSetupAndStatusTests(AdminCase):
    """Usability audit 8, issue 6: create the admin account from /admin, isAdmin on /api/me, live-status summary."""

    def test_is_admin_on_me(self):
        self.assertIs(self.admin.get("/api/me").json["user"]["isAdmin"], True)
        self.assertIs(self.joe.get("/api/me").json["user"]["isAdmin"], False)
        r = Client(self.port).post("/api/auth/login", {"email": ADMIN, "password": "correct horse"})
        self.assertIs(r.json["user"]["isAdmin"], True)
        r = Client(self.port).post("/api/auth/login", {"email": "joe@example.com", "password": "correct horse"})
        self.assertIs(r.json["user"]["isAdmin"], False)

    def test_admin_setup_signup(self):
        boss = "boss@example.com"
        self.cfg.admin_emails.add(boss)
        try:
            self.assertTrue(Client(self.port).get("/api/health").json["adminSetup"])
            # Not an admin email: refused with a clear message, no account made
            r = Client(self.port).post("/api/auth/signup", {"name": "Eve", "email": "eve@example.com", "password": "correct horse",
                                                            "adminSetup": True})
            self.assertEqual(r.status, 403)
            self.assertEqual(r.json["code"], "not_admin_email")
            self.assertIn("ADMIN_EMAILS", r.json["error"])
            self.assertEqual(Client(self.port).post("/api/auth/login", {"email": "eve@example.com", "password": "correct horse"}).status, 401)
            # Admin email works even while sign-ups are invite-only
            self.assertEqual(self.admin.patch("/api/admin/settings", {"allowSignup": False}).status, 200)
            c = Client(self.port)
            r = c.post("/api/auth/signup", {"name": "Boss", "email": boss.upper(), "password": "correct horse", "adminSetup": True})
            self.assertEqual(r.status, 201, r.json)
            me = c.get("/api/me").json["user"]
            self.assertTrue(me["admin"])
            self.assertTrue(me["isAdmin"])
            self.assertEqual(c.get("/api/admin/overview").status, 200)
            self.assertFalse(Client(self.port).get("/api/health").json["adminSetup"])
            # Once the account exists it can't be made again
            r = Client(self.port).post("/api/auth/signup", {"name": "B2", "email": boss, "password": "correct horse", "adminSetup": True})
            self.assertEqual(r.status, 409)
            # A normal sign-up is still closed
            r = Client(self.port).post("/api/auth/signup", {"name": "Y", "email": "y@example.com", "password": "correct horse"})
            self.assertEqual(r.status, 403)
        finally:
            self.admin.patch("/api/admin/settings", {"allowSignup": True})
            self.cfg.admin_emails.discard(boss)

    def test_overview_live_and_guides_summary(self):
        saved = {k: os.environ.pop(k, None) for k in ("LITEAPI_KEY", "SERPAPI_KEY", "HOTEL_LIVE_PROVIDERS", "XOTELO")}
        os.environ["XOTELO"] = "0"
        try:
            o = self.admin.get("/api/admin/overview").json
            self.assertFalse(o["live"]["on"])
            self.assertIsNone(o["live"]["active"])
            ids = {p["id"]: p for p in o["live"]["providers"]}
            self.assertEqual(set(ids), {"liteapi", "xotelo", "serpapi"})
            self.assertEqual(ids["liteapi"]["env"], ["LITEAPI_KEY"])
            self.assertFalse(ids["serpapi"]["configured"])
            self.assertIn("guides", o)
            self.assertEqual(o["hotelsLive"], 0)
            os.environ["LITEAPI_KEY"] = "sand_secret-test-key"  # a sandbox key: photos & details only, never prices
            o = self.admin.get("/api/admin/overview").json
            self.assertFalse(o["live"]["on"])
            self.assertNotIn("sand_secret-test-key", json.dumps(o))
            os.environ["XOTELO"] = "1"
            self.assertEqual(self.admin.get("/api/admin/overview").json["live"]["active"], "Xotelo (TripAdvisor partners)")
            os.environ["LITEAPI_KEY"] = "secret-test-key"
            o = self.admin.get("/api/admin/overview").json
            self.assertTrue(o["live"]["on"])
            self.assertEqual(o["live"]["active"], "LiteAPI")
            self.assertNotIn("secret-test-key", json.dumps(o))
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        st = self.admin.get("/api/admin/hotels/stats").json
        self.assertIn("live", st)
        self.assertIn("withPrice", st)
        am = [p for p in self.admin.get("/api/admin/providers").json["providers"] if p["id"] == "amadeus"][0]
        self.assertIn("closed to new users", am["name"])

    def test_guides_summary_sources(self):
        class FakeGuides:
            @staticmethod
            def providers():
                return [{"id": "wikipedia", "name": "Wikipedia", "enabled": True}, {"id": "wikivoyage", "name": "Wikivoyage", "enabled": True},
                        {"id": "wikidata", "name": "Wikidata + Commons", "enabled": True},
                        {"id": "overpass", "name": "OpenStreetMap (Overpass)", "enabled": True},
                        {"id": "google", "name": "Google Places (New)", "enabled": False}]
        old = getattr(self.app, "guides", None)
        try:
            self.app.guides = FakeGuides()
            g = self.admin.get("/api/admin/overview").json["guides"]
            self.assertEqual(g, {"on": True, "sources": ["Wikivoyage", "Wikipedia", "OpenStreetMap"]})
            self.app.guides = None
            self.assertEqual(self.admin.get("/api/admin/overview").json["guides"], {"on": False, "sources": []})
        finally:
            self.app.guides = old


if __name__ == "__main__":
    unittest.main(verbosity=2)
