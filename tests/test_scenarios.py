"""The 8 scenario walk-throughs from USE_CASES.md (local-mode versions; the multi-device parts are in test_server.py)."""
import re

import pytest
from playwright.sync_api import expect

from conftest import (open_compare, open_item, User, create_trip, day_for, goto_home, item, me_as, menu_item, open_example, plan_json,
                      set_today, sheet, tid, toast)

pytestmark = pytest.mark.scenario


def test_s1_maya_builds_tokyo_trip(desktop, user):
    """1. Home → New trip → Tokyo 3, Kyoto 2, people → Plan with both stops, a train, 'Choose a hotel' on each →
    teamLab on day 2 → Invite."""
    goto_home(desktop)
    with user.budget("scenario 1: build Tokyo+Kyoto trip", 9):
        create_trip(user, stops=[("Tokyo", 3), ("Kyoto", 2)], start="2027-04-01", people=None)
    stops = tid(desktop, "stop")
    expect(stops).to_have_count(2)
    for s in range(2):
        expect(stops.nth(s).get_by_test_id("hotel-row")).to_contain_text(re.compile(r"choose a hotel", re.I))
    card = tid(desktop, "travel-card").first
    expect(card).to_contain_text(re.compile(r"train|🚄|🚆", re.I))
    day2 = tid(desktop, "day").nth(1)
    with user.budget("add an activity to a day"):
        user.type_enter(day2.get_by_test_id("day-add-input"), "teamLab")
        expect(day2.get_by_test_id("item").filter(has_text="teamLab")).to_have_count(1)
    with user.budget("invite: open people sheet", 1):
        user.click(tid(desktop, "invite-btn"))
        expect(sheet(desktop)).to_be_visible()
    expect(sheet(desktop)).to_contain_text(re.compile(r"invite|link|server", re.I))


def test_s2_sam_weighs_in_local(desktop, user):
    """2 (local part). As a traveler: banner/pill 'N to decide' → vote → 'I'm out' on a dinner → idea 'Sumo practice?' on a day."""
    open_example(desktop)
    me_as(desktop, "Chen")  # setup: Chen plays Sam (traveler)
    expect(tid(desktop, "decide-pill")).to_contain_text(re.compile(r"\d"))
    user.click(tid(desktop, "decide-pill"))
    hotpot = sheet(desktop).get_by_test_id("proposal").filter(has_text="Hotpot").first
    with user.budget("vote"):
        user.click(hotpot.get_by_test_id("vote-up"))
    desktop.wait_for_function("() => App.store.active().suggestions.find(s => s.id === 'sug_s1').votes.m_chen === 1", timeout=3000)
    user.key("Escape")
    open_item(user, desktop, "Evening dim sum")
    user.click(tid(desktop, "rsvp-me"))
    user.key("Escape")
    ev = [e for e in plan_json(desktop)["events"] if e["title"] == "Evening dim sum"][0]
    assert (ev.get("rsvp") or {}).get("m_chen") == "no", "RSVP is personal and must not need approval"
    day = day_for(desktop, r"Jan\s*3\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Sumo practice?", wait_suggestions=False)
    expect(day.get_by_test_id("proposal").filter(has_text="Sumo practice")).to_have_count(1)


def test_s3_maya_resolves(desktop, user):
    """3. Organizer: 'To decide · n' → accepts the traveler's idea → it moves into the day; author sees it in activity."""
    open_example(desktop)
    me_as(desktop, "Chen")
    day = day_for(desktop, r"Jan\s*3\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Sumo practice?", wait_suggestions=False)
    expect(day.get_by_test_id("proposal").filter(has_text="Sumo practice")).to_have_count(1)
    me_as(desktop, "Alex")
    user.click(tid(desktop, "decide-pill"))
    card = sheet(desktop).get_by_test_id("proposal").filter(has_text="Sumo practice").first
    with user.budget("accept a suggestion"):
        user.click(card.get_by_test_id("accept"))
    user.key("Escape")
    expect(day.get_by_test_id("item").filter(has_text="Sumo practice")).to_have_count(1)
    acts = plan_json(desktop)["activity"]
    assert any("accept" in a["text"].lower() for a in acts), "Chen should see 'Alex accepted your idea' in activity"


def test_s4_lee_on_day_3(mobile):
    """4. Phone during the trip → lands on Today → next item + Directions → hotel card."""
    set_today(mobile, "2026-12-30")
    goto_home(mobile)
    u = User(mobile)
    open_example(mobile, u)
    card = tid(mobile, "today-card")
    expect(card).to_be_in_viewport()
    expect(card).to_contain_text(re.compile(r"Golden Whip|Huangshi"))
    expect(card.get_by_text(re.compile("directions", re.I)).first).to_be_visible()
    expect(card).to_contain_text(re.compile(r"hotel|tonight|choose", re.I))


def test_s6_plan_b(desktop, user):
    """6. 'Make a copy to try something' → edit → 'Compare with main plan' → 'Use this version'."""
    open_example(desktop)
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"private version|try (a )?different|another version"))
    user.click(tid(desktop, "version-create"))  # audit 2: confirm sheet before forking
    desktop.wait_for_function("() => App.store.active()?.id !== 'china-2026'", timeout=4000)
    copy_id = plan_json(desktop)["id"]
    assert copy_id != "china-2026"
    day = day_for(desktop, r"Jan\s*4\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Dragon's Back hike", wait_suggestions=False)
    s = open_compare(user, desktop)
    expect(s).to_contain_text("Dragon's Back")
    user.click(s.get_by_role("button", name=re.compile(r"use this version", re.I)).first)
    ok = desktop.locator(".tb-modal").get_by_role("button", name=re.compile(r"use|yes|ok", re.I))
    if ok.count():
        user.click(ok.first)
    root = desktop.evaluate("() => App.store.get('china-2026')")
    assert root and any(e["title"] == "Dragon's Back hike" for e in root["events"]), "main trip should now contain Plan B's changes"


def test_s7_money(desktop, user):
    """7. Costs → per-person list → 'Who paid' → 'X owes Y $N'."""
    open_example(desktop)
    user.click(tid(desktop, "cost-pill"))
    expect(tid(desktop, "costs-person")).to_have_count(5)
    s = sheet(desktop)
    user.click(s.get_by_text(re.compile(r"who paid", re.I)).first)
    selects = s.get_by_role("combobox")
    expect(selects.first).to_be_visible()
    for i in range(min(3, selects.count())):
        lbl = next((o for o in selects.nth(i).locator("option").all_inner_texts() if "Alex" in o), None)
        if lbl:
            user.select(selects.nth(i), label=lbl)
    settle = s.get_by_role("button", name=re.compile(r"^settle up$", re.I))
    if settle.count():
        user.click(settle.first)
    expect(s).to_contain_text(re.compile(r"(Bea|Chen|Dana|Eli) (owes?|pays?) (Alex|you) \$[\d,]+", re.I))


def test_s8_solo_user(desktop, user):
    """8. A solo user never sees votes, people lists or proposals until they invite someone."""
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 3), ("Porto", 2)], start="2027-06-01", people=1)
    expect(tid(desktop, "decide-pill")).to_have_count(0)
    for t in ["proposal", "vote-up", "vote-down", "accept", "decline"]:
        expect(tid(desktop, t)).to_have_count(0)
    expect(tid(desktop, "invite-btn")).to_contain_text("People")  # local mode says People, not Invite (audit 10)
    user.type_enter(tid(desktop, "day").first.get_by_test_id("day-add-input"), "Tram 28", wait_suggestions=False)
    expect(toast(desktop)).not_to_contain_text(re.compile(r"approval|suggest", re.I))
    user.click(tid(desktop, "cost-pill")) if tid(desktop, "cost-pill").count() else None
    if sheet(desktop).count():
        expect(sheet(desktop)).not_to_contain_text(re.compile(r"settle up|who paid", re.I))
