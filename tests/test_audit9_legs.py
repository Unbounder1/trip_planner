"""Audit 9 (legs, Today, map): booking links and titles follow the leg's mode and ends, From/To search airports and
stations, a compact second line, an inline mode switch, a one-tap "Booked?" on the hotel row, a readable Tonight row on
the phone, Next = the next thing with a place, the map frames a leg, badges clear the stop pins, square stop pins."""
import json
import math
import re
import urllib.parse

from playwright.sync_api import expect

from conftest import (MOBILE, User, create_trip, goto_home, open_example, plan_json, set_today, sheet, tid, toast_undo,
                      typeahead_option)

SZX = (22.6393, 113.8107)
HRB = (45.6234, 126.2503)
PVG = (31.1434, 121.8052)


def km(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def the_leg(page):
    legs = [e for e in plan_json(page)["events"] if e.get("intercity")]
    assert len(legs) == 1, legs
    return legs[0]


def new_two_city_trip(user, a="Lisbon", b="Porto"):
    """New trip → a⏎ → b⏎ → Create (default nights, default start date): 4 actions."""
    page = user.page
    user.click(page.get_by_test_id("new-trip").first)
    place = page.get_by_test_id("nt-place")
    for name in (a, b):
        user.type_enter(place, name)
        expect(page.get_by_test_id("nt-stop").filter(has_text=name)).to_have_count(1)
    user.click(page.get_by_test_id("nt-create"))
    expect(page.get_by_test_id("trip")).to_be_visible()
    return page


def card(page):
    return tid(page, "travel-card").first


def book_hrefs(page):
    c = card(page)
    return [c.get_by_test_id("travel-book").nth(i).get_attribute("href") for i in range(c.get_by_test_id("travel-book").count())]


# ───────────── Flow: 2-city trip with a flight in 5 actions; links + title follow the mode ─────────────
def test_two_city_trip_with_a_flight_in_five_actions(desktop, user):
    goto_home(desktop)
    with user.budget("create a 2-city trip with a flight", maximum=5):
        new_two_city_trip(user)
        expect(card(desktop)).to_contain_text("Train · Lisbon → Porto")
        user.click(card(desktop).get_by_test_id("leg-mode").filter(has_text="✈"))
        desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).mode === 'flight'")
    e = the_leg(desktop)
    assert e["from"]["code"] == "LIS" and e["to"]["code"] == "OPO", (e["from"], e["to"])
    # (3) the app-written title follows the mode and the airports
    assert e["title"] == "Flight · Lisbon (LIS) → Porto (OPO)", e["title"]
    expect(card(desktop).locator("b").first).to_have_text("Flight · Lisbon (LIS) → Porto (OPO)")
    expect(card(desktop).get_by_test_id("leg-mode").filter(has_text="✈")).to_have_attribute("aria-pressed", "true")
    # (1) the booking links are flight searches with the codes and the date
    urls = [l["url"] for l in e["links"]]
    assert not any("trains" in u for u in urls), urls
    gf = next(u for u in urls if "google.com/travel/flights" in u)
    q = urllib.parse.unquote(gf)
    assert "LIS" in q and "OPO" in q and e["date"] in q, q
    assert any("trip.com/flights" in u and "dcity=lis" in u and "acity=opo" in u for u in urls), urls
    hrefs = book_hrefs(desktop)
    assert hrefs and all("train" not in h for h in hrefs) and any("flights" in h for h in hrefs), hrefs

    # Bus: no flight or train search; back to train: train search again (and the title follows each time)
    user.click(card(desktop).get_by_test_id("leg-mode").filter(has_text="🚌"))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).mode === 'bus'")
    e = the_leg(desktop)
    assert e["title"] == "Bus · Lisbon → Porto", e["title"]
    assert not any(re.search(r"flights|trains", l["url"]) for l in e["links"]), e["links"]
    user.click(card(desktop).get_by_test_id("leg-mode").filter(has_text="🚄"))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).mode === 'train'")
    e = the_leg(desktop)
    assert any("trip.com/trains" in l["url"] for l in e["links"]) and not any("flights" in l["url"] for l in e["links"]), e["links"]
    assert e["title"] == "Train · Lisbon → Porto"


def test_typed_title_is_kept_when_mode_changes(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user)
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    s = sheet(desktop)
    t = tid(s, "item-title")
    t.fill("Early train with Ana")
    t.press("Enter")
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).title === 'Early train with Ana'")
    user.click(tid(s, "item-mode").filter(has_text="Flight"))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).mode === 'flight'")
    e = the_leg(desktop)
    assert e["title"] == "Early train with Ana", e["title"]
    # ...but the links still follow the mode
    assert any("flights" in l["url"] for l in e["links"]) and not any("trains" in l["url"] for l in e["links"]), e["links"]


def test_seeded_leg_links_kept_only_when_they_match_the_mode(desktop, user):
    open_example(desktop)
    c = tid(desktop, "travel-card").filter(has_text="Train G2445").first
    ev_id = c.get_attribute("data-id")
    before = next(e for e in plan_json(desktop)["events"] if e["id"] == ev_id)
    assert any(l["label"].startswith("Trip.com route") for l in before["links"]), before["links"]
    c.get_by_test_id("leg-mode").filter(has_text="✈").click()
    desktop.wait_for_function("(id) => App.store.active().events.find((e) => e.id === id).mode === 'flight'", arg=ev_id)
    e = next(x for x in plan_json(desktop)["events"] if x["id"] == ev_id)
    assert e["title"].startswith("Train G2445"), "a seeded title is the trip's own words"
    assert not any(re.search(r"train|12306", l["url"] + l["label"], re.I) for l in e["links"]), e["links"]
    assert any("flights" in l["url"] for l in e["links"]), e["links"]
    # The flight's own Kiwi link stays on the flight
    f = next(x for x in plan_json(desktop)["events"] if x.get("intercity") and x["mode"] == "flight" and "SZX" in x["title"])
    assert any("kiwi" in l["url"].lower() for l in f["links"]), f["links"]


# ───────────── (4) From/To search airports (flights) and stations (trains) ─────────────
def test_from_to_search_airports_for_flights(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2), ("Rome", 2)], start="2027-04-01")
    e = the_leg(desktop)
    assert e["mode"] == "flight" and e["to"]["code"] == "CIA"
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    s = sheet(desktop)
    to = tid(s, "item-to")
    to.click()
    to.fill("Fiumicino")
    opt = typeahead_option(desktop)
    expect(opt).to_contain_text("(FCO)")
    expect(opt).to_contain_text("✈")
    opt.click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).to.code === 'FCO'")
    e = the_leg(desktop)
    assert e["to"]["kind"] == "airport" and e["title"] == "Flight · Lisbon (LIS) → Rome (FCO)", (e["to"], e["title"])
    # A later save doesn't snap it back to the nearest airport
    desktop.evaluate("() => { const p = App.store.active(); App.store.updateEvent(p.id, p.events.find((e) => e.intercity).id, { notes: 'x' }); }")
    assert the_leg(desktop)["to"]["code"] == "FCO"
    # Code search: "OPO" finds Porto's airport first
    fr = tid(sheet(desktop), "item-from")
    fr.click()
    fr.fill("OPO")
    expect(typeahead_option(desktop)).to_contain_text("(OPO)")
    # The field shows the whole name: one field per line
    box = fr.bounding_box()
    assert box["width"] > 300, box


def test_from_to_search_stations_for_trains(desktop, user):
    def photon(route):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(route.request.url).query).get("q", [""])[0].lower()
        feats = []
        if "oriente" in q:
            feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [-9.0991, 38.7678]},
                          "properties": {"name": "Lisboa Oriente", "osm_key": "railway", "osm_value": "station", "country": "Portugal"}})
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"type": "FeatureCollection", "features": feats}),
                      headers={"Access-Control-Allow-Origin": "*"})
    desktop.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)
    goto_home(desktop)
    new_two_city_trip(user)
    assert the_leg(desktop)["mode"] == "train"
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    fr = tid(sheet(desktop), "item-from")
    fr.click()
    fr.press_sequentially("Lisboa Oriente", delay=10)
    opt = desktop.locator(".tb-typeahead.open .opt").filter(has_text="Lisboa Oriente").first
    expect(opt).to_be_visible()
    opt.click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.kind === 'station'")
    e = the_leg(desktop)
    assert e["from"]["name"] == "Lisboa Oriente" and abs(e["from"]["lat"] - 38.7678) < 0.01, e["from"]
    assert e["title"] == "Train · Lisboa Oriente → Porto", e["title"]
    # 🚉 on the map, and the line starts at the station
    src = desktop.evaluate("() => App.tripmap.sources()")
    assert any(p["properties"]["kind"] == "station" and p["properties"]["name"] == "Lisboa Oriente" for p in src["ports"]["features"]), src["ports"]
    line = src["routes"]["features"][0]["geometry"]["coordinates"]
    assert abs(line[0][1] - 38.7678) < 0.01
    assert abs(e["lat"] - 38.7678) < 0.01, e
    # Directions leave from the station
    expect(tid(sheet(desktop), "item-directions")).to_have_attribute("href", re.compile(r"destination=38\.767"))
    # Flight now: the station end becomes Lisbon's airport, the title follows
    user.click(tid(sheet(desktop), "item-mode").filter(has_text="Flight"))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.code === 'LIS'")
    assert the_leg(desktop)["title"] == "Flight · Lisbon (LIS) → Porto (OPO)"


# ───────────── (5) The second line doesn't repeat the title; compact codes; no wrapping ─────────────
def test_leg_second_line_is_compact(mobile):
    open_example(mobile)
    g = tid(mobile, "travel-card").filter(has_text="Train G2445").first
    expect(g.get_by_test_id("travel-ends")).to_have_count(0)
    f = tid(mobile, "travel-card").filter(has_text="Shenzhen (SZX)").first
    expect(f.get_by_test_id("travel-ends")).to_have_count(0)
    j = tid(mobile, "travel-card").filter(has_text="Juneyao").first
    expect(j.get_by_test_id("travel-ends")).to_have_text("HRB → PVG")
    # Long names never wrap on the phone: the title and the line are one line each
    for c in (g, f, j):
        c.scroll_into_view_if_needed()
        b = c.locator(".sp-travel-b > b").first
        assert b.evaluate("(x) => getComputedStyle(x).whiteSpace") == "nowrap"
        assert b.bounding_box()["height"] < 26
    line = j.get_by_test_id("travel-ends")
    assert line.bounding_box()["height"] < 22


# ───────────── (2) + flow: Tonight's hotel row on the phone; "Booked?" in one tap ─────────────
LONG = "Grand Riverside Hotel Guangzhou Tianhe International Plaza"


def test_tonight_hotel_row_on_phone_and_booked_in_one_tap(mobile):
    set_today(mobile, "2027-01-02")
    goto_home(mobile)
    muser = User(mobile)
    open_example(mobile)
    mobile.evaluate("""(name) => { const p = App.store.active(); const s = p.stays.find((x) => x.name === 'Guangzhou');
        App.store.updateStay(p.id, s.id, { hotel: { id: 'h1', name, lat: s.lat, lng: s.lng, price: 130, booked: false } }); }""", LONG)
    tonight = tid(mobile, "tonight")
    expect(tonight).to_be_visible()
    name = tonight.get_by_test_id("hotel-row-name")
    sub = tonight.get_by_test_id("hotel-row-sub")
    nb, sb = name.bounding_box(), sub.bounding_box()
    assert nb["width"] > 200, f"the hotel name is squeezed to {nb['width']}px"
    assert sb["height"] < 22, f"the price line wraps: {sb['height']}px"
    for t in ("hotel-book", "tonight-directions", "hotel-booked-toggle"):
        el = tonight.get_by_test_id(t)
        expect(el).to_be_visible()
        assert el.bounding_box()["height"] < 48
    # The row and its buttons stay inside the screen
    assert mobile.evaluate("() => document.scrollingElement.scrollWidth") <= MOBILE["width"]
    with muser.budget("mark the hotel booked", maximum=1):
        muser.click(tonight.get_by_test_id("hotel-booked-toggle"))
    mobile.wait_for_function("() => App.store.active().stays.find((x) => x.name === 'Guangzhou').hotel.booked === true")
    expect(tonight.get_by_test_id("hotel-row")).to_contain_text("Booked ✓")
    expect(tonight.get_by_test_id("hotel-booked-toggle")).to_have_count(0)
    expect(tonight.get_by_test_id("hotel-book")).to_have_count(0)
    toast_undo(mobile).click()
    mobile.wait_for_function("() => !App.store.active().stays.find((x) => x.name === 'Guangzhou').hotel.booked")
    expect(tonight.get_by_test_id("hotel-booked-toggle")).to_have_text("Booked?")
    expect(tonight.get_by_test_id("hotel-row")).not_to_contain_text("Booked")


# ───────────── (7) Phone Today: Next is the next thing with a place; ➤ on every place ─────────────
def test_phone_today_next_has_a_place_and_directions_is_one_tap(mobile):
    set_today(mobile, "2027-04-01")
    goto_home(mobile)
    muser = User(mobile)
    create_trip(muser, stops=[("Paris", 2)], start="2027-04-01")
    today = tid(mobile, "today-card")
    muser.type_enter(today.get_by_test_id("day-add-input"), "Fado dinner", wait_suggestions=False)
    expect(tid(mobile, "item").filter(has_text="Fado dinner")).to_be_visible()
    mobile.evaluate("""() => { const p = App.store.active(), d = '2027-04-01', st = p.stays[0].id;
        App.store.addEvent(p.id, { kind: 'activity', title: 'Louvre Museum', location: 'Louvre Museum', lat: 48.8606, lng: 2.3376, date: d, stayId: st });
        App.store.addEvent(p.id, { kind: 'activity', title: 'Eiffel Tower', location: 'Eiffel Tower', lat: 48.8584, lng: 2.2945, date: d, stayId: st }); }""")
    # Audit 12: Next is the next thing in time even without a place ("Add place"); Directions goes on the next one
    # that has a place
    nxt = today.locator(".sp-item.is-next")
    expect(nxt).to_have_count(1)
    expect(nxt).to_contain_text("Fado dinner")
    expect(nxt.get_by_test_id("add-place")).to_be_visible()
    expect(tid(mobile, "item").filter(has_text="Fado dinner")).to_have_count(1)  # listed once
    d = today.get_by_test_id("item").filter(has_text="Louvre Museum").get_by_test_id("today-directions")
    expect(d).to_be_visible()
    assert "48.8606" in d.get_attribute("href")
    # Every other thing with a place: ➤ in one tap
    eiffel = today.get_by_test_id("item").filter(has_text="Eiffel Tower")
    go = eiffel.get_by_test_id("item-go")
    expect(go).to_be_visible()
    assert "48.8584" in go.get_attribute("href")
    expect(today.get_by_test_id("item").filter(has_text="Fado dinner").get_by_test_id("item-go")).to_have_count(0)
    with muser.budget("today's directions on mobile"):
        muser.click(go)
    assert mobile.evaluate("() => App.sheets.current()") in (None, False) or not sheet(mobile).is_visible()


# ───────────── (8) The map frames a leg; badges clear the stop pins ─────────────
def _wait_map(page):
    page.wait_for_function("() => App.tripmap.debug().ready && !App.tripmap.debug().moving", timeout=20000)


def _in_view(page, pts):
    page.wait_for_timeout(800)
    page.wait_for_function("() => !App.tripmap.debug().moving", timeout=5000)
    (w, s), (e, n) = page.evaluate("() => App.tripmap.portsOnScreen().bounds")
    return all(w <= lng <= e and s <= lat <= n for lat, lng in pts)


def test_opening_or_hovering_a_leg_fits_both_ends(desktop, user):
    open_example(desktop)
    _wait_map(desktop)
    desktop.evaluate("() => App.tripmap.focus({ stayId: 'guangzhou' })")
    assert not _in_view(desktop, [SZX, HRB])
    c = tid(desktop, "travel-card").filter(has_text="Shenzhen (SZX)").first
    c.scroll_into_view_if_needed()
    user.click(c.get_by_test_id("item").locator("b").first)
    assert _in_view(desktop, [SZX, HRB])
    desktop.keyboard.press("Escape")
    desktop.mouse.move(1300, 850)
    desktop.wait_for_timeout(600)
    # Hover (no click): the HRB → PVG leg comes into view
    desktop.evaluate("() => App.tripmap.focus({ stayId: 'guangzhou' })")
    assert not _in_view(desktop, [HRB, PVG])
    j = tid(desktop, "travel-card").filter(has_text="Juneyao").first
    j.scroll_into_view_if_needed()
    j.hover()
    desktop.wait_for_timeout(500)
    j.hover(position={"x": 30, "y": 20})
    assert _in_view(desktop, [HRB, PVG])


def test_station_badges_do_not_hide_under_stop_pins(desktop):
    open_example(desktop)
    _wait_map(desktop)
    for stay in ("hongkong", "shenzhen", "guangzhou"):
        desktop.evaluate("(id) => App.tripmap.focus({ stayId: id })", stay)
        desktop.wait_for_timeout(900)
        desktop.wait_for_function("() => !App.tripmap.debug().moving", timeout=5000)
        desktop.wait_for_timeout(200)
        r = desktop.evaluate("() => App.tripmap.portsOnScreen()")
        for p in r["ports"]:
            for s in r["stops"]:
                d = math.hypot(p["x"] - s["x"], p["y"] - s["y"])
                assert d >= 22, f"{p['name']} badge is {d:.0f}px from a stop pin at {stay}"


# ───────────── (9) Stop pins don't look like the day's numbered pins ─────────────
def test_stop_pins_are_not_circles_on_phone(mobile):
    open_example(mobile)
    pin = mobile.locator(".tm-stop-pin").first
    pin.wait_for(state="attached", timeout=20000)
    style = pin.evaluate("(x) => { const c = getComputedStyle(x); return { r: c.borderTopLeftRadius, w: x.offsetWidth }; }")
    r = float(style["r"].rstrip("px"))
    assert r < style["w"] / 2 - 4, f"stop pin is round ({style})"
