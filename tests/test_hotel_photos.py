"""Hotel photos for OpenStreetMap hotels: the server's hotels near a stop come from OpenStreetMap (no photos); when the
trip app asks for them, the server adds LiteAPI's photos & details (a sandbox key is enough) by matching names, so the
stop's hotel list shows pictures without duplicates.

Runs its own Tripboard server whose LiteAPI base URL points at a fake LiteAPI in this process (no real network; Xotelo
and the on-demand Overpass fallback are off). Photo URLs are answered by a Playwright route with a small PNG.
"""
from __future__ import annotations

import base64
import json
import math
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import ROOT, SERVER_SCRIPT, User, _free_port, create_trip, sheet, tid
from test_server import signup

pytestmark = pytest.mark.server
STATE = {"requests": [], "hotels": []}
KEY = "sand_photo-test-key"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")


def off(lat, lng, north_m=0, east_m=0):
    return lat + north_m / 111195.0, lng + east_m / (111195.0 * math.cos(math.radians(lat)))


def dist_m(a, b):
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b[1] - a[1]) / 2) ** 2
    return 2 * 6371008.8 * math.asin(min(1.0, math.sqrt(h)))


class FakeLite(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        STATE["requests"].append({"path": u.path, "q": q, "key": self.headers.get("X-API-Key")})
        if u.path != "/lite/data/hotels" or self.headers.get("X-API-Key") != KEY:
            return self._send(404, {"error": {"code": 404, "message": "not found"}})
        c, r = (float(q["latitude"]), float(q["longitude"])), float(q["radius"])
        hs = [h for h in STATE["hotels"] if dist_m(c, (h["latitude"], h["longitude"])) <= r]
        self._send(200, {"data": hs, "hotelIds": [h["id"] for h in hs], "total": len(hs)})

    def _send(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@pytest.fixture(scope="module")
def photo_server():
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeLite)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    fake_url = "http://127.0.0.1:%d" % fake.server_address[1]
    port = _free_port()
    data = tempfile.mkdtemp(prefix="tb-photos-")
    env = {**os.environ, "PORT": str(port), "HOST": "127.0.0.1", "DATA_DIR": data, "ALLOW_SIGNUP": "1", "PUBLIC_URL": f"http://127.0.0.1:{port}",
           "LITEAPI_KEY": KEY, "LITEAPI_URL": fake_url + "/lite", "OVERPASS_URL": fake_url + "/interpreter", "HOTEL_LIVE_OSM": "0", "XOTELO": "0"}
    for k in ("SERPAPI_KEY", "HOTEL_LIVE_PROVIDERS", "HOTEL_CONTENT"):
        env.pop(k, None)
    log = open(os.path.join(data, "server.log"), "wb")
    proc = subprocess.Popen([sys.executable if Path(sys.executable).exists() else "python3", str(SERVER_SCRIPT)], cwd=str(ROOT), env=env,
                            stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    for _ in range(300):
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)
    else:
        proc.kill()
        pytest.fail("server didn't start: " + open(os.path.join(data, "server.log"), "rb").read().decode(errors="replace")[-2000:])
    yield base, os.path.join(data, "tripboard.sqlite3"), os.path.join(data, "server.log")
    proc.terminate()
    try:
        proc.wait(5)
    except Exception:
        proc.kill()
    log.close()
    fake.shutdown()
    shutil.rmtree(data, ignore_errors=True)


def seed_osm(db, rows):
    c = sqlite3.connect(db, timeout=10)
    with c:
        for i, (name, lat, lng) in enumerate(rows):
            hid, ext = "h_osm_photo_%d" % i, "node/%d" % (900 + i)
            c.execute("INSERT INTO hotels(id, provider, ext_id, name, kind, lat, lng, images, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                      (hid, "osm", ext, name, "hotel", lat, lng, "[]", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"))
            c.execute("INSERT INTO hotel_refs(provider, ext_id, hotel_id) VALUES ('osm', ?, ?)", (ext, hid))
        c.execute("DELETE FROM hotel_content_cells")  # in case the map already asked about this area before the seed
    c.close()


def test_osm_hotels_get_photos_in_the_stop_list(photo_server, new_page):
    base, db, server_log = photo_server
    page = new_page("photos")
    page.route("https://img.example/**", lambda route: route.fulfill(status=200, content_type="image/png", body=PNG))
    signup(page, base, "Pia")
    page.keyboard.press("Escape")
    create_trip(User(page), stops=[("Tokyo", 2)], start="2027-04-01")
    stay = page.evaluate("() => { const s = App.store.active().stays[0]; return [s.lat, s.lng]; }")
    assert stay[0] is not None and stay[1] is not None, stay
    grand, inn, extra = off(*stay, north_m=300), off(*stay, east_m=200), off(*stay, north_m=-700)
    # What the server has from OpenStreetMap: names and coordinates, no photos
    seed_osm(db, [("Photo Test Grand", *grand), ("Photo Test Inn Shinjuku", *inn)])
    # What LiteAPI's content endpoint knows (slightly different names and positions)
    lg = off(*grand, north_m=40)
    STATE["hotels"] = [
        {"id": "lpA", "name": "Photo Test Grand Tokyo", "latitude": lg[0], "longitude": lg[1], "main_photo": "https://img.example/grand.jpg",
         "stars": 4, "rating": 8.7},
        {"id": "lpB", "name": "PHOTO TEST INN SHINJUKU", "latitude": inn[0], "longitude": inn[1], "thumbnail": "https://img.example/inn.jpg"},
        {"id": "lpC", "name": "Lite Only Hotel", "latitude": extra[0], "longitude": extra[1], "main_photo": "https://img.example/lite.jpg", "stars": 3},
    ]
    STATE["requests"].clear()

    row = tid(page, "stop").filter(has_text="Tokyo").first.get_by_test_id("hotel-row")
    row.scroll_into_view_if_needed()
    row.click()
    expect(sheet(page)).to_be_visible()
    cards = tid(page, "hotel-option")
    expect(cards).to_have_count(3, timeout=15000)
    for name, src in (("Photo Test Grand", "https://img.example/grand.jpg"), ("Photo Test Inn Shinjuku", "https://img.example/inn.jpg"),
                      ("Lite Only Hotel", "https://img.example/lite.jpg")):
        card = cards.filter(has_text=name)
        expect(card).to_have_count(1)
        img = card.locator("img").first
        expect(img).to_have_attribute("src", src)
    # The photos really load (CSP allows https images)
    page.wait_for_function("() => [...document.querySelectorAll('[data-testid=hotel-option] img')].every((i) => i.complete && i.naturalWidth > 0)",
                           timeout=10000)
    # Stars from LiteAPI on the OSM row; the OSM rows are kept (enriched, not duplicated)
    expect(cards.filter(has_text="Photo Test Grand")).to_contain_text("★★★★")
    c = sqlite3.connect(db, timeout=10)
    rows = c.execute("SELECT provider, COUNT(*) FROM hotels GROUP BY provider ORDER BY provider").fetchall()
    c.close()
    assert rows == [("liteapi", 1), ("osm", 2)], rows
    reqs = [r for r in STATE["requests"] if r["path"] == "/lite/data/hotels"]
    assert reqs and all(r["key"] == KEY for r in reqs)
    assert KEY not in open(server_log, "rb").read().decode(errors="replace")
