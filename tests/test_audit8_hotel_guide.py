"""Audit 8 fixes in the hotel sheet and the city guide.

2. Rooms follow the group (ceil(travelers / 2)) until someone sets them; totals, Costs and booking links agree.
3. Booking path: "Book ↗" on the chosen hotel and in the "Hotel in X" toast; the live-price note and an honest caption
   stay visible after choosing.
4. No provider jargon: "Live prices for your dates · updated …" (provider only in a tooltip).
5. Guide "＋ Add ▾": a day picker (the stop's days + "Idea, no day"); already-planned / suggested places are marked.
"""
from __future__ import annotations

import re
import urllib.parse

from playwright.sync_api import expect

from conftest import User, create_trip, goto_home, menu_item, open_example, plan_json, sheet, tid, toast, toast_undo
from test_hotels_live import STATE, live_server, open_hotel_sheet  # noqa: F401  (module-scoped fake LiteAPI server)
from test_server import signup


def _add_members(page, *names):
    """SETUP ONLY: people join the trip after it was created (local mode)."""
    page.evaluate("(names) => { const p = App.store.active(); names.forEach((n) => App.group.addMember(p.id, { name: n })); }", list(names))


def _gz_hotel_sheet(page, user):
    stop = tid(page, "stop").filter(has_text="Guangzhou").first
    row = stop.get_by_test_id("hotel-row")
    row.scroll_into_view_if_needed()
    user.click(row)
    expect(sheet(page)).to_be_visible()
    return stop


# ───────────────────────────── 2. Rooms follow the group ─────────────────────────────
def test_rooms_follow_group_size_until_set(desktop, user):
    open_example(desktop)  # 5 travelers; plan.rooms = 3 was stored when the trip was made
    _add_members(desktop, "Nora", "Omar")  # 7 travelers now
    _gz_hotel_sheet(desktop, user)
    expect(tid(desktop, "hotel-rooms")).to_have_text("4")
    expect(sheet(desktop).locator(".ht-rooms")).to_contain_text("for 7 travelers")
    opt = tid(desktop, "hotel-option").first
    expect(opt.get_by_test_id("hotel-total")).to_contain_text(re.compile(r"Total for 4 rooms · \d+ nights"))
    # Booking links ask for 4 rooms for 7 guests
    user.click(opt.get_by_test_id("hotel-choose"))
    book = toast(desktop).get_by_test_id("toast-book")
    href = book.get_attribute("href")
    if "booking.com" in href:
        assert "no_rooms=4" in href and "group_adults=7" in href, href
    user.click(tid(desktop, "stop").filter(has_text="Guangzhou").first.get_by_test_id("hotel-row"))
    alt = tid(desktop, "hotel-chosen").get_by_role("link", name=re.compile(r"Booking\.com|Book ↗"))
    hrefs = [alt.nth(i).get_attribute("href") for i in range(alt.count())]
    assert any("no_rooms=4&" in h and "group_adults=7" in h for h in hrefs), hrefs
    # Once someone sets the number, it sticks even when more people join
    user.click(tid(desktop, "hotel-rooms-minus"))
    desktop.wait_for_function("() => App.store.active().roomsSet === true && App.store.active().rooms === 3", timeout=3000)
    _add_members(desktop, "Pia", "Quinn")
    expect(tid(desktop, "hotel-rooms")).to_have_text("3")
    assert desktop.evaluate("() => App.roomsFor(App.store.active())") == 3


def test_rooms_default_for_a_trip_that_grew_from_two(desktop, user):
    """The audit's case: a trip made for 2 (1 room) that 2 more friends joined shows 2 rooms for 4 travelers."""
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], people=2)
    assert plan_json(desktop)["rooms"] == 1
    _add_members(desktop, "Cleo", "Dan")
    user.click(tid(desktop, "hotel-row").first)
    expect(tid(desktop, "hotel-rooms")).to_have_text("2")
    expect(sheet(desktop).locator(".ht-rooms")).to_contain_text("for 4 travelers")
    search = tid(desktop, "hotel-search-booking")
    if search.count():
        h = search.get_attribute("href")
        assert "group_adults=4" in h and "no_rooms=2" in h, h


def test_costs_use_the_same_room_count(desktop, user):
    """Costs (your share) must use App.roomsFor too (js/s/costs.js `rooms`)."""
    open_example(desktop)
    _add_members(desktop, "Nora", "Omar")  # 7 travelers → 4 rooms
    _gz_hotel_sheet(desktop, user)
    user.click(tid(desktop, "hotel-option").first.get_by_test_id("hotel-choose"))
    r = desktop.evaluate("""() => { const p = App.store.active(), s = p.stays.find(x => x.name === 'Guangzhou');
        const x = App.hotelSheet.nums(s.hotel, s, p), line = App.costs.model(p).lines.find(l => l.key === 'stay:' + s.id);
        return { sheet: x.total, rooms: x.rooms, costs: line && line.total, costsRooms: App.costs.rooms(p) }; }""")
    assert r["rooms"] == 4 and r["costsRooms"] == 4, r
    assert round(r["costs"]) == round(r["sheet"]), r


# ───────────────────────────── 3. Booking path ─────────────────────────────
def test_book_link_on_chosen_hotel_and_in_toast(desktop, user):
    open_example(desktop)
    with user.budget("choose a hotel and get to its booking page", 3):
        _gz_hotel_sheet(desktop, user)
        opt = tid(desktop, "hotel-option").first
        user.click(opt.get_by_test_id("hotel-choose"))
        t = toast(desktop)
        expect(t).to_contain_text("Hotel in Guangzhou")
        book = t.get_by_test_id("toast-book")
        expect(book).to_have_text("Book ↗")
        expect(book).to_have_attribute("target", "_blank")
        expect(book).to_have_attribute("href", re.compile(r"^https://"))
        expect(toast_undo(desktop)).to_be_visible()
    # Undo from the same toast still works
    user.click(toast_undo(desktop))
    desktop.wait_for_function("() => !App.store.active().stays.find(x => x.name === 'Guangzhou').hotel", timeout=3000)
    # Choose again; the reopened sheet shows "Book ↗" as the main action of the chosen hotel
    _gz_hotel_sheet(desktop, user)
    user.click(tid(desktop, "hotel-option").first.get_by_test_id("hotel-choose"))
    user.click(tid(desktop, "stop").filter(has_text="Guangzhou").first.get_by_test_id("hotel-row"))
    chosen = tid(desktop, "hotel-chosen")
    b = chosen.get_by_test_id("hotel-book")
    expect(b).to_have_text("Book ↗")
    expect(b).to_have_class(re.compile(r"\bprimary\b"))
    expect(b).to_have_attribute("href", re.compile(r"^https://"))
    expect(b).to_have_attribute("title", re.compile(r"^Opens "))
    # Booked → "Book ↗" is no longer the highlighted action
    user.click(chosen.locator(".ht-booked"))
    expect(chosen.get_by_test_id("hotel-book")).not_to_have_class(re.compile(r"\bprimary\b"))


# ───────────────────────────── 3 + 4. Live prices wording ─────────────────────────────
def test_live_price_wording_and_book_after_choosing(live_server, new_page):  # noqa: F811
    STATE.update(requests=[], fail=False)
    page = new_page("live-a8")
    signup(page, live_server, "Ana")
    page.keyboard.press("Escape")
    u = User(page)
    create_trip(u, stops=[("Tokyo", 3)], start="2027-04-01")
    open_hotel_sheet(page, "Tokyo")
    note = tid(page, "hotel-live-note")
    expect(note).to_contain_text(re.compile(r"^Live prices for your dates · updated (just now|\d+ min ago) · taxes may differ on the booking site$"), timeout=10000)
    expect(note).not_to_contain_text("LiteAPI")
    expect(note).to_have_attribute("title", "Prices from LiteAPI")
    expect(sheet(page)).not_to_contain_text("LiteAPI")
    expect(tid(page, "hotel-price-caption")).to_have_count(0)  # audit 9: one line, not two

    grand = tid(page, "hotel-option").filter(has_text="Live Test Grand")
    u.click(grand.get_by_test_id("hotel-choose"))
    book = toast(page).get_by_test_id("toast-book")
    href = book.get_attribute("href")
    assert "booking.com" in href and "Live%20Test%20Grand" in href and "checkin=2027-04-01" in href, href
    assert "no_rooms=1" in href and "group_adults=2" in href, href

    # The chosen hotel keeps the live note and the caption, with "Book ↗"
    open_hotel_sheet(page, "Tokyo")
    chosen = tid(page, "hotel-chosen")
    expect(chosen).to_contain_text("Live Test Grand")
    expect(chosen.get_by_test_id("hotel-live-note")).to_contain_text(re.compile(r"Live price for your dates · updated"), timeout=10000)
    expect(chosen.get_by_test_id("hotel-live-note")).to_contain_text("taxes may differ on the booking site")
    expect(chosen.get_by_test_id("hotel-book")).to_have_attribute("href", href)


# ───────────────────────────── 5. Guide day picker ─────────────────────────────
def _gz_guide(page, user):
    stop = tid(page, "stop").filter(has_text="Guangzhou").first
    user.click(stop.get_by_test_id("guide-link"))
    s = sheet(page)
    expect(s).to_be_visible()
    expect(tid(page, "guide-add").first).to_be_visible()
    return s


def test_guide_add_picks_the_day_in_two_clicks(desktop, user):
    open_example(desktop)
    s = _gz_guide(desktop, user)
    gz = next(x for x in plan_json(desktop)["stays"] if x["name"] == "Guangzhou")
    days = desktop.evaluate("(id) => App.guideSheet.stopDays(App.store.active().stays.find(s => s.id === id))", gz["id"])
    assert len(days) >= 2
    btn = tid(desktop, "guide-add").first
    expect(btn).to_contain_text("Add")
    expect(btn).to_contain_text("▾")
    title = btn.locator("xpath=ancestor::article[1]").locator("h4").inner_text()
    n = len(plan_json(desktop)["events"])
    with user.budget("add a guide place to a chosen day", 2):
        user.click(btn)
        items = desktop.get_by_role("menuitem")
        expect(items).to_have_count(len(days) + 1)
        expect(menu_item(desktop, "idea, no day")).to_be_visible()
        user.click(items.nth(1))  # the second day
    expect(toast(desktop)).to_contain_text("Added to")
    ev = plan_json(desktop)["events"]
    assert len(ev) == n + 1
    added = next(e for e in ev if e["title"] == title)
    assert added["date"] == days[1], (added["date"], days)
    expect(s.locator(".gd-card").filter(has_text=title).first.get_by_test_id("guide-in-trip")).to_have_text("✓ In your trip")


def test_guide_add_as_idea(desktop, user):
    open_example(desktop)
    s = _gz_guide(desktop, user)
    btn = tid(desktop, "guide-add").last  # a food card
    title = btn.locator("xpath=ancestor::article[1]").locator("h4").inner_text()
    user.click(btn)
    user.click(menu_item(desktop, "idea, no day"))
    expect(toast(desktop)).to_contain_text("Added to Ideas")
    added = next(e for e in plan_json(desktop)["events"] if e["title"] == title)
    assert not added["date"]


def test_guide_marks_places_in_trip_and_suggested(desktop, user):
    open_example(desktop)
    gz = next(x for x in plan_json(desktop)["stays"] if x["name"] == "Guangzhou")
    # Two guide places not yet in the trip
    names = desktop.evaluate("""(id) => { const p = App.store.active(), s = p.stays.find(x => x.id === id), g = App.data.guideFor(s);
        return [...(g.places || []).filter(x => x.category !== 'transit'), ...(g.food || [])]
          .filter(x => !App.guideSheet.tripStatus(p, s, x)).map(x => ({ name: x.name, lat: x.lat ?? null, lng: x.lng ?? null })); }""", gz["id"])
    assert len(names) >= 3, names
    a, b = names[0], names[1]
    c = next((x for x in names[2:] if x["lat"] is not None), None)
    # SETUP: one is planned under an accented / differently cased name, one is suggested by a traveler,
    # one is planned under another name at the same spot.
    accented = a["name"].upper().replace("A", "Á", 1)
    desktop.evaluate("""([id, title, sug, c]) => { const p = App.store.active();
        App.store.addEvent(p.id, { kind: 'activity', status: 'planned', stayId: id, date: null, title });
        const felix = App.group.members(p).find(m => m.role !== 'organizer');
        const me = App.group.meId(p); App.group.setMe(p.id, felix.id);
        App.group.suggest(p.id, { type: 'add_event', data: { kind: 'activity', stayId: id, date: null, title: sug } });
        App.group.setMe(p.id, me);
        if (c) App.store.addEvent(p.id, { kind: 'activity', status: 'planned', stayId: id, date: null, title: 'Our thing', lat: c.lat, lng: c.lng });
      }""", [gz["id"], accented, b["name"], c])
    s = _gz_guide(desktop, user)
    card = lambda n: s.locator(".gd-card").filter(has=desktop.locator("h4", has_text=re.compile("^" + re.escape(n) + "$"))).first
    expect(card(a["name"]).get_by_test_id("guide-in-trip")).to_have_text("✓ In your trip")
    expect(card(a["name"]).get_by_test_id("guide-add")).to_have_count(0)
    expect(card(b["name"]).get_by_test_id("guide-suggested")).to_contain_text("Suggested")
    expect(card(b["name"]).get_by_test_id("guide-add")).to_have_count(0)
    if c:
        expect(card(c["name"]).get_by_test_id("guide-in-trip")).to_be_visible()
