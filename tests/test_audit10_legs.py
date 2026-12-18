"""Audit 10 (legs, map, item sheet, Today): stations found by their OSM tag or name and a flight from a station leaves
from the city's airport, a one-tap "Booked?" on legs, one mode order with labels and a "Now a flight" toast, no flight
between nearby stops, stop pins show the stop's initial, 📍 only on things with a place, "Today in <stop>"."""
import json
import re
import urllib.parse

from playwright.sync_api import expect

from conftest import (MOBILE, User, create_trip, goto_home, open_example, plan_json, set_today, sheet, tid, toast,
                      toast_undo)

ORIENTE = (38.7678, -9.0991)


def the_leg(page):
    legs = [e for e in plan_json(page)["events"] if e.get("intercity")]
    assert len(legs) == 1, legs
    return legs[0]


def card(page):
    return tid(page, "travel-card").first


def new_two_city_trip(user, a="Lisbon", b="Porto"):
    page = user.page
    user.click(page.get_by_test_id("new-trip").first)
    place = page.get_by_test_id("nt-place")
    for name in (a, b):
        user.type_enter(place, name)
        expect(page.get_by_test_id("nt-stop").filter(has_text=name)).to_have_count(1)
    user.click(page.get_by_test_id("nt-create"))
    expect(page.get_by_test_id("trip")).to_be_visible()
    return page


def mock_photon_stations(page):
    """Photon as it answers for Lisbon's main station: the top hit is railway=stop named "Lisboa - Oriente" (no
    "station" in its name). Station searches (osm_tag filters) and plain searches both find it."""
    def photon(route):
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(route.request.url).query)
        q = qs.get("q", [""])[0].lower()
        feats = []
        if "oriente" in q:
            feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [ORIENTE[1], ORIENTE[0]]},
                          "properties": {"name": "Lisboa - Oriente", "osm_key": "railway", "osm_value": "stop", "type": "house",
                                         "city": "Lisbon", "country": "Portugal"}})
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"type": "FeatureCollection", "features": feats}),
                      headers={"Access-Control-Allow-Origin": "*"})
    page.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)


# ───────────── (2) Stations by OSM tag or name; a flight from a station or a place in town uses the airport ─────────────
def test_station_by_osm_tag_and_flight_snaps_to_city_airport(desktop, user):
    mock_photon_stations(desktop)
    goto_home(desktop)
    new_two_city_trip(user)
    assert the_leg(desktop)["mode"] == "train"
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    fr = tid(sheet(desktop), "item-from")
    fr.click()
    fr.fill("")
    fr.press_sequentially("Oriente", delay=10)
    # The station search offers it as a 🚉 row
    opt = desktop.locator(".tb-typeahead.open .opt").filter(has_text="Lisboa - Oriente").first
    expect(opt).to_be_visible()
    expect(opt.locator(".ic")).to_have_text("🚉")
    opt.click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.kind === 'station'")
    e = the_leg(desktop)
    assert e["from"]["name"] == "Lisboa - Oriente", e["from"]
    assert e["title"] == "Train · Lisboa - Oriente → Porto", e["title"]
    expect(sheet(desktop).locator(".si-end-ic").first).to_have_text("🚉")
    # Flight: the station end becomes Lisbon's airport, the title follows, no stale second line
    desktop.keyboard.press("Escape")
    user.click(card(desktop).get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.code === 'LIS'")
    e = the_leg(desktop)
    assert e["title"] == "Flight · Lisbon (LIS) → Porto (OPO)", e["title"]
    expect(card(desktop).get_by_test_id("travel-ends")).to_have_count(0)
    # Back to the train: the station it replaced comes back
    user.click(card(desktop).get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=train]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.kind === 'station'")
    assert the_leg(desktop)["from"]["name"] == "Lisboa - Oriente"


def test_plain_station_result_is_a_station_and_names_count(desktop, user):
    goto_home(desktop)
    r = desktop.evaluate("""() => {
        const S = App.places.isStation;
        return {
          stop: S({ name: 'Lisboa - Oriente', type: 'stop' }),
          tagged: S({ name: 'Lisboa - Oriente', osmKey: 'railway', osmValue: 'stop' }),
          pt: S({ name: 'X', osm_key: 'public_transport', osm_value: 'station' }),
          bld: S({ name: 'Gare do Oriente', osmKey: 'building', osmValue: 'train_station' }),
          estacao: S({ name: 'Estação de Santa Apolónia' }), estacion: S({ name: 'Estación de Chamartín' }),
          bahnhof: S({ name: 'Berlin Hauptbahnhof' }), gare: S({ name: 'Gare de Lyon' }), zhan: S({ name: '上海虹桥站' }),
          police: S({ name: 'Police Station' }), bus: S({ name: 'ADO Bus Station', type: 'bus_station' }), city: S({ name: 'Lisbon', type: 'city' }),
        }; }""")
    assert all(r[k] for k in ("stop", "tagged", "pt", "bld", "estacao", "estacion", "bahnhof", "gare", "zhan")), r
    assert not any(r[k] for k in ("police", "bus", "city")), r


def test_place_in_town_snaps_to_airport_far_place_and_picked_airport_stay(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user)
    # A plain place in Lisbon (Belém) picked as From, then Flight: it leaves from LIS
    desktop.evaluate("""() => { const p = App.store.active(), e = p.events.find((x) => x.intercity);
        App.store.updateEvent(p.id, e.id, { from: { name: 'Belém', lat: 38.6916, lng: -9.216 } }); }""")
    user.click(card(desktop).get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.code === 'LIS'")
    assert the_leg(desktop)["title"] == "Flight · Lisbon (LIS) → Porto (OPO)"
    # A far-away custom point (Évora, ~110 km) is the user's own and stays
    desktop.evaluate("""() => { const p = App.store.active(), e = p.events.find((x) => x.intercity);
        App.store.updateEvent(p.id, e.id, { mode: 'train', from: { name: 'Évora', lat: 38.5714, lng: -7.9135 } }); }""")
    desktop.evaluate("""() => { const p = App.store.active(); App.store.updateEvent(p.id, p.events.find((x) => x.intercity).id, { mode: 'flight' }); }""")
    assert the_leg(desktop)["from"]["name"] == "Évora"
    # An airport the user picked stays (Porto → picked airport is kept even though it isn't the nearest)
    desktop.evaluate("""() => { const p = App.store.active(), e = p.events.find((x) => x.intercity);
        App.store.updateEvent(p.id, e.id, { to: { ...App.places.airportPoint('FAO'), picked: true } }); }""")
    desktop.evaluate("""() => { const p = App.store.active(); App.store.updateEvent(p.id, p.events.find((x) => x.intercity).id, { notes: 'x' }); }""")
    assert the_leg(desktop)["to"]["code"] == "FAO"


# ───────────── (3) Legs: one tap to mark booked; booked says it once ─────────────
def test_leg_booked_in_one_tap_with_undo(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user)
    c = card(desktop)
    expect(c).not_to_contain_text("Not booked yet")
    toggle = c.get_by_test_id("leg-booked-toggle")
    expect(toggle).to_have_text("Booked?")
    with user.budget("mark a leg booked", maximum=1):
        user.click(toggle)
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).status === 'booked'")
    expect(c.get_by_test_id("leg-booked-state")).to_have_text("Booked ✓")
    expect(c.get_by_test_id("leg-booked-toggle")).to_have_count(0)
    expect(c.get_by_test_id("travel-sub")).not_to_contain_text("Booked")
    assert c.inner_text().count("Booked") == 1, c.inner_text()
    expect(c.get_by_test_id("travel-book")).to_have_count(0)
    toast_undo(desktop).click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).status !== 'booked'")
    expect(c.get_by_test_id("leg-booked-toggle")).to_be_visible()
    # The sheet still has the switch
    user.click(c.get_by_test_id("item").locator("b").first)
    expect(tid(sheet(desktop), "item-booked")).not_to_be_checked()


# ───────────── (4) One mode order, labelled, no duplicate icon, "Now a flight · LIS → OPO" ─────────────
def test_mode_buttons_one_order_labels_and_toast(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user)
    c = card(desktop)
    btns = c.get_by_test_id("leg-mode")
    modes = [btns.nth(i).get_attribute("data-mode") for i in range(btns.count())]
    assert modes == ["flight", "train", "bus", "car", "ferry"], modes
    for i in range(btns.count()):
        b = btns.nth(i)
        assert b.get_attribute("aria-label") and b.get_attribute("title") == b.get_attribute("aria-label")
    expect(c.locator(".sp-travel-ic")).to_have_count(0)
    user.click(c.get_by_test_id("item").locator("b").first)
    sb = tid(sheet(desktop), "item-mode")
    smodes = [sb.nth(i).get_attribute("data-mode") for i in range(sb.count())]
    assert smodes == modes, smodes
    for i, w in enumerate(["Flight", "Train", "Bus", "Car", "Ferry"]):
        expect(sb.nth(i)).to_contain_text(w)
    desktop.keyboard.press("Escape")
    user.click(c.get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    expect(toast(desktop)).to_contain_text("Now a flight · LIS → OPO")


def test_nearby_legs_offer_no_flight(desktop):
    open_example(desktop)
    move = tid(desktop, "travel-card").filter(has_text="Move to a hotel in Zhangjiajie city").first
    expect(move).to_be_visible()
    mm = move.get_by_test_id("leg-mode")
    modes = [mm.nth(i).get_attribute("data-mode") for i in range(mm.count())]
    assert "flight" not in modes and "train" not in modes and "car" in modes and "bus" in modes, modes
    hk = tid(desktop, "travel-card").filter(has_text="West Kowloon → Shenzhen").first
    hm = hk.get_by_test_id("leg-mode")
    modes = [hm.nth(i).get_attribute("data-mode") for i in range(hm.count())]
    assert "flight" not in modes and "train" in modes, modes
    # Far apart: flight stays on offer
    f = tid(desktop, "travel-card").filter(has_text="Shenzhen (SZX)").first
    fm = f.get_by_test_id("leg-mode")
    assert "flight" in [fm.nth(i).get_attribute("data-mode") for i in range(fm.count())]


# ───────────── (6) Stop pins show the stop's initial, not a number ─────────────
def _stop_pins(page):
    page.locator(".tm-stop-pin").first.wait_for(state="attached", timeout=20000)
    return page.evaluate("""() => [...document.querySelectorAll('.tm-stop-pin')].map((b) => ({ t: b.textContent.trim(), l: b.getAttribute('aria-label') }))""")


def test_stop_pins_show_initials_desktop(desktop):
    open_example(desktop)
    pins = _stop_pins(desktop)
    names = [s["name"] for s in plan_json(desktop)["stays"]]
    assert len(pins) == len(names)
    for p, n in zip(pins, names):
        assert not re.search(r"\d", p["t"]), pins
        assert p["t"] == n.strip()[0].upper(), (p, n)


def test_stop_pins_show_initials_phone(mobile):
    open_example(mobile)
    pins = _stop_pins(mobile)
    assert pins and all(not re.search(r"\d", p["t"]) for p in pins), pins


# ───────────── (7) 📍 only for things with a place ─────────────
def test_item_sheet_pin_only_with_a_place(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Paris", 2)], start="2027-04-01")
    desktop.evaluate("""() => { const p = App.store.active(), d = p.startDate, st = p.stays[0].id;
        App.store.addEvent(p.id, { kind: 'activity', title: 'Pack and check out notes', date: d, stayId: st });
        App.store.addEvent(p.id, { kind: 'activity', title: 'Louvre Museum', location: 'Louvre Museum', lat: 48.8606, lng: 2.3376, date: d, stayId: st }); }""")
    row = tid(desktop, "item").filter(has_text="Pack and check out notes").first
    expect(row.locator(".sp-ic")).not_to_contain_text("📍")
    expect(tid(desktop, "item").filter(has_text="Louvre Museum").first.locator(".sp-ic")).to_contain_text("📍")
    user.click(row)
    s = sheet(desktop)
    expect(tid(s, "item-add-place")).to_be_visible()
    expect(s.locator(".si-ic")).not_to_contain_text("📍")
    assert (s.locator(".si-title-row").inner_text() + s.locator(".si-actions").inner_text()).count("📍") == 1
    desktop.keyboard.press("Escape")
    user.click(tid(desktop, "item").filter(has_text="Louvre Museum").first)
    expect(sheet(desktop).locator(".si-ic")).to_contain_text("📍")


# ───────────── (8) The Today block names its stop ─────────────
def test_today_block_says_today_in_stop(mobile):
    set_today(mobile, "2027-01-02")
    goto_home(mobile)
    open_example(mobile)
    expect(tid(tid(mobile, "today-card"), "today-tag")).to_have_text("Today in Guangzhou")
