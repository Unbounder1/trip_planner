"""Live flight options in a flight leg's sheet (js/s/flights.js, server/flight_providers.py).

Runs its own Tripboard servers whose SerpApi base URL (SERPAPI_URL) points at a fake Google Flights engine in this
process (no real network): one with a key, one without. The example trip's SZX → HRB flight on Jan 7 is the leg.
The airlines-on-the-route list (Wikipedia) is off (FLIGHT_ROUTES=0) except on the servers that point it at the fake
Wikidata / Wikipedia in server/fake_wiki.py.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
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

from conftest import ROOT, SERVER_SCRIPT, User, _free_port, open_example, plan_json, sheet, tid
from test_server import signup

_spec = importlib.util.spec_from_file_location("fake_wiki", ROOT / "server" / "fake_wiki.py")
fake_wiki = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fake_wiki)

pytestmark = pytest.mark.server
STATE = {"requests": []}
ADMIN_EMAIL = "flights-admin@example.test"


class FakeSerp(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
        STATE["requests"].append(q)
        d = q.get("outbound_date", "")
        seg = lambda a, b, t1, t2, fn, air="China Southern": {  # noqa: E731
            "departure_airport": {"id": a, "time": f"{d} {t1}"}, "arrival_airport": {"id": b, "time": f"{d} {t2}"}, "airline": air, "flight_number": fn}
        body = {"search_metadata": {"google_flights_url": "https://www.google.com/travel/flights?tfs=fake"},
                "best_flights": [{"flights": [seg(q["departure_id"], q["arrival_id"], "08:30", "13:00", "CZ 6481")], "total_duration": 270, "price": 286}],
                "other_flights": [{"flights": [seg(q["departure_id"], "SHE", "06:55", "10:30", "9C 8601", "Spring Airlines"),
                                               seg("SHE", q["arrival_id"], "12:00", "13:20", "9C 8602", "Spring Airlines")],
                                   "layovers": [{"id": "SHE", "duration": 90}], "total_duration": 385, "price": 178}]}
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _start(extra):
    port = _free_port()
    data = tempfile.mkdtemp(prefix="tb-flights-")
    env = {**os.environ, "PORT": str(port), "HOST": "127.0.0.1", "DATA_DIR": data, "ALLOW_SIGNUP": "1", "PUBLIC_URL": f"http://127.0.0.1:{port}",
           "ADMIN_EMAILS": ADMIN_EMAIL, "XOTELO": "0", "HOTEL_LIVE_OSM": "0", "HOTEL_CONTENT": "0", "GUIDES": "0", "FLIGHT_ROUTES": "0", **extra}
    for k in ("TRAVELPAYOUTS_TOKEN", "LITEAPI_KEY", "FLIGHT_PROVIDERS", "HOTEL_LIVE_PROVIDERS") + (() if "SERPAPI_KEY" in extra else ("SERPAPI_KEY",)):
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
    return base, proc, log, data


def _stop(proc, log, data):
    proc.terminate()
    try:
        proc.wait(5)
    except Exception:
        proc.kill()
    log.close()
    shutil.rmtree(data, ignore_errors=True)


@pytest.fixture(scope="module")
def fake_serp():
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeSerp)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    yield "http://127.0.0.1:%d/search.json" % fake.server_address[1]
    fake.shutdown()


@pytest.fixture(scope="module")
def flights_server(fake_serp):
    base, *rest = _start({"SERPAPI_KEY": "fake-serp-key", "SERPAPI_URL": fake_serp, "OVERPASS_URL": fake_serp})
    yield base
    _stop(*rest)


@pytest.fixture(scope="module")
def keyless_server(fake_serp):
    base, *rest = _start({"OVERPASS_URL": fake_serp})
    yield base
    _stop(*rest)


@pytest.fixture(scope="module")
def fake_wiki_url():
    fake = fake_wiki.FakeWiki.start()
    yield fake
    fake.stop()


@pytest.fixture(scope="module")
def routes_server(fake_serp, fake_wiki_url):
    """No flight key; airline lists from the fake Wikipedia."""
    base, *rest = _start({"OVERPASS_URL": fake_serp, "FLIGHT_ROUTES": "1", **fake_wiki_url.env()})
    yield base
    _stop(*rest)


@pytest.fixture(scope="module")
def routes_key_server(fake_serp, fake_wiki_url):
    """A SerpApi key and the airline lists."""
    base, *rest = _start({"SERPAPI_KEY": "fake-serp-key", "SERPAPI_URL": fake_serp, "OVERPASS_URL": fake_serp, "FLIGHT_ROUTES": "1", **fake_wiki_url.env()})
    yield base
    _stop(*rest)


def example_online(page, base, name):
    """SETUP: a signed-in account with its own copy of the example trip, open on the Trip screen."""
    signup(page, base, name)
    page.keyboard.press("Escape")
    page.evaluate("() => App.sync.exploreExample()")
    expect(tid(page, "trip")).to_be_visible(timeout=15000)
    page.wait_for_function("() => (App.store.active()?.events || []).some((e) => e.from?.code === 'SZX' && e.to?.code === 'HRB')", timeout=15000)


def leg_id(page, pattern):
    return next(e["id"] for e in plan_json(page)["events"] if e.get("intercity") and re.search(pattern, e["title"]))


def leg_card(page, ev_id):
    card = page.locator(f"[data-testid=travel-card][data-id='{ev_id}'] [data-testid=item]").first
    card.scroll_into_view_if_needed()
    return card


def test_pick_a_live_flight_for_a_leg(flights_server, new_page):
    STATE["requests"].clear()
    page = new_page("flights")
    example_online(page, flights_server, "Fay")
    fid = leg_id(page, r"SZX.*HRB")
    u = User(page)
    with u.budget("pick a flight for a leg", 2):
        u.click(leg_card(page, fid))
        s = sheet(page)
        sec = tid(s, "leg-flights")
        expect(sec).to_contain_text(re.compile(r"Flights on .*Jan 7"))
        opts = tid(sec, "flight-option")
        expect(opts).to_have_count(2, timeout=15000)
        # cheapest first, with times, stops, duration and price per person × travelers
        first = opts.first
        expect(first).to_contain_text("06:55 → 13:20")
        expect(first).to_contain_text("Spring Airlines · 9C8601 / 9C8602")
        expect(first).to_contain_text("6h 25m · 1 stop (SHE)")
        expect(first).to_contain_text("Cheapest")
        expect(tid(first, "flight-price")).to_contain_text("178")
        n = page.evaluate("() => { const p = App.store.active(), e = p.events.find((x) => x.id === %s); return Math.max(1, App.group.attendees(p, e).length || p.people || 1); }" % json.dumps(fid))
        if n > 1:
            expect(tid(first, "flight-total")).to_contain_text(re.compile(r"%s for %d" % (re.escape(f"{178 * n:,}"), n)))
        expect(opts.nth(1)).to_contain_text("Fastest")
        expect(tid(opts.nth(1), "flight-book")).to_have_attribute("href", "https://www.google.com/travel/flights?tfs=fake")
        expect(tid(sec, "flights-source")).to_contain_text("Google Flights")
        u.click(tid(opts.nth(1), "flight-use"))  # the nonstop CZ 6481
    page.wait_for_function("(id) => App.store.active().events.find((x) => x.id === id).start === '08:30'", arg=fid, timeout=6000)
    e = next(x for x in plan_json(page)["events"] if x["id"] == fid)
    assert (e["start"], e["end"]) == ("08:30", "13:00"), e
    assert e["cost"]["usd"] == 286 and e["cost"]["perPerson"] is True, e["cost"]
    assert "CZ6481" in e["title"], e["title"]
    assert e["links"][0]["url"] == "https://www.google.com/travel/flights?tfs=fake" and e["links"][0]["label"] == "Book CZ6481", e["links"]
    # what the server asked: the leg's airports and date, one adult (per-person fares), the trip currency
    q = STATE["requests"][-1]
    assert (q["departure_id"], q["arrival_id"], q["outbound_date"], q["type"], q["adults"]) == ("SZX", "HRB", "2027-01-07", "2", "1"), q
    assert q["api_key"] == "fake-serp-key"
    # the sheet shows the pick; reopening doesn't search again (browser memo + server cache)
    s = sheet(page)
    expect(tid(s, "item-title")).to_have_value(re.compile("CZ6481"))
    expect(tid(tid(s, "flight-option").nth(1), "flight-use")).to_have_text("Chosen")
    # one undoable change
    toast = page.get_by_test_id("toast").or_(page.locator(".tb-toast, .s-toast, [role=status]")).filter(has_text="Using CZ6481").first
    expect(toast).to_be_visible()
    toast.get_by_role("button", name="Undo").click()
    page.wait_for_function("(id) => App.store.active().events.find((x) => x.id === id).start !== '08:30'", arg=fid, timeout=6000)
    back = next(x for x in plan_json(page)["events"] if x["id"] == fid)
    assert "CZ6481" not in back["title"] and (back.get("cost") or {}).get("usd") != 286 and not any(l.get("flight") for l in back.get("links") or []), back
    assert len(STATE["requests"]) == 1, STATE["requests"]


def test_train_legs_have_no_flight_list(flights_server, new_page):
    page = new_page("flights-train")
    example_online(page, flights_server, "Tom")
    tid_ = leg_id(page, r"Guangzhou South → West Kowloon")
    leg_card(page, tid_).click()
    s = sheet(page)
    expect(tid(s, "item-title")).to_be_visible()
    expect(tid(s, "leg-flights")).to_have_count(0)


def test_no_key_says_so_once(keyless_server, new_page):
    page = new_page("flights-nokey")
    example_online(page, keyless_server, "Nia")
    page.evaluate("() => { window.FLIGHTS = null; }")  # this leg also has researched fares; test the no-research case
    leg_card(page, leg_id(page, r"SZX.*HRB")).click()
    s = sheet(page)
    expect(tid(s, "flights-needs-key")).to_have_text("Live flight prices need a free SerpApi or Travelpayouts key (Admin → Server)", timeout=10000)
    expect(tid(s, "flight-option")).to_have_count(0)
    expect(s.locator(".si-links a").first).to_be_visible()  # the existing search links stay


def test_no_key_lists_the_airlines_on_the_route(routes_server, new_page):
    page = new_page("flights-routes")
    example_online(page, routes_server, "Rae")
    fid = leg_id(page, r"SZX.*HRB")
    u = User(page)
    with u.budget("see which airlines fly a leg (no key)", 1):
        page.evaluate("() => { window.FLIGHTS = null; }")  # this leg also has researched fares; test the no-research case
        u.click(leg_card(page, fid))
        s = sheet(page)
        sec = tid(s, "leg-flights")
        expect(tid(sec, "flights-routes-title")).to_have_text("Airlines flying SZX → HRB", timeout=15000)
    rows = tid(sec, "flight-route")
    expect(rows).to_have_count(7)
    expect(rows.first).to_contain_text("China Southern Airlines")
    expect(rows.first).to_contain_text("CZ")
    check = tid(rows.first, "flight-route-check")
    expect(check).to_have_text("Check prices ↗")
    expect(check).to_have_attribute("href", "https://www.google.com/travel/flights?q=Flights%20from%20SZX%20to%20HRB%20on%202027-01-07%20on%20China%20Southern%20Airlines")
    expect(check).to_have_attribute("target", "_blank")
    expect(tid(rows.first, "flight-route-airline")).to_have_attribute("href", "https://www.csair.com/")
    hainan = rows.filter(has_text="Hainan Airlines")
    expect(hainan).to_contain_text("Seasonal")
    expect(rows.filter(has_text="Tibet Airlines")).to_contain_text("Charter")
    expect(rows.filter(has_text="Spring Airlines").locator(".fl-tag")).to_have_count(0)
    links = tid(sec, "flights-search-links")
    expect(links.locator("a")).to_have_text(["Trip.com ↗", "Kiwi.com ↗"])
    src = tid(sec, "flights-routes-source")
    expect(src).to_have_text("Routes: Wikipedia (CC BY-SA)")
    expect(src.locator("a")).to_have_attribute("href", "https://en.wikipedia.org/wiki/Shenzhen_Bao%27an_International_Airport")
    expect(tid(sec, "flights-key-hint")).to_have_text("A free SerpApi key adds live prices and times (Admin → Server)")
    expect(tid(sec, "flights-needs-key")).to_have_count(0)
    expect(tid(sec, "flight-option")).to_have_count(0)


def test_no_airline_listed_says_so(routes_server, new_page):
    page = new_page("flights-routes-none")
    example_online(page, routes_server, "Ned")
    # SETUP: ask the server about SZX → XYZ (an airport the fake Wikidata doesn't know) instead of HRB
    page.route("**/api/flights?*", lambda route: route.continue_(url=route.request.url.replace("to=HRB", "to=XYZ")))
    fid = leg_id(page, r"SZX.*HRB")
    page.evaluate("() => { window.FLIGHTS = null; }")  # this leg also has researched fares; test the no-research case
    leg_card(page, fid).click()
    sec = tid(sheet(page), "leg-flights")
    expect(tid(sec, "flights-no-routes")).to_have_text("No direct flights listed on Wikipedia; connections may still exist", timeout=15000)
    expect(tid(sec, "flights-search-links").locator("a")).to_have_text(["Google Flights ↗", "Trip.com ↗", "Kiwi.com ↗"])
    expect(tid(sec, "flights-key-hint")).to_be_visible()


def test_priced_flights_keep_airlines_collapsed(routes_key_server, new_page):
    page = new_page("flights-routes-key")
    example_online(page, routes_key_server, "Kai")
    leg_card(page, leg_id(page, r"SZX.*HRB")).click()
    sec = tid(sheet(page), "leg-flights")
    expect(tid(sec, "flight-option")).to_have_count(2, timeout=15000)
    more = tid(sec, "flights-routes-more")
    expect(more.locator("summary")).to_have_text("All airlines on this route (7)")
    expect(tid(more, "flight-route").first).to_be_hidden()
    more.locator("summary").click()
    expect(tid(more, "flight-route")).to_have_count(7)
    expect(tid(more, "flight-route").first).to_be_visible()
    expect(tid(sec, "flights-key-hint")).to_have_count(0)


def test_local_mode_shows_links_only(desktop):
    open_example(desktop)
    fid = leg_id(desktop, r"SZX.*HRB")
    desktop.evaluate("() => { window.FLIGHTS = null; }")  # this leg also has researched fares; test the no-research case
    leg_card(desktop, fid).click()
    s = sheet(desktop)
    expect(tid(s, "item-title")).to_be_visible()
    expect(tid(s, "leg-flights")).to_have_count(0)
    expect(s.locator(".si-links a").first).to_be_visible()


def test_admin_flights_card(flights_server, new_page):
    page = new_page("flights-admin")
    r = page.request.post(flights_server + "/api/auth/signup", data={"name": "Ada", "email": ADMIN_EMAIL, "password": "correct horse battery"},
                          headers={"X-Tripboard": "1"})
    assert r.status == 201, r.text()
    page.goto(flights_server + "/admin/#server")
    card = page.locator("#flight-panel")
    expect(card).to_be_visible(timeout=10000)
    expect(card.locator("[data-testid=flight-provider][data-id=serpapi]")).to_contain_text("configured")
    expect(card.locator("[data-testid=flight-provider][data-id=travelpayouts]")).to_contain_text("not configured")
    expect(page.locator("#flight-summary")).to_contain_text("Google Flights (SerpApi)")
    assert "fake-serp-key" not in card.inner_text()
    page.locator("#flight-from").fill("szx")
    page.locator("#flight-to").fill("HRB")
    page.locator("#flight-go").click()
    expect(page.get_by_test_id("flight-test-summary")).to_contain_text(re.compile(r"2 flights from Google Flights \(SerpApi\) · fresh"), timeout=10000)
    expect(page.locator("#flight-result")).to_contain_text("Spring Airlines")
    page.locator("#flight-go").click()
    expect(page.get_by_test_id("flight-test-summary")).to_contain_text("cached")
    expect(page.locator("#flight-stats")).to_contain_text(re.compile(r"[1-9]\d* fresh of [1-9]\d* searches · [1-9]\d* hits"))
    page.locator("#flight-clear").click()
    expect(page.locator("#flight-stats")).to_contain_text(re.compile(r"0 fresh of 0 searches"))



def test_researched_fares_show_with_times_and_prices_without_a_key(keyless_server, new_page):
    """The trip's real fares researched by hand (data/flights.json: Chase Travel, 5 adults) show for the matching leg,
    with times, price per person / for the group and points, labelled with their source; 'Use this flight' works."""
    page = new_page("research")
    example_online(page, keyless_server, "Rae")
    leg_card(page, leg_id(page, r"SZX.*HRB")).click()
    s = sheet(page)
    opts = tid(s, "flight-option")
    expect(opts.first).to_be_visible(timeout=10000)
    cz = opts.filter(has_text="CZ6481").first      # several nonstops tie at $532; the shortest sorts first
    expect(cz).to_contain_text("08:30 → 13:00")
    expect(cz).to_contain_text("China Southern Airlines · CZ6481")
    expect(cz.get_by_test_id("flight-price")).to_have_text("$532")
    expect(cz.get_by_test_id("flight-total")).to_contain_text("$2,660 for 5")
    expect(cz.get_by_test_id("flight-points")).to_contain_text("53,190 pts")
    expect(opts.first).to_contain_text("Cheapest")
    expect(tid(s, "flights-source")).to_contain_text(re.compile(r"Researched on Chase Travel.*for 5 adults.*prices may have changed"))
    cz.get_by_test_id("flight-use").click()
    page.wait_for_function("() => App.store.active().events.some(e => e.intercity && /CZ6481/.test(e.title) && e.start === '08:30')", timeout=5000)
