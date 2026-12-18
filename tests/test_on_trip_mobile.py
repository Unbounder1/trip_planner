"""F. On the trip (phone) + general mobile checks: Today card first, directions, local script, quick change, offline,
no horizontal overflow, map toggle, sheets usable."""
import re

import pytest
from playwright.sync_api import expect

from conftest import (INDEX_URL, MOBILE, User, create_trip, day_for, goto_home, item, no_h_overflow, open_example,
                      plan_json, set_today, sheet, tid, toast)

pytestmark = pytest.mark.mobile
CJK = re.compile(r"[一-鿿]")
MAPS = re.compile(r"https?://([a-z0-9-]+\.)*(google\.[a-z.]+/maps|maps\.google\.[a-z.]+|maps\.apple\.com|goo\.gl|amap\.com|map\.baidu\.com|openstreetmap\.org)")


def _block_maps(page):
    page.context.route(MAPS, lambda r: r.fulfill(status=200, content_type="text/html", body="<p>maps</p>"))


def test_f1_today_card_first_on_phone(mobile, muser):
    """F1: during the trip, opening it on a phone shows Today first: next item, Directions, tonight's hotel."""
    set_today(mobile, "2027-01-02")
    goto_home(mobile)
    open_example(mobile)
    card = tid(mobile, "today-card")
    expect(card).to_be_visible()
    expect(card).to_be_in_viewport()
    box = card.bounding_box()
    first_stop = tid(mobile, "stop").first.bounding_box()
    assert box["y"] < first_stop["y"], "Today card must come before the stops"
    assert box["y"] < MOBILE["height"] / 2, f"Today card should be at the top (y={box['y']})"
    expect(card).to_contain_text(re.compile(r"Chen Clan|Shamian|Beijing Road"))
    expect(card.get_by_role("link", name=re.compile("directions", re.I)).or_(card.get_by_role("button", name=re.compile("directions", re.I))).first).to_be_visible()
    expect(card).to_contain_text(re.compile(r"hotel|tonight", re.I))


def test_f1_directions_one_tap(mobile, muser):
    set_today(mobile, "2027-01-02")
    goto_home(mobile)
    _block_maps(mobile)
    open_example(mobile)
    d = tid(mobile, "today-card").get_by_role("link", name=re.compile("directions", re.I)).or_(
        tid(mobile, "today-card").get_by_role("button", name=re.compile("directions", re.I))).first
    href = d.get_attribute("href") or ""
    with muser.budget("today's directions on mobile"):
        if href:
            with mobile.context.expect_page(timeout=5000) as pop:
                muser.tap(d)
            url = pop.value.url
        else:
            muser.tap(d)
            url = (mobile.evaluate("() => window.__opened") or [""])[-1]
    assert MAPS.search(url or href), f"Directions should open a maps app/site, got {url or href!r}"


def test_f1_no_today_card_outside_trip(mobile):
    set_today(mobile, "2026-11-01")
    goto_home(mobile)
    open_example(mobile)
    expect(tid(mobile, "today-card")).to_have_count(0)


def test_f1_today_card_desktop_too(desktop):
    set_today(desktop, "2027-01-08")
    goto_home(desktop)
    open_example(desktop)
    expect(tid(desktop, "today-card")).to_be_visible()
    expect(tid(desktop, "today-card")).to_contain_text(re.compile(r"Saint Sophia|Ice and Snow"))


def test_f2_local_script_for_driver(mobile, muser):
    """F2: a place with a local name (e.g. 陶陶居) shows it in Chinese characters to show a driver."""
    goto_home(mobile)
    open_example(mobile)
    stop = tid(mobile, "stop").filter(has_text="Guangzhou").first
    muser.tap(stop.get_by_test_id("guide-link"))
    card = sheet(mobile).locator("*", has=mobile.get_by_test_id("guide-add")).filter(has_text="Tao Tao Ju").last
    expect(card).to_be_visible()
    muser.tap(card.get_by_test_id("guide-add"))
    muser.tap(mobile.get_by_role("menuitem").first)  # the day picker
    mobile.keyboard.press("Escape")
    muser.tap(item(mobile, "Tao Tao Ju").locator("b").first)
    s = sheet(mobile)
    expect(s).to_be_visible()
    shown = s.inner_text() + " " + " ".join(s.locator("input, textarea").evaluate_all("els => els.map(e => e.value)"))
    assert CJK.search(shown), "the local-script name (陶陶居) should be visible in the item sheet"


def test_f3_quick_change_move_dinner_on_phone(mobile, muser):
    """F3: running late → move an item to another day from the phone (item sheet 'Move to…'). ≤ 3 taps."""
    goto_home(mobile)
    open_example(mobile)
    it = item(mobile, "Evening dim sum")
    it.scroll_into_view_if_needed()
    with muser.budget("move an item to another day (mobile)"):
        muser.tap(it)
        sel = tid(mobile, "item-day")
        sel = sel if sel.evaluate("e => e.tagName") == "SELECT" else sel.locator("select").first
        lbl = next(o for o in sel.locator("option").all_inner_texts() if re.search(r"Jan\s*2\b", o))
        muser.select(sel, label=lbl)
        muser.tap(tid(mobile, "sheet-close"))
    ev = [e for e in plan_json(mobile)["events"] if e["title"] == "Evening dim sum"][0]
    assert ev["date"] == "2027-01-02"


def test_f4_works_offline(mobile, muser):
    """F4: no network (CDNs, tiles, geocoder unreachable) → plan still renders and edits save locally."""
    goto_home(mobile)
    mobile.context.set_offline(True)
    mobile.reload()
    open_example(mobile)
    expect(tid(mobile, "stop").first).to_be_visible()
    day = day_for(mobile, r"Jan\s*2\b")
    muser.type_enter(day.get_by_test_id("day-add-input"), "Offline noodle shop", wait_suggestions=False)
    expect(day.get_by_test_id("item").filter(has_text="Offline noodle shop")).to_have_count(1)
    mobile.reload()
    expect(item(mobile, "Offline noodle shop")).to_have_count(1)
    mobile.context.set_offline(False)


# ───────────── general mobile ─────────────
@pytest.mark.parametrize("where", ["home", "trip", "trip+sheet", "new-trip"])
def test_mobile_no_horizontal_overflow(mobile, muser, where):
    goto_home(mobile)
    if where == "new-trip":
        muser.tap(mobile.locator("[data-testid=new-trip]").or_(mobile.get_by_role("button", name=re.compile("new trip", re.I))).first)
        expect(tid(mobile, "nt-place")).to_be_visible()
    if where.startswith("trip"):
        open_example(mobile)
        expect(tid(mobile, "stop").first).to_be_visible()
    if where == "trip+sheet":
        muser.tap(tid(mobile, "cost-pill"))
        expect(sheet(mobile)).to_be_visible()
        mobile.wait_for_timeout(400)
        sb = sheet(mobile).bounding_box()
        assert sb["x"] >= -1 and sb["x"] + sb["width"] <= MOBILE["width"] + 1, f"sheet off-screen: {sb}"
    mobile.wait_for_timeout(300)
    no_h_overflow(mobile)


def test_mobile_map_toggle(mobile, muser):
    """Phone: plan full width, floating Map button → full-screen map with a 'List' button."""
    goto_home(mobile)
    open_example(mobile)
    toggle = tid(mobile, "map-toggle")
    expect(toggle).to_be_visible()
    expect(toggle).to_contain_text(re.compile("map", re.I))
    plan = tid(mobile, "plan")
    assert plan.bounding_box()["width"] >= MOBILE["width"] - 2, "plan should be full width on phone"
    muser.tap(toggle)
    m = tid(mobile, "map")
    expect(m).to_be_visible()
    mb = m.bounding_box()
    assert mb["width"] >= MOBILE["width"] - 2 and mb["height"] >= MOBILE["height"] * 0.6, f"map should be full screen: {mb}"
    expect(toggle).to_contain_text(re.compile("list", re.I))
    muser.tap(toggle)
    expect(toggle).to_contain_text(re.compile("map", re.I))
    expect(tid(mobile, "stop").first).to_be_visible()


def test_mobile_sheet_usable(mobile, muser):
    """Phone sheets are bottom sheets that fit the screen, scroll and close."""
    goto_home(mobile)
    open_example(mobile)
    muser.tap(item(mobile, "Shamian Island"))
    s = sheet(mobile)
    expect(s).to_be_visible()
    mobile.wait_for_timeout(400)  # let the slide-up animation finish
    b = s.bounding_box()
    assert b["width"] <= MOBILE["width"] + 1 and b["x"] >= -1, f"sheet wider than screen: {b}"
    assert b["y"] + b["height"] <= MOBILE["height"] + 2, f"sheet extends below the screen: {b}"
    t = tid(mobile, "item-title")
    t = t if t.evaluate("e => e.tagName") in ("INPUT", "TEXTAREA") else t.locator("input").first
    expect(t).to_be_visible()
    expect(tid(mobile, "item-delete")).to_be_attached()
    tid(mobile, "item-delete").scroll_into_view_if_needed()
    expect(tid(mobile, "item-delete")).to_be_in_viewport()
    muser.tap(tid(mobile, "sheet-close"))
    expect(s).to_have_count(0)


def test_mobile_header_fits(mobile):
    goto_home(mobile)
    open_example(mobile)
    head = mobile.get_by_test_id("trip-head")
    for t in ["trip-menu", "cost-pill", "invite-btn"]:
        expect(tid(mobile, t)).to_be_visible()
        bb = tid(mobile, t).bounding_box()
        assert bb["x"] + bb["width"] <= MOBILE["width"] + 1, f"{t} is cut off: {bb}"
    assert head.bounding_box()["height"] < 200


def test_mobile_create_trip(mobile, muser):
    goto_home(mobile)
    create_trip(muser, stops=[("Tokyo", 3)], start="2027-04-01")
    expect(tid(mobile, "stop")).to_have_count(1)
    no_h_overflow(mobile)


def test_esc_closes_sheet_desktop(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "cost-pill"))
    expect(sheet(desktop)).to_be_visible()
    user.key("Escape")
    expect(sheet(desktop)).to_have_count(0)


def test_desktop_layout_plan_and_map_side_by_side(desktop):
    open_example(desktop)
    p, m = tid(desktop, "plan").bounding_box(), tid(desktop, "map").bounding_box()
    assert m["x"] > p["x"] + p["width"] - 5, "map should be to the right of the plan"
    assert 0.35 <= m["width"] / 1440 <= 0.6, f"map pane should be ~45% wide, got {m['width']}"
    expect(tid(desktop, "map-toggle")).to_be_hidden()
