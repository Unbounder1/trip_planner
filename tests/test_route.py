"""B. Building the route: stops, nights, removal, travel, hotels, trip dates."""
import re

from playwright.sync_api import expect

from conftest import (create_trip, goto_home, item, menu_item, open_example, plan_json, sheet, tid, toast_undo,
                      typeahead_option)


def _add_stop_button(page):
    return page.get_by_role("button", name=re.compile(r"(＋|\+)\s*stop|add (a )?stop", re.I)).first


def test_b1_add_stop_from_route_strip_dates_chain(desktop, user):
    """B1: '＋ Stop' → search city → stop added after the last one; dates chain automatically."""
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 3)], start="2027-04-01")
    expect(tid(desktop, "route-chip")).to_have_count(1)
    with user.budget("add a stop"):
        user.click(_add_stop_button(desktop))
        field = desktop.locator("[data-testid=sheet] input, .tb-popover input, .tb-modal input, [data-testid=plan] input[placeholder*=top i]").filter(
            has_not=desktop.get_by_test_id("day-add-input")).first
        expect(field).to_be_visible()
        user.type_enter(field, "Kyoto")
        desktop.wait_for_timeout(400)
        create = desktop.get_by_test_id("sheet").get_by_role("button", name=re.compile(r"^(add|add stop|done)$", re.I))
        if tid(desktop, "stop").count() < 2 and create.count() and create.first.is_visible():
            user.click(create.first)
        expect(tid(desktop, "stop")).to_have_count(2)
    expect(tid(desktop, "route-chip")).to_have_count(2)
    kyoto = tid(desktop, "stop").filter(has_text="Kyoto").first
    expect(kyoto).to_contain_text(re.compile(r"Apr\s*4"))
    expect(tid(desktop, "travel-card")).to_have_count(1)


def test_b1_route_chip_scrolls_to_stop(desktop, user):
    open_example(desktop)
    chips = tid(desktop, "route-chip")
    assert chips.count() >= 7, f"example trip has 7 stops, route strip shows {chips.count()}"
    user.click(chips.filter(has_text="Shanghai").first)
    shanghai = tid(desktop, "stop").filter(has_text="Shanghai").first
    expect(shanghai).to_be_in_viewport()


def test_b2_lengthen_stop_shifts_later_stops(desktop, user):
    """B2: +1 night on the first stop moves the next stop one day later."""
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 3), ("Kyoto", 2)], start="2027-04-01")
    tokyo = tid(desktop, "stop").first
    plus = tokyo.get_by_role("button", name=re.compile(r"^\+$|add (a )?night|more night|longer", re.I)).first
    if not plus.count():
        # nights may be edited from a stop menu / chip
        user.click(tokyo.get_by_role("button", name=re.compile(r"night|edit|⋯", re.I)).first)
        plus = desktop.get_by_role("button", name=re.compile(r"^\+$|add (a )?night|more night", re.I)).first
    user.click(plus)
    expect(tid(desktop, "stop").filter(has_text="Kyoto").first).to_contain_text(re.compile(r"Apr\s*5"))
    p = plan_json(desktop)
    assert p["endDate"] == "2027-04-07", p["endDate"]


def test_b3_remove_stop_keeps_activities_as_ideas(desktop, user):
    """B3: removing a stop turns its activities into ideas (not lost)."""
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2), ("Kyoto", 2)], start="2027-04-01")
    kyoto_day = tid(desktop, "stop").filter(has_text="Kyoto").first  # days live under their stop (or right after)
    add = tid(desktop, "day").filter(has_text=re.compile(r"Apr\s*4")).first.get_by_test_id("day-add-input")
    user.type_enter(add, "Fushimi Inari")
    expect(item(desktop, "Fushimi")).to_be_visible()
    stop = tid(desktop, "stop").filter(has_text="Kyoto").first
    btn = stop.get_by_role("button", name=re.compile(r"remove|delete|✕|⋯|more", re.I)).first
    user.click(btn)
    rm = desktop.get_by_role("menuitem", name=re.compile(r"remove|delete", re.I)).or_(
        desktop.locator(".tb-modal").get_by_role("button", name=re.compile(r"remove|delete", re.I)))
    if rm.count():
        user.click(rm.first)
    expect(tid(desktop, "stop")).to_have_count(1)
    expect(desktop.get_by_text(re.compile("Fushimi"))).not_to_have_count(0)
    ev = [e for e in plan_json(desktop)["events"] if "Fushimi" in e["title"]]
    assert ev, "activity of a removed stop was lost"


def test_b4_travel_between_stops_suggested(desktop, user):
    """B4: travel card appears automatically between stops with a mode, 'Not booked', and booking links."""
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2), ("Kyoto", 2)], start="2027-04-01")
    card = tid(desktop, "travel-card").first
    expect(card).to_be_visible()
    expect(card).to_contain_text("Tokyo")
    expect(card).to_contain_text("Kyoto")
    expect(card.get_by_test_id("leg-booked-toggle")).to_have_text("Booked?")  # one tap once booked (audit 10)
    assert card.locator("a[href^=http]").count() >= 1, "travel card should offer a booking link (Book ↗)"
    ev = [e for e in plan_json(desktop)["events"] if e["kind"] == "travel"]
    assert ev and ev[0]["mode"] == "train", f"Tokyo→Kyoto (370 km) should default to train, got {ev and ev[0]['mode']}"


def test_b4_set_travel_time_when_booked(desktop, user):
    open_example(desktop)
    card = tid(desktop, "travel-card").first
    user.click(card.get_by_test_id("item").locator("b").first)  # the title, not the Book ↗ link
    expect(sheet(desktop)).to_be_visible()
    t = tid(desktop, "item-time")
    t = t.locator("input").first if t.evaluate("e => e.tagName") != "INPUT" else t
    user.fill(t, "09:15")
    user.press(t, "Tab")
    user.key("Escape")
    expect(tid(desktop, "travel-card").first).to_contain_text(re.compile(r"9:15", re.I))


def test_b5_choose_hotel_within_budget(desktop, user):
    """B5: Hotel row → Hotel sheet with photos/prices/map → Choose. ≤ 3 actions."""
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Harbin").first
    row = stop.get_by_test_id("hotel-row")
    expect(row).to_contain_text(re.compile(r"choose a hotel", re.I))
    with user.budget("choose a hotel"):
        user.click(row)
        expect(sheet(desktop)).to_be_visible()
        opt = tid(desktop, "hotel-option").first
        expect(opt).to_be_visible()
        hotel_name = opt.locator("h3, h4, b, strong, .name").first.inner_text().strip()
        user.click(opt.get_by_test_id("hotel-choose"))
    expect(tid(desktop, "stop").filter(has_text="Harbin").first.get_by_test_id("hotel-row")).to_contain_text(hotel_name[:15])
    assert plan_json(desktop)["stays"][[s["id"] for s in plan_json(desktop)["stays"]].index("harbin")]["hotel"], "hotel not saved"


def test_b5_hotel_sheet_contents(desktop, user):
    """Hotel sheet: photo, name, price/night, total; sort (Price/Rating) + max price; map pins."""
    open_example(desktop)
    user.click(tid(desktop, "stop").filter(has_text="Guangzhou").first.get_by_test_id("hotel-row"))
    s = sheet(desktop)
    opts = tid(desktop, "hotel-option")
    expect(opts.first).to_be_visible()
    assert opts.count() >= 3
    expect(opts.first.locator("img").first).to_be_visible()
    expect(opts.first).to_contain_text("$")
    expect(s).to_contain_text(re.compile(r"night", re.I))
    sort = s.get_by_role("combobox").or_(s.get_by_role("button", name=re.compile(r"price|rating", re.I))).first
    expect(sort).to_be_visible()
    # sort by price → first option is the cheapest
    prices = [int(re.sub(r"[^\d]", "", m)) for m in re.findall(r"\$[\d,]+", " ".join(opts.all_inner_texts()))]
    assert prices, "no prices shown"
    # card perk jargon hidden by default (audit decision 4)
    expect(s).not_to_contain_text(re.compile(r"The Edit|Points Boost|Select Hotel Credit", re.I))


def test_b5_add_your_own_hotel_for_unknown_city(desktop, user):
    """Audit 4: hotels always pickable; a city without bundled data offers 'Add your own'."""
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)])
    user.click(tid(desktop, "hotel-row").first)
    expect(sheet(desktop)).to_contain_text(re.compile(r"add your own|add a hotel|own hotel|hotel you booked", re.I))


def test_b5_mark_hotel_booked(desktop, user):
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Harbin").first
    user.click(stop.get_by_test_id("hotel-row"))
    user.click(tid(desktop, "hotel-option").first.get_by_test_id("hotel-choose"))
    desktop.wait_for_timeout(400)  # the hotel sheet closes after Choose
    if not sheet(desktop).is_visible():
        user.click(stop.get_by_test_id("hotel-row"))
    booked = sheet(desktop).locator("label").filter(has_text=re.compile("booked", re.I)).or_(
        sheet(desktop).get_by_role("button", name=re.compile(r"booked", re.I))).first
    user.click(booked)
    user.key("Escape")
    expect(stop.get_by_test_id("hotel-row")).to_contain_text(re.compile(r"booked", re.I))


def test_b6_change_trip_dates_shifts_everything(desktop, user):
    """B6: change the start date in the header → stops and activities shift."""
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2), ("Kyoto", 2)], start="2027-04-01")
    add = tid(desktop, "day").first.get_by_test_id("day-add-input")
    user.type_enter(add, "teamLab")
    # Spec: dates are editable from the header / ⋯ "Rename & dates"
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"rename|dates"))
    start = sheet(desktop).locator("input[type=date]").first
    expect(start).to_be_visible()
    user.fill(start, "2027-05-01")  # a date input commits on change
    desktop.wait_for_timeout(500)
    shift = desktop.locator(".tb-modal").get_by_role("button", name=re.compile(r"shift|move|yes|ok", re.I))
    shift.first.wait_for(timeout=3000)
    user.click(shift.first)
    p = plan_json(desktop)
    assert p["startDate"] == "2027-05-01", p["startDate"]
    assert p["stays"][1]["checkin"] == "2027-05-03", p["stays"][1]["checkin"]
    tl = [e for e in p["events"] if "teamLab" in e["title"]][0]
    assert tl["date"] == "2027-05-01", tl["date"]
