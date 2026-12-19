"""Stops land on the right place, the hotel list is the map view, and researched prices say where they came from.

1. Stop search runs a cities/towns-only search next to the normal one: a typo ("Naning") finds the city (Nanning),
   not the village spelled that way; rows say "City · Guangxi, China"; Enter (even before the suggestions came) takes
   the close-spelled city.
2. Hotel sheet: the list is every hotel in the visible map area and follows pans and zooms. Nothing in view (online)
   says so, with "Fix location" (the stop's place search, prefilled). Empty server answers are asked again on reopen
   after a minute.
3. Bundled Chase Travel prices: one line above the list ("Prices from Chase Travel, checked Dec 17 for Jan 6–7"
   + "· may have changed for your dates"), a small marker per card, and the points price.
4. Every card can check prices in one click (Prices ↗ / Google ↗, Website ↗ when known); no price → the star rating ("★4") or a "?" bubble + "Check price
   check ↗"; no photo → a placeholder with the initial. Live offers: "Agoda $124 · Booking.com $135 · +2"; `pending`
   offers fill in after a refetch.
"""
from __future__ import annotations

import json
import re

import pytest
from playwright.sync_api import expect

from conftest import User, create_trip, goto_home, open_example, sheet, tid, typeahead_option

NANNING = (22.8170, 108.3665)
VILLAGE = (22.960, 108.966)


def settle(page):
    page.wait_for_function("() => App.tripmap.debug().ready && !App.tripmap.debug().moving", timeout=15000)
    page.wait_for_timeout(350)
    page.wait_for_function("() => !App.tripmap.debug().moving", timeout=15000)


def count_in_area(page):
    t = tid(page, "hotel-count").inner_text()
    m = re.match(r"(\d+) hotels? in this area", t)
    assert m, t
    return int(m.group(1))


# ───────────────────────────── 1. Stop search ─────────────────────────────
def test_typo_finds_the_city_with_kind_and_region(desktop):
    goto_home(desktop)
    u = User(desktop)
    u.click(desktop.get_by_role("button", name=re.compile(r"new trip", re.I)).first)
    place = tid(desktop, "nt-place")
    place.fill("Naning")
    opts = desktop.locator(".tb-typeahead.open .opt[role=option]")
    expect(opts.first).to_contain_text("Nanning")
    expect(opts.first).to_contain_text("City · Guangxi, China")
    village = opts.filter(has_text="Village · Guangxi, China")
    expect(village).to_have_count(1)
    expect(village).to_contain_text("Naning")
    place.press("Enter")
    row = tid(desktop, "nt-stop").first
    expect(row).to_contain_text("Nanning")


def test_enter_before_suggestions_takes_the_close_city(desktop):
    open_example(desktop)
    tid(desktop, "plan").locator("[data-act=add-stop]").first.click()
    name = tid(desktop, "stop-name")
    expect(name).to_be_visible()
    name.fill("Naning")
    name.press("Enter")  # before the 220 ms debounce: no list yet
    desktop.wait_for_function("() => App.store.active().stays.some((s) => s.name === 'Nanning')", timeout=8000)
    st = desktop.evaluate("() => App.store.active().stays.find((s) => s.name === 'Nanning')")
    assert abs(st["lat"] - NANNING[0]) < 0.01 and abs(st["lng"] - NANNING[1]) < 0.01, st
    assert not desktop.evaluate("() => App.store.active().stays.some((s) => s.name === 'Naning')")


def test_renaming_a_stop_offers_the_city_first(desktop):
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Harbin").first
    stop.locator("[data-act=stop-edit]").first.click()
    name = tid(desktop, "stop-name")
    name.fill("Harbinn")
    opt = typeahead_option(desktop)
    expect(opt).to_be_visible()
    name.fill("Naning")
    expect(desktop.locator(".tb-typeahead.open .opt[role=option]").first).to_contain_text("City · Guangxi, China")
    name.press("Enter")
    desktop.wait_for_function("() => App.store.active().stays.some((s) => s.name === 'Nanning' && Math.abs(s.lat - 22.817) < 0.01)")


# ───────────────────────────── 2. Hotel list = map view ─────────────────────────────
def open_hotels(page, stop):
    row = tid(page, "stop").filter(has_text=stop).first.get_by_test_id("hotel-row")
    row.scroll_into_view_if_needed()
    row.click()
    expect(sheet(page)).to_be_visible()


def test_zoom_out_adds_hotels_and_empty_view_says_so(desktop):
    open_example(desktop)
    desktop.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    open_hotels(desktop, "Guangzhou")
    expect(tid(desktop, "hotel-option").first).to_be_visible()
    settle(desktop)
    expect(tid(desktop, "hotel-count")).to_contain_text("in this area")
    start = count_in_area(desktop)
    mb = tid(desktop, "map").bounding_box()
    desktop.mouse.move(mb["x"] + mb["width"] / 2, mb["y"] + mb["height"] / 2)
    desktop.mouse.wheel(0, -500)
    settle(desktop)
    desktop.wait_for_function("(n) => /^\\d+/.test(document.querySelector('[data-testid=hotel-count]').textContent) && parseInt(document.querySelector('[data-testid=hotel-count]').textContent) < n", arg=start)
    zoomed = count_in_area(desktop)
    desktop.mouse.wheel(0, 900)
    settle(desktop)
    desktop.wait_for_function("(n) => parseInt(document.querySelector('[data-testid=hotel-count]').textContent) > n", arg=zoomed)
    # Out at sea: nothing in view → the message, with Zoom out and Fix location
    desktop.evaluate("() => App.tripmap.focus({ lng: 114.9, lat: 21.2 })")
    settle(desktop)
    none = tid(desktop, "hotel-none-here")
    expect(none).to_contain_text("No hotels in this map area.")
    expect(none).to_contain_text("Fix location if “Guangzhou” is in the wrong place")
    expect(tid(desktop, "hotel-option")).to_have_count(0)
    none.get_by_test_id("hotel-zoom-out").click()
    settle(desktop)
    z = desktop.evaluate("() => App.tripmap.debug().zoom")
    assert z < 13, z


def _fake_hotels(n=12, center=NANNING, prefix="Nanning Test Hotel"):
    return [{"id": 9000 + i, "name": f"{prefix} {i + 1}", "lat": center[0] + (i % 4 - 1.5) * 0.008, "lng": center[1] + (i // 4 - 1) * 0.008,
             "stars": None, "images": [], "url": "https://hotel.example/%d" % i if i == 0 else None, "priceUsd": None} for i in range(n)]


def _route_hotels(page, state):
    def hotels(route):
        q = dict(x.split("=", 1) for x in route.request.url.split("?", 1)[1].split("&"))
        w, s, e, n = map(float, q["bbox"].replace("%2C", ",").split(","))
        state["calls"] += 1
        found = [h for h in state["hotels"] if s <= h["lat"] <= n and w <= h["lng"] <= e]
        route.fulfill(status=200, content_type="application/json", body=json.dumps({"hotels": found, "count": len(found)}))

    page.route(re.compile(r".*/api/hotels\?.*"), hotels)
    page.route(re.compile(r".*/api/hotels/live\?.*"), lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"hotels": [], "live": False})))


@pytest.mark.server
def test_no_hotels_near_pin_offers_fix_location(server, new_page):
    from test_audit3_group import _online_trip
    page, u = _online_trip(server, new_page, stops=(("Lisbon", 2),))
    state = {"calls": 0, "hotels": _fake_hotels()}
    _route_hotels(page, state)
    # The stop sits at the village "Naning", ~60 km from the city's hotels
    page.evaluate(f"() => {{ const p = App.store.active(); App.store.updateStay(p.id, p.stays[0].id, {{ name: 'Naning', lat: {VILLAGE[0]}, lng: {VILLAGE[1]}, dataKey: null }}); }}")
    page.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    open_hotels(page, "Naning")
    none = tid(page, "hotel-none-here")
    expect(none).to_contain_text("No hotels in this map area.", timeout=10000)
    expect(none).to_contain_text("Fix location if “Naning” is in the wrong place")
    with u.budget("fix a stop's location from the hotel list", 2):
        u.click(none.get_by_test_id("hotel-fix-location"))
        name = tid(page, "stop-name")
        expect(name).to_have_value("Naning")
        first = page.locator(".tb-typeahead.open .opt[role=option]").first
        expect(first).to_contain_text("City · Guangxi, China")
        u.click(first)
    # Straight back to the hotels, now around the city
    expect(sheet(page)).to_contain_text("Where will you sleep in Nanning?", timeout=8000)
    cards = tid(page, "hotel-option")
    expect(cards.first).to_be_visible(timeout=10000)
    st = page.evaluate("() => App.store.active().stays[0]")
    assert abs(st["lat"] - NANNING[0]) < 0.01, st
    # A card with no price or photo: placeholder with the initial, "No price yet · check ↗", Prices/Google links
    card = cards.filter(has_text="Nanning Test Hotel 2").first
    expect(card.locator(".ht-ph-ic")).to_contain_text("N")
    # no price: the star rating stands in ("★3"), else a "?" bubble (owner's request), plus "Check price ↗"
    stars = page.evaluate("(n) => { const h = App.hotelSheet.options(App.store.active().stays[0]).find(x => x.name === n); return h && h.stars; }", "Nanning Test Hotel 2")
    expect(card.get_by_test_id("hotel-no-price-badge")).to_have_text(f"★{round(stars)}" if stars else "?")
    expect(card.get_by_test_id("hotel-no-price")).to_contain_text("Check price ↗")
    # and the same on its map pin (pins carry the label)
    pin_label = page.evaluate("(n) => (App.tripmap.debug && App.tripmap.debug().hotelLabels || {})[n] || null", "Nanning Test Hotel 2")
    if pin_label is not None:
        assert pin_label == (f"★{round(stars)}" if stars else "?"), pin_label
    expect(card.get_by_test_id("hotel-prices")).to_have_attribute("href", re.compile(r"booking\.com/searchresults.*ss=Nanning%20Test%20Hotel%202%2C%20Nanning.*checkin=2027-05-14"))
    expect(card.get_by_test_id("hotel-prices-google")).to_have_attribute("href", re.compile(r"google\.com/travel/search"))
    expect(card.get_by_test_id("hotel-website")).to_have_count(0)
    expect(cards.filter(has_text="Nanning Test Hotel 1").first.get_by_test_id("hotel-website")).to_have_attribute("href", "https://hotel.example/0")


@pytest.mark.server
def test_empty_answer_is_asked_again_on_reopen(server, new_page):
    from test_audit3_group import _online_trip
    page, u = _online_trip(server, new_page, stops=(("Lisbon", 2),))
    state = {"calls": 0, "hotels": []}
    _route_hotels(page, state)
    page.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    open_hotels(page, "Lisbon")
    expect(tid(page, "hotel-none-here")).to_be_visible(timeout=10000)
    page.keyboard.press("Escape")
    expect(page.get_by_test_id("sheet")).to_have_count(0)
    # An admin job adds hotels meanwhile; a minute later the sheet asks again
    state["hotels"] = _fake_hotels(5, center=(38.7223, -9.1393), prefix="Lisbon Job Hotel")
    page.evaluate("() => { const o = Date.now.bind(Date); Date.now = () => o() + 61000; }")
    open_hotels(page, "Lisbon")
    expect(tid(page, "hotel-option").filter(has_text="Lisbon Job Hotel").first).to_be_visible(timeout=10000)
    expect(tid(page, "hotel-none-here")).to_have_count(0)


@pytest.mark.server
def test_live_offers_line_and_pending_refetch(server, new_page):
    from test_audit3_group import _online_trip
    page, u = _online_trip(server, new_page, stops=(("Lisbon", 2),))
    calls = {"n": 0}
    lat, lng = 38.7223, -9.1393
    page.route(re.compile(r".*/api/hotels\?.*"), lambda r: r.fulfill(status=200, content_type="application/json", body='{"hotels": []}'))

    def live(route):
        calls["n"] += 1
        later = {"name": "Later Lodge", "lat": lat - 0.003, "lng": lng + 0.002, "offers": []}
        if calls["n"] > 1:
            later = {**later, "perNight": 99, "offers": [{"name": "Booking.com", "rate": 99}]}
        body = {"live": True, "provider": "xotelo", "providerName": "Xotelo", "cachedAt": None, "pending": 1 if calls["n"] == 1 else 0,
                "hotels": [{"name": "Offer Inn", "lat": lat + 0.003, "lng": lng, "perNight": 124,
                            "offers": [{"name": "Agoda.com", "rate": 124}, {"name": "Booking.com", "rate": 135}, {"name": "Expedia", "rate": 140}, {"name": "Hotels.com", "rate": 150}]},
                           later]}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    page.route(re.compile(r".*/api/hotels/live\?.*"), live)
    page.wait_for_function("() => App.tripmap.debug().ready", timeout=20000)
    open_hotels(page, "Lisbon")
    inn = tid(page, "hotel-option").filter(has_text="Offer Inn").first
    offers = inn.get_by_test_id("hotel-offers")
    expect(offers).to_have_text(re.compile(r"^Agoda \D?124 · Booking\.com \D?135 · \+2"), timeout=10000)  # trip currency symbol
    expect(inn.locator(".ht-price b").first).to_contain_text("124")
    expect(offers.get_by_role("link", name=re.compile(r"Booking\.com"))).to_have_attribute("href", re.compile(r"booking\.com/searchresults"))
    expect(offers.get_by_role("link", name=re.compile(r"Agoda"))).to_have_attribute("href", re.compile(r"google\.com/travel/search"))
    expect(tid(page, "hotel-live-note")).to_contain_text("Live prices for your dates · from Agoda, Booking.com and others")
    # "pending": asked again after ~3 s, and the late price fills in
    lodge = tid(page, "hotel-option").filter(has_text="Later Lodge").first
    expect(lodge.get_by_test_id("hotel-no-price")).to_be_visible()
    expect(lodge.locator(".ht-price b").first).to_contain_text("99", timeout=9000)
    assert calls["n"] == 2


# ───────────────────────────── 3. Chase snapshot ─────────────────────────────
def test_chase_snapshot_line_points_and_marker(desktop):
    open_example(desktop)
    open_hotels(desktop, "Shenzhen")
    line = tid(desktop, "hotel-snapshot")
    expect(line).to_have_text("Prices from Chase Travel, checked Dec 17 for Jan 6–7")
    expect(line).to_have_count(1)
    cards = tid(desktop, "hotel-option")
    expect(cards.first).to_be_visible()
    n = cards.count()
    assert tid(desktop, "hotel-snap-mark").count() == n  # every bundled card with a price carries the marker
    expect(cards.first.get_by_test_id("hotel-points")).to_contain_text(re.compile(r"or [\d,]+ pts"))
    desktop.keyboard.press("Escape")
    # Other dates: the line says the price may have changed
    desktop.evaluate("""() => { const p = App.store.active(), s = p.stays.find((x) => x.name === 'Shenzhen');
        App.plan.util.changeStopDates(p, s.id, '2027-01-07', 1); }""")
    open_hotels(desktop, "Shenzhen")
    expect(tid(desktop, "hotel-snapshot")).to_have_text("Prices from Chase Travel, checked Dec 17 for Jan 6–7 · may have changed for your dates")


# ───────────────────────────── 4. One click to a booking search ─────────────────────────────
def test_card_prices_link_is_one_click(desktop):
    desktop.context.route(re.compile(r"https://www\.booking\.com/.*"), lambda r: r.fulfill(status=200, content_type="text/html", body="<p>ok</p>"))
    open_example(desktop)
    open_hotels(desktop, "Guangzhou")
    u = User(desktop)
    card = tid(desktop, "hotel-option").first
    expect(card).to_be_visible()
    with u.budget("check a hotel's prices from the list", 1):
        with desktop.expect_popup() as pop:
            u.click(card.get_by_test_id("hotel-prices"))
    p = pop.value
    assert re.search(r"booking\.com/searchresults.*checkin=2027-01-01&checkout=2027-01-03&group_adults=\d+&no_rooms=\d+", p.url), p.url
    p.close()
