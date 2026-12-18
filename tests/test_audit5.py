"""Audit 5 (UX_AUDIT_5.md) fixes:
1. Compare is no dead end: a version's creator can "Suggest these changes to <organizer>" (Compare + version banner).
2. One per-person definition: everyone sees "your share"; group figures say "average per person".
3. Map suggestion pins: tap opens the suggestion, "Suggested by Bea", never cover stop numbers; during the trip the
   map opens on today.
4. Desktop Home has one "New trip" entry.
5. At most 2 toasts on screen.
6. Wording: "Your version" on Home, "version" (never "copy"), "per person" (never "pp"), empty seats read
   "Traveler 2 · not joined yet" with a neutral avatar.
7. Signed-out trip link / returning browser → "Sign in" tab first.
8. Accessibility: the phone Map/List toggle's name matches its text; Cost and Password have real labels.

Example trip (local mode): Alex (organizer, me by default), Bea, Chen, Dana, Eli; Dana's version skips Shenzhen.
"""
import re
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import (User, create_trip, goto_home, item, me_as, open_example, open_item, plan_json, set_today, sheet,
                      tid, toast)
from test_server import LIVE, _invite_url, _join, signup

SHOTS = Path("/private/tmp/claude-501/s/676354305429/scratchpad/agent-h5")
MONEY = re.compile(r"[$€£¥][\d,]+")


def shot(page, name):
    try:
        SHOTS.mkdir(parents=True, exist_ok=True)
        page.wait_for_timeout(400)  # let sheets/toasts finish sliding in
        page.screenshot(path=str(SHOTS / f"{name}.png"))
    except Exception:
        pass


_ips = iter(range(1, 10000))


def _own_ip(page):
    """Each person signs up from their own address so the suite doesn't hit the server's per-IP sign-up limit."""
    n = next(_ips)
    ip = f"10.55.{n // 250}.{n % 250 + 1}"
    page.context.route(re.compile(r".*/api/auth/signup$"), lambda route: route.continue_(headers={**route.request.headers, "x-forwarded-for": ip}))
    return page


def _as_dana_in_her_version(page):
    """SETUP: I'm Dana (a traveler) on the main trip and in her version, and her version is open."""
    me_as(page, "Dana")
    page.evaluate("() => App.router.go('trip', 'china-2026-dana')")
    page.wait_for_function("() => App.store.active()?.id === 'china-2026-dana'")
    me_as(page, "Dana")
    expect(tid(page, "version-banner")).to_be_visible()


# ───────────────────────────── 1. Compare → suggest a version's changes ─────────────────────────────
@pytest.mark.parametrize("phone", [False, True], ids=["desktop", "phone"])
def test_version_creator_suggests_its_changes_from_compare(desktop, mobile, phone):
    page = mobile if phone else desktop
    u = User(page)
    open_example(page)
    root_before = plan_json(page)
    _as_dana_in_her_version(page)
    # The banner offers it too
    expect(tid(page, "version-suggest")).to_have_text("Suggest these changes to Alex")
    shot(page, f"1_version_banner_{'390' if phone else 'desktop'}")
    u.click(tid(page, "version-compare"))
    s = sheet(page)
    # The intro says exactly what's possible here
    expect(tid(s, "compare-intro")).to_contain_text("Suggest these changes to Alex")
    expect(tid(s, "compare-intro")).not_to_contain_text("from the main trip")
    btn = tid(s, "suggest-version")
    expect(btn).to_have_count(1)
    expect(btn).to_have_text("Suggest these changes to Alex")
    expect(tid(s, "use-version")).to_have_count(0)  # Dana doesn't organize the main trip
    shot(page, f"1_compare_suggest_{'390' if phone else 'desktop'}")
    u.click(btn)
    t = toast(page)
    expect(t).to_contain_text(re.compile(r"Sent \d+ suggestions to Alex"))
    n = int(re.search(r"Sent (\d+)", t.inner_text()).group(1))
    root = page.evaluate("() => JSON.parse(JSON.stringify(App.store.get('china-2026')))")
    mine = [x for x in root["suggestions"] if x["authorId"] == "m_dana" and x["status"] == "open" and "From my version" in (x.get("message") or "")]
    assert len(mine) == n, (n, [x["type"] for x in mine])
    types = [x["type"] for x in mine]
    assert any(x["type"] == "add_event" and x["data"]["title"].startswith("Lamma Island") for x in mine), types
    assert "remove_event" in types, types  # Shenzhen's activities aren't in Dana's version
    ideas = [x["data"]["title"] for x in mine if x["type"] == "idea"]
    assert ideas == ["Dana's version: skip Shenzhen, +1 night in Hong Kong"], ideas
    # Nothing changed on the main trip itself: they're suggestions
    assert [s_["name"] for s_ in root["stays"]] == [s_["name"] for s_ in root_before["stays"]]
    assert len(root["events"]) == len(root_before["events"])
    # Sending again isn't possible (audit 6: the button becomes a disabled "Sent to Alex ✓"), and nothing duplicates
    expect(tid(sheet(page), "suggest-version")).to_have_text("Sent to Alex ✓")
    expect(tid(sheet(page), "suggest-version")).to_be_disabled()
    # View → the main trip's To decide
    page.get_by_test_id("toast").filter(has_text=re.compile(r"Sent \d+")).get_by_test_id("toast-action").click()
    page.wait_for_function("() => App.store.active()?.id === 'china-2026' && App.sheets.current()?.id === 'decide'")
    expect(sheet(page)).to_contain_text("Lamma Island")
    expect(sheet(page)).to_contain_text("skip Shenzhen, +1 night in Hong Kong")
    shot(page, f"1_sent_to_decide_{'390' if phone else 'desktop'}")


def test_organizer_keeps_use_this_version(desktop, user):
    open_example(desktop)  # Alex organizes
    user.click(tid(desktop, "trip-menu"))
    user.click(desktop.get_by_role("menuitem", name=re.compile("compare", re.I)))
    s = sheet(desktop)
    expect(tid(s, "use-version")).to_have_count(1)
    expect(tid(s, "suggest-version")).to_have_count(0)
    expect(tid(s, "compare-intro")).to_contain_text("“Use this version” makes the main trip follow it")
    expect(tid(s, "compare-intro")).not_to_contain_text("Suggest")


def test_traveler_without_own_version_is_not_promised_anything(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")  # Dana's version isn't Bea's: nothing to send, no "Use this version"
    desktop.evaluate("() => App.sheets.open('compare')")
    s = sheet(desktop)
    expect(tid(s, "suggest-version")).to_have_count(0)
    expect(tid(s, "use-version")).to_have_count(0)
    expect(tid(s, "compare-intro")).to_contain_text("Alex picks the one the trip will follow")


@pytest.mark.server
def test_online_member_sends_version_changes_to_organizer(server, new_page):
    maya = _own_ip(new_page("maya"))
    signup(maya, server, "Maya")
    expect(tid(maya, "home").or_(tid(maya, "new-trip")).first).to_be_visible(timeout=10000)
    maya.keyboard.press("Escape")
    mu = User(maya)
    create_trip(mu, stops=[("Lisbon", 2), ("Porto", 2)], start="2027-05-14", people=2)
    url = _invite_url(maya, mu)
    sam = _own_ip(new_page("sam", mobile=True))
    _join(sam, url, "Sam")
    su = User(sam)
    root_id = plan_json(sam)["id"]
    su.click(tid(sam, "trip-menu"))
    su.click(sam.get_by_role("menuitem", name=re.compile("private version", re.I)))
    expect(tid(sam, "version-private")).to_contain_text("Only you can see your version")
    su.click(tid(sam, "version-create"))
    sam.wait_for_function("(r) => App.store.active()?.variantOf === r", arg=root_id, timeout=10000)
    su.type_enter(tid(sam, "day").first.get_by_test_id("day-add-input"), "Pastéis de Belém", wait_suggestions=False)
    expect(item(sam, "Pastéis de Belém")).to_be_visible()
    sug = tid(sam, "version-suggest")
    expect(sug).to_have_text("Suggest these changes to Maya")
    shot(sam, "1_online_sam_banner_390")
    su.click(sug)
    expect(toast(sam)).to_contain_text("Sent 1 suggestion to Maya")
    shot(sam, "1_online_sam_sent_390")
    # Maya gets it on her main trip, live
    expect(maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Pastéis de Belém")).to_be_visible(timeout=LIVE)
    expect(tid(maya, "decide-pill")).to_contain_text("1")
    shot(maya, "1_online_maya_receives_desktop")
    # View → Sam's main trip, To decide
    sam.get_by_test_id("toast").filter(has_text="Sent 1").get_by_test_id("toast-action").click()
    sam.wait_for_function("(r) => App.store.active()?.id === r && App.sheets.current()?.id === 'decide'", arg=root_id)
    expect(sheet(sam)).to_contain_text("Pastéis de Belém")
    # Home: Sam's card names his version instead of counting the main trip ("2 versions")
    sam.keyboard.press("Escape")
    tid(sam, "back-home").click()
    expect(tid(sam, "card-versions")).to_have_text(re.compile(r"Your version"))
    shot(sam, "6_home_your_version_390")


# ───────────────────────────── 2. One per-person definition ─────────────────────────────
def test_compare_shows_your_share_and_labels_the_average(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    open_item(user, desktop, "Zhangjiajie West → Guangzhou")
    user.click(tid(desktop, "rsvp-me"))  # Bea is out of something costed: her share ≠ the average
    desktop.keyboard.press("Escape")
    pill = tid(desktop, "cost-pill")
    expect(pill).to_contain_text("your share")
    mine = MONEY.search(pill.inner_text()).group(0)
    desktop.evaluate("() => App.sheets.open('compare')")
    s = sheet(desktop)
    main = s.locator(".cv-col").first.get_by_test_id("version-cost")
    expect(main).to_contain_text(mine)
    expect(main).to_contain_text("your share")
    for c in s.get_by_test_id("version-cost").all():
        txt = c.inner_text()
        # every "per person" figure says it's the average
        assert txt.count("per person") == txt.count("average per person"), txt
    shot(desktop, "2_compare_your_share_desktop")
    # Costs sheet: the big group figure is labelled as the average
    desktop.keyboard.press("Escape")
    user.click(pill)
    expect(sheet(desktop).get_by_text(re.compile(r"average per person · 5 travelers"))).to_be_visible()
    shot(desktop, "2_costs_average_desktop")


def test_solo_header_says_total(desktop, user):
    """A solo trip's header shows the trip total (viewers' 'average per person' is covered online in test_audit3_plan)."""
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], people=1)
    user.type_enter(tid(desktop, "day").first.get_by_test_id("day-add-input"), "Bouchon dinner", wait_suggestions=False)
    open_item(user, desktop, "Bouchon dinner")
    user.fill(tid(desktop, "item-cost"), "30")
    desktop.keyboard.press("Escape")
    expect(tid(desktop, "cost-pill")).to_have_text(re.compile(r"[$€]30\s*total"))


def test_phone_compare_labels(mobile):
    open_example(mobile)
    mobile.evaluate("() => App.sheets.open('compare')")
    s = sheet(mobile)
    expect(s.get_by_test_id("version-cost").first).to_contain_text("your share")
    expect(s.get_by_text(re.compile(r"average per person")).first).to_be_visible()
    shot(mobile, "2_compare_390")


# ───────────────────────────── 3. Map suggestion pins ─────────────────────────────
def _map_ready(page):
    page.wait_for_function("() => App.tripmap.debug().ready && App.tripmap.debug().sugs > 0", timeout=20000)


def test_map_suggestion_pin_opens_the_suggestion_on_phone(mobile, muser):
    set_today(mobile, "2027-01-07")  # Day 11: Harbin, where Bea's hotpot suggestion is
    goto_home(mobile)
    open_example(mobile)
    muser.tap(tid(mobile, "map-toggle"))
    _map_ready(mobile)
    mobile.wait_for_timeout(800)
    dbg = mobile.evaluate("() => App.tripmap.debug()")
    # During the trip the map opens on today, not on the whole country
    assert dbg["day"] == "2027-01-07", dbg
    assert dbg["zoom"] >= 8, f"map should open on today's place, zoom={dbg['zoom']}"
    pin = mobile.locator("[data-testid=map-suggestion][data-sid=sug_s1]")
    expect(pin).to_have_attribute("aria-label", "Suggested by Bea: Hotpot dinner")
    expect(pin).to_have_attribute("title", "Suggested by Bea: Hotpot dinner")
    shot(mobile, "3_map_today_390")
    muser.tap(pin)
    s = sheet(mobile)
    expect(s).to_be_visible()
    card = s.locator("[data-sid=sug_s1]")
    expect(card).to_have_class(re.compile(r"sg-focus"))
    expect(card).to_be_in_viewport()
    expect(card).to_contain_text("Hotpot dinner")
    shot(mobile, "3_map_pin_opens_suggestion_390")


@pytest.mark.parametrize("phone", [False, True], ids=["desktop", "phone"])
def test_suggestion_pins_never_cover_stop_numbers(desktop, mobile, phone):
    page = mobile if phone else desktop
    open_example(page)
    if phone:
        tid(page, "map-toggle").click()
    _map_ready(page)
    # wait until the camera has settled (fly/fit animations), then for markers to be repositioned
    page.wait_for_function("() => !App.tripmap.debug().moving", timeout=15000)
    page.wait_for_timeout(300)
    page.wait_for_function("() => !App.tripmap.debug().moving", timeout=15000)
    # Stop pins sit above suggestion pins, and every stop number is the topmost thing at its centre
    covered = page.evaluate("""() => [...document.querySelectorAll('.tm-stop-pin')].filter((b) => {
        const r = b.getBoundingClientRect(); if (!r.width) return false;
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
        const top = document.elementFromPoint(x, y);
        return top && top.closest('.tm-sug');
      }).map((b) => b.textContent)""")
    assert covered == [], f"stop numbers covered by suggestion pins: {covered}"
    zs = page.evaluate("""() => ({ stop: +getComputedStyle(document.querySelector('.tm-stop').closest('.maplibregl-marker')).zIndex,
                                    sug: +getComputedStyle(document.querySelector('.tm-sug')).zIndex })""")
    assert zs["stop"] > zs["sug"], zs
    shot(page, f"3_map_overview_{'390' if phone else 'desktop'}")


def test_map_opens_on_whole_trip_before_the_trip(mobile):
    set_today(mobile, "2026-12-17")
    goto_home(mobile)
    open_example(mobile)
    tid(mobile, "map-toggle").click()
    mobile.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    assert mobile.evaluate("() => App.tripmap.debug().day") is None


# ───────────────────────────── 4. Desktop Home: one "New trip" ─────────────────────────────
def test_desktop_home_has_one_new_trip_entry(desktop):
    goto_home(desktop)
    expect(tid(desktop, "trip-card").first).to_be_visible()
    visible = [b for b in desktop.get_by_role("button", name=re.compile(r"new trip", re.I)).all() if b.is_visible()]
    assert len(visible) == 1, f"expected one visible 'New trip' entry, got {len(visible)}"
    expect(tid(desktop, "new-trip")).to_be_visible()
    shot(desktop, "4_home_desktop")


# ───────────────────────────── 5. Toasts ─────────────────────────────
def test_no_more_than_two_toasts(desktop, user):
    open_example(desktop)
    desktop.evaluate("App.ui.toast('One'); App.ui.toast('Two'); App.ui.toast('Three'); App.ui.toast('Four')")
    expect(desktop.get_by_test_id("toast")).to_have_count(2)
    expect(desktop.get_by_test_id("toast").last).to_have_text("Four")
    expect(desktop.get_by_test_id("toast").first).to_have_text("Three")


def test_quick_adds_do_not_pile_up_toasts(mobile, muser):
    goto_home(mobile)
    create_trip(muser, stops=[("Rome", 2)])
    box = tid(mobile, "day").first.get_by_test_id("day-add-input")
    for t in ["Ponte walk", "Aperitivo", "Gelato", "Night tram"]:
        muser.type_enter(box, t, wait_suggestions=False)
    n = mobile.get_by_test_id("toast").count()
    assert n <= 2, n
    shot(mobile, "5_toasts_390")


# ───────────────────────────── 6. Wording ─────────────────────────────
def test_home_names_your_version_and_dialog_says_version(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Paris", 2)], people=2)
    user.click(tid(desktop, "trip-menu"))
    user.click(desktop.get_by_role("menuitem", name=re.compile("private version", re.I)))
    s = sheet(desktop)
    expect(s).to_contain_text("Make your own version")
    expect(s).not_to_contain_text(re.compile(r"\bcopy\b", re.I))
    user.click(tid(desktop, "version-create"))
    desktop.wait_for_function("() => !!App.store.active()?.variantOf")
    tid(desktop, "back-home").click()
    card = tid(desktop, "trip-card").filter(has_text="Paris")
    expect(card.get_by_test_id("card-versions")).to_have_text("🔀 Your version")
    # The example shows whose version it is, not a count that includes the main trip
    ex = tid(desktop, "trip-card").filter(has_text="Example Group Trip")
    expect(ex.get_by_test_id("card-versions")).to_have_text("🔀 Dana's version")
    shot(desktop, "6_home_versions_desktop")


def test_per_person_spelled_out_in_the_list(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Rome", 2)], people=3)
    user.type_enter(tid(desktop, "day").first.get_by_test_id("day-add-input"), "Colosseum", wait_suggestions=False)
    open_item(user, desktop, "Colosseum")
    user.fill(tid(desktop, "item-cost"), "18")
    desktop.keyboard.press("Escape")
    it = item(desktop, "Colosseum")
    expect(it).to_contain_text(re.compile(r"18 per person"))
    expect(it).not_to_contain_text(re.compile(r"\bpp\b"))
    shot(desktop, "6_per_person_desktop")


@pytest.mark.parametrize("phone", [False, True], ids=["desktop", "phone"])
def test_empty_seats_read_not_joined_yet(desktop, mobile, phone):
    page = mobile if phone else desktop
    u = User(page)
    goto_home(page)
    create_trip(u, stops=[("Rome", 2)], people=3)
    u.type_enter(tid(page, "day").first.get_by_test_id("day-add-input"), "Colosseum", wait_suggestions=False)
    open_item(u, page, "Colosseum")
    s = sheet(page)
    u.fill(tid(page, "item-cost"), "18")
    # Audit 12: local mode has no joining, so a seat is just "Traveler 2"
    expect(s).to_contain_text("Traveler 2")
    expect(s).not_to_contain_text("not joined")
    page.keyboard.press("Escape")
    head = tid(page, "trip-head")
    expect(head).not_to_contain_text("T2")
    expect(head.locator(".gp-av.pending")).to_have_count(2)
    u.click(tid(page, "cost-pill"))
    s = sheet(page)
    row = tid(s, "costs-person").filter(has_text="Traveler 2")
    expect(row).not_to_contain_text("not joined")
    expect(s).not_to_contain_text("You (you)")
    expect(row.locator(".gp-av.pending")).to_have_count(1)
    expect(s).not_to_contain_text("T2")
    shot(page, f"6_not_joined_costs_{'390' if phone else 'desktop'}")


# ───────────────────────────── 7. Sign in first for returning people ─────────────────────────────
def _selected_tab(page):
    tab = page.locator("[role=tab][aria-selected=true]")
    expect(tab).to_have_count(1, timeout=10000)
    return tab.inner_text()


@pytest.mark.server
def test_signed_out_trip_link_defaults_to_sign_in(server, new_page):
    p = new_page("returning")
    p.goto(server + "/#/trip/some-trip-id")
    assert _selected_tab(p) == "Sign in"
    expect(tid(p, "auth-name")).to_be_hidden()
    expect(tid(p, "auth-submit")).to_have_text("Sign in")
    shot(p, "7_trip_link_signin_desktop")
    m = new_page("returning-phone", mobile=True)
    m.goto(server + "/#/trip/some-trip-id")
    assert _selected_tab(m) == "Sign in"
    shot(m, "7_trip_link_signin_390")


@pytest.mark.server
def test_root_create_account_first_unless_signed_in_before(server, new_page):
    p = new_page("first-time")
    p.goto(server + "/")
    assert _selected_tab(p) == "Create account"
    p2 = new_page("came-back")
    p2.add_init_script("localStorage.setItem('tripboard.lastUser', JSON.stringify({id: 'u_x', email: 'maya@example.test', name: 'Maya'}))")
    p2.goto(server + "/")
    assert _selected_tab(p2) == "Sign in"
    expect(tid(p2, "auth-email")).to_have_value("maya@example.test")


# ───────────────────────────── 8. Accessibility ─────────────────────────────
def test_phone_map_toggle_name_matches_text(mobile, muser):
    open_example(mobile)
    t = tid(mobile, "map-toggle")
    expect(mobile.get_by_role("button", name="Map", exact=True)).to_have_count(1)
    expect(t).to_have_accessible_name("Map")
    expect(t).to_contain_text("Map")
    muser.tap(t)
    expect(t).to_contain_text("List")
    expect(t).to_have_accessible_name("List")
    expect(mobile.get_by_role("button", name="List", exact=True)).to_have_count(1)


UNLABELLED_JS = """(root) => [...(root || document).querySelectorAll('input:not([type=hidden]), select, textarea')]
  .filter((el) => el.offsetParent !== null || el.getClientRects().length)
  .filter((el) => !(el.labels && el.labels.length) && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby'))
  .map((el) => el.outerHTML.slice(0, 120))"""


def test_item_fields_have_labels(desktop, user):
    open_example(desktop)
    s = open_item(user, desktop, "Canton Tower")
    expect(s.get_by_label("Cost")).to_have_attribute("data-testid", "item-cost")
    bad = desktop.evaluate(UNLABELLED_JS)
    assert bad == [], bad
    desktop.keyboard.press("Escape")
    for sid in ["people", "costs", "trip-settings"]:
        desktop.evaluate(f"() => App.sheets.open('{sid}')")
        expect(sheet(desktop)).to_be_visible()
        desktop.wait_for_timeout(200)
        bad = desktop.evaluate(UNLABELLED_JS)
        assert bad == [], (sid, bad)
        desktop.keyboard.press("Escape")
    stay = desktop.evaluate("() => App.store.active().stays[0].id")
    desktop.evaluate("(id) => App.sheets.open('hotel', { stayId: id })", stay)
    expect(sheet(desktop)).to_be_visible()
    desktop.wait_for_timeout(300)
    bad = desktop.evaluate(UNLABELLED_JS)
    assert bad == [], ("hotel", bad)


def test_new_trip_fields_have_labels(desktop, user):
    goto_home(desktop)
    user.click(tid(desktop, "new-trip"))
    expect(tid(desktop, "nt-place")).to_be_visible()
    user.type_enter(tid(desktop, "nt-place"), "Rome")
    bad = desktop.evaluate(UNLABELLED_JS)
    assert bad == [], bad


@pytest.mark.server
def test_password_has_a_label(server, new_page):
    p = new_page("a11y")
    p.goto(server + "/")
    expect(p.get_by_label("Password", exact=True)).to_have_attribute("data-testid", "auth-password")
    bad = p.evaluate(UNLABELLED_JS)
    assert bad == [], bad
