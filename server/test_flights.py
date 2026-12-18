#!/usr/bin/env python3
"""Tests for live flight options (server/flight_providers.py, GET /api/flights).

    python3 -m unittest -v server/test_flights.py

A real Tripboard server on a random port (temporary DATA_DIR) plus ONE fake upstream on localhost that answers as
SerpApi Google Flights (/serp/search.json) and the Travelpayouts Data API (/tp/aviasales/v3/prices_for_dates), and a
fake Wikidata / Wikipedia (server/fake_wiki.py) for the airlines-on-the-route list. No real network access.
"""
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.parse
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tripboard_server as tb  # noqa: E402
import flight_providers as fp  # noqa: E402
import flight_routes as fr  # noqa: E402
from fake_wiki import FakeWiki, HRB_TITLE, HRB_WIKITEXT, SZX_TITLE, SZX_WIKITEXT  # noqa: E402
from test_server import Client  # noqa: E402

tb.logging.getLogger("tripboard").setLevel(tb.logging.CRITICAL)
ADMIN = "flights-admin@example.com"
DAY = (date.today() + timedelta(days=40)).isoformat()
SERP_KEY, TP_TOKEN = "serp-secret-key-123", "tp-secret-token-456"
ENV_KEYS = ("SERPAPI_KEY", "SERPAPI_URL", "SERPAPI_GL", "SERPAPI_HL", "TRAVELPAYOUTS_TOKEN", "TRAVELPAYOUTS_URL", "TRAVELPAYOUTS_MARKER",
            "FLIGHT_PROVIDERS", "FLIGHTS_TTL_HOURS", "FLIGHTS_USER_LIMIT", "FLIGHTS_GLOBAL_LIMIT", "FLIGHTS_TIMEOUT",
            "FLIGHT_ROUTES", "FLIGHT_ROUTES_BUDGET", "FLIGHT_ROUTES_USER_LIMIT", "FLIGHT_ROUTES_TTL_DAYS",
            "GUIDE_WIKIDATA_API", "GUIDE_WIKIPEDIA_API", "WIKIDATA_SPARQL_URL", "GUIDE_CONTACT")


def serp_response(q):
    d = q["outbound_date"]
    return {
        "search_metadata": {"status": "Success", "google_flights_url": "https://www.google.com/travel/flights?tfs=abc"},
        "best_flights": [{
            "flights": [{"departure_airport": {"name": "Shenzhen Bao'an", "id": q["departure_id"], "time": d + " 08:30"},
                         "arrival_airport": {"name": "Harbin Taiping", "id": q["arrival_id"], "time": d + " 13:00"},
                         "duration": 270, "airline": "China Southern", "airline_logo": "https://logo.example/CZ.png", "flight_number": "CZ 6481"}],
            "total_duration": 270, "price": 286, "type": "One way", "airline_logo": "https://logo.example/CZ.png"}],
        "other_flights": [
            {"flights": [{"departure_airport": {"id": q["departure_id"], "time": d + " 06:55"}, "arrival_airport": {"id": "SHE", "time": d + " 10:30"},
                          "duration": 215, "airline": "Spring Airlines", "flight_number": "9C 8601"},
                         {"departure_airport": {"id": "SHE", "time": d + " 12:00"}, "arrival_airport": {"id": q["arrival_id"], "time": d + " 13:20"},
                          "duration": 80, "airline": "Spring Airlines", "flight_number": "9C 8602"}],
             "layovers": [{"duration": 90, "name": "Shenyang Taoxian", "id": "SHE"}], "total_duration": 385, "price": 178},
            {"flights": [{"departure_airport": {"id": q["departure_id"], "time": d + " 21:10"}, "arrival_airport": {"id": q["arrival_id"], "time": d + " 23:59"},
                          "airline": "Shenzhen Airlines", "flight_number": "ZH 9201"}], "total_duration": 290},  # no price: dropped
        ],
    }


def tp_response(q):
    d = q["departure_at"]
    return {"success": True, "currency": q["currency"], "data": [
        {"origin": q["origin"], "destination": q["destination"], "origin_airport": q["origin"], "destination_airport": q["destination"],
         "price": 199, "airline": "CZ", "flight_number": "6481", "departure_at": d + "T08:30:00+08:00", "transfers": 0,
         "duration": 270, "duration_to": 270, "link": "/search/SZX0701HRB1?t=CZ1"},
        {"origin": q["origin"], "destination": q["destination"], "price": 150, "airline": "9C", "flight_number": 8601,
         "departure_at": d + "T06:55:00+08:00", "transfers": 1, "duration_to": 385, "link": "/search/SZX0701HRB1?t=9C1"},
        {"price": 99, "airline": "XX", "flight_number": "1", "departure_at": "2001-01-01T06:55:00+08:00"},  # another day: dropped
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

    def do_GET(self):
        st = self.state
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == "/serp/search.json":
            st["serp"].append(q)
            if q.get("api_key") != SERP_KEY:
                return self._send(401, {"error": "Invalid API key. Your API key should be here: " + q.get("api_key", "")})
            if st.get("serp_fail"):
                return self._send(500, {"error": "upstream down"})
            if st.get("serp_empty"):
                return self._send(200, {"error": "Google Flights hasn't returned any results for this query."})
            return self._send(200, serp_response(q))
        if u.path == "/tp/aviasales/v3/prices_for_dates":
            st["tp"].append({"q": q, "token": self.headers.get("X-Access-Token")})
            if self.headers.get("X-Access-Token") != TP_TOKEN:
                return self._send(401, {"success": False, "error": "Unauthorized"})
            if st.get("tp_fail"):
                return self._send(502, {"success": False, "error": "bad gateway"})
            return self._send(200, tp_response(q))
        self._send(404, {})


class FlightCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tripboard-flights-test-")
        cls.st = {"serp": [], "tp": []}
        FakeUpstream.state = cls.st
        cls.up = ThreadingHTTPServer(("127.0.0.1", 0), FakeUpstream)
        threading.Thread(target=cls.up.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        cls.up_url = "http://127.0.0.1:%d" % cls.up.server_address[1]
        cls.wiki = FakeWiki.start()
        cls.env_backup = {k: os.environ.get(k) for k in ENV_KEYS}
        cls.cfg = tb.Config(host="127.0.0.1", port=0, data_dir=os.path.join(cls.tmp, "data"), keepalive=1.0, load_extensions=False,
                            allow_signup=True, public_url="", secure_cookies=False, trust_proxy="auto", admin_emails={ADMIN},
                            signup_ip_limit=1000, login_fail_limit=1000, login_ip_limit=1000, load_guides=False)
        cls.httpd, cls.app = tb.make_server(cls.cfg)
        assert cls.app.flights is not None, "flight_providers not loaded"
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        cls.admin = cls.signup(ADMIN, "Ada")
        cls.joe = cls.signup("joe-flights@example.com", "Joe")
        cls.kim = cls.signup("kim-flights@example.com", "Kim")

    @classmethod
    def tearDownClass(cls):
        tb.shutdown(cls.httpd, cls.app)
        cls.httpd.server_close()
        cls.up.shutdown()
        cls.up.server_close()
        cls.wiki.stop()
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
        os.environ.update({"SERPAPI_URL": self.up_url + "/serp/search.json", "TRAVELPAYOUTS_URL": self.up_url + "/tp"})
        # the Wikipedia airline list is off unless a test turns it on, and always points at the fake
        os.environ.update(dict(self.wiki.env(), FLIGHT_ROUTES="0"))
        self.wiki.reset()
        for k in ("serp_fail", "serp_empty", "tp_fail"):
            self.st.pop(k, None)
        self.st["serp"].clear()
        self.st["tp"].clear()
        self.svc.limits = fp.Window()
        self.svc.cache.clear()

    @property
    def svc(self):
        return self.app.flights

    @staticmethod
    def path(**kw):
        p = {"from": "SZX", "to": "HRB", "date": DAY, "adults": 5, "currency": "USD"}
        p.update(kw)
        return "/api/flights?" + urllib.parse.urlencode({k: v for k, v in p.items() if v is not None})

    def keys(self, serp=True, tp=True):
        if serp:
            os.environ["SERPAPI_KEY"] = SERP_KEY
        if tp:
            os.environ["TRAVELPAYOUTS_TOKEN"] = TP_TOKEN


class PureTests(unittest.TestCase):
    def test_parse_query(self):
        q = fp.parse_query({"from": "szx", "to": " hrb", "date": DAY, "adults": "5", "currency": "cny"})
        self.assertEqual((q.origin, q.dest, q.date, q.adults, q.currency), ("SZX", "HRB", DAY, 5, "CNY"))
        self.assertEqual(q.key(), "SZX-HRB|%s|5|CNY" % DAY)
        for bad in ({}, {"from": "SZX", "to": "SZX", "date": DAY}, {"from": "SZ", "to": "HRB", "date": DAY},
                    {"from": "SZX", "to": "HRB", "date": "2001-01-01"}, {"from": "SZX", "to": "HRB", "date": "07/01/2027"},
                    {"from": "SZX", "to": "HRB", "date": DAY, "adults": "0"}, {"from": "SZX", "to": "HRB", "date": DAY, "currency": "US$"}):
            with self.assertRaises(ValueError, msg=bad):
                fp.parse_query(bad)

    def test_serpapi_parse(self):
        fq = fp.parse_query({"from": "SZX", "to": "HRB", "date": DAY})
        out = fp.SerpApiProvider.parse(serp_response({"departure_id": "SZX", "arrival_id": "HRB", "outbound_date": DAY}), fq)
        self.assertEqual(len(out), 2)  # the one without a price is dropped
        cz, spring = out
        self.assertEqual((cz["airline"], cz["flightNumbers"], cz["depart"], cz["arrive"], cz["durationMin"], cz["stops"], cz["price"]),
                         ("China Southern", ["CZ 6481"], DAY + "T08:30", DAY + "T13:00", 270, 0, 286))
        self.assertEqual((spring["stops"], spring["stopAirports"], spring["flightNumbers"]), (1, ["SHE"], ["9C 8601", "9C 8602"]))
        self.assertEqual(cz["bookingUrl"], "https://www.google.com/travel/flights?tfs=abc")
        self.assertTrue(cz["perPerson"])
        self.assertEqual(fp.SerpApiProvider.parse({"error": "Google Flights hasn't returned any results for this query."}, fq), [])
        with self.assertRaises(fp.ProviderError):
            fp.SerpApiProvider.parse({"error": "Invalid API key."}, fq)

    def test_travelpayouts_parse(self):
        fq = fp.parse_query({"from": "SZX", "to": "HRB", "date": DAY})
        out = fp.TravelpayoutsProvider.parse(tp_response({"origin": "SZX", "destination": "HRB", "departure_at": DAY, "currency": "usd"}), fq)
        self.assertEqual([(f["airline"], f["flightNumbers"], f["depart"], f["durationMin"], f["stops"], f["price"]) for f in out],
                         [("China Southern", ["CZ6481"], DAY + "T08:30", 270, 0, 199), ("Spring Airlines", ["9C8601"], DAY + "T06:55", 385, 1, 150)])
        self.assertEqual(out[0]["bookingUrl"], "https://www.aviasales.com/search/SZX0701HRB1?t=CZ1")
        self.assertEqual(out[0]["logo"], "https://pics.avs.io/64/64/CZ.png")
        self.assertIsNone(out[0]["arrive"])
        with self.assertRaises(fp.ProviderError):
            fp.TravelpayoutsProvider.parse({"success": False, "error": "nope"}, fq)

    def test_finish_sorts_and_flags(self):
        fl = [{"price": 300, "durationMin": 200, "flightNumbers": ["A1"], "depart": "x"},
              {"price": 100, "durationMin": 400, "flightNumbers": ["B1"], "depart": "y"},
              {"price": 150, "durationMin": 200, "flightNumbers": ["C1"], "depart": "z"},
              {"price": 120, "durationMin": 400, "flightNumbers": ["B1"], "depart": "y"}]  # duplicate of B1, pricier
        out = fp.finish(fl)
        self.assertEqual([f["price"] for f in out], [100, 150, 300])
        self.assertTrue(out[0]["cheapest"])
        self.assertEqual([f.get("fastest") for f in out], [None, True, None])  # equal durations: the cheaper is fastest

    def test_search_links(self):
        links = fp.search_links(fp.parse_query({"from": "SZX", "to": "HRB", "date": "2027-01-07"}, today=date(2026, 12, 1)))
        self.assertEqual(links[0]["url"], "https://www.google.com/travel/flights?q=Flights%20from%20SZX%20to%20HRB%20on%202027-01-07")
        self.assertEqual([l["label"] for l in links], ["Google Flights", "Trip.com", "Kiwi.com"])


class AuthTests(FlightCase):
    def test_signed_in_only_and_admin_status(self):
        self.assertEqual(Client(self.port).get(self.path()).status, 401)
        self.assertEqual(self.joe.get("/api/flights/status").status, 403)
        self.assertEqual(self.admin.get("/api/flights/status").status, 200)
        self.assertEqual(self.joe.post("/api/flights", {}).status, 405)
        self.assertEqual(self.joe.get(self.path(to="HR")).status, 400)
        self.assertEqual(self.joe.get("/api/flights/nope").status, 404)

    def test_users_cannot_pick_provider_or_skip_cache(self):
        self.keys()
        r = self.joe.get(self.path(provider="travelpayouts", fresh="1"))
        self.assertEqual((r.status, r.json["provider"]), (200, "serpapi"))
        r = self.joe.get(self.path(provider="travelpayouts", fresh="1"))
        self.assertTrue(r.json["cached"])
        self.assertEqual((len(self.st["serp"]), len(self.st["tp"])), (1, 0))
        # admins can (the admin console's test lookup)
        r = self.admin.get(self.path(provider="travelpayouts", fresh="1"))
        self.assertEqual((r.json["provider"], r.json["cached"]), ("travelpayouts", False))


class ProviderTests(FlightCase):
    def test_no_key(self):
        r = self.joe.get(self.path())
        self.assertEqual(r.status, 200)
        self.assertEqual((r.json["flights"], r.json["needsKey"]), ([], True))
        self.assertEqual(r.json["env"], ["SERPAPI_KEY", "TRAVELPAYOUTS_TOKEN"])
        self.assertTrue(r.json["links"][0]["url"].startswith("https://www.google.com/travel/flights?q=Flights%20from%20SZX%20to%20HRB"))
        self.assertEqual((self.st["serp"], self.st["tp"]), ([], []))

    def test_serpapi_first(self):
        self.keys()
        r = self.joe.get(self.path())
        j = r.json
        self.assertEqual((r.status, j["provider"], j["cached"]), (200, "serpapi", False))
        self.assertEqual([f["price"] for f in j["flights"]], [178, 286])
        self.assertTrue(j["flights"][0]["cheapest"] and j["flights"][1]["fastest"])
        self.assertEqual(j["flights"][0]["currency"], "USD")
        q = self.st["serp"][0]
        self.assertEqual((q["engine"], q["departure_id"], q["arrival_id"], q["outbound_date"], q["type"], q["adults"], q["currency"]),
                         ("google_flights", "SZX", "HRB", DAY, "2", "1", "USD"))
        self.assertEqual(self.st["tp"], [])

    def test_fallback_to_travelpayouts_on_error_and_empty(self):
        self.keys()
        self.st["serp_fail"] = True
        j = self.joe.get(self.path()).json
        self.assertEqual(j["provider"], "travelpayouts")
        self.assertEqual([f["price"] for f in j["flights"]], [150, 199])
        self.assertEqual(j["errors"][0]["provider"], "serpapi")
        tq = self.st["tp"][0]
        self.assertEqual((tq["q"]["origin"], tq["q"]["destination"], tq["q"]["departure_at"], tq["q"]["one_way"], tq["q"]["currency"], tq["token"]),
                         ("SZX", "HRB", DAY, "true", "usd", TP_TOKEN))
        self.assertNotIn("token", tq["q"])  # the token goes in a header, not the URL
        self.st.pop("serp_fail")
        self.st["serp_empty"] = True
        j = self.joe.get(self.path(date=(date.today() + timedelta(days=41)).isoformat())).json
        self.assertEqual(j["provider"], "travelpayouts")

    def test_order_env_and_only_travelpayouts(self):
        self.keys(serp=False)
        self.assertEqual(self.joe.get(self.path()).json["provider"], "travelpayouts")
        os.environ["SERPAPI_KEY"] = SERP_KEY
        os.environ["FLIGHT_PROVIDERS"] = "travelpayouts,serpapi"
        self.assertEqual(self.joe.get(self.path(currency="EUR")).json["provider"], "travelpayouts")

    def test_all_fail(self):
        self.keys()
        self.st["serp_fail"] = self.st["tp_fail"] = True
        j = self.joe.get(self.path()).json
        self.assertEqual((j["flights"], j["provider"], j.get("unavailable")), ([], None, True))
        self.assertEqual([e["provider"] for e in j["errors"]], ["serpapi", "travelpayouts"])
        # failures aren't cached: next time the providers are asked again
        self.st.pop("serp_fail")
        self.assertEqual(self.joe.get(self.path()).json["provider"], "serpapi")

    def test_cache_per_route_date_pax_currency_and_ttl(self):
        self.keys()
        a = self.joe.get(self.path()).json
        b = self.kim.get(self.path()).json  # another user, same search: served from the cache
        self.assertTrue(b["cached"])
        self.assertEqual(a["flights"], b["flights"])
        self.assertEqual(len(self.st["serp"]), 1)
        for kw in ({"adults": 2}, {"currency": "CNY"}, {"to": "PVG"}, {"date": (date.today() + timedelta(days=42)).isoformat()}):
            self.assertFalse(self.joe.get(self.path(**kw)).json["cached"], kw)
        self.assertEqual(len(self.st["serp"]), 5)
        os.environ["FLIGHTS_TTL_HOURS"] = "0"
        self.svc.cache.clear()
        self.joe.get(self.path())
        self.assertFalse(self.joe.get(self.path()).json["cached"])
        st = self.admin.get("/api/flights/status?clear=1").json
        self.assertEqual(st["cache"]["entries"], 0)
        self.assertGreaterEqual(st["cleared"], 1)


class LimitTests(FlightCase):
    def test_user_and_global_limits(self):
        self.keys()
        os.environ.update({"FLIGHTS_USER_LIMIT": "2", "FLIGHTS_GLOBAL_LIMIT": "3"})
        for to in ("HRB", "PVG"):
            self.assertEqual(self.joe.get(self.path(to=to)).status, 200)
        r = self.joe.get(self.path(to="PEK"))
        self.assertEqual((r.status, r.json["code"]), (429, "rate_limited"))
        self.assertTrue(r.getheader("Retry-After"))
        self.assertTrue(self.joe.get(self.path(to="HRB")).json["cached"])  # cached answers don't count
        self.assertEqual(self.kim.get(self.path(to="PEK")).status, 200)
        j = self.kim.get(self.path(to="CAN")).json  # the server's 3 an hour are used up
        self.assertEqual((j["flights"], j.get("limited")), ([], True))
        self.assertEqual(len(self.st["serp"]), 3)
        st = self.admin.get("/api/flights/status").json
        self.assertEqual((st["lookupsLastHour"], st["userLimit"], st["globalLimit"]), (3, 2, 3))


class SecretTests(FlightCase):
    def test_key_never_leaked(self):
        os.environ["SERPAPI_KEY"] = "wrong-" + SERP_KEY  # the fake echoes a bad key in its error
        os.environ["TRAVELPAYOUTS_TOKEN"] = "wrong-" + TP_TOKEN
        r = self.joe.get(self.path())
        st = self.admin.get("/api/flights/status")
        for body in (r.body, st.body):
            self.assertNotIn(SERP_KEY.encode(), body)
            self.assertNotIn(TP_TOKEN.encode(), body)
        self.assertEqual(r.json["provider"], None)
        self.assertIn("401", r.json["errors"][0]["message"])
        provs = {p["id"]: p for p in st.json["providers"]}
        self.assertTrue(provs["serpapi"]["configured"] and provs["travelpayouts"]["configured"])
        self.assertEqual(provs["serpapi"]["env"], ["SERPAPI_KEY"])


# ───────────────────────────── airlines on the route (Wikipedia) ─────────────────────────────
class RouteParseTests(unittest.TestCase):
    def test_strip_and_split(self):
        t = fr.strip_noise('a<ref name="x/y" />b<ref>{{cite web|url=http://x|t=1}}</ref>c<!-- | -->d<REF name=z>q</REF>e')
        self.assertEqual(t, "abcde")
        self.assertEqual(fr.split_cells("\n| [[A|a]] | [[B|b]], {{nowrap|c}} | x = 1"), [" [[A|a]] ", " [[B|b]], {{nowrap|c}} ", " x = 1"])

    def test_szx_section(self):
        rows = fr.parse_section(SZX_WIKITEXT)
        names = [r["airline"] for r in rows]
        self.assertEqual(names, ["Air China", "China Southern Airlines", "Hainan Airlines", "Spring Airlines", "Tibet Airlines", "XiamenAir", "Thai AirAsia"])
        self.assertNotIn("SF Airlines", names)  # the cargo table is skipped
        cz = rows[1]
        self.assertEqual([d["label"] for d in cz["destinations"]], ["Guangzhou", "Harbin", "Shenyang", "Sanya"])
        self.assertEqual([d["seasonal"] for d in cz["destinations"]], [False, False, False, True])
        self.assertEqual(cz["destinations"][1]["target"], HRB_TITLE)
        found = fr.find_route(rows, [HRB_TITLE, "Harbin Airport"], ["Harbin"])
        self.assertEqual([(r["airline"], r["seasonal"], r["charter"]) for r in found],
                         [("China Southern Airlines", False, False), ("Hainan Airlines", True, False), ("Spring Airlines", False, False),
                          ("Tibet Airlines", False, True), ("XiamenAir", False, False)])
        # without the redirect, XiamenAir's [[Harbin Airport|Harbin]] link is another airport: not matched by its label
        self.assertNotIn("XiamenAir", [r["airline"] for r in fr.find_route(rows, [HRB_TITLE], ["Harbin"])])

    def test_hrb_section_without_headings(self):
        rows = fr.parse_section(HRB_WIKITEXT)
        self.assertEqual([r["airline"] for r in rows], ["China Southern Airlines", "Loong Air", "Shandong Airlines", "Okay Airways"])
        found = fr.find_route(rows, [SZX_TITLE, "Shenzhen Airport"], ["Shenzhen"])
        self.assertEqual([(r["airline"], r["seasonal"], r["charter"]) for r in found],
                         [("China Southern Airlines", False, False), ("Loong Air", False, False), ("Okay Airways", True, True)])

    def test_city_label_match(self):
        rows = fr.parse_section("{{Airport destination list\n| [[Foo Air]] | [[Harbin (city)|Harbin]]\n| [[Bar Air]] | [[Harbin East Airport|Harbin]]\n}}")
        self.assertEqual([r["airline"] for r in fr.find_route(rows, [HRB_TITLE], ["Harbin"])], ["Foo Air"])

    def test_airline_codes_and_links(self):
        self.assertEqual([fp.airline_code(n) for n in ("China Southern Airlines", "XiamenAir", "Spring Airlines", "Nowhere Air")], ["CZ", "MF", "9C", None])
        self.assertEqual(fp.google_flights_url("SZX", "HRB", "2027-01-07", "China Southern Airlines"),
                         "https://www.google.com/travel/flights?q=Flights%20from%20SZX%20to%20HRB%20on%202027-01-07%20on%20China%20Southern%20Airlines")


class RouteTests(FlightCase):
    def setUp(self):
        super().setUp()
        os.environ["FLIGHT_ROUTES"] = "1"

    def wiki_requests(self):
        return list(self.wiki.state["requests"])

    def test_no_key_lists_airlines_from_both_articles(self):
        j = self.joe.get(self.path()).json
        self.assertTrue(j["needsKey"])
        self.assertEqual(j["flights"], [])
        got = [(r["airline"], r["seasonal"], r["charter"], r["listedAt"]) for r in j["routes"]]
        self.assertEqual(got, [
            ("China Southern Airlines", False, False, ["SZX", "HRB"]),
            ("Loong Air", False, False, ["HRB"]),
            ("Spring Airlines", False, False, ["SZX"]),
            ("XiamenAir", False, False, ["SZX"]),
            ("Hainan Airlines", True, False, ["SZX"]),
            ("Tibet Airlines", False, True, ["SZX"]),
            ("Okay Airways", True, True, ["HRB"]),
        ])
        cz = j["routes"][0]
        self.assertEqual(cz["iata"], "CZ")
        self.assertEqual(cz["links"]["googleFlights"], fp.google_flights_url("SZX", "HRB", j["date"], "China Southern Airlines"))
        self.assertEqual(cz["links"]["airline"], "https://www.csair.com/")
        self.assertNotIn("airline", j["routes"][1]["links"])  # no website known for Loong Air
        self.assertEqual(j["routesSource"], {"name": "Wikipedia", "url": "https://en.wikipedia.org/wiki/Shenzhen_Bao%27an_International_Airport",
                                             "license": "CC BY-SA 4.0", "licenseUrl": "https://creativecommons.org/licenses/by-sa/4.0/"})
        self.assertEqual([s["airport"] for s in j["routesSources"]], ["SZX", "HRB"])
        self.assertEqual(self.st["serp"], [])
        # polite User-Agent with a contact
        self.assertTrue(all(a.startswith("Tripboard/") for a in self.wiki.state["agents"]), self.wiki.state["agents"])
        self.assertNotIn("/sparql", [p for p, _ in self.wiki_requests()])  # the API answered; no SPARQL needed

    def test_cached_per_airport(self):
        self.joe.get(self.path())
        n = len(self.wiki_requests())
        self.assertGreaterEqual(n, 8)
        j = self.kim.get(self.path(date=(date.today() + timedelta(days=50)).isoformat())).json
        self.assertEqual(len(j["routes"]), 7)
        self.assertEqual(len(self.wiki_requests()), n)  # both airports (and the airline websites) came from the cache
        # the other direction uses the same two airports
        j = self.joe.get(self.path(**{"from": "HRB", "to": "SZX"})).json
        self.assertEqual(len(self.wiki_requests()), n)
        self.assertEqual(j["routes"][0]["listedAt"], ["HRB", "SZX"])  # the origin's article first
        self.assertEqual(j["routesSource"]["url"], "https://en.wikipedia.org/wiki/Harbin_Taiping_International_Airport")
        st = self.admin.get("/api/flights/status").json
        self.assertEqual(st["routes"], {"enabled": True, "source": "Wikipedia", "airportsCached": 2})

    def test_with_a_key_flights_and_routes(self):
        self.keys(tp=False)
        j = self.joe.get(self.path()).json
        self.assertEqual(j["provider"], "serpapi")
        self.assertEqual(len(j["flights"]), 2)
        self.assertEqual(len(j["routes"]), 7)
        j = self.joe.get(self.path()).json  # cached flights still carry the routes
        self.assertTrue(j["cached"])
        self.assertEqual(len(j["routes"]), 7)

    def test_sparql_fallback(self):
        self.wiki.state["fail"].add("wd")
        j = self.joe.get(self.path()).json
        self.assertEqual([r["airline"] for r in j["routes"]][:2], ["China Southern Airlines", "Loong Air"])
        self.assertIn("/sparql", [p for p, _ in self.wiki_requests()])
        self.assertNotIn("airline", j["routes"][0]["links"])  # websites come from the (failing) API: skipped

    def test_one_airport_without_article(self):
        j = self.joe.get(self.path(to="XYZ")).json
        self.assertEqual(j["routes"], [])
        self.assertEqual(j["routesSources"][0]["airport"], "SZX")

    def test_route_not_listed(self):
        j = self.joe.get(self.path(to="PVG")).json  # PVG: article without a destinations table; SZX lists Air China + Spring
        self.assertEqual([r["airline"] for r in j["routes"]], ["Air China", "Spring Airlines"])
        self.assertEqual([s["airport"] for s in j["routesSources"]], ["SZX"])

    def test_upstream_down_is_not_fatal_and_not_cached(self):
        self.wiki.state["fail"].update({"wd", "sparql", "wp"})
        r = self.joe.get(self.path())
        self.assertEqual(r.status, 200)
        self.assertTrue(r.json["needsKey"])
        self.assertIsNone(r.json["routes"])
        self.assertTrue(r.json["routesNote"])
        self.wiki.state["fail"].clear()
        self.assertEqual(len(self.joe.get(self.path()).json["routes"]), 7)

    def test_off_switch(self):
        os.environ["FLIGHT_ROUTES"] = "0"
        j = self.joe.get(self.path()).json
        self.assertNotIn("routes", j)
        self.assertEqual(self.wiki_requests(), [])
        self.assertFalse(self.admin.get("/api/flights/status").json["routes"]["enabled"])

    def test_user_limit(self):
        os.environ["FLIGHT_ROUTES_USER_LIMIT"] = "1"
        self.assertEqual(len(self.joe.get(self.path()).json["routes"]), 7)
        j = self.joe.get(self.path(to="PVG")).json  # PVG not cached yet: over the limit
        self.assertIsNone(j["routes"])
        self.assertEqual(len(self.joe.get(self.path(date=(date.today() + timedelta(days=45)).isoformat())).json["routes"]), 7)  # cached: fine


if __name__ == "__main__":
    unittest.main()
