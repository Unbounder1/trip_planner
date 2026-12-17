"""Audit 2 (UX_AUDIT_2.md) fixes on the plan side: RSVP feedback, phone header, version banner, on-trip folding and
countdown, calm suggestion cards with one Accept style, place search limited to the stop's area, one add flow.

Example trip: Alex (organizer, me by default), Bea, Chen, Dana, Eli. Dec 28, 2026 – Jan 13, 2027. Approval mode is on,
so Bea's plan changes become suggestions.
"""
import json
import re
import urllib.parse

import pytest
from playwright.sync_api import expect

from conftest import (MOBILE, User, create_trip, day_for, goto_home, item, me_as, open_example, open_item, plan_json,
                      set_today, sheet, tid, toast)


# ───────────────────────────── 1. RSVP ─────────────────────────────
def _event(page, title):
    return next(e for e in plan_json(page)["events"] if e["title"] == title)


@pytest.mark.parametrize("phone", [False, True], ids=["desktop", "phone"])
def test_rsvp_updates_instantly_and_is_not_a_suggestion(desktop, mobile, phone):
    page = mobile if phone else desktop
    u = User(page)
    open_example(page)
    me_as(page, "Bea")  # a traveler: plan changes go for approval
    n_sugs = len(plan_json(page)["suggestions"])
    s = open_item(u, page, "Beijing Road")
    banner = tid(s, "suggest-banner")
    expect(banner).to_have_text("Changes to the plan go to Alex for approval. Whether you're going is saved right away.")
    me = tid(s, "rsvp-me")
    expect(me).to_have_attribute("aria-pressed", "true")
    u.click(me)
    # the open sheet shows it at once (no reload, no focus change needed)
    expect(tid(sheet(page), "rsvp-me")).to_have_attribute("aria-pressed", "false", timeout=1500)
    expect(tid(sheet(page), "rsvp-me")).to_contain_text("out")
    expect(toast(page)).to_contain_text(re.compile(r"you're out", re.I))
    # saved directly, never as a suggestion
    assert (_event(page, "Beijing Road").get("rsvp") or {}).get("m_bea") == "no"
    assert len(plan_json(page)["suggestions"]) == n_sugs, "an RSVP must not create a suggestion"
    # the plan list behind the sheet shows it too
    expect(item(page, "Beijing Road")).to_contain_text("You're out")
    # tapping again toggles back (no stale state)
    u.click(tid(sheet(page), "rsvp-me"))
    expect(tid(sheet(page), "rsvp-me")).to_have_attribute("aria-pressed", "true", timeout=1500)
    assert (_event(page, "Beijing Road").get("rsvp") or {}).get("m_bea") in (None, "going")
    assert len(plan_json(page)["suggestions"]) == n_sugs


def test_rsvp_by_organizer_also_instant(desktop, user):
    open_example(desktop)
    s = open_item(user, desktop, "Beijing Road")
    expect(tid(s, "suggest-banner")).to_have_count(0)
    user.click(tid(s, "rsvp-me"))
    expect(tid(sheet(desktop), "rsvp-me")).to_have_attribute("aria-pressed", "false", timeout=1500)


# ───────────────────────────── 2. Phone header ─────────────────────────────
def test_phone_header_people_and_title_visible(mobile):
    goto_home(mobile)
    open_example(mobile)
    head = tid(mobile, "trip-head")
    inv = tid(mobile, "invite-btn")
    expect(inv).to_be_visible()
    bb = inv.bounding_box()
    assert bb["width"] >= 40 and bb["height"] >= 40, f"people/Invite hit target too small: {bb}"
    assert bb["x"] + bb["width"] <= MOBILE["width"], f"people/Invite cut off: {bb}"
    expect(inv.locator(".gp-av").first).to_be_visible()  # the avatars actually show
    # the trip name is fully visible (not "Exa…")
    name = tid(mobile, "trip-name")
    expect(name).to_be_visible()
    fits = name.evaluate("e => e.scrollWidth <= e.clientWidth + 1")
    assert fits, "trip name is truncated in the phone header"
    assert name.bounding_box()["width"] >= 180
    # every clickable thing in the header is a real target
    small = head.evaluate("""h => [...h.querySelectorAll('button, a, input, [role=button]')]
        .filter(e => e.offsetParent !== null)
        .map(e => { const r = e.getBoundingClientRect(); return { t: e.dataset.testid || e.className || e.tagName, w: r.width, h: r.height, r: r.right }; })
        .filter(r => r.w < 28 || r.h < 28 || r.r > innerWidth + 1)""")
    assert not small, f"header controls too small or cut off: {small}"
    assert head.bounding_box()["height"] <= 130
    inv.click()
    expect(sheet(mobile)).to_be_visible()


def test_desktop_header_unchanged_one_row(desktop):
    goto_home(desktop)
    open_example(desktop)
    assert tid(desktop, "trip-head").bounding_box()["height"] <= 66
    expect(tid(desktop, "invite-btn")).to_contain_text("Invite")
    expect(tid(desktop, "invite-btn").locator(".gp-av").first).to_be_visible()


# ───────────────────────────── 3. Version banner ─────────────────────────────
def test_version_banner_and_back_to_main(desktop, user):
    open_example(desktop)
    expect(tid(desktop, "version-banner")).to_be_hidden()
    vid = desktop.evaluate("() => App.store.plans().find(p => p.variantOf === 'china-2026')?.id")
    assert vid, "the example should have Dana's version"
    desktop.evaluate("(id) => App.router.go('trip', id)", vid)  # setup: open the version
    bar = tid(desktop, "version-banner")
    expect(bar).to_be_visible()
    expect(bar).to_contain_text("You're looking at Dana's version")
    user.click(tid(bar, "version-compare"))
    expect(sheet(desktop)).to_have_attribute("data-sheet", "compare")
    user.key("Escape")
    user.click(tid(bar, "version-back"))
    desktop.wait_for_function("() => App.store.active()?.id === 'china-2026'")
    expect(tid(desktop, "version-banner")).to_be_hidden()


def test_version_banner_phone(mobile):
    goto_home(mobile)
    open_example(mobile)
    vid = mobile.evaluate("() => App.store.plans().find(p => p.variantOf === 'china-2026')?.id")
    mobile.evaluate("(id) => App.router.go('trip', id)", vid)
    bar = tid(mobile, "version-banner")
    expect(bar).to_be_visible()
    expect(tid(bar, "version-back")).to_be_visible()
    assert bar.bounding_box()["x"] + bar.bounding_box()["width"] <= MOBILE["width"] + 1


# ───────────────────────────── 4. On the trip ─────────────────────────────
def _route_bottom(page):
    return page.locator(".sp-route").bounding_box()["y"] + page.locator(".sp-route").bounding_box()["height"]


def test_during_trip_past_days_fold(mobile):
    set_today(mobile, "2027-01-03")
    goto_home(mobile)
    open_example(mobile)
    expect(tid(mobile, "today-card")).to_be_visible()
    earlier = tid(mobile, "earlier-days")
    expect(earlier).to_be_visible()
    expect(earlier).to_contain_text("Earlier days")
    expect(earlier).to_contain_text("(6)")
    expect(mobile.locator('[data-testid=day][data-date="2026-12-28"]')).to_have_count(0)
    expect(mobile.locator('[data-testid=day][data-date="2027-01-02"]')).to_have_count(0)
    first_day = tid(mobile, "day").first
    assert first_day.get_attribute("data-date") == "2027-01-03", "today should be the first day listed"
    # unfold / fold
    earlier.click()
    expect(mobile.locator('[data-testid=day][data-date="2026-12-28"]')).to_have_count(1)
    tid(mobile, "earlier-days").click()
    expect(mobile.locator('[data-testid=day][data-date="2026-12-28"]')).to_have_count(0)


def test_see_day_lands_below_sticky_strip(mobile):
    set_today(mobile, "2027-01-03")
    goto_home(mobile)
    open_example(mobile)
    tid(mobile, "see-day").click()
    day = mobile.locator('[data-testid=day][data-date="2027-01-03"]')
    mobile.wait_for_timeout(900)  # smooth scroll
    top = day.bounding_box()["y"]
    assert top >= _route_bottom(mobile) - 2, f"day header hidden under the sticky route strip: day y={top}, strip bottom={_route_bottom(mobile)}"
    assert top < MOBILE["height"] / 2
    expect(day.locator(".sp-day-h")).to_be_in_viewport()


def test_before_trip_countdown_and_preview(desktop):
    set_today(desktop, "2026-12-17")
    goto_home(desktop)
    open_example(desktop)
    expect(tid(desktop, "today-card")).to_have_count(0)
    card = tid(desktop, "countdown-card")
    expect(card).to_be_visible()
    expect(card).to_contain_text("Trip starts in 11 days")
    expect(tid(desktop, "earlier-days")).to_have_count(0)
    tid(card, "preview-day1").click()
    # Audit 3 #11: "Preview Day 1" shows the real Today card for Day 1 (tagged Preview); its "See day" goes to the day.
    pv = tid(desktop, "today-card")
    expect(pv).to_have_attribute("data-preview", "1")
    expect(pv).to_contain_text("Day 1")
    tid(pv, "see-day").click()
    desktop.wait_for_timeout(900)
    day = desktop.locator('[data-testid=day][data-date="2026-12-28"]')
    expect(day.locator(".sp-day-h")).to_be_in_viewport()
    assert day.bounding_box()["y"] >= _route_bottom(desktop) - 2


def test_after_trip_finished_no_fold(desktop):
    set_today(desktop, "2027-02-01")
    goto_home(desktop)
    open_example(desktop)
    expect(tid(desktop, "finished-card")).to_contain_text("Trip finished")
    expect(tid(desktop, "finished-card")).to_contain_text(re.compile("see the whole plan", re.I))
    expect(tid(desktop, "earlier-days")).to_have_count(0)
    expect(tid(desktop, "today-card")).to_have_count(0)
    expect(desktop.locator('[data-testid=day][data-date="2026-12-28"]')).to_have_count(1)


# ───────────────────────────── 5. Suggestions look calm; one Accept style ─────────────────────────────
def _rgb(s):
    return tuple(int(x) for x in re.findall(r"\d+", s)[:3])


def test_suggestion_card_is_calm_and_accept_is_shared(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    day = day_for(desktop, r"Jan\s*9\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Ice lantern walk", wait_suggestions=False)
    prop = day.get_by_test_id("proposal").filter(has_text="Ice lantern walk").first
    expect(prop).to_be_visible()
    expect(prop.get_by_test_id("proposal-by")).to_have_text("Suggested by you")
    me_as(desktop, "Alex")
    prop = day.get_by_test_id("proposal").filter(has_text="Ice lantern walk").first
    expect(prop.get_by_test_id("proposal-by")).to_have_text("Suggested by Bea")
    style = prop.evaluate("e => { const c = getComputedStyle(e); return { bg: c.backgroundColor, os: c.outlineStyle, oc: c.outlineColor }; }")
    r, g, b = _rgb(style["bg"])
    assert min(r, g, b) >= 245, f"suggestion background should be white/light gray, got {style['bg']}"
    assert style["os"] == "dashed", style
    # Bea's colour is red: the dashed border may be her colour but nothing is filled red
    acc = prop.get_by_test_id("accept")
    expect(acc).to_have_class(re.compile(r"\bgp-accept\b"))
    expect(prop.get_by_test_id("decline")).to_have_class(re.compile(r"\bgp-decline\b"))
    # the shared class defines the look (same as the To decide sheet uses)
    same = desktop.evaluate("""() => { const b = document.createElement('button'); b.className = 'gp-accept'; document.body.appendChild(b);
        const a = getComputedStyle(b).backgroundColor; b.remove();
        return [a, getComputedStyle(document.querySelector('[data-testid=proposal] [data-testid=accept]')).backgroundColor]; }""")
    assert same[0] == same[1], f"inline Accept differs from .gp-accept: {same}"
    ar, ag, ab = _rgb(same[0])
    assert not (ar > 180 and ag < 120 and ab < 120), f"Accept must not be red: {same[0]}"
    user.click(acc)
    expect(day.get_by_test_id("item").filter(has_text="Ice lantern walk")).to_have_count(1)


# ───────────────────────────── 6. Place search near the stop ─────────────────────────────
def _install_far_and_dupes(page, seen):
    """Photon stub for 'Gonpachi': two copies in Tokyo 300 m apart, one in Vermont, one far in Japan."""
    def handler(route):
        url = route.request.url
        seen.append(url)
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("q", [""])[0].lower()
        if "gonpachi" not in q:
            return route.fallback()
        feats = [
            (139.7268, 35.6566, "Gonpachi", "restaurant", "Tokyo"),
            (139.7290, 35.6580, "Gonpachi", "restaurant", "Tokyo"),          # same place, other OSM object
            (-72.5778, 44.2601, "Gonpachi", "restaurant", "Vermont"),         # other side of the world
            (135.5023, 34.6937, "Gonpachi Osaka", "restaurant", "Osaka"),    # 400 km away
            (139.7000, 35.6900, "Gonpachi Shibuya", "restaurant", "Tokyo"),
        ]
        body = {"type": "FeatureCollection", "features": [
            {"type": "Feature", "geometry": {"type": "Point", "coordinates": [lng, lat]},
             "properties": {"name": n, "city": city, "country": "Somewhere", "osm_value": k}} for lng, lat, n, k, city in feats]}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body), headers={"Access-Control-Allow-Origin": "*"})
    page.context.route(re.compile(r"https://photon\.komoot\.io/.*"), handler)


def test_day_add_search_is_limited_to_the_stop(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 3)], start="2027-04-01", people=2)
    seen = []
    _install_far_and_dupes(desktop, seen)
    box = tid(desktop, "day").first.get_by_test_id("day-add-input")
    box.click()
    box.fill("Dinner at Gonpachi")
    dd = tid(desktop, "add-dropdown")
    expect(dd.get_by_test_id("add-option").first).to_be_visible()
    expect(dd).not_to_contain_text("Searching places")
    names = [t.strip() for t in dd.get_by_test_id("add-option").locator("b").all_inner_texts()]
    assert names.count("Gonpachi") == 1, f"duplicates within 2 km should merge: {names}"
    assert "Gonpachi Shibuya" in names
    assert "Gonpachi Osaka" not in names, names
    assert not any("Vermont" in t for t in dd.get_by_test_id("add-option").all_inner_texts())
    assert any("bbox=" in u and "lat=35.68" in u for u in seen), "search should be restricted to the stop's area"
    # a far city name gives no far-away place (free text still works)
    box.fill("Paris")
    expect(dd).not_to_contain_text("Searching places")
    desktop.wait_for_timeout(400)
    expect(dd.get_by_test_id("add-option")).to_have_count(0)
    box.press("Enter")
    expect(item(desktop, "Paris")).to_be_visible()


def test_item_place_search_is_limited_to_the_stop(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 3)], start="2027-04-01", people=2)
    user.type_enter(tid(desktop, "day").first.get_by_test_id("day-add-input"), "Dinner with friends", wait_suggestions=False)
    seen = []
    _install_far_and_dupes(desktop, seen)
    s = open_item(user, desktop, "Dinner with friends")
    place = tid(s, "item-place")
    place.fill("Gonpachi")
    opts = s.locator(".tb-typeahead.open .opt")
    expect(opts.first).to_be_visible()
    desktop.wait_for_timeout(300)
    texts = opts.all_inner_texts()
    names = [t.strip() for t in opts.locator("b").all_inner_texts()]
    assert names.count("Gonpachi") == 1, texts
    assert not any("Vermont" in t or "Osaka" in t for t in texts), texts


# ───────────────────────────── 7. One add flow ─────────────────────────────
def test_guide_has_no_second_add_box(desktop, user):
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Guangzhou").first
    user.click(stop.get_by_test_id("guide-link"))
    s = sheet(desktop)
    expect(s.get_by_test_id("guide-add").first).to_be_visible()  # "＋ Add" on cards stays
    expect(s.get_by_test_id("guide-add-input")).to_have_count(0)
    expect(s.get_by_test_id("guide-add-something")).to_have_count(0)


def test_stop_without_guide_points_to_day_list(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], start="2027-04-01", people=2)
    user.click(tid(desktop, "guide-link"))
    s = sheet(desktop)
    expect(s.get_by_test_id("guide-add-input")).to_have_count(0)
    ptr = s.get_by_test_id("guide-goto-add")
    expect(ptr).to_contain_text("Add things from your day list")
    user.click(ptr)
    expect(tid(desktop, "sheet")).to_have_count(0)
    desktop.wait_for_function("() => document.activeElement?.dataset?.testid === 'day-add-input'", timeout=3000)
