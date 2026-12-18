"""Audit 6 (UX_AUDIT_6.md) fixes:
1. Place fields: after a pick (Enter or click) the suggestion list closes and stays closed until the person types
   again; a click elsewhere never adds a stop / picks a place (New trip and the shared App.ui.placeSearch).
2. Authors see where their suggestions stand ("Your suggestions": Waiting · Accepted by Alex · Not now by Alex); Home
   shows "1 update" on the trip card.
3. "Any time" activities come first in a day, under one small "Any time" label.
4. Hotel price field uses the trip's currency, no "120" example.
5. Travel mode default by distance (Kyoto → Osaka is a train) and labelled mode buttons.
6. No dead taps: the viewer's back arrow goes to "Shared with you"; the people avatars open People for everyone.
7. After "Suggest these changes to Alex" the button is a disabled "Sent to Alex ✓" until the version changes.
Cosmetic: no nested quotes on version suggestions; the phone Map button sits clear of activity titles; compact
version banner on phones.

Example trip (local mode): Alex (organizer, me by default), Bea, Chen, Dana, Eli; Dana's version skips Shenzhen.
"""
import re
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import (User, create_trip, day_for, goto_home, item, me_as, open_example, open_item, plan_json, sheet,
                      tid, toast)

SHOTS = Path("/private/tmp/claude-501/s/676354305429/scratchpad/agent-h6")


def shot(page, name):
    try:
        SHOTS.mkdir(parents=True, exist_ok=True)
        page.wait_for_timeout(400)
        page.screenshot(path=str(SHOTS / f"{name}.png"))
    except Exception:
        pass


SLOW_GEO = """(ms) => { const o = App.geo.search; App.geo.search = (...a) => new Promise((r) => setTimeout(r, ms)).then(() => o(...a)); }"""


def _open_list(page):
    return page.locator(".tb-typeahead.open")


# ───────────────────────────── 1. Place fields close after a pick ─────────────────────────────
@pytest.mark.parametrize("how", ["enter", "click"])
def test_new_trip_list_closes_after_pick_and_outside_click_adds_nothing(desktop, user, how):
    goto_home(desktop)
    desktop.evaluate(SLOW_GEO, 700)  # SETUP: a real-world slow place search (results arrive after the pick)
    user.click(tid(desktop, "new-trip").first)
    place = tid(desktop, "nt-place")
    for i, city in enumerate(["Kyoto", "Osaka"]):
        place.click()
        place.fill(city)
        opt = desktop.locator(".tb-typeahead.open .opt").filter(has_text=city).first
        expect(opt).to_be_visible()  # local suggestions show at once; the place search is still running
        if how == "enter":
            place.press("Enter")
        else:
            opt.click()
        expect(tid(desktop, "nt-stop")).to_have_count(i + 1)
        expect(_open_list(desktop)).to_have_count(0)
        desktop.wait_for_timeout(1100)  # the slow search answers now: the list must stay closed
        expect(_open_list(desktop)).to_have_count(0)
    shot(desktop, f"1_new_trip_after_pick_{how}")
    # clicking where the list used to be (the dates / people questions) never adds a stop
    desktop.get_by_text("When do you leave?").click()
    desktop.get_by_text("How many people?").click()
    expect(tid(desktop, "nt-stop")).to_have_count(2)
    expect(tid(desktop, "nt-summary")).to_contain_text("Kyoto")
    expect(tid(desktop, "nt-summary")).not_to_contain_text("Prefecture")
    # typing again opens it again
    place.fill("Lis")
    expect(_open_list(desktop)).to_have_count(1)


def test_shared_place_field_closes_after_pick(desktop, user):
    """The item sheet's Place field (App.ui.placeSearch) behaves the same way."""
    open_example(desktop)
    desktop.evaluate(SLOW_GEO, 700)
    day = day_for(desktop, r"Jan 2\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Picnic", wait_suggestions=False)
    s = open_item(user, desktop, "Picnic")
    place = tid(s, "item-place")
    place.click()
    place.fill("Canton Tower")
    opt = desktop.locator(".tb-typeahead.open .opt").first
    expect(opt).to_be_visible(timeout=4000)
    place.press("Enter")
    expect(_open_list(desktop)).to_have_count(0)
    desktop.wait_for_timeout(1000)
    expect(_open_list(desktop)).to_have_count(0)
    ev = next(e for e in plan_json(desktop)["events"] if e["title"] == "Picnic")
    assert ev["lat"] is not None, ev
    # an outside click does nothing to the place
    place.fill("Lou")  # starts a new search…
    desktop.wait_for_timeout(100)
    tid(s, "item-title").click()  # …and the person clicks elsewhere before it answers
    desktop.wait_for_timeout(1200)
    expect(_open_list(desktop)).to_have_count(0)


# ───────────────────────────── 2. Authors learn the outcome ─────────────────────────────
def test_author_sees_status_of_their_suggestions(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    day = day_for(desktop, r"Jan 2\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Nishiki Market", wait_suggestions=False)
    expect(toast(desktop)).to_contain_text("for approval")
    desktop.keyboard.press("Escape")
    # Bea: "Your suggestions" → Waiting for Alex
    pill = tid(desktop, "decide-pill").or_(tid(desktop, "yours-pill")).first
    user.click(pill)
    yours = tid(sheet(desktop), "your-suggestions")
    expect(yours).to_contain_text("Nishiki Market")
    expect(yours).to_contain_text("Waiting for Alex")
    desktop.keyboard.press("Escape")
    # Alex says "Not now"
    me_as(desktop, "Alex")
    user.click(tid(desktop, "decide-pill"))
    card = sheet(desktop).get_by_test_id("proposal").filter(has_text="Nishiki Market").first
    user.click(card.get_by_test_id("decline"))
    desktop.keyboard.press("Escape")
    # Home as Bea: the card says there is news
    desktop.evaluate("() => App.router.go('')")
    expect(tid(desktop, "home")).to_be_visible()
    me_as(desktop, "Bea")
    desktop.evaluate("() => App.home.render(document.querySelector('#s-app'))")
    card = tid(desktop, "trip-card").filter(has_text="Example Group Trip").first
    expect(tid(card, "card-updates")).to_have_text("1 update")
    shot(desktop, "2_home_update")
    user.click(card)
    expect(toast(desktop)).to_contain_text("Alex declined your suggestion")
    # the outcome stays visible, open (not collapsed), with who and when
    pill = tid(desktop, "decide-pill").or_(tid(desktop, "yours-pill")).first
    user.click(pill)
    yours = tid(sheet(desktop), "your-suggestions")
    expect(yours).to_be_visible()
    row = tid(yours, "your-suggestion").filter(has_text="Nishiki Market")
    expect(row).to_be_visible()
    expect(tid(row, "your-status")).to_have_text(re.compile(r"^Not now by Alex · just now$"))
    shot(desktop, "2_your_suggestions_desktop")
    # the toast doesn't come back, and the badge is gone
    desktop.keyboard.press("Escape")
    desktop.evaluate("() => App.router.go('')")
    expect(tid(desktop, "card-updates")).to_have_count(0)


def test_traveler_with_only_own_suggestions_has_a_way_in(mobile):
    """No votes owed, but a suggestion waiting: a 'Your suggestions' pill (not a dead end)."""
    page = mobile
    u = User(page)
    open_example(page)
    me_as(page, "Bea")
    # SETUP: Bea has voted on everything that's open, so nothing needs her
    page.evaluate("""() => { const p = App.store.active(); App.group.open(p).forEach((s) => { if (s.authorId !== 'm_bea') App.group.vote(p.id, s.id, 1); }); }""")
    expect(tid(page, "decide-pill")).to_have_count(0)
    u.type_enter(day_for(page, r"Jan 2\b").get_by_test_id("day-add-input"), "Tea house", wait_suggestions=False)
    pill = tid(page, "yours-pill")
    expect(pill).to_be_visible()
    shot(page, "2_yours_pill_390")
    u.click(pill)
    expect(tid(sheet(page), "your-suggestions")).to_contain_text("Tea house")
    expect(tid(sheet(page), "your-suggestions")).to_contain_text("Waiting for Alex")
    shot(page, "2_your_suggestions_390")


# ───────────────────────────── 3. "Any time" first ─────────────────────────────
def test_any_time_items_come_first_in_a_day(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Kyoto", 2)], start="2027-01-02", people=2)
    add = days_add = tid(desktop, "day").first.get_by_test_id("day-add-input")
    user.type_enter(add, "Dinner in Gion 7pm", wait_suggestions=False)
    user.type_enter(days_add, "Fushimi Inari", wait_suggestions=False)
    user.type_enter(days_add, "Breakfast 8am", wait_suggestions=False)
    day = tid(desktop, "day").first
    titles = [t.strip() for t in day.locator("[data-testid=item] .sp-body b").all_inner_texts()]
    assert titles[0].startswith("Fushimi"), titles
    assert titles[1:] == ["Breakfast", "Dinner in Gion"], titles
    label = tid(day, "any-time-label")
    expect(label).to_have_text("Any time")
    # the label sits above the untimed group, the first timed item after it
    y = lambda loc: loc.bounding_box()["y"]
    assert y(label) < y(item(desktop, "Fushimi")) < y(item(desktop, "Breakfast"))
    shot(desktop, "3_any_time_first")


# ───────────────────────────── 4. Hotel price in the trip's currency ─────────────────────────────
def test_hotel_price_field_uses_trip_currency(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Kyoto", 2)], start="2027-01-02", people=2)
    assert plan_json(desktop)["currency"] == "JPY"
    user.click(tid(desktop, "hotel-row").first)
    form = tid(desktop, "hotel-add-form")
    if not form.count():
        user.click(tid(desktop, "hotel-add-own"))
    price = tid(desktop, "hotel-add-price")
    expect(price).to_have_attribute("placeholder", "per night")
    expect(tid(desktop, "hotel-add-currency")).to_have_text("¥")
    expect(tid(desktop, "hotel-add-form")).to_contain_text("JPY")
    expect(tid(desktop, "hotel-add-form")).not_to_contain_text("120")
    shot(desktop, "4_hotel_price_yen")


# ───────────────────────────── 5. Travel mode ─────────────────────────────
def test_kyoto_to_osaka_defaults_to_train_with_labelled_modes(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Kyoto", 2), ("Osaka", 1)], start="2027-01-02", people=2)
    card = tid(desktop, "travel-card").first
    expect(card).to_contain_text("Train")
    expect(card).not_to_contain_text("Drive")
    modes = desktop.evaluate("""() => { const f = App.newTrip.modeFor, p = (lat, lng) => ({ lat, lng });
        return [f(p(35.0116, 135.7681), p(34.6937, 135.5023)), f(p(35.0116, 135.7681), p(35.0, 135.9)), f(p(35.0116, 135.7681), p(48.8566, 2.3522))]; }""")
    assert modes == ["train", "car", "flight"], modes
    user.click(card.get_by_text(re.compile(r"Kyoto → Osaka")).first)
    s = sheet(desktop)
    btns = tid(s, "item-mode")
    # One app-wide order (audit 10); no Flight between stops under ~100 km apart (Kyoto → Osaka is ~40 km)
    expect(btns).to_have_text([re.compile(w) for w in ["Train", "Bus", "Car", "Ferry"]])
    expect(btns.filter(has_text="Train")).to_have_attribute("aria-pressed", "true")
    shot(desktop, "5_travel_modes")
    user.click(btns.filter(has_text="Bus"))
    desktop.wait_for_function("() => App.store.active().events.some((e) => e.intercity && e.mode === 'bus' && e.title.startsWith('Bus · Kyoto'))")


# ───────────────────────────── 6. No dead taps ─────────────────────────────
@pytest.mark.parametrize("who", ["Bea"])
def test_people_avatars_open_people_for_travelers(mobile, who):
    page = mobile
    open_example(page)
    me_as(page, who)
    User(page).click(tid(page, "invite-btn"))
    s = sheet(page)
    expect(s).to_have_attribute("data-sheet", "people")
    expect(s).to_contain_text("Alex")
    shot(page, "6_people_traveler_390")


_ips = iter(range(1, 10000))


def _own_ip(page):
    n = next(_ips)
    ip = f"10.66.{n // 250}.{n % 250 + 1}"
    page.context.route(re.compile(r".*/api/auth/signup$"), lambda route: route.continue_(headers={**route.request.headers, "x-forwarded-for": ip}))
    return page


@pytest.mark.server
def test_viewer_back_arrow_and_traveler_avatars_are_not_dead(server, new_page):
    from test_server import _invite_url, _join, signup
    maya = _own_ip(new_page("maya"))
    signup(maya, server, "Maya")
    expect(tid(maya, "home").or_(tid(maya, "new-trip")).first).to_be_visible(timeout=10000)
    maya.keyboard.press("Escape")
    mu = User(maya)
    create_trip(mu, stops=[("Kyoto", 2), ("Osaka", 1)], start="2027-01-02", people=3)
    view_url = _invite_url(maya, mu, role="view")
    edit_url = _invite_url(maya, mu)
    # Lee, view only, no account: ‹ goes to "Shared with you" with the trip on it, and back in
    lee = new_page("lee", mobile=True)
    lee.goto(view_url)
    User(lee).click(tid(lee, "join-view"))
    expect(tid(lee, "trip")).to_be_visible(timeout=10000)
    lee.goto(server + "/")  # later: the site root reopens the trip…
    expect(tid(lee, "trip")).to_be_visible(timeout=10000)
    lee.wait_for_timeout(500)
    back = tid(lee, "back-home")
    User(lee).click(back)
    expect(tid(lee, "home")).to_be_visible()
    expect(lee.get_by_role("heading", name="Shared with you")).to_be_visible()
    shot(lee, "6_viewer_home_390")
    User(lee).click(tid(lee, "trip-card").first)
    expect(tid(lee, "trip")).to_be_visible()
    # Lee taps the faces: People, read-only
    User(lee).click(tid(lee, "invite-btn"))
    expect(sheet(lee)).to_have_attribute("data-sheet", "people")
    expect(tid(sheet(lee), "copy-link")).to_have_count(0)
    lee.keyboard.press("Escape")
    # Sam (traveler) taps the faces: People
    sam = _own_ip(new_page("sam", mobile=True))
    _join(sam, edit_url, "Sam")
    User(sam).click(tid(sam, "invite-btn"))
    expect(sheet(sam)).to_have_attribute("data-sheet", "people")
    expect(sheet(sam)).to_contain_text("Maya")
    shot(sam, "6_people_sam_390")


# ───────────────────────────── 7. "Sent to Alex ✓" ─────────────────────────────
@pytest.mark.parametrize("phone", [False, True], ids=["desktop", "phone"])
def test_suggest_button_becomes_sent_until_version_changes(desktop, mobile, phone):
    page = mobile if phone else desktop
    u = User(page)
    open_example(page)
    me_as(page, "Dana")
    page.evaluate("() => App.router.go('trip', 'china-2026-dana')")
    page.wait_for_function("() => App.store.active()?.id === 'china-2026-dana'")
    me_as(page, "Dana")
    bar = tid(page, "version-banner")
    btn = tid(bar, "version-suggest")
    expect(btn).to_have_text("Suggest these changes to Alex")
    if phone:
        h = bar.bounding_box()["height"]
        assert h <= 56, f"version banner is {h}px tall on a phone"
    shot(page, f"7_banner_before_{'390' if phone else 'desktop'}")
    u.click(btn)
    expect(toast(page)).to_contain_text(re.compile(r"Sent \d+ suggestions to Alex"))
    expect(btn).to_have_text("Sent to Alex ✓")
    expect(btn).to_be_disabled()
    shot(page, f"7_banner_sent_{'390' if phone else 'desktop'}")
    # Compare says the same
    u.click(tid(bar, "version-compare"))
    sb = tid(sheet(page), "suggest-version")
    expect(sb).to_have_text("Sent to Alex ✓")
    expect(sb).to_be_disabled()
    page.keyboard.press("Escape")
    # the note on each suggestion has one pair of quotes
    msgs = page.evaluate("() => App.store.get('china-2026').suggestions.filter((s) => s.authorId === 'm_dana').map((s) => s.message || '')")
    mine = [m for m in msgs if m.startswith("From my version")]
    assert mine and all(m.startswith("From my version: Dana") and "“" not in m and "”" not in m for m in mine), msgs
    # a new change in the version → the button is live again
    # (SETUP: in the example data Alex organizes Dana's version too, so add it directly, as Dana would online)
    page.evaluate("""() => { const v = App.store.active(); App.group.direct(() => App.store.addEvent(v.id, { title: 'Night market', date: App.q.days(v)[0], kind: 'activity' })); }""")
    expect(item(page, "Night market")).to_be_visible()
    expect(btn).to_have_text("Suggest these changes to Alex")
    expect(btn).to_be_enabled()


# ───────────────────────────── Cosmetic: the phone Map button ─────────────────────────────
def test_phone_map_button_clear_of_list_content(mobile):
    page = mobile
    open_example(page)
    btn = tid(page, "map-toggle")
    expect(btn).to_be_visible()
    b = btn.bounding_box()
    # out of the way of the titles' column: bottom-right, not centred over the text
    assert b["x"] + b["width"] > 390 - 30 and b["x"] > 390 / 2, b
    # at the end of the list nothing sits under it (bottom padding)
    page.evaluate("() => { const p = document.querySelector('#s-plan'); p.scrollTop = p.scrollHeight; }")
    page.wait_for_timeout(200)
    hits = page.evaluate("""(b) => [...document.querySelectorAll('#s-plan [data-testid=item], #s-plan [data-testid=day-add-input], #s-plan [data-testid=travel-card]')].filter((t) => {
        const r = t.getBoundingClientRect(); return r.height && r.bottom > b.y && r.top < b.y + b.height && r.right > b.x && r.left < b.x + b.width; }).map((t) => t.textContent.trim().slice(0, 40))""", b)
    assert not hits, hits
    shot(page, "c_map_button_390")


# ───────────────────────────── Audit 7 (UX_AUDIT_7.md) ─────────────────────────────
def test_suggestions_pill_label_is_one_word_on_phone(mobile):
    from conftest import open_example, me_as, tid
    open_example(mobile)
    me_as(mobile, "Bea")
    pill = tid(mobile, "yours-pill")
    if pill.count():
        assert "S uggestions" not in pill.inner_text()
        assert re.search(r"\bSuggestions\b", pill.inner_text())


def test_private_version_people_sheet_has_no_invite_or_roles(desktop, user):
    from conftest import open_example, tid, sheet
    open_example(desktop)
    desktop.evaluate("(() => { const v = App.group.createVariant('china-2026', {}); App.store.setActive(v.id); App.router.go('trip', v.id); })()")
    expect(tid(desktop, "trip")).to_be_visible()
    desktop.evaluate("App.sheets.open('people')")
    s = sheet(desktop)
    expect(s.get_by_test_id("people-version")).to_be_visible()
    expect(s.get_by_text(re.compile(r"private version", re.I))).to_be_visible()
    expect(s.get_by_test_id("invite-link")).to_have_count(0)
    expect(s.get_by_test_id("approval-setting")).to_have_count(0)
    expect(s.locator("[data-remove]")).to_have_count(0)


def test_viewers_have_nothing_to_decide(desktop):
    from conftest import open_example
    open_example(desktop)
    n = desktop.evaluate("(() => { const p = App.store.active(); const before = App.decide.count(p); const ro = App.readOnly; App.readOnly = () => true; const after = App.decide.count(p); App.readOnly = ro; return [before, after]; })()")
    assert n[0] > 0 and n[1] == 0, n
