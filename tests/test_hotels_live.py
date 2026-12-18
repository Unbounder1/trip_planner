"""Live hotel prices in the trip app: the hotel sheet asks the server for prices for the stop's dates
(/api/hotels/live), shows them with a "Live prices · <provider> · updated …" note and as price pins on the map, and
falls back silently when the provider fails.

Runs its own Tripboard server whose LiteAPI base URL (LITEAPI_URL) points at a fake LiteAPI in this process (no real
network; Overpass is pointed at the fake too and the on-demand OSM fallback is off).
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import ROOT, SERVER_SCRIPT, User, _free_port, create_trip, sheet, tid
from test_server import signup

pytestmark = pytest.mark.server
STATE = {"requests": [], "fail": False}
ADMIN_EMAIL = "live-admin@example.test"


class FakeLite(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        STATE["requests"].append({"path": self.path, "body": body, "key": self.headers.get("X-API-Key")})
        if self.path != "/lite/hotels/rates" or STATE["fail"]:
            return self._send(500, {"error": {"code": 5000, "message": "upstream down"}})
        lat, lng, cur = body["latitude"], body["longitude"], body["currency"]
        self._send(200, {
            "data": [{"hotelId": "t1", "roomTypes": [{"offerRetailRate": {"amount": 390, "currency": cur}}]},
                     {"hotelId": "t2", "roomTypes": [{"offerRetailRate": {"amount": 750, "currency": cur}}]}],
            "hotels": [{"id": "t1", "name": "Live Test Grand", "latitude": lat + 0.004, "longitude": lng + 0.004, "stars": 4, "rating": 8.8},
                       {"id": "t2", "name": "Live Test Palace", "latitude": lat - 0.004, "longitude": lng - 0.002, "stars": 5, "rating": 9.1}]})

    def _send(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@pytest.fixture(scope="module")
def live_server():
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeLite)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    fake_url = "http://127.0.0.1:%d" % fake.server_address[1]
    port = _free_port()
    data = tempfile.mkdtemp(prefix="tb-live-")
    env = {**os.environ, "PORT": str(port), "HOST": "127.0.0.1", "DATA_DIR": data, "ALLOW_SIGNUP": "1", "PUBLIC_URL": f"http://127.0.0.1:{port}",
           "ADMIN_EMAILS": ADMIN_EMAIL, "LITEAPI_KEY": "fake-key", "LITEAPI_URL": fake_url + "/lite", "OVERPASS_URL": fake_url + "/interpreter", "HOTEL_LIVE_OSM": "0",
           "XOTELO": "0"}  # Xotelo (no key) would otherwise be the next provider: real network
    for k in ("SERPAPI_KEY", "HOTEL_LIVE_PROVIDERS"):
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
    yield base
    proc.terminate()
    try:
        proc.wait(5)
    except Exception:
        proc.kill()
    log.close()
    fake.shutdown()
    shutil.rmtree(data, ignore_errors=True)


def open_hotel_sheet(page, stop):
    row = tid(page, "stop").filter(has_text=stop).first.get_by_test_id("hotel-row")
    row.scroll_into_view_if_needed()
    row.click()
    expect(sheet(page)).to_be_visible()


def test_hotel_sheet_shows_live_prices(live_server, new_page):
    STATE.update(requests=[], fail=False)
    page = new_page("live")
    signup(page, live_server, "Lena")
    page.keyboard.press("Escape")
    create_trip(User(page), stops=[("Tokyo", 3)], start="2027-04-01")
    u = User(page)
    with u.budget("see live hotel prices for a stop", 1):
        row = tid(page, "stop").filter(has_text="Tokyo").first.get_by_test_id("hotel-row")
        row.scroll_into_view_if_needed()
        u.click(row)
        s = sheet(page)
        note = tid(page, "hotel-live-note")
        expect(note).to_contain_text(re.compile(r"Live prices for your dates · updated (just now|\d+ min ago)"), timeout=10000)
        expect(note).to_have_attribute("title", re.compile(r"LiteAPI"))
    cards = tid(page, "hotel-option")
    expect(cards).to_have_count(2)
    grand = cards.filter(has_text="Live Test Grand")
    # 390 for 3 nights in one room -> 130 per night; the total uses the trip's room count (2 travelers share 1 room)
    expect(grand).to_contain_text(re.compile(r"130\b"))
    expect(grand.get_by_test_id("hotel-total")).to_contain_text(re.compile(r"1 room · 3 nights: \D*390"))
    # Sort by price (default): the cheaper hotel first
    expect(cards.first).to_contain_text("Live Test Grand")
    # What the app asked for: the stop's dates, the guests in ONE room, the trip currency
    req = STATE["requests"][-1]["body"]
    assert (req["checkin"], req["checkout"], req["occupancies"]) == ("2027-04-01", "2027-04-04", [{"adults": 2}]), req
    plan_cur = page.evaluate("() => (App.store.active().currency || 'USD').toUpperCase()")
    assert req["currency"] == plan_cur
    assert STATE["requests"][-1]["key"] == "fake-key"
    # Price pins on the map
    page.wait_for_function("() => App.tripmap.debug().hotelMode && App.tripmap.debug().hotelPins >= 2", timeout=15000)
    # Choosing keeps the live price
    grand.get_by_test_id("hotel-choose").click()
    expect(page.get_by_test_id("sheet")).to_have_count(0)
    hotel = page.evaluate("() => App.store.active().stays[0].hotel")
    assert hotel["name"] == "Live Test Grand" and hotel["pn"] == 130, hotel
    # Reopening the sheet: one more lookup at most, served from the server's cache (no new upstream call)
    n = len(STATE["requests"])
    page.reload()
    expect(tid(page, "trip")).to_be_visible(timeout=10000)
    open_hotel_sheet(page, "Tokyo")
    s = sheet(page)
    expect(s.get_by_test_id("hotel-chosen")).to_contain_text("Live Test Grand")
    s.get_by_role("button", name="Change").click()
    expect(tid(page, "hotel-live-note")).to_be_visible(timeout=10000)
    assert len(STATE["requests"]) == n


def test_provider_failure_falls_back_silently(live_server, new_page):
    STATE.update(requests=[], fail=True)
    page = new_page("live-fail")
    signup(page, live_server, "Omar")
    page.keyboard.press("Escape")
    create_trip(User(page), stops=[("Lisbon", 2)], start="2027-05-10")
    open_hotel_sheet(page, "Lisbon")
    # Online, nothing near the pin: says so, with a way to fix the stop's location
    expect(tid(page, "hotel-none-here")).to_contain_text(re.compile(r"No hotels in this map area.*Fix location if “Lisbon”", re.S), timeout=12000)
    expect(tid(page, "hotel-empty")).not_to_contain_text("Looking for hotels")
    expect(tid(page, "hotel-live-note")).to_have_count(0)
    expect(tid(page, "hotel-add-form")).to_be_visible()
    assert STATE["requests"], "the server did try the provider"


def test_admin_live_prices_card(live_server, new_page):
    STATE.update(requests=[], fail=False)
    page = new_page("live-admin")
    r = page.request.post(live_server + "/api/auth/signup", data={"name": "Ada", "email": ADMIN_EMAIL, "password": "correct horse battery"},
                          headers={"X-Tripboard": "1"})
    assert r.status == 201, r.text()
    page.goto(live_server + "/admin/#server")
    card = page.locator("#live-panel")
    expect(card).to_be_visible(timeout=10000)
    lite = card.locator("[data-testid=live-provider][data-id=liteapi]")
    expect(lite).to_contain_text("configured")
    expect(card.locator("[data-testid=live-provider][data-id=serpapi]")).to_contain_text("not configured")
    expect(page.locator("#live-active")).to_contain_text("LiteAPI")
    assert "fake-key" not in card.inner_text()
    page.locator("#live-city").fill("Tokyo")
    page.locator("#live-city-results li[data-i]").first.click()
    page.locator("#live-go").click()
    expect(page.get_by_test_id("live-summary")).to_contain_text(re.compile(r"2 hotels from LiteAPI · fresh"), timeout=10000)
    expect(page.locator("#live-result")).to_contain_text("Live Test Grand")
    page.locator("#live-go").click()
    expect(page.get_by_test_id("live-summary")).to_contain_text("cached")
    page.locator("#live-clear").click()
    page.locator("#dialog-ok").click()
    expect(page.locator("#live-stats")).to_contain_text(re.compile(r"0 fresh of 0 areas"))


def test_admin_shows_recommendations_and_photos_sources(live_server, new_page):
    """The Server view also shows the live guide sources (no-key ones always on) and can clear the guide cache."""
    page = new_page("guide-admin")
    r = page.request.post(live_server + "/api/auth/login", data={"email": ADMIN_EMAIL, "password": "correct horse battery"},
                          headers={"X-Tripboard": "1"})
    if r.status != 200:
        r = page.request.post(live_server + "/api/auth/signup", data={"name": "Ada", "email": ADMIN_EMAIL, "password": "correct horse battery"},
                              headers={"X-Tripboard": "1"})
    page.goto(live_server + "/admin/#server")
    card = page.locator("#guide-panel")
    expect(card).to_be_visible(timeout=10000)
    expect(card.locator("[data-testid=guide-provider][data-id=wikivoyage]")).to_contain_text("always on")
    expect(card.locator("[data-testid=guide-provider][data-id=google]")).to_contain_text("not configured")
    page.locator("#guide-clear").click()
    expect(page.get_by_text("Guide cache cleared")).to_be_visible()
