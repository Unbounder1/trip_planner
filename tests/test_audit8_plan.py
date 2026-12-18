"""Audit 8 (plan list): Today is the day itself (no duplicate card), "Add place" instead of guessed directions,
Enter picks a close place match, late place results are dropped, a shorter stop ⋯ menu, "Book ↗" on the hotel row."""
import re

from playwright.sync_api import expect

from conftest import (MOBILE, User, create_trip, day_for, goto_home, item, menu_item, open_example, plan_json,
                      set_today, sheet, tid)


# ───────────── 10. Today is the current day, marked, not a copy ─────────────
def test_today_is_the_day_itself_not_a_copy(mobile, muser):
    set_today(mobile, "2027-01-02")
    goto_home(mobile)
    open_example(mobile)
    card = tid(mobile, "today-card")
    expect(card).to_be_in_viewport()
    expect(tid(card, "today-tag")).to_have_text("Today in Guangzhou")
    # The card *is* the day: the day element lives inside it, and each of today's things is listed once on the page
    expect(card.locator('[data-testid=day][data-date="2027-01-02"]')).to_have_count(1)
    expect(mobile.locator('[data-testid=day][data-date="2027-01-02"]')).to_have_count(1)
    for t in ["Shamian Island", "Chen Clan Ancestral Hall", "Beijing Road"]:
        expect(tid(mobile, "item").filter(has_text=t)).to_have_count(1)
    expect(tid(mobile, "see-day")).to_have_count(0)
    # The next thing's Directions is on screen without a tap
    d = tid(card, "today-directions").first
    expect(d).to_be_visible()
    expect(d).to_be_in_viewport()
    assert d.bounding_box()["y"] < MOBILE["height"] / 2
    expect(d).to_have_attribute("href", re.compile(r"google\.com/maps/dir/.*destination=-?\d"))
    # Tonight's hotel shows once: in the Today box, not again in the Guangzhou header
    expect(tid(card, "tonight")).to_contain_text(re.compile("choose a hotel", re.I))
    gz = tid(mobile, "stop").filter(has_text="Guangzhou").first
    expect(gz.get_by_test_id("hotel-row")).to_have_count(0)
    expect(mobile.get_by_text(re.compile(r"No hotel chosen", re.I))).to_have_count(0)


def test_today_empty_day_says_it_once(desktop, user):
    set_today(desktop, "2027-04-01")
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01")
    card = tid(desktop, "today-card")
    expect(card).to_be_visible()
    expect(desktop.get_by_text(re.compile(r"Nothing planned"))).to_have_count(tid(desktop, "day").count())  # once per day
    expect(card.get_by_text(re.compile(r"Nothing planned"))).to_have_count(1)
    expect(desktop.get_by_text(re.compile(r"Nothing planned for today"))).to_have_count(0)
    expect(tid(desktop, "hotel-row")).to_have_count(1)  # only Tonight's, no second "Choose" elsewhere
    expect(desktop.get_by_text("Choose a hotel")).to_have_count(1)


# ───────────── 11. No place → "Add place", not a Maps guess ─────────────
def test_no_place_offers_add_place_instead_of_directions(desktop, user):
    set_today(desktop, "2027-04-01")
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01")
    card = tid(desktop, "today-card")
    user.type_enter(card.get_by_test_id("day-add-input"), "Fado dinner", wait_suggestions=False)
    expect(item(desktop, "Fado dinner")).to_be_visible()
    expect(tid(card, "today-directions")).to_have_count(0)
    assert desktop.locator('a[href*="Fado"]').count() == 0, "no Maps search for a bare title"
    with user.budget("add a place to the next item", maximum=1):
        user.click(tid(card, "add-place"))
    s = sheet(desktop)
    expect(tid(s, "item-place")).to_be_focused()
    expect(tid(s, "item-directions")).to_have_count(0)
    expect(tid(s, "item-add-place")).to_be_visible()


# ───────────── 12. Enter picks a close place match; late results are dropped ─────────────
def test_enter_picks_close_place_match(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01")
    inp = day_for(desktop, r"Apr\s*1\b").get_by_test_id("day-add-input")
    inp.click()
    inp.fill("teamlab planet")  # a prefix covering ≥ 80% of "teamLab Planets"
    dd = tid(desktop, "add-dropdown")
    expect(dd.get_by_test_id("add-option").filter(has_text="teamLab Planets").first).to_be_visible()
    expect(tid(dd, "add-hint")).to_contain_text("teamLab Planets")
    inp.press("Enter")
    ev = next(e for e in plan_json(desktop)["events"] if e["title"].lower().startswith("teamlab"))
    assert ev["title"] == "teamLab Planets" and ev["lat"] is not None, ev


def test_enter_keeps_text_when_match_is_loose(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01")
    inp = day_for(desktop, r"Apr\s*1\b").get_by_test_id("day-add-input")
    inp.click()
    inp.fill("teamLab with the kids")
    expect(tid(desktop, "add-dropdown").get_by_test_id("add-option").filter(has_text="teamLab Planets").first).to_be_visible()
    inp.press("Enter")
    titles = [e["title"] for e in plan_json(desktop)["events"]]
    assert "teamLab with the kids" in titles and "teamLab Planets" not in titles


def test_late_place_results_are_dropped_after_adding(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01")
    desktop.evaluate("""() => { const f = window.fetch; window.fetch = (u, ...a) => String(u).includes('photon')
        ? new Promise((r) => setTimeout(r, 900)).then(() => f(u, ...a)) : f(u, ...a); }""")
    inp = day_for(desktop, r"Apr\s*1\b").get_by_test_id("day-add-input")
    inp.click()
    inp.fill("teamlab after lunch")
    desktop.wait_for_timeout(400)  # search sent, results still on their way
    inp.press("Enter")
    expect(item(desktop, "teamlab after lunch")).to_be_visible()
    desktop.wait_for_timeout(1300)
    expect(tid(desktop, "add-option")).to_have_count(0)
    expect(desktop.locator(".sp-dd.open")).to_have_count(0)


# ───────────── 15. Stop ⋯ menu: nothing that's already one tap away ─────────────
def test_stop_menu_has_no_duplicates(desktop, user):
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Harbin").first
    user.click(stop.get_by_test_id("stop-menu"))
    menu = desktop.get_by_role("menuitem")
    expect(menu_item(desktop, "remove stop")).to_be_visible()
    texts = " ".join(menu.all_inner_texts())
    assert not re.search(r"change hotel|choose a hotel|edit stop", texts, re.I), texts
    desktop.keyboard.press("Escape")
    # still reachable in one tap on screen
    user.click(stop.get_by_test_id("stop-edit"))
    expect(tid(desktop, "stop-sheet")).to_be_visible()
    desktop.keyboard.press("Escape")
    user.click(stop.get_by_test_id("hotel-row"))
    expect(tid(desktop, "hotel-option").first).to_be_visible()


# ───────────── 3. "Book ↗" next to a chosen hotel ─────────────
def test_chosen_hotel_row_has_book_link(desktop, user):
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Harbin").first
    expect(stop.get_by_test_id("hotel-book")).to_have_count(0)
    user.click(stop.get_by_test_id("hotel-row"))
    user.click(tid(desktop, "hotel-option").first.get_by_test_id("hotel-choose"))
    book = stop.get_by_test_id("hotel-book")
    expect(book).to_be_visible()
    h = next(s for s in plan_json(desktop)["stays"] if s["id"] == "harbin")["hotel"]
    href = book.get_attribute("href")
    if h.get("url"):
        assert href == h["url"]
    else:
        assert "booking.com" in href and "checkin=2027-01-07" in href and "checkout=2027-01-10" in href, href
    assert book.get_attribute("target") == "_blank"
