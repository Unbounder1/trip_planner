"""Hotel chooser + map: the sheet is non-modal (the map stays usable), the options are price pins on the map, and the
list and the map stay in sync (hover, click/tap, "Search as I move the map", filters). Phone: map on top, list below."""
from __future__ import annotations

import re

from playwright.sync_api import expect

from conftest import create_trip, goto_home, open_example, sheet, tid

OUT = "/private/tmp/claude-501/s/676354305429/scratchpad/agent-hm/"


def dbg(page):
    return page.evaluate("() => App.tripmap.debug()")


def settle(page):
    """Wait until the camera has stopped (fits/eases) and a frame has been drawn."""
    page.wait_for_function("() => !App.tripmap.debug().moving", timeout=15000)
    page.wait_for_timeout(350)
    page.wait_for_function("() => !App.tripmap.debug().moving", timeout=15000)


def open_hotels(page, stop="Guangzhou", tap=False):
    open_example(page)
    page.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    row = tid(page, "stop").filter(has_text=stop).first.get_by_test_id("hotel-row")
    row.scroll_into_view_if_needed()
    row.tap() if tap else row.click()
    expect(sheet(page)).to_be_visible()
    expect(tid(page, "hotel-option").first).to_be_visible()
    page.wait_for_function("() => App.tripmap.debug().hotelMode && App.tripmap.debug().hotelPins > 0", timeout=10000)
    settle(page)
    return sheet(page)


def count_text(page):
    return tid(page, "hotel-count").inner_text()


def map_box(page):
    return tid(page, "map").bounding_box()


def drag_map(page, dx=-220, dy=-140):
    b = map_box(page)
    x, y = b["x"] + b["width"] / 2, b["y"] + b["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    for i in range(1, 11):
        page.mouse.move(x + dx * i / 10, y + dy * i / 10)
    page.mouse.up()


# ───────────────────────────── 1. Non-modal: the map stays usable ─────────────────────────────
def test_map_stays_interactive_while_hotel_sheet_is_open(desktop):
    s = open_hotels(desktop)
    # No backdrop; the sheet sits over the plan pane (left), the map stays visible on the right
    assert desktop.locator(".s-sheet-backdrop").count() == 0
    sb, mb = s.bounding_box(), map_box(desktop)
    assert sb["x"] < 5 and sb["x"] + sb["width"] <= mb["x"] + 2, (sb, mb)
    cx, cy = mb["x"] + mb["width"] / 2, mb["y"] + mb["height"] / 2
    on_map = desktop.evaluate("([x, y]) => !!document.elementFromPoint(x, y)?.closest('[data-testid=map]')", [cx, cy])
    assert on_map, "something covers the map"
    before = dbg(desktop)["center"]
    drag_map(desktop)
    settle(desktop)
    after = dbg(desktop)["center"]
    assert abs(after["lng"] - before["lng"]) + abs(after["lat"] - before["lat"]) > 0.005, "map did not pan"
    # A click on the map (empty spot or a pin) never closes the sheet
    desktop.mouse.click(mb["x"] + 30, mb["y"] + mb["height"] - 30)
    desktop.wait_for_timeout(300)
    expect(sheet(desktop)).to_be_visible()
    assert dbg(desktop)["hotelMode"]
    # Esc still closes it, and the normal map comes back
    desktop.keyboard.press("Escape")
    expect(desktop.get_by_test_id("sheet")).to_have_count(0)
    desktop.wait_for_function("() => !App.tripmap.debug().hotelMode && App.tripmap.debug().hotelPins === 0")
    assert dbg(desktop)["actsVisible"] is True


def test_other_sheets_stay_modal(desktop):
    open_example(desktop)
    tid(desktop, "cost-pill").click()
    expect(sheet(desktop)).to_be_visible()
    assert desktop.locator(".s-sheet-backdrop").count() == 1
    assert sheet(desktop).get_attribute("aria-modal") == "true"


# ───────────────────────────── 2. Pins = the filtered list ─────────────────────────────
def test_hotel_pins_match_the_filtered_list(desktop):
    s = open_hotels(desktop)
    d = dbg(desktop)
    total = int(re.match(r"(\d+) hotels", count_text(desktop)).group(1))
    assert d["hotelPins"] == total, (d["hotelPins"], total)
    assert d["hotelDots"] > total * 0.6, d  # most hotels are in the fitted view (outliers may be off screen)
    assert 5 < d["hotelPills"] < d["hotelDots"], d  # pills where they fit; the rest stay as dots
    assert d["actsVisible"] is False, "day pins should step aside while choosing a hotel"
    assert desktop.locator(".tm-sug:visible").count() == 0
    desktop.screenshot(path=OUT + "desktop_hotel_map.png")
    # Max price filters the map too
    s.get_by_test_id("hotel-max").select_option("50")
    m = re.match(r"(\d+) of (\d+) hotels", count_text(desktop))
    assert m, count_text(desktop)
    n = int(m.group(1))
    desktop.wait_for_function("(n) => App.tripmap.debug().hotelPins === n", arg=n)
    assert n < total
    # Every pin is a listed hotel at or under the limit
    prices = desktop.evaluate("""() => { const s = App.store.active().stays.find((x) => x.name === 'Guangzhou');
        return App.hotelSheet.options(s).filter((h) => h.pn != null && h.pn <= 50 && h.lat != null).length; }""")
    assert prices == n


# ───────────────────────────── 3. Card ↔ pin ─────────────────────────────
def test_hover_card_highlights_its_pin_and_pin_hover_highlights_card(desktop):
    open_hotels(desktop)
    cards = tid(desktop, "hotel-option")
    c = cards.nth(1)
    cid = c.get_attribute("data-id")
    c.hover()
    desktop.wait_for_function("(id) => App.tripmap.debug().hotelHl === id", arg=cid)
    cards.nth(2).hover()
    assert dbg(desktop)["hotelHl"] == cards.nth(2).get_attribute("data-id")
    # Pin hover → card highlighted
    pins = desktop.evaluate("() => App.tripmap.hotelsOnScreen()")
    mb = map_box(desktop)
    pin = next(p for p in pins if mb["x"] + 40 < p["x"] < mb["x"] + mb["width"] - 60 and mb["y"] + 40 < p["y"] < mb["y"] + mb["height"] - 60)
    desktop.mouse.move(pin["x"], pin["y"])
    desktop.wait_for_function("() => App.tripmap.debug().hotelHl")
    hid = dbg(desktop)["hotelHl"]
    card = sheet(desktop).locator(f".ht-opt[data-id='{hid}']")
    if card.count():
        expect(card).to_have_class(re.compile(r"is-hl"))
    expect(desktop.locator(".tm-tip")).to_be_visible()


def test_click_pin_scrolls_to_its_card(desktop):
    open_hotels(desktop)
    pins = desktop.evaluate("() => App.tripmap.hotelsOnScreen()")
    mb = map_box(desktop)
    ids = desktop.evaluate("() => [...document.querySelectorAll('[data-testid=hotel-option]')].map((c) => c.dataset.id)")
    # A pin whose card is far down the list (not in view yet)
    inside = [p for p in pins if mb["x"] + 40 < p["x"] < mb["x"] + mb["width"] - 60 and mb["y"] + 40 < p["y"] < mb["y"] + mb["height"] - 60]
    pin = next((p for p in inside if p["id"] in ids[8:]), None) or next(p for p in inside if p["id"] not in ids)
    desktop.mouse.click(pin["x"], pin["y"])
    desktop.wait_for_function("() => App.tripmap.debug().hotelSel")
    sel = dbg(desktop)["hotelSel"]
    card = sheet(desktop).locator(f".ht-opt[data-id='{sel}']")
    expect(card).to_be_in_viewport()
    expect(card).to_have_class(re.compile(r"is-hl"))
    expect(card).to_have_class(re.compile(r"ht-flash"))
    expect(sheet(desktop)).to_be_visible()
    # A pin for a hotel past the first page ("Show more") still brings its card
    far = desktop.evaluate("""() => { const s = App.store.active().stays.find((x) => x.name === 'Guangzhou');
        const l = App.hotelSheet.options(s).filter((h) => h.pn != null).sort((a, b) => a.pn - b.pn);
        return l[l.length - 3].name.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, ''); }""")
    assert sheet(desktop).locator(f".ht-opt[data-id='{far}']").count() == 0
    desktop.evaluate("(id) => App.emit('hotel:pin', { id, kind: 'click' })", far)
    card = sheet(desktop).locator(f".ht-opt[data-id='{far}']")
    expect(card).to_be_in_viewport()
    expect(card).to_have_class(re.compile(r"is-hl"))


# ───────────────────────────── 4. Search as I move the map ─────────────────────────────
def test_search_as_i_move_the_map_filters_the_list(desktop):
    s = open_hotels(desktop)
    follow = s.get_by_test_id("hotel-follow-map")
    expect(follow).to_be_checked()
    total = int(re.match(r"(\d+) hotels", count_text(desktop)).group(1))
    # Zoom in with the wheel over the map
    mb = map_box(desktop)
    desktop.mouse.move(mb["x"] + mb["width"] / 2, mb["y"] + mb["height"] / 2)
    desktop.mouse.wheel(0, -500)
    settle(desktop)
    expect(tid(desktop, "hotel-count")).to_contain_text(re.compile(r"in this area"))
    n = int(re.match(r"(\d+) hotels? in this area", count_text(desktop)).group(1))
    expected = desktop.evaluate("""() => { const b = App.tripmap.hotelBounds(), s = App.store.active().stays.find((x) => x.name === 'Guangzhou');
        return App.hotelSheet.options(s).filter((h) => h.lat >= b.s && h.lat <= b.n && h.lng >= b.w && h.lng <= b.e).length; }""")
    assert n == expected and 0 < n < total, (n, expected, total)
    shown = tid(desktop, "hotel-option").count()
    assert shown == min(n, 30)
    # Pan: the list follows again
    drag_map(desktop, dx=260, dy=0)
    settle(desktop)
    desktop.wait_for_function("""() => { const b = App.tripmap.hotelBounds(), s = App.store.active().stays.find((x) => x.name === 'Guangzhou');
        const n = App.hotelSheet.options(s).filter((h) => h.lat >= b.s && h.lat <= b.n && h.lng >= b.w && h.lng <= b.e).length;
        return (document.querySelector('[data-testid=hotel-count]')?.textContent || '').startsWith(n + ' hotel'); }""")
    desktop.screenshot(path=OUT + "desktop_search_as_move.png")
    # Show all → the whole list again
    s.get_by_test_id("hotel-show-all").click()
    expect(tid(desktop, "hotel-count")).to_have_text(f"{total} hotels")
    settle(desktop)
    # Turned off: moving the map leaves the list alone
    follow.uncheck()
    desktop.mouse.move(mb["x"] + mb["width"] / 2, mb["y"] + mb["height"] / 2)
    desktop.mouse.wheel(0, -500)
    settle(desktop)
    expect(tid(desktop, "hotel-count")).to_have_text(f"{total} hotels")


# ───────────────────────────── 5. Choosing still works; empty state ─────────────────────────────
def test_choose_from_the_list_marks_it_on_the_map(desktop):
    s = open_hotels(desktop, stop="Harbin")
    name = tid(desktop, "hotel-option").first.get_attribute("data-name")
    tid(desktop, "hotel-option").first.get_by_test_id("hotel-choose").click()
    expect(desktop.get_by_test_id("sheet")).to_have_count(0)
    desktop.wait_for_function("() => !App.tripmap.debug().hotelMode")
    expect(tid(desktop, "stop").filter(has_text="Harbin").first.get_by_test_id("hotel-row")).to_contain_text(name[:12])
    # Reopen: the chosen hotel is a (green) pin of its own
    tid(desktop, "stop").filter(has_text="Harbin").first.get_by_test_id("hotel-row").click()
    desktop.wait_for_function("() => App.tripmap.debug().hotelMode && App.tripmap.debug().hotelPins === 1")
    settle(desktop)
    assert dbg(desktop)["hotelPills"] == 1
    s = sheet(desktop)
    s.get_by_role("button", name="Change").click()
    desktop.wait_for_function("() => App.tripmap.debug().hotelPins > 50")


def test_empty_state_shows_the_stop(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)])
    desktop.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    tid(desktop, "hotel-row").first.click()
    expect(tid(desktop, "hotel-empty")).to_be_visible()
    expect(tid(desktop, "hotel-add-form")).to_be_visible()
    desktop.wait_for_function("() => App.tripmap.debug().hotelMode")
    settle(desktop)
    d = dbg(desktop)
    assert d["hotelPins"] == 0 and d["stops"] == 1
    assert abs(d["center"]["lng"] - 4.8357) < 0.2 and abs(d["center"]["lat"] - 45.764) < 0.2, d
    desktop.keyboard.press("Escape")
    desktop.wait_for_function("() => !App.tripmap.debug().hotelMode")


# ───────────────────────────── 6. Phone: map on top, list below ─────────────────────────────
def test_phone_shows_map_and_list_together(mobile):
    s = open_hotels(mobile, tap=True)
    vh = mobile.viewport_size["height"]
    mb, sb = map_box(mobile), s.bounding_box()
    assert mb["y"] <= 1 and 0.38 * vh < mb["height"] < 0.52 * vh, mb
    assert abs(sb["y"] - mb["height"]) < 0.08 * vh and sb["y"] + sb["height"] >= vh - 2, (sb, mb)
    expect(tid(mobile, "map")).to_be_visible()
    expect(tid(mobile, "hotel-option").first).to_be_visible()
    d = dbg(mobile)
    assert d["hotelDots"] > 20 and d["hotelPills"] > 3, d
    mobile.screenshot(path=OUT + "phone_hotel_map.png")
    # Tap a card (not its button) → its pin is selected
    card = tid(mobile, "hotel-option").first
    card.locator("h4").tap()
    mobile.wait_for_function("(id) => App.tripmap.debug().hotelSel === id", arg=card.get_attribute("data-id"))
    # Tap a pin → its card scrolls into view
    pins = mobile.evaluate("() => App.tripmap.hotelsOnScreen()")
    pin = next(p for p in pins if 30 < p["x"] < mb["width"] - 50 and 30 < p["y"] < mb["height"] - 30 and p["id"] != card.get_attribute("data-id"))
    mobile.touchscreen.tap(pin["x"], pin["y"])
    mobile.wait_for_function("(id) => App.tripmap.debug().hotelSel && App.tripmap.debug().hotelSel !== id", arg=card.get_attribute("data-id"))
    sel = dbg(mobile)["hotelSel"]
    c2 = s.locator(f".ht-opt[data-id='{sel}']")
    expect(c2).to_be_in_viewport()
    expect(c2).to_have_class(re.compile(r"is-hl"))
    mobile.wait_for_timeout(600)
    mobile.screenshot(path=OUT + "phone_pin_tapped.png")
    # Close: the plan comes back, the map hides again
    s.get_by_test_id("sheet-close").tap()
    expect(mobile.get_by_test_id("sheet")).to_have_count(0)
    expect(tid(mobile, "map")).to_be_hidden()
