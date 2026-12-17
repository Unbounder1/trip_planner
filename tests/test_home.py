"""A. Getting started (A1, A2, A3, A5, A6) and H3 (delete a trip with undo)."""
import re

from playwright.sync_api import expect

from conftest import (EXAMPLE_NAME, INDEX_URL, User, create_trip, goto_home, menu_item, open_example, plan_json, tid,
                      toast_undo)


def test_a1_home_explains_and_offers_example(desktop, user):
    """A1: first visit understands what this is; example trip is one click away; no account UI in local mode."""
    goto_home(desktop)
    home = tid(desktop, "home")
    expect(home).to_be_visible()
    expect(desktop.get_by_text("Tripboard").first).to_be_visible()
    # Either the empty-state hero ("Plan a trip together" + Explore an example) or the example card is shown.
    example = tid(desktop, "trip-card").filter(has_text=EXAMPLE_NAME).or_(
        desktop.get_by_role("button", name=re.compile("example", re.I))).first
    expect(example).to_be_visible()
    new = desktop.locator("[data-testid=new-trip]").or_(desktop.get_by_role("button", name=re.compile("new trip", re.I))).first
    expect(new).to_be_visible()
    with user.budget("open the example trip", 1):
        open_example(desktop, user)


def test_a1_trip_card_shows_essentials(desktop):
    """Home card: name, dates, stop chips, people avatars, red 'N to decide'."""
    goto_home(desktop)
    card = tid(desktop, "trip-card").filter(has_text=EXAMPLE_NAME).first
    expect(card).to_be_visible()
    expect(card).to_contain_text(re.compile(r"Dec\s+28"))
    expect(card).to_contain_text("Guangzhou")
    expect(card).to_contain_text(re.compile(r"\d+\s+to decide", re.I))


def test_a1_versions_not_shown_as_separate_cards(desktop):
    """Audit decision 6: plan versions (Dana's version) never appear as separate cards on Home."""
    goto_home(desktop)
    expect(tid(desktop, "trip-card").filter(has_text=EXAMPLE_NAME)).to_have_count(1)
    # (the main card's versions chip may name it, "🔀 Dana's version" (audit 5): no *card* is titled with it)
    expect(tid(desktop, "trip-card").locator(".sh-name").filter(has_text="Dana's version")).to_have_count(0)
    expect(tid(desktop, "trip-card")).to_have_count(1)


def test_a2_create_trip_one_city_within_budget(desktop, user):
    """A2: New trip → Tokyo → Create, landing on the Trip screen. Budget ≤ 3 actions."""
    goto_home(desktop)
    with user.budget("create a trip with one city"):
        btn = desktop.locator("button[data-testid=new-trip], [data-testid=new-trip][role=button], a[data-testid=new-trip]").or_(
            desktop.get_by_role("button", name=re.compile("new trip", re.I))).first
        user.click(btn)
        user.type_enter(tid(desktop, "nt-place"), "Tokyo")
        expect(tid(desktop, "nt-stop").first).to_contain_text("Tokyo")
        user.click(tid(desktop, "nt-create"))
        expect(tid(desktop, "trip")).to_be_visible()
    expect(tid(desktop, "trip-name")).to_have_value(re.compile("Tokyo"))
    expect(tid(desktop, "stop")).to_have_count(1)
    expect(tid(desktop, "stop").first).to_contain_text("Tokyo")
    assert tid(desktop, "day").count() >= 1, "a dated trip should show its days"


def test_a2_new_trip_sheet_defaults(desktop, user):
    """New trip sheet: 3 fields, 1 button; people default 2; nights stepper; end date derived."""
    goto_home(desktop)
    user.click(desktop.locator("[data-testid=new-trip]").or_(desktop.get_by_role("button", name=re.compile("new trip", re.I))).first)
    expect(tid(desktop, "nt-place")).to_be_visible()
    expect(tid(desktop, "nt-start")).to_be_visible()
    people = tid(desktop, "nt-people")
    expect(people).to_be_visible()
    val = people.input_value() if people.evaluate("e => e.tagName") == "INPUT" else people.inner_text()
    assert "2" in val, f"people should default to 2, got {val!r}"
    user.type_enter(tid(desktop, "nt-place"), "Tokyo")
    row = tid(desktop, "nt-stop").first
    before = row.inner_text()
    user.click(row.get_by_test_id("nt-nights-plus"))
    after = row.inner_text()
    assert before != after, "nights + should change the stop row"
    expect(tid(desktop, "nt-create")).to_be_enabled()


def test_a2_create_two_stops_dates_chain(desktop, user):
    """A2/B1: Tokyo 3 nights + Kyoto 2 nights from Apr 1 → trip Apr 1–6, Kyoto from Apr 4; train added automatically."""
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 3), ("Kyoto", 2)], start="2027-04-01", people=3)
    expect(tid(desktop, "trip-name")).to_have_value(re.compile(r"Tokyo.*Kyoto"))
    stops = tid(desktop, "stop")
    expect(stops).to_have_count(2)
    expect(stops.nth(1)).to_contain_text(re.compile(r"Apr\s*4"))
    p = plan_json(desktop)
    assert p["startDate"] == "2027-04-01" and p["endDate"] == "2027-04-06", (p["startDate"], p["endDate"])
    assert len(p.get("members", [])) == 3 or p.get("people") == 3, "people count 3 should be stored"
    expect(tid(desktop, "travel-card")).to_have_count(1)


def test_a3_create_undated_trip(desktop, user):
    """A3: 'Dates not set yet' → undated trip; header says dates not set; can set later."""
    goto_home(desktop)
    create_trip(user, stops=[("Kyoto", 7)], start=None, undated=True)
    expect(tid(desktop, "trip")).to_contain_text(re.compile(r"dates not set", re.I))
    p = plan_json(desktop)
    assert not p.get("startDate"), f"undated trip should have no startDate, got {p.get('startDate')}"


def test_a5_reload_keeps_trip_and_bare_url_lands_on_last_trip(desktop, user):
    """A5: return visit lands on the last trip."""
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2)])
    name = tid(desktop, "trip-name").input_value()
    desktop.reload()
    expect(tid(desktop, "trip-name")).to_have_value(name)
    desktop.goto(INDEX_URL)  # bare URL, no hash
    expect(tid(desktop, "trip-name")).to_have_value(name, timeout=4000)


def test_a6_local_mode_no_account_and_saved_on_device(desktop, user):
    """A6: file:// is solo, no account avatar/sign-in; data persists in this browser."""
    goto_home(desktop)
    expect(desktop.get_by_text(re.compile(r"sign (in|out)|log in", re.I))).to_have_count(0)
    expect(tid(desktop, "auth-email")).to_have_count(0)
    create_trip(user, stops=[("Porto", 2)])
    desktop.get_by_test_id("back-home").click()
    desktop.reload()
    expect(tid(desktop, "trip-card").filter(has_text="Porto")).to_have_count(1)


def test_rename_trip_in_header(desktop, user):
    """Header: click the trip name to rename (autosaves)."""
    goto_home(desktop)
    create_trip(user, stops=[("Rome", 2)])
    name = tid(desktop, "trip-name")
    user.fill(name, "Rome weekend")
    user.press(name, "Enter")
    desktop.reload()
    expect(tid(desktop, "trip-name")).to_have_value("Rome weekend")


def test_h3_delete_trip_with_undo(desktop, user):
    """H3: ⋯ → Delete trip → back on Home with an Undo toast that restores it."""
    goto_home(desktop)
    create_trip(user, stops=[("Paris", 2)])
    with user.budget("delete a trip + undo"):
        user.click(tid(desktop, "trip-menu"))
        user.click(menu_item(desktop, r"delete"))
        confirm = desktop.locator(".tb-modal").get_by_role("button", name=re.compile("delete", re.I))
        if confirm.count():
            user.click(confirm.first)
        expect(tid(desktop, "home")).to_be_visible()
        expect(tid(desktop, "trip-card").filter(has_text="Paris")).to_have_count(0)
        user.click(toast_undo(desktop))
    expect(tid(desktop, "trip-card").filter(has_text="Paris").or_(tid(desktop, "trip-name"))).not_to_have_count(0)
