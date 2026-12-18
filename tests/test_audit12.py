"""Audit 12 (first-time-user walkthrough, round 12) fixes.

A. Costs sheet on an online trip with fewer people joined than planned shows the header pill's figure:
   "€100 each · split across 3 travelers (2 haven't joined yet)"; once everyone has joined, the normal per-person shares.
B. Local-mode Costs: no "You (you)", no "not joined yet" (nobody joins a device-only trip).
C. One phrase for who hasn't joined: header "3 travelers · 2 haven't joined", Costs and People "2 haven't joined yet".
D. Train → flight after picking stations: the title and ends go back to the airports ("Flight · Lisbon (LIS) → Madrid
   (MAD)"); a booked leg goes back to "Booked?" on a mode change, and Undo restores both.
E. Header presence is a small "1 online", not a second row of the avatars the Invite button already shows.
F. Phone Today: NEXT is the next thing in time even without a place ("Add place"); the next thing with a place gets
   the Directions button; every Directions button on the Today card looks the same.
G. Enter before place results arrive: a close match arriving shortly after gives the new item (or suggestion) its place.
"""
import re

import pytest
from playwright.sync_api import expect

from conftest import User, goto_home, create_trip, me_as, plan_json, set_today, sheet, tid
from test_audit10_legs import card, new_two_city_trip, the_leg
from test_audit8_group import LIVE, _join_buttons, _join_code, _person, _saved


def _join(server, new_page, name, code):
    p = _person(server, new_page, name)
    _join_buttons(p).first.click()
    tid(p, "join-code-input").fill(code)
    p.keyboard.press("Enter")
    expect(tid(p, "trip")).to_be_visible(timeout=10000)
    return p


# ───────────────────────────── A + C + E (online) ─────────────────────────────
@pytest.mark.server
def test_costs_split_by_planned_group_until_everyone_joins(server, new_page):
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14", people=3)
    _saved(maya)
    maya.evaluate("""() => { const p = App.store.active();
        App.store.addEvent(p.id, { title: 'Group dinner', kind: 'meal', date: p.stays[0].checkin, cost: { usd: 300, perPerson: false } }); }""")
    head = tid(maya, "trip-head")
    # C: one phrase
    expect(head).to_contain_text("3 travelers · 2 haven't joined")
    pill = tid(maya, "cost-pill")
    expect(pill).to_contain_text(re.compile(r"100\b.*each · 3 travelers"))
    # A: the sheet shows the pill's figure and why
    u.click(pill)
    s = sheet(maya)
    expect(tid(s, "costs-each")).to_contain_text(re.compile(r"100\b"))
    expect(tid(s, "costs-planned")).to_contain_text("each · split across 3 travelers (2 haven't joined yet)")
    expect(tid(s, "costs-total")).to_contain_text(re.compile(r"300\b"))
    expect(tid(s, "costs-person")).to_have_count(0)
    maya.keyboard.press("Escape")
    code = _join_code(maya, u)
    expect(tid(sheet(maya), "people-waiting")).to_have_text(re.compile(r"^3 travelers · 2 haven't joined yet\."))
    maya.keyboard.press("Escape")

    sam = _join(server, new_page, "Sam", code)
    expect(head).to_contain_text("3 travelers · 1 hasn't joined", timeout=LIVE)
    # Still split by the planned group (the pill doesn't jump to a 2-way share)
    expect(pill).to_contain_text(re.compile(r"100\b.*each · 3 travelers"))
    # E: presence is a small "1 online", not a second set of avatars
    online = tid(head, "presence-online")
    expect(online).to_have_text(re.compile(r"^\S+ online$"), timeout=LIVE)  # names the one other person here
    expect(head.locator(".sy-here")).to_have_count(0)
    expect(head.locator(".sy-presence .gp-av")).to_have_count(0)
    u.click(pill)
    expect(tid(sheet(maya), "costs-planned")).to_contain_text("split across 3 travelers (1 hasn't joined yet)")
    maya.keyboard.press("Escape")

    _join(server, new_page, "Lee", code)
    expect(head).to_contain_text(re.compile(r"\b3 travelers\b"), timeout=LIVE)
    expect(head).not_to_contain_text("joined")
    expect(pill).to_contain_text(re.compile(r"100\b.*your share"), timeout=LIVE)
    u.click(pill)
    s = sheet(maya)
    expect(tid(s, "costs-planned")).to_have_count(0)
    expect(tid(s, "costs-person")).to_have_count(3)
    expect(s).not_to_contain_text("haven't joined")
    assert sam  # Sam's page stays open (presence) until the end


# ───────────────────────────── B. Local-mode Costs wording ─────────────────────────────
def test_local_costs_no_you_you_and_no_joining(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Rome", 2)], people=3)
    desktop.evaluate("""() => { const p = App.store.active();
        App.store.addEvent(p.id, { title: 'Dinner', kind: 'meal', date: p.stays[0].checkin, cost: { usd: 90, perPerson: false } }); }""")
    head = tid(desktop, "trip-head")
    expect(head).to_contain_text("3 travelers")
    expect(head).not_to_contain_text("joined")
    user.click(tid(desktop, "cost-pill"))
    s = sheet(desktop)
    expect(tid(s, "costs-person")).to_have_count(3)
    expect(s).not_to_contain_text("(you)")
    expect(s).not_to_contain_text("not joined")
    expect(s).not_to_contain_text("joined")
    expect(tid(s, "costs-person").filter(has_text="Traveler 2")).to_have_count(1)
    user.click(tid(s, "settle-toggle"))
    opts = s.locator("select[data-paid] option").all_inner_texts()
    assert not any("(you)" in o and o.startswith("You") for o in opts), opts


# ───────────────────────────── D. Train → flight after picking stations ─────────────────────────────
def test_train_stations_back_to_flight_retitles_and_resets_booked(desktop, user):
    goto_home(desktop)
    new_two_city_trip(user, "Lisbon", "Madrid")
    c = card(desktop)
    user.click(c.get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).from.code === 'LIS'")
    user.click(c.get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=train]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).mode === 'train'")
    # The audit's path: station names typed in From/To (saved at the city, no city of their own), then a picked station
    desktop.evaluate("""() => { const p = App.store.active(), e = p.events.find((x) => x.intercity);
        App.store.updateEvent(p.id, e.id, { from: { name: 'Gare do Oriente', lat: e.from.lat, lng: e.from.lng } });
        App.store.updateEvent(p.id, e.id, { to: { name: 'Atocha', lat: 40.4065, lng: -3.6895, kind: 'station' } }); }""")
    assert the_leg(desktop)["title"] == "Train · Gare do Oriente → Atocha", the_leg(desktop)["title"]
    user.click(c.get_by_test_id("leg-booked-toggle"))
    assert the_leg(desktop)["status"] == "booked"
    user.click(c.get_by_test_id("leg-mode").and_(desktop.locator("[data-mode=flight]")))
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).to.code === 'MAD'")
    e = the_leg(desktop)
    assert e["from"]["code"] == "LIS", e["from"]
    assert e["title"] == "Flight · Lisbon (LIS) → Madrid (MAD)", e["title"]
    assert e["status"] != "booked"
    expect(c).to_contain_text("Flight · Lisbon (LIS) → Madrid (MAD)")
    expect(c.get_by_test_id("leg-booked-toggle")).to_have_text("Booked?")
    expect(c.get_by_test_id("leg-booked-state")).to_have_count(0)
    t = desktop.get_by_test_id("toast").filter(has_text="Now a flight").last
    expect(t).to_contain_text("LIS → MAD")
    expect(t).to_contain_text("not booked yet")
    # Undo restores the train and its booking in one step
    t.get_by_role("button", name="Undo").click()
    desktop.wait_for_function("() => App.store.active().events.find((e) => e.intercity).mode === 'train'")
    e = the_leg(desktop)
    assert e["status"] == "booked" and e["title"] == "Train · Gare do Oriente → Atocha", e
    expect(c.get_by_test_id("leg-booked-state")).to_have_text("Booked ✓")


# ───────────────────────────── F. Phone Today ─────────────────────────────
def test_phone_today_next_in_time_and_one_directions_style(mobile):
    set_today(mobile, "2027-04-01", hour=8)
    goto_home(mobile)
    mu = User(mobile)
    create_trip(mu, stops=[("Paris", 2)], start="2027-04-01")
    mobile.evaluate("""() => { const p = App.store.active(), d = '2027-04-01', st = p.stays[0];
        App.store.addEvent(p.id, { kind: 'activity', title: 'Belem Tower', start: '09:00', date: d, stayId: st.id });
        App.store.addEvent(p.id, { kind: 'activity', title: 'Louvre Museum', location: 'Louvre Museum', lat: 48.8606, lng: 2.3376, start: '11:00', date: d, stayId: st.id });
        App.store.addEvent(p.id, { kind: 'activity', title: 'Eiffel Tower', location: 'Eiffel Tower', lat: 48.8584, lng: 2.2945, start: '15:00', date: d, stayId: st.id });
        App.store.setHotel(p.id, st.id, { name: 'Hotel du Parc', lat: 48.86, lng: 2.34, pn: 120 }); }""")
    today = tid(mobile, "today-card")
    nxt = today.locator(".sp-item.is-next")
    expect(nxt).to_have_count(1)
    expect(nxt).to_contain_text("Belem Tower")
    expect(tid(nxt, "next-label")).to_be_visible()
    expect(tid(nxt, "add-place")).to_be_visible()
    louvre = tid(today, "item").filter(has_text="Louvre Museum")
    d = tid(louvre, "today-directions")
    expect(d).to_be_visible()
    assert "48.8606" in d.get_attribute("href")
    expect(tid(louvre, "next-label")).to_have_count(0)
    # The later one keeps its small ➤
    expect(tid(tid(today, "item").filter(has_text="Eiffel Tower"), "item-go")).to_be_visible()
    # Same look for every Directions button on the card
    tn = tid(today, "tonight-directions")
    expect(tn).to_be_visible()
    expect(d).to_have_text("➤ Directions")
    expect(tn).to_have_text("➤ Directions")
    assert d.get_attribute("class") == tn.get_attribute("class"), (d.get_attribute("class"), tn.get_attribute("class"))
    style = "(e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.color, s.borderRadius, s.fontSize, s.height]; }"
    assert d.evaluate(style) == tn.evaluate(style)


# ───────────────────────────── G. Late place results attach to the item just added ─────────────────────────────
def _slow_photon(page, ms=900):
    page.evaluate("""(ms) => { const f = window.fetch; window.fetch = (u, ...a) => String(u).includes('photon')
        ? new Promise((r) => setTimeout(r, ms)).then(() => f(u, ...a)) : f(u, ...a); }""", ms)


def test_enter_before_results_attaches_close_place_once(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01")
    _slow_photon(desktop)
    inp = tid(desktop, "day").first.get_by_test_id("day-add-input")
    inp.click()
    inp.fill("teamlab planet")
    inp.press("Enter")                          # before the place results arrive
    ev = next(e for e in plan_json(desktop)["events"] if e["title"] == "teamlab planet")
    assert ev.get("lat") is None
    desktop.wait_for_function("() => App.store.active().events.some((e) => e.title === 'teamlab planet' && e.lat != null)", timeout=5000)
    ev = next(e for e in plan_json(desktop)["events"] if e["title"] == "teamlab planet")
    assert abs(ev["lat"] - 35.6491) < 0.01 and ev["location"].startswith("teamLab Planets"), ev
    # Not a match: stays a plain item
    inp.fill("teamlab after lunch")
    inp.press("Enter")
    desktop.wait_for_timeout(1800)
    ev = next(e for e in plan_json(desktop)["events"] if e["title"] == "teamlab after lunch")
    assert ev.get("lat") is None, ev


def test_enter_before_results_attaches_place_to_suggestion(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], start="2027-04-01", people=2)
    ms = plan_json(desktop)["members"]
    me_as(desktop, next(m["name"] for m in ms if m["role"] != "organizer"))
    _slow_photon(desktop)
    inp = tid(desktop, "day").first.get_by_test_id("day-add-input")
    inp.click()
    inp.fill("teamlab planet")
    inp.press("Enter")
    desktop.wait_for_function("""() => App.store.active().suggestions.some((s) => s.type === 'add_event' && s.data.title === 'teamlab planet'
        && s.data.lat != null)""", timeout=5000)
    s = next(s for s in plan_json(desktop)["suggestions"] if s["type"] == "add_event")
    assert s["data"]["title"] == "teamlab planet" and abs(s["data"]["lng"] - 139.7898) < 0.01, s
