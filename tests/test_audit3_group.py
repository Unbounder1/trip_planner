"""Audit 3 (UX_AUDIT_3.md) fixes, group side: own versions for everyone (#2, #3), view-only links without an account (#4),
hotel panel that always resolves + area-limited "add your own" (#8), natural suggestion sentences in To decide (#12) and
the trip currency picked from the first stop's country (#12).

Local-mode tests use the example trip (Alex = organizer; Bea, Chen, Dana, Eli = travelers) or a fresh trip.
Tests marked `server` run against a real Tripboard server (fixture `server`).
Set TB_SHOTS=<dir> to save screenshots of the main screens.
"""
import json
import os
import re
import urllib.parse

import pytest
from playwright.sync_api import expect

from conftest import (User, create_trip, goto_home, me_as, menu_item, open_example, plan_json, sheet, tid)

SHOTS = os.environ.get("TB_SHOTS")


def shot(page, name):
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        page.wait_for_timeout(450)  # let sheets finish sliding in
        page.screenshot(path=os.path.join(SHOTS, name + ".png"))


def _menu_labels(page, user):
    user.click(tid(page, "trip-menu"))
    labels = " | ".join(page.get_by_role("menuitem").all_inner_texts())
    page.keyboard.press("Escape")
    return labels


def _toasts(page):
    return " | ".join(page.get_by_test_id("toast").all_inner_texts())


# ───────────────────────────── 1. Own versions for everyone ─────────────────────────────
def test_traveler_makes_a_private_version_and_stays_themselves(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")  # setup: I'm a traveler
    root_before = desktop.evaluate("() => JSON.stringify(App.store.get('china-2026'))")
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"private version"))
    s = sheet(desktop)
    expect(s).to_contain_text("Make your own version to try changes without touching the main trip?")
    expect(tid(desktop, "version-private")).to_contain_text("Only you can see your version")
    shot(desktop, "version_confirm_desktop")
    user.click(tid(desktop, "version-create"))
    desktop.wait_for_function("() => App.store.active()?.variantOf === 'china-2026'", timeout=4000)
    p = plan_json(desktop)
    ms = p["members"]
    assert ms[0]["id"] == "m_bea" and ms[0]["role"] == "organizer", ms[0]
    assert [m["id"] for m in ms].count("m_bea") == 1, "no second Bea"
    assert all(m["role"] != "organizer" for m in ms[1:]), "everyone else is a guest in my copy"
    assert "m_alex" in [m["id"] for m in ms], "the organizer is still on the trip (as a guest)"
    assert p["suggestions"] == [], "pending suggestions and votes stay with the main trip"
    assert desktop.evaluate("() => App.group.meId(App.store.active())") == "m_bea", "I'm still me"
    assert p["name"] == "Bea's version"
    expect(tid(desktop, "decide-pill")).to_have_count(0)
    expect(tid(desktop, "version-banner")).to_contain_text("your version")
    # in my own copy I'm the organizer: I can rename it
    assert re.search(r"Rename", _menu_labels(desktop, user))
    # the main trip is untouched (no log entry either)
    assert desktop.evaluate("() => JSON.stringify(App.store.get('china-2026'))") == root_before


def test_home_duplicate_by_a_traveler_keeps_their_seat(desktop, user):
    open_example(desktop)
    me_as(desktop, "Chen")
    tid(desktop, "back-home").click()
    card = tid(desktop, "trip-card").filter(has_text="Example Group Trip").first
    user.click(card.locator("[data-act=more]"))
    user.click(menu_item(desktop, r"Duplicate"))
    expect(tid(desktop, "toast").last).to_contain_text("only you can see")
    copy = desktop.evaluate("() => App.store.plans().find(p => /\\(copy\\)$/.test(p.name))")
    assert copy and not copy.get("variantOf"), copy
    assert copy["members"][0]["id"] == "m_chen" and copy["members"][0]["role"] == "organizer"
    assert copy["suggestions"] == []
    assert desktop.evaluate("(id) => App.group.meId(App.store.get(id))", copy["id"]) == "m_chen"


def test_deleting_my_version_is_calm_and_has_no_false_error(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"private version"))
    user.click(tid(desktop, "version-create"))
    desktop.wait_for_function("() => App.store.active()?.variantOf === 'china-2026'", timeout=4000)
    vid = plan_json(desktop)["id"]
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"Delete trip"))
    modal = desktop.locator(".tb-modal").last
    expect(modal).to_contain_text("Delete your version?")
    expect(modal).to_contain_text("Only you could see it")
    expect(modal).not_to_contain_text("everyone")
    user.click(modal.get_by_role("button", name=re.compile(r"^Delete$")))
    expect(tid(desktop, "home")).to_be_visible()
    expect(tid(desktop, "toast").filter(has_text="Trip deleted")).to_have_count(1)
    desktop.wait_for_timeout(400)
    assert "isn't available" not in _toasts(desktop), _toasts(desktop)
    assert not desktop.evaluate("(id) => !!App.store.get(id)", vid)


# ───────────────────────────── 4. Suggestion sentences in To decide ─────────────────────────────
def test_to_decide_reads_as_natural_sentences(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    stop = tid(desktop, "stop").first
    name = plan_json(desktop)["stays"][0]["name"]
    stop.locator("button[data-act=nights][data-d='1']").click()
    desktop.evaluate("() => App.sheets.open('decide')")  # the pill counts only what needs me; open the sheet directly
    s = sheet(desktop)
    mine = s.get_by_test_id("proposal").filter(has_text=f"{name}'s dates")
    expect(mine).to_contain_text(re.compile(rf"You suggest changing {re.escape(name)}'s dates to \w+ \d+"))
    text = s.inner_text()
    assert not re.search(r"\bwants\b|You want|the stop ", text), text
    me_as(desktop, "Alex")
    desktop.evaluate("() => App.sheets.open('decide')")
    s = sheet(desktop)
    expect(s.get_by_test_id("proposal").filter(has_text=f"{name}'s dates")).to_contain_text(f"Bea suggests changing {name}'s dates to")
    expect(s.get_by_test_id("proposal").filter(has_text=re.compile(r"suggests adding")).first).to_be_visible()
    shot(desktop, "to_decide_desktop")


# ───────────────────────────── 5. Currency from the first stop ─────────────────────────────
@pytest.mark.parametrize("city,cur,sym", [("Lisbon", "EUR", "€"), ("Tokyo", "JPY", "¥"), ("Atlantis Bay", "USD", "$")])
def test_new_trip_currency_follows_first_stop(desktop, user, city, cur, sym):
    goto_home(desktop)
    create_trip(user, stops=[(city, 2)], start="2027-05-14", people=2)
    assert plan_json(desktop)["currency"] == cur
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"rename"))
    expect(tid(desktop, "ts-currency")).to_have_value(cur)  # still editable in Rename & dates
    desktop.keyboard.press("Escape")
    user.click(tid(desktop, "hotel-row").first)
    expect(tid(desktop, "hotel-add-form")).to_contain_text(sym)


# ───────────────────────────── 3. Hotels: add your own stays in the stop's area ─────────────────────────────
def test_hotel_add_your_own_searches_only_near_the_stop(desktop, user):
    seen = []

    def photon(route):
        seen.append(route.request.url)
        feats = [("The Yeatman", 41.1336, -8.6131, "Portugal"), ("Yeatman Road", 45.0, -79.0, "Canada")]
        body = {"type": "FeatureCollection", "features": [{"type": "Feature", "geometry": {"type": "Point", "coordinates": [lng, lat]},
                "properties": {"name": n, "country": c, "osm_value": "hotel"}} for n, lat, lng, c in feats]}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body), headers={"Access-Control-Allow-Origin": "*"})

    goto_home(desktop)
    create_trip(user, stops=[("Porto", 2)], start="2027-05-14", people=2)
    desktop.context.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)
    user.click(tid(desktop, "hotel-row").first)
    place = tid(desktop, "hotel-add-place")
    place.click()
    place.fill("Yeatman")
    opts = desktop.locator(".tb-typeahead.open .opt")
    expect(opts.filter(has_text="The Yeatman")).to_have_count(1)
    expect(opts.filter(has_text="Canada")).to_have_count(0)
    assert any("bbox=" in u and "lat=41.15" in u for u in seen), seen


# ───────────────────────────── Server: versions, view-only links, hotels ─────────────────────────────
_ips = iter(range(1, 10000))


def _own_ip(page):
    """Each person signs up from their own address (as in real life), so this file's sign-ups don't use up the
    server's per-IP sign-up limit for the rest of the suite (the server trusts X-Forwarded-For from localhost)."""
    n = next(_ips)
    ip = f"10.33.{n // 250}.{n % 250 + 1}"
    page.context.route(re.compile(r".*/api/auth/signup$"), lambda route: route.continue_(headers={**route.request.headers, "x-forwarded-for": ip}))
    return page


def _online_trip(server, new_page, stops=(("Lisbon", 2), ("Porto", 2)), people=2):
    from test_server import signup
    maya = _own_ip(new_page("maya"))
    signup(maya, server, "Maya")
    expect(tid(maya, "home").or_(tid(maya, "new-trip")).first).to_be_visible(timeout=10000)
    maya.keyboard.press("Escape")
    u = User(maya)
    create_trip(u, stops=list(stops), start="2027-05-14", people=people)
    return maya, u


@pytest.mark.server
def test_online_member_version_is_private_and_keeps_identity(server, new_page):
    from test_server import _invite_url, _join
    maya, u = _online_trip(server, new_page)
    url = _invite_url(maya, u)
    sam = _own_ip(new_page("sam", mobile=True))
    _join(sam, url, "Sam")
    su = User(sam)
    # a pending suggestion on the main trip (must not travel into the copy)
    su.type_enter(tid(sam, "day").first.get_by_test_id("day-add-input"), "Fado night", wait_suggestions=False)
    expect(maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Fado night")).to_be_visible(timeout=8000)
    root_id = plan_json(sam)["id"]
    labels = _menu_labels(sam, su)
    assert re.search(r"private version", labels), labels
    su.click(tid(sam, "trip-menu"))
    su.click(menu_item(sam, r"private version"))
    expect(tid(sam, "version-private")).to_be_visible()
    shot(sam, "version_confirm_mobile")
    su.click(tid(sam, "version-create"))
    sam.wait_for_function("(r) => App.store.active()?.variantOf === r && App.sync.role(App.store.active().id) === 'owner'", arg=root_id, timeout=10000)
    sam.wait_for_function("() => App.sync.status === 'saved'", timeout=10000)
    p = plan_json(sam)
    me = sam.evaluate("() => App.auth.user.id")
    ms = p["members"]
    assert ms[0].get("userId") == me and ms[0]["role"] == "organizer", ms
    assert sum(1 for m in ms if m.get("userId")) == 1, "only Sam is linked in his copy"
    assert len(ms) == 2, [m["name"] for m in ms]
    assert [m["name"] for m in ms].count("Sam") == 1, "no 'Sam (not joined)' duplicate"
    assert p["suggestions"] == []
    expect(tid(sam, "decide-pill")).to_have_count(0)
    su.click(tid(sam, "invite-btn"))
    s = sheet(sam)
    expect(s).to_contain_text("You")
    expect(s).to_contain_text("Organizer")
    shot(sam, "version_people_mobile")
    sam.keyboard.press("Escape")
    # private: Maya's server list doesn't have it
    ids = maya.evaluate("async () => (await (await fetch('/api/plans')).json()).plans.map(p => p.id)")
    assert p["id"] not in ids and root_id in ids, ids
    # deleting it: no "for everyone", no false "That trip isn't available"
    su.click(tid(sam, "trip-menu"))
    su.click(menu_item(sam, r"Delete trip"))
    modal = sam.locator(".tb-modal").last
    expect(modal).to_contain_text("Delete your version?")
    expect(modal).not_to_contain_text("everyone")
    su.click(modal.get_by_role("button", name=re.compile(r"^Delete$")))
    expect(tid(sam, "home")).to_be_visible()
    sam.wait_for_timeout(500)
    assert "isn't available" not in _toasts(sam), _toasts(sam)
    # the main trip is still there for Sam, with his suggestion
    expect(tid(sam, "trip-card")).to_have_count(1)


@pytest.mark.server
def test_view_only_link_opens_without_an_account(server, new_page):
    from test_server import _invite_url
    maya, u = _online_trip(server, new_page, stops=(("Lisbon", 2),))
    url = _invite_url(maya, u, role="view")
    lee = _own_ip(new_page("lee", mobile=True))
    lee.goto(url)
    expect(tid(lee, "join-role")).to_contain_text("view the plan", timeout=10000)
    view = tid(lee, "join-view")
    expect(view).to_have_text("View the trip")
    expect(tid(lee, "join-save")).to_have_text("Create an account to save it to your trips")
    shot(lee, "viewer_landing_mobile")
    User(lee).click(view)
    expect(tid(lee, "trip")).to_be_visible(timeout=10000)
    assert lee.evaluate("() => App.readOnly(App.store.active())")
    assert lee.evaluate("() => !App.auth.user")
    expect(tid(lee, "stop").first).to_be_visible()
    expect(tid(lee, "day-add-input")).to_have_count(0)
    expect(tid(lee, "anon-bar")).to_contain_text("View only")
    shot(lee, "viewer_anon_trip_mobile")
    # Maya's edit reaches Lee when the tab refreshes (every ~20 s, or when Lee comes back to the tab)
    u.type_enter(tid(maya, "day").first.get_by_test_id("day-add-input"), "Tram 28", wait_suggestions=False)
    maya.wait_for_function("() => App.sync.status === 'saved'", timeout=8000)
    lee.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")
    expect(tid(lee, "item").filter(has_text="Tram 28")).to_be_visible(timeout=8000)
    # a reload keeps the view (same tab)
    lee.reload()
    expect(tid(lee, "trip")).to_be_visible(timeout=10000)
    expect(tid(lee, "item").filter(has_text="Tram 28")).to_be_visible()
    # nothing reached the server from Lee
    assert maya.evaluate("async () => (await (await fetch('/api/plans/' + App.store.active().id + '/people')).json()).people.length") == 1
    # "Save to my trips" → create an account → the trip is in Lee's trips (view only)
    User(lee).click(tid(lee, "anon-save"))
    from test_server import _fill_signup
    _fill_signup(lee, "Lee")
    expect(tid(lee, "trip")).to_be_visible(timeout=10000)
    lee.wait_for_function("() => typeof App !== 'undefined' && !!App.auth?.user && App.sync?.role?.(App.store.active()?.id) === 'viewer'", timeout=10000)
    expect(tid(lee, "anon-bar")).to_have_count(0)


@pytest.mark.server
def test_view_only_link_desktop_and_reopen_after_not_now(server, new_page):
    from test_server import _invite_url
    maya, u = _online_trip(server, new_page, stops=(("Lisbon", 2),))
    url = _invite_url(maya, u, role="view")
    lee = new_page("lee")
    lee.goto(url)
    expect(tid(lee, "join-view")).to_be_visible(timeout=10000)
    shot(lee, "viewer_landing_desktop")
    lee.get_by_role("button", name=re.compile(r"^Not now")).click()
    expect(tid(lee, "auth-email")).to_be_visible()
    expect(tid(lee, "join-role")).to_have_count(0)
    # same tab, same link again: the invite comes back (no manual reload)
    lee.goto(url)
    expect(tid(lee, "join-role")).to_be_visible(timeout=6000)
    tid(lee, "join-view").click()
    expect(tid(lee, "trip")).to_be_visible(timeout=10000)
    expect(tid(lee, "anon-bar")).to_be_visible()
    shot(lee, "viewer_anon_trip_desktop")


@pytest.mark.server
@pytest.mark.parametrize("mode", ["hang", "error"])
def test_hotel_heading_resolves_when_hotel_api_is_slow_or_down(server, new_page, mode):
    maya, u = _online_trip(server, new_page, stops=(("Lisbon", 2),))

    def hotels(route):
        if mode == "error":
            route.fulfill(status=500, body="{}", content_type="application/json")
        # "hang": never answer

    maya.route(re.compile(r".*/api/hotels\?.*"), hotels)
    u.click(tid(maya, "hotel-row").first)
    empty = tid(maya, "hotel-empty")
    expect(empty).to_contain_text("We don't have a hotel list for Lisbon", timeout=6000)
    expect(empty).not_to_contain_text("Looking for hotels")
    expect(tid(maya, "hotel-search-booking")).to_be_visible()
    expect(tid(maya, "hotel-add-form")).to_be_visible()
    if mode == "hang":
        shot(maya, "hotel_empty_desktop")
