"""Audit 10 (first-time-user walkthrough, round 10) fixes: hotel name field, local People, Costs, invite link.

1. "Add your own hotel": the first suggestion is "Use “<typed>” as typed"; Enter never swaps in a different hotel
   (a result is auto-picked only when its name matches the typed text); the list closes on Escape/blur and never
   covers the price field; a typed-only hotel sits at the stop with no foreign address.
5. Local mode: the header button says "People", the sheet says "Who's coming", one emoji picker. Online: "Invite".
8. Costs: no "average" when everyone pays the same; no "Where it goes" with a single category.
Leftover (audit 10, 14): the invite link uses the short code form (/#/join/<CODE>) from the very first open.
"""
import json
import re
import urllib.parse

import pytest
from playwright.sync_api import expect

from conftest import User, create_trip, goto_home, plan_json, sheet, tid


# ───────────────────────────── 1. Add your own hotel ─────────────────────────────
def _fake_hotels(page, hotels):
    """Photon answers hotel-name queries with `hotels` [(name, dLat, dLng, city)] around Lisbon; other queries
    (cities) fall through to the shared mock."""
    def photon(route):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(route.request.url).query).get("q", [""])[0]
        if "hotel" not in q.lower():
            return route.fallback()
        feats = [{"type": "Feature", "geometry": {"type": "Point", "coordinates": [-9.1393 + dlng, 38.7223 + dlat]},
                  "properties": {"name": n, "city": c, "country": "Portugal", "osm_value": "hotel"}} for n, dlat, dlng, c in hotels]
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"type": "FeatureCollection", "features": feats}),
                      headers={"Access-Control-Allow-Origin": "*"})
    page.context.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)


def _open_add_form(page, user):
    goto_home(page)
    create_trip(user, stops=[("Lisbon", 2)], start="2027-05-14", people=2)
    user.click(tid(page, "hotel-row").first)
    if not tid(page, "hotel-add-form").count():
        user.click(tid(page, "hotel-add-own"))
    expect(tid(page, "hotel-add-form")).to_be_visible()


def test_enter_keeps_the_typed_hotel_name(desktop, user):
    """The audit's case: typing a name the search doesn't know + Enter saved a different hotel 30 km away."""
    _fake_hotels(desktop, [("Hotel Juaneca", 0.25, 0.1, "Colmenar Viejo"), ("Hotel Lisboa Plaza", 0.01, 0.0, "Lisbon")])
    _open_add_form(desktop, user)
    name = tid(desktop, "hotel-add-place")
    name.click()
    name.fill("Hotel Urban Madrid")
    sug = tid(desktop, "hotel-add-suggest")
    expect(sug.locator(".opt").filter(has_text="Hotel Juaneca")).to_be_visible()
    first = sug.locator(".opt").first
    expect(first).to_have_text(re.compile("Use “Hotel Urban Madrid” as typed"))
    expect(first).to_have_class(re.compile(r"\bon\b"))          # highlighted: Enter takes it
    # the list never covers the price field (it pushes it down)
    sb, pb = sug.bounding_box(), tid(desktop, "hotel-add-price").bounding_box()
    assert sb["y"] + sb["height"] <= pb["y"] + 1, (sb, pb)
    name.press("Enter")
    expect(sug).not_to_have_class(re.compile(r"\bopen\b"))
    expect(name).to_have_value("Hotel Urban Madrid")
    expect(tid(desktop, "hotel-add-price")).to_be_focused()
    user.fill(tid(desktop, "hotel-add-price"), "100")
    user.click(tid(desktop, "hotel-add-save"))
    desktop.wait_for_function("() => !!App.store.active().stays[0].hotel", timeout=3000)
    p = plan_json(desktop)
    h, stay = p["stays"][0]["hotel"], p["stays"][0]
    assert h["name"] == "Hotel Urban Madrid", h
    assert (h["lat"], h["lng"]) == (stay["lat"], stay["lng"]), (h, stay)   # at the stop, not at a search hit
    assert not h.get("area"), h                                              # no foreign address


def test_enter_picks_a_result_only_when_its_name_matches(desktop, user):
    _fake_hotels(desktop, [("Hotel Juaneca", 0.25, 0.1, "Colmenar Viejo"), ("Hôtel Urban", 0.01, 0.02, "Lisbon")])
    _open_add_form(desktop, user)
    name = tid(desktop, "hotel-add-place")
    name.click()
    name.fill("hotel urban")
    sug = tid(desktop, "hotel-add-suggest")
    match = sug.locator(".opt").filter(has_text="Hôtel Urban")
    expect(match).to_have_class(re.compile(r"\bon\b"))   # accents and case ignored
    name.press("Enter")
    expect(name).to_have_value("Hôtel Urban")
    user.click(tid(desktop, "hotel-add-save"))
    desktop.wait_for_function("() => !!App.store.active().stays[0].hotel", timeout=3000)
    h = plan_json(desktop)["stays"][0]["hotel"]
    assert h["name"] == "Hôtel Urban" and abs(h["lat"] - 38.7323) < 1e-6 and "Lisbon" in (h.get("area") or ""), h


def test_hotel_suggestions_close_on_escape_and_blur(desktop, user):
    _fake_hotels(desktop, [("Hotel Juaneca", 0.25, 0.1, "Colmenar Viejo")])
    _open_add_form(desktop, user)
    name = tid(desktop, "hotel-add-place")
    sug = tid(desktop, "hotel-add-suggest")
    name.click()
    name.fill("Hotel Urban")
    expect(sug.locator(".opt").filter(has_text="Hotel Juaneca")).to_be_visible()
    name.press("Escape")
    expect(sug).not_to_have_class(re.compile(r"\bopen\b"))
    expect(sheet(desktop)).to_be_visible()          # Escape closed the list, not the sheet
    name.fill("Hotel Urba")
    expect(sug).to_have_class(re.compile(r"\bopen\b"))
    tid(desktop, "hotel-add-form").locator("h4").click()   # click elsewhere
    expect(sug).not_to_have_class(re.compile(r"\bopen\b"))
    user.click(tid(desktop, "hotel-add-save"))
    desktop.wait_for_function("() => App.store.active().stays[0].hotel?.name === 'Hotel Urba'", timeout=3000)


# ───────────────────────────── 5. Local People ─────────────────────────────
def test_local_people_says_whos_coming(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2)], start="2027-05-14", people=2)
    btn = tid(desktop, "invite-btn")
    expect(btn.locator(".s-people-l")).to_have_text("People")
    expect(btn).not_to_contain_text("Invite")
    user.click(btn)
    s = sheet(desktop)
    expect(s.locator("h3").first).to_have_text("Who's coming")
    expect(s).not_to_contain_text(re.compile(r"invite", re.I))
    expect(tid(s, "local-people").locator(".pp-note")).to_contain_text("server")
    expect(s.locator(".pp-emoji")).to_have_count(1)                        # only your profile's picker
    user.type_enter(tid(s, "add-traveler").locator("input[name=name]"), "Ann", wait_suggestions=False)
    expect(s.get_by_test_id("person")).to_have_count(3)
    emojis = [m.get("emoji") for m in plan_json(desktop)["members"] if m.get("emoji")]
    assert len(emojis) == len(set(emojis)), emojis


# ───────────────────────────── 8. Costs: no repeated numbers ─────────────────────────────
def test_costs_hide_average_and_single_category(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2)], start="2027-05-14", people=2)
    desktop.evaluate("""() => { const p = App.store.active(); App.store.update(p.id, (q) => { q.stays[0].hotel = { name: 'Hotel A', pn: 100 }; }, 't'); }""")
    user.click(tid(desktop, "cost-pill"))
    s = sheet(desktop)
    expect(tid(s, "costs-total")).to_be_visible()
    expect(tid(s, "costs-average")).to_have_count(0)            # even split: every row says the same
    expect(s).not_to_contain_text("average per person")
    expect(tid(s, "costs-cats")).to_have_count(0)               # one category = the total
    expect(s).not_to_contain_text("Where it goes")
    expect(s.get_by_test_id("costs-person")).to_have_count(2)
    # uneven shares + a second category: both come back
    desktop.evaluate("""() => { const p = App.store.active(), out = p.members[1].id;
        App.store.addEvent(p.id, { title: 'Fado night', kind: 'activity', date: p.stays[0].checkin, cost: { usd: 40, perPerson: true }, rsvp: { [out]: 'no' } }); }""")
    s = sheet(desktop)
    if not tid(s, "costs-average").count():
        desktop.evaluate("() => App.sheets.refresh()")
    expect(tid(s, "costs-average")).to_be_visible()
    expect(s).to_contain_text("average per person")
    expect(tid(s, "costs-cats")).to_be_visible()


# ───────────────────────────── Leftover: invite link uses the code ─────────────────────────────
@pytest.mark.server
def test_invite_link_uses_the_code_the_first_time(server, new_page):
    from test_audit8_group import _person
    olivia = _person(server, new_page, "Olivia")
    u = User(olivia)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14", people=2)
    btn = tid(olivia, "invite-btn")
    expect(btn).to_contain_text("Invite")                        # online wording unchanged
    u.click(btn)
    s = sheet(olivia)
    code = tid(s, "join-code")
    expect(code).to_have_text(re.compile(r"^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$"), timeout=10000)
    short = code.inner_text().strip().replace("-", "")
    expect(tid(s, "invite-link")).to_have_value(re.compile(rf"/#/join/{short}$"))
    first = tid(s, "invite-link").input_value()
    olivia.keyboard.press("Escape")
    u.click(btn)
    expect(tid(sheet(olivia), "invite-link")).to_have_value(first, timeout=10000)
