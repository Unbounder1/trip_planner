"""Intercity legs start and end where you board: airports for flights, the named station for trains (js/places.js)."""
import json
import math
import re

from playwright.sync_api import expect

from conftest import INDEX_URL, create_trip, goto_home, open_example, plan_json, tid

# Reference coordinates (Wikipedia / OurAirports, WGS84)
SZX = (22.6393, 113.8107)
HRB = (45.6234, 126.2503)
PVG = (31.1434, 121.8052)
LIS = (38.7742, -9.1342)
FCO = (41.8003, 12.2389)
CIA = (41.7994, 12.5949)
GZ_SOUTH = (22.9886, 113.2689)
WEST_KOWLOON = (22.3042, 114.1664)


def km(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def at(pt):
    return (pt["lat"], pt["lng"])


def legs(page):
    return [e for e in plan_json(page)["events"] if e.get("intercity")]


def leg(page, pattern):
    hits = [e for e in legs(page) if re.search(pattern, e["title"])]
    assert hits, f"no leg matching {pattern}: {[e['title'] for e in legs(page)]}"
    return hits[0]


def test_example_flights_and_trains_end_at_airports_and_stations(desktop):
    open_example(desktop)
    f = leg(desktop, r"SZX.*HRB")
    assert f["from"]["kind"] == "airport" and f["from"]["code"] == "SZX", f["from"]
    assert km(at(f["from"]), SZX) < 3 and km(at(f["to"]), HRB) < 3, (f["from"], f["to"])
    assert f["from"]["name"] == "Shenzhen Bao'an (SZX)"
    # Directions for the flight go to the departure airport
    assert km((f["lat"], f["lng"]), SZX) < 3
    g = leg(desktop, r"Pudong")
    assert g["to"]["code"] == "PVG" and km(at(g["to"]), PVG) < 3 and g["from"]["code"] == "HRB"
    t = leg(desktop, r"Guangzhou South → West Kowloon")
    assert t["from"]["kind"] == "station" and km(at(t["from"]), GZ_SOUTH) < 3
    assert km(at(t["to"]), WEST_KOWLOON) < 3
    # Stop pins stay at the stop
    sz = next(s for s in plan_json(desktop)["stays"] if s["name"] == "Shenzhen")
    assert km(at(sz), SZX) > 20

    # The map line runs airport to airport; the airports and stations get badges
    src = desktop.evaluate("() => App.tripmap.sources()")
    line = next(x for x in src["routes"]["features"] if x["properties"]["id"] == f["id"])["geometry"]["coordinates"]
    assert km((line[0][1], line[0][0]), SZX) < 3 and km((line[-1][1], line[-1][0]), HRB) < 3
    ports = {p["properties"]["name"]: p["properties"]["kind"] for p in src["ports"]["features"]}
    assert ports.get("Shenzhen Bao'an (SZX)") == "airport" and ports.get("Shanghai Pudong (PVG)") == "airport", ports
    assert ports.get("West Kowloon Station") == "station", ports
    desktop.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    assert desktop.evaluate("() => App.tripmap.debug().ports") >= 8

    # The leg's sheet says where it leaves from
    sheet = open_item_by_id(desktop, f["id"])
    expect(sheet.get_by_test_id("item-from")).to_have_value("Shenzhen Bao'an (SZX)")
    href = sheet.get_by_test_id("item-directions").get_attribute("href")
    lat, lng = map(float, re.search(r"destination=([-\d.]+),([-\d.]+)", href).groups())
    assert km((lat, lng), SZX) < 3, href


def open_item_by_id(page, ev_id):
    """Open a leg's sheet by clicking its card in the plan."""
    card = page.locator(f"[data-testid=travel-card][data-id='{ev_id}'] [data-testid=item]").first
    card.scroll_into_view_if_needed()
    card.click()
    sheet = page.locator("[data-testid=sheet][data-sheet=item]")
    expect(sheet).to_be_visible()
    return sheet


def test_new_flight_leg_snaps_to_nearest_large_airport_then_by_code(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2), ("Rome", 2)], start="2027-04-01")
    f = leg(desktop, r"Lisbon")
    assert f["mode"] == "flight"
    assert f["from"]["code"] == "LIS" and km(at(f["from"]), LIS) < 3, f["from"]
    # Rome: the nearest large airport (both Rome airports are "large" in OurAirports)
    assert f["to"]["code"] == "CIA" and km(at(f["to"]), CIA) < 3, f["to"]

    # Typing a code in "To" snaps to that airport
    sheet = open_item_by_id(desktop, f["id"])
    to = sheet.get_by_test_id("item-to")
    to.fill("Fiumicino (FCO)")
    to.press("Tab")
    desktop.wait_for_function("(id) => App.store.active().events.find((e) => e.id === id).to.code === 'FCO'", arg=f["id"])
    f = leg(desktop, r"Lisbon")
    assert km(at(f["to"]), FCO) < 3 and f["to"]["name"].endswith("(FCO)"), f["to"]

    # Train instead: back to the city; flight again: nearest large airport again
    sheet.get_by_test_id("item-mode").filter(has_text="Train").click()
    desktop.wait_for_function("(id) => App.store.active().events.find((e) => e.id === id).mode === 'train'", arg=f["id"])
    f = leg(desktop, r"Lisbon")
    rome = next(s for s in plan_json(desktop)["stays"] if s["name"] == "Rome")
    assert not f["to"].get("kind") and km(at(f["to"]), at(rome)) < 0.5, f["to"]
    assert f["title"] == "Train · Lisbon → Rome", f["title"]


def test_resolver_by_code_and_nearest(desktop):
    goto_home(desktop)
    r = desktop.evaluate("""() => ({
      code: App.geo.airport('pvg'),
      sapporo: App.geo.airport({ lat: 43.0618, lng: 141.3545 }).code,     // Okadama (medium) is closer; New Chitose is large
      shanghai: App.geo.airport({ lat: 31.235, lng: 121.48 }).code,
      sea: App.geo.airport({ lat: 0, lng: -140 }),
      bad: App.geo.airport('ZZZ'),
    })""")
    assert r["code"]["code"] == "PVG" and km(at(r["code"]), PVG) < 3 and r["code"]["large"]
    assert r["sapporo"] == "CTS"
    assert r["shanghai"] in ("SHA", "PVG")
    assert r["sea"] is None and r["bad"] is None


def test_typed_code_in_title_snaps(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2), ("Rome", 2)], start="2027-04-01")
    f = leg(desktop, r"Lisbon")
    desktop.evaluate("(id) => App.store.updateEvent(App.store.active().id, id, { title: 'Flight · OPO → CIA' })", f["id"])
    f = leg(desktop, r"OPO")
    assert f["from"]["code"] == "OPO" and f["to"]["code"] == "CIA", (f["from"], f["to"])


OLD_PLAN = {
    "id": "plan_old1", "name": "Old trip", "emoji": "🧳", "people": 2, "rooms": 1, "startDate": "2027-03-01", "endDate": "2027-03-05",
    "currency": "USD", "origin": None, "userEdited": True,
    "stays": [
        {"id": "st_a", "name": "Shenzhen", "lat": 22.5431, "lng": 114.0579, "checkin": "2027-03-01", "checkout": "2027-03-03"},
        {"id": "st_b", "name": "Harbin", "lat": 45.774, "lng": 126.617, "checkin": "2027-03-03", "checkout": "2027-03-05"},
    ],
    "events": [
        {"id": "ev_f", "kind": "travel", "mode": "flight", "intercity": True, "title": "Flight · Shenzhen (SZX) → Harbin (HRB)", "date": "2027-03-03",
         "stayId": "st_b", "location": "Shenzhen", "lat": 22.5431, "lng": 114.0579,
         "from": {"name": "Shenzhen", "lat": 22.5431, "lng": 114.0579}, "to": {"name": "Harbin", "lat": 45.774, "lng": 126.617}},
    ],
}


def test_migration_moves_old_flight_legs_to_airports(desktop):
    db = {"plans": {OLD_PLAN["id"]: OLD_PLAN}, "order": [OLD_PLAN["id"]], "activeId": OLD_PLAN["id"], "prefs": {}}
    desktop.goto(INDEX_URL)
    desktop.evaluate("(db) => localStorage.setItem('tripboard.v1', JSON.stringify(db))", db)
    desktop.reload()
    desktop.wait_for_function("() => window.App && App.store.get('plan_old1')")
    f = desktop.evaluate("() => App.store.get('plan_old1').events.find((e) => e.id === 'ev_f')")
    assert f["from"]["code"] == "SZX" and km(at(f["from"]), SZX) < 3, f["from"]
    assert f["to"]["code"] == "HRB" and km(at(f["to"]), HRB) < 3, f["to"]
    assert km((f["lat"], f["lng"]), SZX) < 3
    # Saved (not just shown), with no undo step or toast for it
    saved = desktop.evaluate("() => JSON.parse(localStorage.getItem('tripboard.v1')).plans.plan_old1.events[0].from.code")
    assert saved == "SZX"
    assert desktop.evaluate("() => App.store.canUndo()") is False
    assert tid(desktop, "toast").count() == 0 or not tid(desktop, "toast").first.is_visible()


def test_user_picked_endpoint_is_kept(desktop):
    plan = json.loads(json.dumps(OLD_PLAN))
    plan["id"] = "plan_old2"
    plan["events"][0]["from"] = {"name": "My friend's place", "lat": 22.60, "lng": 114.10}
    db = {"plans": {plan["id"]: plan}, "order": [plan["id"]], "activeId": plan["id"], "prefs": {}}
    desktop.goto(INDEX_URL)
    desktop.evaluate("(db) => localStorage.setItem('tripboard.v1', JSON.stringify(db))", db)
    desktop.reload()
    desktop.wait_for_function("() => window.App && App.store.get('plan_old2')")
    f = desktop.evaluate("() => App.store.get('plan_old2').events[0]")
    assert f["from"]["name"] == "My friend's place" and not f["from"].get("kind")
    assert f["to"]["code"] == "HRB"


def test_train_leg_finds_its_named_station_once(desktop):
    """Online: a train leg still at the city centers looks up the stations its title names and stores them."""
    def photon(route):
        import urllib.parse as up
        q = up.parse_qs(up.urlparse(route.request.url).query).get("q", [""])[0].lower()
        places = {"guangzhou south": ("Guangzhou South Railway Station", 22.9911, 113.2647),
                  "west kowloon": ("West Kowloon Station", 22.3043, 114.1662)}
        feats = [{"type": "Feature", "geometry": {"type": "Point", "coordinates": [lng, lat]},
                  "properties": {"name": name, "osm_key": "railway", "osm_value": "station", "type": "house"}}
                 for k, (name, lat, lng) in places.items() if k in q]
        calls.append(q)
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"type": "FeatureCollection", "features": feats}),
                      headers={"Access-Control-Allow-Origin": "*"})
    calls = []
    desktop.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)
    plan = {
        "id": "plan_trn", "name": "Train trip", "people": 2, "startDate": "2027-03-01", "endDate": "2027-03-05", "userEdited": True,
        "stays": [{"id": "gz", "name": "Guangzhou", "lat": 23.1291, "lng": 113.29, "checkin": "2027-03-01", "checkout": "2027-03-03"},
                  {"id": "hk", "name": "Hong Kong", "lat": 22.2988, "lng": 114.1722, "checkin": "2027-03-03", "checkout": "2027-03-05"}],
        "events": [{"id": "ev_t", "kind": "travel", "mode": "train", "intercity": True, "title": "Train · Guangzhou South → West Kowloon",
                    "date": "2027-03-03", "stayId": "hk", "location": "Guangzhou", "lat": 23.1291, "lng": 113.29,
                    "from": {"name": "Guangzhou", "lat": 23.1291, "lng": 113.29}, "to": {"name": "Hong Kong", "lat": 22.2988, "lng": 114.1722}}],
    }
    db = {"plans": {plan["id"]: plan}, "order": [plan["id"]], "activeId": plan["id"], "prefs": {}}
    desktop.goto(INDEX_URL)
    desktop.evaluate("(db) => localStorage.setItem('tripboard.v1', JSON.stringify(db))", db)
    desktop.reload()
    desktop.wait_for_function("() => App.store.get('plan_trn')?.events[0].to.kind === 'station'", timeout=8000)
    t = desktop.evaluate("() => App.store.get('plan_trn').events[0]")
    assert t["from"]["kind"] == "station" and km(at(t["from"]), GZ_SOUTH) < 3, t["from"]
    assert km(at(t["to"]), WEST_KOWLOON) < 3 and t["to"]["city"]["name"] == "Hong Kong", t["to"]
    assert km((t["lat"], t["lng"]), GZ_SOUTH) < 3
    n = len(calls)
    # Stored: switching back to the trip doesn't look it up again
    desktop.evaluate("() => App.places.resolveStations('plan_trn')")
    desktop.wait_for_timeout(300)
    assert len(calls) == n


def test_city_pins_and_airport_pins_both_shown_and_linked(desktop):
    """User choice 'show both': each stop keeps its city pin; every airport serving it gets its own pin labelled with
    its code, joined to the city pin by a faint line."""
    open_example(desktop)
    stays = {s["name"]: s for s in plan_json(desktop)["stays"]}
    src = desktop.evaluate("() => App.tripmap.sources()")
    links = src["portlinks"]["features"]
    pairs = {(f["properties"]["code"], f["properties"]["stay"]) for f in links}
    for code, city in [("SZX", "Shenzhen"), ("HRB", "Harbin"), ("PVG", "Shanghai")]:
        assert (code, stays[city]["id"]) in pairs, (code, city, pairs)
    for f in links:
        a, b = f["geometry"]["coordinates"]
        st = next(s for s in stays.values() if s["id"] == f["properties"]["stay"])
        assert km((a[1], a[0]), at(st)) < 0.01           # starts at the city pin
        assert 0.5 < km((a[1], a[0]), (b[1], b[0])) < 120  # ends at that city's airport
    # the airport pins carry their code
    codes = {p["properties"]["code"] for p in src["ports"]["features"] if p["properties"]["kind"] == "airport"}
    assert {"SZX", "HRB", "PVG"} <= codes, codes
    # and the map actually has the layers
    desktop.wait_for_function("() => App.tripmap.debug().ready", timeout=15000)
    assert desktop.evaluate("() => App.tripmap.debug().layers") == ["portlinks", "ports-code", "ports-station"]


def test_train_stations_are_linked_to_their_city_on_the_map(desktop):
    """Trains too: named stations (Guangzhou South, West Kowloon) get their own 🚉 pin, a short name label and a dotted
    line to the city pin they serve, like airports."""
    open_example(desktop)
    stays = {s["name"]: s for s in plan_json(desktop)["stays"]}
    src = desktop.evaluate("() => App.tripmap.sources()")
    st_links = [f for f in src["portlinks"]["features"] if f["properties"]["kind"] == "station"]
    by_stay = {(f["properties"]["stay"], f["properties"]["name"]) for f in st_links}
    assert any(sid == stays["Guangzhou"]["id"] and "Guangzhou South" in n for sid, n in by_stay), by_stay
    assert any(sid == stays["Hong Kong"]["id"] and "West Kowloon" in n for sid, n in by_stay), by_stay
    for f in st_links:
        a, b = f["geometry"]["coordinates"]
        st = next(s for s in stays.values() if s["id"] == f["properties"]["stay"])
        assert km((a[1], a[0]), at(st)) < 0.01 and km((a[1], a[0]), (b[1], b[0])) < 120
    shorts = {p["properties"]["short"] for p in src["ports"]["features"] if p["properties"]["kind"] == "station"}
    assert any(x.startswith("Guangzhou South") for x in shorts), shorts
