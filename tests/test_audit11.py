"""Audit 11 (first-time-user walkthrough, round 11) fixes.

1. Desktop toasts never cover the control in use: they go to the pane the person isn't working in (the map when acting
   in the plan) and never overlap the next suggestion's Accept / Not now or a leg's links.
2. "Maya accepted your suggestion" shows once per account: the seen decisions travel with the member in the shared trip,
   so a second browser signed in to the same account doesn't announce it again.
3. Station search rows in train mode show 🚉 when the row will be saved as a station (same rule), 📍 otherwise.
4. New online trips have no placeholder "Traveler 2 · not joined yet" members: one line says how many haven't joined.
5. The leg sheet says "Directions to LIS" for a flight and "Directions to <station>" for a train.
"""
import json
import re
import urllib.parse

import pytest
from playwright.sync_api import expect

from conftest import goto_home, create_trip, me_as, plan_json, sheet, tid, toast
from test_audit10_legs import card, mock_photon_stations, new_two_city_trip, the_leg
from test_audit8_group import LIVE, _join_buttons, _join_code, _person, _saved


def _box(loc):
    b = loc.bounding_box()
    assert b, "not visible"
    return b


def _overlap(a, b):
    return a["x"] < b["x"] + b["width"] and b["x"] < a["x"] + a["width"] and a["y"] < b["y"] + b["height"] and b["y"] < a["y"] + a["height"]


def _settled_toast(page, text):
    t = page.get_by_test_id("toast").filter(has_text=text).last
    expect(t).to_be_visible()
    page.wait_for_timeout(300)                      # slide-in finished
    return t


# ───────────────────────────── 1. Toasts stay clear of the plan's controls ─────────────────────────────
def test_accept_toast_does_not_cover_the_next_suggestion(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Kyoto", 3)], start="2027-01-02", people=2)
    ms = plan_json(desktop)["members"]
    org = next(m["name"] for m in ms if m["role"] == "organizer")
    other = next(m["name"] for m in ms if m["role"] != "organizer")
    me_as(desktop, other)
    for title in ("Fushimi Inari", "Kinkakuji"):
        user.type_enter(tid(desktop, "day").nth(1).get_by_test_id("day-add-input"), title, wait_suggestions=False)
    me_as(desktop, org)
    plan = tid(desktop, "plan")
    first = plan.get_by_test_id("proposal").filter(has_text="Fushimi Inari").first
    nxt = plan.get_by_test_id("proposal").filter(has_text="Kinkakuji").first
    # The next card sits at the bottom of the window, where a centered toast used to land
    nxt.evaluate("e => e.scrollIntoView({ block: 'end' })")
    desktop.mouse.wheel(0, 0)
    user.click(first.get_by_test_id("accept"))
    t = _settled_toast(desktop, "Accepted")
    tb = _box(t)
    for b in ("accept", "decline"):
        assert not _overlap(tb, _box(nxt.get_by_test_id(b))), f"the toast covers the next suggestion's {b}"
    # It is over the map, not the plan column
    mp = _box(desktop.locator(".s-map-pane"))
    assert tb["x"] >= mp["x"] and tb["x"] + tb["width"] <= mp["x"] + mp["width"], (tb, mp)


def test_leg_mode_toast_does_not_cover_the_legs_links(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user)
    c = card(desktop)
    c.evaluate("e => e.scrollIntoView({ block: 'end' })")
    user.click(c.get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    t = _settled_toast(desktop, "Now a flight")
    tb = _box(t)
    links = c.locator("a")
    assert links.count() > 0
    for i in range(links.count()):
        if links.nth(i).is_visible():
            assert not _overlap(tb, _box(links.nth(i))), "the toast covers the leg's links"
    for i in range(c.get_by_test_id("leg-mode").count()):
        assert not _overlap(tb, _box(c.get_by_test_id("leg-mode").nth(i)))


def test_toast_from_a_sheet_over_the_map_stays_off_the_sheet(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user)
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    s = sheet(desktop)
    user.click(tid(s, "item-booked-wrap"))
    desktop.evaluate("() => App.ui.toast('Probe toast')")
    tb = _box(_settled_toast(desktop, "Probe toast"))
    assert not _overlap(tb, _box(s)), "a toast after acting in the sheet should not cover the sheet"


# ───────────────────────────── 2. Decision toast once per account ─────────────────────────────
@pytest.mark.server
def test_accepted_toast_shows_once_per_account_across_browsers(server, new_page):
    maya = _person(server, new_page, "Maya")
    from conftest import User
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14")
    _saved(maya)
    code = _join_code(maya, u)
    maya.keyboard.press("Escape")
    sam = _person(server, new_page, "Sam")
    _join_buttons(sam).first.click()
    tid(sam, "join-code-input").fill(code)
    sam.keyboard.press("Enter")
    expect(tid(sam, "trip")).to_be_visible(timeout=10000)
    User(sam).type_enter(tid(sam, "day").first.get_by_test_id("day-add-input"), "Belem Tower", wait_suggestions=False)
    cardm = maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Belem Tower").first
    expect(cardm).to_be_visible(timeout=LIVE)
    u.click(cardm.get_by_test_id("accept"))
    # First browser: told once, and the account remembers it in the shared trip
    expect(sam.get_by_test_id("toast").filter(has_text="Maya accepted your suggestion")).to_be_visible(timeout=LIVE)
    sam.wait_for_function("""() => { const p = App.store.active(), me = App.group.me(p);
        return (me.seenDecisions || []).length === 1 && App.sync.status === 'saved'; }""", timeout=10000)
    # Second browser, same account, empty localStorage: no toast, no "1 update"
    other = new_page("sam-laptop")
    other.context.add_cookies(sam.context.cookies())
    other.goto(sam.url)
    expect(tid(other, "trip")).to_be_visible(timeout=10000)
    other.wait_for_timeout(1500)
    expect(other.get_by_text("accepted your suggestion")).to_have_count(0)
    assert other.evaluate("() => App.group.unseenDecisions(App.store.active()).length") == 0


# ───────────────────────────── 3. Station rows show 🚉 when they'll be saved as stations ─────────────────────────────
CAMPANHA = (41.1486, -8.5856)


def _mock_photon_campanha(page):
    """Plain place search for "Campanha" answers with the station (railway=station, no "station" in its name) and a
    street; the station-only search (osm_tag filters) finds nothing, so the rows come from the plain search."""
    def photon(route):
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(route.request.url).query)
        q = qs.get("q", [""])[0].lower()
        if "campanh" not in q:
            return route.fallback()
        feats = []
        if not qs.get("osm_tag"):
            feats = [
                {"type": "Feature", "geometry": {"type": "Point", "coordinates": [CAMPANHA[1], CAMPANHA[0]]},
                 "properties": {"name": "Campanhã", "osm_key": "railway", "osm_value": "station", "type": "house", "city": "Porto", "country": "Portugal"}},
                {"type": "Feature", "geometry": {"type": "Point", "coordinates": [-8.59, 41.15]},
                 "properties": {"name": "Rua de Campanhã", "osm_key": "highway", "osm_value": "residential", "type": "street", "city": "Porto", "country": "Portugal"}},
            ]
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"type": "FeatureCollection", "features": feats}),
                      headers={"Access-Control-Allow-Origin": "*"})
    page.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)


def test_station_rows_show_the_station_icon_in_train_mode(desktop, user):
    _mock_photon_campanha(desktop)
    goto_home(desktop)
    new_two_city_trip(user)
    assert the_leg(desktop)["mode"] == "train"
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    to = tid(sheet(desktop), "item-to")
    to.click()
    to.fill("")
    to.press_sequentially("Campanha", delay=10)
    opts = desktop.locator(".tb-typeahead.open .opt")
    station = opts.filter(has_text=re.compile(r"^\W*Campanhã")).first
    street = opts.filter(has_text="Rua de Campanhã").first
    expect(station).to_be_visible()
    expect(station.locator(".ic")).to_have_text("🚉")
    expect(street.locator(".ic")).to_have_text("📍")
    station.click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).to.name === 'Campanhã'")
    assert the_leg(desktop)["to"].get("kind") == "station"


# ───────────────────────────── 4. No placeholder members on new online trips ─────────────────────────────
@pytest.mark.server
def test_new_online_trip_has_no_placeholder_members(server, new_page):
    from conftest import User
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14", people=3)
    _saved(maya)
    p = plan_json(maya)
    assert [m["name"] for m in p["members"]] == ["Maya"], p["members"]
    assert maya.evaluate("() => App.roomsFor(App.store.active())") == 2     # rooms still follow the planned group
    head = tid(maya, "trip-head")
    expect(head).to_contain_text("3 travelers · 2 haven't joined")
    # Costs split by the planned group until friends join (not the whole total on the organizer)
    maya.evaluate("""() => { const p = App.store.active();
        App.store.addEvent(p.id, { title: 'Group dinner', kind: 'meal', date: p.stays[0].checkin, cost: { usd: 300, perPerson: false } }); }""")
    expect(head.get_by_role("button", name=re.compile(r"Open costs"))).to_contain_text(re.compile(r"100\b.*each · 3 travelers"))
    code = _join_code(maya, u)
    s = sheet(maya)
    expect(s).not_to_contain_text("Not joined yet")
    expect(s).not_to_contain_text("Traveler 2")
    expect(tid(s, "people-waiting")).to_have_text(re.compile(r"3 travelers · 2 haven't joined yet"))
    maya.keyboard.press("Escape")
    # Join by code still works without seats to take
    sam = _person(server, new_page, "Sam")
    _join_buttons(sam).first.click()
    tid(sam, "join-code-input").fill(code)
    sam.keyboard.press("Enter")
    expect(tid(sam, "trip")).to_be_visible(timeout=10000)
    expect(sam.get_by_test_id("toast").filter(has_text="You joined")).to_contain_text("as Sam")
    expect(tid(maya, "trip-head")).to_contain_text("3 travelers · 1 hasn't joined", timeout=LIVE)
    u.click(tid(maya, "invite-btn"))
    expect(tid(sheet(maya), "people-waiting")).to_have_text(re.compile(r"1 hasn't joined yet"), timeout=LIVE)
    names = sorted(m["name"] for m in plan_json(maya)["members"])
    assert names == ["Maya", "Sam"], names


# ───────────────────────────── 5. "Directions to LIS" / "Directions to <station>" ─────────────────────────────
def test_leg_sheet_directions_name_the_airport_or_station(desktop, user):
    mock_photon_stations(desktop)
    goto_home(desktop)
    new_two_city_trip(user)
    user.click(card(desktop).get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.code === 'LIS'")
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    expect(tid(sheet(desktop), "item-directions")).to_have_text("➤ Directions to LIS")
    desktop.keyboard.press("Escape")
    user.click(card(desktop).get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=train]")))
    user.click(card(desktop).get_by_test_id("item").locator("b").first)
    fr = tid(sheet(desktop), "item-from")
    fr.click()
    fr.fill("")
    fr.press_sequentially("Oriente", delay=10)
    desktop.locator(".tb-typeahead.open .opt").filter(has_text="Lisboa - Oriente").first.click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.kind === 'station'")
    expect(tid(sheet(desktop), "item-directions")).to_have_text("➤ Directions to Lisboa - Oriente")
