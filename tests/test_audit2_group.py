"""Audit 2 (UX_AUDIT_2.md) fixes: versions trap, one permission vocabulary, hotel dead end + totals, stale decisions,
new-trip duplicate cities, cost visibility + trip currency.

Local-mode tests use the example trip (Alex = organizer; Bea, Chen, Dana, Eli = travelers; rooms = 3) or a fresh trip.
The server tests (marked `server`) cover the invite landing words and the traveler's ⋯ menu ("Leave trip").
"""
import json
import re
import urllib.parse
import uuid

import pytest
from playwright.sync_api import expect

from conftest import (User, create_trip, goto_home, me_as, menu_item, open_example, plan_json, set_today, sheet, tid,
                      typeahead_option)

MONEY = re.compile(r"[\d,]+")


def _menu_labels(page, user):
    user.click(tid(page, "trip-menu"))
    labels = " | ".join(page.get_by_role("menuitem").all_inner_texts())
    page.keyboard.press("Escape")
    return labels


def _money(n):
    return f"${round(n):,}"


# ───────────────────────────── 1. Versions ─────────────────────────────
def test_try_another_version_needs_confirm_and_versions_stay_reachable(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"another version"))
    s = sheet(desktop)
    expect(s).to_contain_text("Make your own version to try changes without touching the main trip?")
    expect(s).to_contain_text("You can compare and switch back anytime.")
    assert plan_json(desktop)["id"] == "china-2026", "opening the sheet must not fork the trip"
    # Cancel leaves everything as it was
    user.click(s.get_by_role("button", name="Cancel"))
    expect(tid(desktop, "sheet")).to_have_count(0)
    assert desktop.evaluate("() => App.store.plans().filter(p => p.variantOf === 'china-2026').length") == 1
    # Create makes the copy
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"another version"))
    user.click(tid(desktop, "version-create"))
    desktop.wait_for_function("() => App.store.active()?.variantOf === 'china-2026'", timeout=4000)
    # Home: the main card says "3 versions" (Dana's + mine); no separate cards
    tid(desktop, "back-home").click()
    card = tid(desktop, "trip-card").filter(has_text="Example Group Trip").first
    expect(card.get_by_test_id("card-versions")).to_have_text(re.compile(r"3 versions"))
    expect(tid(desktop, "trip-card").filter(has_text=re.compile(r"'s version", re.I))).to_have_count(0)
    user.click(card.get_by_test_id("card-versions"))
    expect(tid(desktop, "trip")).to_be_visible()
    s = sheet(desktop)
    expect(s).to_have_attribute("data-sheet", "compare")
    for name in ["Main trip", "Dana", "Alex's version"]:
        expect(s).to_contain_text(name)


def test_travelers_menu_has_no_rename_or_delete(desktop, user):
    open_example(desktop)
    org = _menu_labels(desktop, user)
    for want in [r"Rename", r"another version", r"Delete trip"]:
        assert re.search(want, org), f"organizer menu misses {want}: {org}"
    me_as(desktop, "Bea")  # setup: I'm a traveler
    labels = _menu_labels(desktop, user)
    for gone in [r"Rename", r"Delete trip"]:
        assert not re.search(gone, labels), f"traveler menu shows {gone}: {labels}"
    # audit 3: everyone who can suggest can make their own (private) version
    assert re.search(r"another version", labels), labels
    assert re.search(r"Print", labels) and re.search(r"Compare versions", labels), labels
    assert not re.search(r"Leave trip", labels), "local mode has no 'Leave trip' (nobody to leave)"


# ───────────────────────────── 2. Permissions wording ─────────────────────────────
def test_people_sheet_has_one_approval_switch(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "invite-btn"))
    s = sheet(desktop)
    sw = tid(desktop, "approval-setting")
    expect(sw).to_contain_text("Travelers' changes need my approval")
    expect(sw.get_by_role("switch")).to_be_checked()
    expect(sw).to_contain_text(re.compile(r"suggestions you accept or skip"))
    for old in [r"Who can change", r"Everyone can edit", r"Organizers approve", r"Can edit\b", r"add ideas"]:
        expect(s).not_to_contain_text(re.compile(old))
    user.click(sw)
    desktop.wait_for_function("() => App.store.active().approval === 'everyone'", timeout=3000)
    expect(tid(desktop, "approval-setting").get_by_role("switch")).not_to_be_checked()
    expect(tid(desktop, "approval-setting")).to_contain_text("Off: travelers change the trip directly")
    # a traveler gets one plain sentence instead of a switch they can't use (audit 8)
    user.click(tid(desktop, "approval-setting"))
    desktop.wait_for_function("() => App.store.active().approval === 'organizers'", timeout=3000)
    me_as(desktop, "Bea")
    expect(tid(desktop, "approval-setting")).to_have_count(0)
    expect(tid(desktop, "approval-note")).to_contain_text("approval")


# ───────────────────────────── 3 + 4. Hotels ─────────────────────────────
def test_hotel_empty_state_search_links_and_one_field_add(desktop, user):
    def photon(route):  # the hotel in Lyon, plus a same-name place far away (audit 3: search stays in the stop's area)
        q = urllib.parse.parse_qs(urllib.parse.urlparse(route.request.url).query).get("q", [""])[0].lower()
        if "royal" not in q:
            return route.fallback()
        feats = [("Hotel Le Royal", 45.7575, 4.8320, "France"), ("Hotel Le Royal", 48.85, 2.35, "France")]
        body = {"type": "FeatureCollection", "features": [{"type": "Feature", "geometry": {"type": "Point", "coordinates": [lng, lat]},
                "properties": {"name": n, "city": "Lyon" if lat < 46 else "Paris", "country": c, "osm_value": "hotel"}} for n, lat, lng, c in feats]}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body), headers={"Access-Control-Allow-Origin": "*"})

    desktop.context.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], start="2027-05-01", people=3)
    user.click(tid(desktop, "hotel-row").first)
    s = sheet(desktop)
    expect(tid(desktop, "hotel-empty")).to_contain_text("We don't have a hotel list for Lyon")
    # no sort/filter over an empty list
    expect(s.locator("[data-sort]")).to_have_count(0)
    expect(tid(desktop, "hotel-max")).to_have_count(0)
    booking = tid(desktop, "hotel-search-booking").get_attribute("href")
    google = tid(desktop, "hotel-search-google").get_attribute("href")
    assert "booking.com" in booking and "checkin=2027-05-01" in booking and "checkout=2027-05-03" in booking and "group_adults=3" in booking and "no_rooms=2" in booking, booking
    assert "google.com/travel" in google and "checkin=2027-05-01" in google and "adults=3" in google, google
    expect(s).to_contain_text("＋ Add the hotel you booked")
    form = tid(desktop, "hotel-add-form")
    expect(form.locator("input:not([name=pn])")).to_have_count(1)  # one field for the hotel (+ optional price)
    # pick from place search: the name is filled in, never typed twice
    place = tid(desktop, "hotel-add-place")
    user.type_enter(place, "Hotel Le Royal")
    expect(place).to_have_value("Hotel Le Royal")
    user.fill(tid(desktop, "hotel-add-price"), "120")
    user.click(tid(desktop, "hotel-add-save"))
    desktop.wait_for_function("() => App.store.active().stays[0].hotel?.name === 'Hotel Le Royal'", timeout=3000)
    h = plan_json(desktop)["stays"][0]["hotel"]
    assert h["pn"] == 120 and h["lat"] is not None and abs(h["lat"] - 45.7575) < 0.01, h  # the Lyon hotel, not the one in Paris
    # totals: 120 × 2 nights × 2 rooms (3 travelers) = 480, same as Costs
    user.click(tid(desktop, "hotel-row").first)
    expect(tid(desktop, "hotel-chosen")).to_contain_text("€120 /night per room")  # audit 3: a trip in France is in euros
    expect(tid(desktop, "hotel-chosen").get_by_test_id("hotel-total")).to_have_text("Total for 2 rooms · 2 nights: €480")
    desktop.keyboard.press("Escape")
    user.click(tid(desktop, "cost-pill"))
    expect(tid(desktop, "costs-total")).to_have_text("€480")


def test_hotel_options_show_room_totals_and_rooms_stepper_updates_costs(desktop, user):
    open_example(desktop)  # 5 travelers, plan.rooms = 3
    stop = tid(desktop, "stop").filter(has_text="Guangzhou").first
    user.click(stop.get_by_test_id("hotel-row"))
    expect(tid(desktop, "hotel-rooms")).to_have_text("3")
    opt = tid(desktop, "hotel-option").first
    expect(opt).to_contain_text("/night per room")
    expect(opt.get_by_test_id("hotel-total")).to_contain_text(re.compile(r"Total for 3 rooms · \d+ nights: \$[\d,]+"))
    user.click(opt.get_by_test_id("hotel-choose"))
    user.click(stop.get_by_test_id("hotel-row"))
    nums = desktop.evaluate("""() => { const p = App.store.active(), s = p.stays.find(x => x.name === 'Guangzhou');
        return App.costs.hotelStay(s.hotel, s, p); }""")
    assert nums["rooms"] == 3
    expect(tid(desktop, "hotel-chosen").get_by_test_id("hotel-total")).to_have_text(f"Total for 3 rooms · {nums['nights']} nights: {_money(nums['total'])}")
    user.click(tid(desktop, "hotel-rooms-minus"))
    desktop.wait_for_function("() => App.store.active().rooms === 2", timeout=3000)
    expect(tid(desktop, "hotel-rooms")).to_have_text("2")
    two = nums["pn"] * nums["nights"] * 2
    expect(tid(desktop, "hotel-chosen").get_by_test_id("hotel-total")).to_have_text(f"Total for 2 rooms · {nums['nights']} nights: {_money(two)}")
    line = desktop.evaluate("""() => { const p = App.store.active(), s = p.stays.find(x => x.name === 'Guangzhou');
        return App.costs.model(p).lines.find(l => l.key === 'stay:' + s.id).total; }""")
    assert round(line) == round(two), (line, two)


def test_new_trip_rooms_default_to_half_the_travelers(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], people=5)
    user.click(tid(desktop, "hotel-row").first)
    expect(tid(desktop, "hotel-rooms")).to_have_text("3")


# ───────────────────────────── 5. Stale decisions ─────────────────────────────
def test_past_suggestions_sink_and_can_be_dismissed(desktop, user):
    goto_home(desktop)
    set_today(desktop, "2027-01-08")
    open_example(desktop)
    info = desktop.evaluate("""() => { const p = App.store.active();
        return App.group.open(p).map(s => ({ id: s.id, past: App.decide.isPast(p, s), needs: App.decide.needsMe(p, s) })); }""")
    past = [x["id"] for x in info if x["past"]]
    live = [x for x in info if not x["past"] and x["needs"]]
    assert past, f"expected some suggestions about days before Jan 8: {info}"
    pill = tid(desktop, "decide-pill")
    if live:
        expect(pill).to_contain_text(str(len(live)))
    else:
        expect(pill).to_have_count(0)
    # (with exactly one live item the pill jumps to its inline card, audit 8; open the list directly here)
    desktop.evaluate("() => App.sheets.open('decide')") if len(live) <= 1 else user.click(pill)
    s = sheet(desktop)
    sec = tid(desktop, "decide-past")
    expect(sec).to_contain_text("Past dates")
    expect(sec.get_by_test_id("past-proposal")).to_have_count(len(past))
    # Past ones are at the bottom, after every live card
    order = desktop.evaluate("""() => [...document.querySelectorAll('[data-sheet=decide] [data-testid=proposal], [data-sheet=decide] [data-testid=decide-past]')].map(e => e.dataset.testid)""")
    assert order[-1] == "decide-past", order
    first = sec.get_by_test_id("past-proposal").first
    sid = first.get_attribute("data-sid")
    user.click(first.get_by_test_id("decide-dismiss"))
    desktop.wait_for_function("(sid) => App.store.active().suggestions.find(s => s.id === sid).status === 'declined'", arg=sid, timeout=3000)
    expect(s.get_by_test_id("past-proposal")).to_have_count(len(past) - 1)


# ───────────────────────────── 6. New-trip duplicates ─────────────────────────────
def test_new_trip_search_dedupes_accented_duplicates(desktop, user):
    def photon(route):
        feats = [
            ("Tōkyō", 35.6895, 139.6917, "Japan", "city", "Tokyo"),
            ("Tokyo", 35.6812, 139.7671, "Japan", "city", None),
            ("Tokyo Station", 35.6812, 139.7671, "Japan", "station", None),
            ("Tōkyō", 32.98, -96.5, "United States", "village", None),  # same name far away: a different place, stays
        ]
        body = {"type": "FeatureCollection", "features": [{"type": "Feature", "geometry": {"type": "Point", "coordinates": [lng, lat]},
                "properties": {"name": n, "state": st, "country": c, "osm_value": k}} for n, lat, lng, c, k, st in feats]}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body), headers={"Access-Control-Allow-Origin": "*"})

    desktop.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)
    goto_home(desktop)
    user.click(tid(desktop, "new-trip"))
    place = tid(desktop, "nt-place")
    place.fill("Tokyo")
    opts = desktop.locator(".tb-typeahead.open .opt")
    expect(opts.filter(has_text="Tokyo Station")).to_have_count(1)
    names = [n.strip() for n in desktop.locator(".tb-typeahead.open .opt b").all_inner_texts()]
    near_tokyo = [n for n, lbl in zip(names, desktop.locator(".tb-typeahead.open .opt small").all_inner_texts()) if n in ("Tokyo", "Tōkyō") and "United States" not in lbl]
    assert len(near_tokyo) == 1, names
    assert any("United States" in t for t in opts.all_inner_texts()), "a different place with the same name (far away) stays"


# ───────────────────────────── 7. Costs pill + currency ─────────────────────────────
def test_cost_pill_visible_before_any_price(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], people=2)
    pill = tid(desktop, "cost-pill")
    expect(pill).to_have_text("Costs")
    user.click(pill)
    empty = tid(desktop, "costs-empty")
    expect(empty).to_contain_text("No prices yet")
    expect(empty).to_contain_text(re.compile(r"choose one for each stop", re.I))
    expect(empty).to_contain_text(re.compile(r"fill in Cost", re.I))
    user.click(tid(desktop, "costs-choose-hotel"))
    expect(sheet(desktop)).to_have_attribute("data-sheet", "hotel")


def test_trip_currency_is_display_only(desktop, user):
    open_example(desktop)
    before = plan_json(desktop)
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"rename"))
    s = sheet(desktop)
    cur = tid(desktop, "ts-currency")
    expect(cur).to_have_value("USD")
    expect(tid(desktop, "ts-delete")).to_have_count(1)
    expect(s).to_contain_text("nothing is converted")
    user.select(cur, value="EUR")
    desktop.wait_for_function("() => App.store.active().currency === 'EUR'", timeout=3000)
    desktop.keyboard.press("Escape")
    expect(tid(desktop, "cost-pill")).to_contain_text("€")
    expect(tid(desktop, "cost-pill")).not_to_contain_text("$")
    user.click(tid(desktop, "cost-pill"))
    expect(tid(desktop, "costs-total")).to_contain_text("€")
    after = plan_json(desktop)
    assert [e.get("cost") for e in after["events"]] == [e.get("cost") for e in before["events"]], "amounts must not be converted"
    desktop.keyboard.press("Escape")
    user.click(tid(desktop, "stop").filter(has_text="Guangzhou").first.get_by_test_id("hotel-row"))
    expect(tid(desktop, "hotel-option").first).to_contain_text("€")


# ───────────────────────────── Server: invite words + traveler menu ─────────────────────────────
@pytest.mark.server
def test_online_invite_words_and_traveler_menu(server, new_page):
    from test_server import _invite_url, _join, signup  # same helpers as the server suite

    maya = new_page("maya")
    signup(maya, server, "Maya")
    expect(tid(maya, "home").or_(tid(maya, "new-trip")).first).to_be_visible(timeout=10000)
    maya.keyboard.press("Escape")
    u = User(maya)
    create_trip(u, stops=[("Tokyo", 2)], start="2027-04-01", people=2)
    # People sheet: link roles in the shared words
    u.click(tid(maya, "invite-btn"))
    role = tid(maya, "invite-role")
    assert [o.strip() for o in role.locator("option").all_inner_texts()] == ["Traveler (suggests & votes)", "Viewer (can only view)"]
    expect(tid(maya, "invite-help")).to_contain_text("suggest changes and vote")
    expect(tid(maya, "approval-setting")).to_contain_text("Travelers' changes need my approval")
    tid(maya, "sheet-close").last.click()
    expect(tid(maya, "sheet")).to_have_count(0)
    edit_url = _invite_url(maya, u)
    view_url = _invite_url(maya, u, role="view")

    peek = new_page("peek")
    peek.goto(view_url)
    expect(tid(peek, "join-role")).to_have_text(re.compile(r"You'll be able to view the plan\."), timeout=10000)

    sam = new_page("sam")
    sam.goto(edit_url)
    expect(tid(sam, "join-role")).to_have_text(re.compile(r"You'll be able to suggest changes and vote\."), timeout=10000)
    expect(sam.locator("body")).not_to_contain_text(re.compile(r"edit together|add ideas", re.I))
    _join(sam, edit_url, "Sam")
    su = User(sam)
    labels = _menu_labels(sam, su)
    assert re.search(r"Leave trip", labels), labels
    for gone in [r"Delete trip", r"Rename"]:
        assert not re.search(gone, labels), f"traveler sees {gone}: {labels}"
    assert re.search(r"another version", labels), f"audit 3: travelers can make their own version: {labels}"
    # Maya (owner) still deletes, never "leaves"
    labels = _menu_labels(maya, u)
    assert re.search(r"Delete trip", labels) and not re.search(r"Leave trip", labels), labels
