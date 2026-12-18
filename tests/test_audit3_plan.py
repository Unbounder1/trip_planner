"""Audit 3 (UX_AUDIT_3.md) fixes on the plan side: viewers are read-only everywhere (#1, #5), the cost pill shows my
own share (#6), the map credit never covers the list on phones (#7), "Preview Day 1" shows the real Today card (#11),
"Maya declined your suggestion" notices (#10), no duplicate "Book ↗" buttons and natural suggestion sentences (#12).

Example trip (local mode): Alex (organizer, me by default), Bea, Chen, Dana, Eli. Dec 28, 2026 – Jan 13, 2027.
Approval mode is on, so Bea's plan changes become suggestions.
"""
import re
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import (User, create_trip, day_for, goto_home, item, me_as, open_example, open_item, plan_json, set_today,
                      sheet, tid)
from test_server import LIVE, _invite_url, _join, signup

SHOTS = Path("/private/tmp/claude-501/s/676354305429/scratchpad/agent-g1")
MONEY = re.compile(r"[$€£¥][\d,]+")


def shot(page, name):
    try:
        SHOTS.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(SHOTS / f"{name}.png"))
    except Exception:
        pass


def _no_approval_toast(page):
    expect(page.get_by_test_id("toast").filter(has_text=re.compile(r"for approval", re.I))).to_have_count(0)


_ips = iter(range(1, 10000))


def _own_ip(page):
    """Each person signs up from their own address (as in real life), so these sign-ups don't use up the server's
    per-IP sign-up limit for the rest of the suite (the server trusts X-Forwarded-For from localhost)."""
    n = next(_ips)
    ip = f"10.44.{n // 250}.{n % 250 + 1}"
    page.context.route(re.compile(r".*/api/auth/signup$"), lambda route: route.continue_(headers={**route.request.headers, "x-forwarded-for": ip}))
    return page


@pytest.fixture
def maya(server, new_page):
    page = _own_ip(new_page("maya"))
    signup(page, server, "Maya")
    expect(tid(page, "home").or_(tid(page, "new-trip")).first).to_be_visible(timeout=10000)
    page.keyboard.press("Escape")
    return page


# ───────────────────────────── 1. Viewers: read-only everywhere ─────────────────────────────
def test_viewer_reads_activity_card_and_sees_stop_headers(server, maya, new_page):
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2), ("Porto", 2)], start="2027-05-14", people=3)
    day1 = tid(maya, "day").first
    u.type_enter(day1.get_by_test_id("day-add-input"), "Tram 28 at 10am", wait_suggestions=False)
    open_item(u, maya, "Tram 28")
    u.fill(tid(maya, "item-cost"), "25")
    u.fill(tid(maya, "item-notes"), "Board at Martim Moniz")
    maya.keyboard.press("Escape")
    maya.wait_for_function("() => App.store.active().events.some(e => e.title.startsWith('Tram 28') && e.cost && e.notes)")
    url = _invite_url(maya, u, role="view")

    lee = _own_ip(new_page("lee", mobile=True))
    _join(lee, url, "Lee")
    lee.wait_for_function("() => App.readOnly(App.store.active())", timeout=LIVE)
    # One quiet note at the top
    note = tid(lee, "viewer-note")
    expect(note).to_have_count(1)
    expect(note).to_contain_text("You can view this trip")
    # City headers render (name + dates + nights), with nothing to edit
    heads = tid(lee, "stop-head")
    expect(heads).to_have_count(2)
    expect(heads.nth(0)).to_contain_text("Lisbon")
    expect(heads.nth(0)).to_contain_text(re.compile(r"May 14 – May 16"))
    expect(heads.nth(1)).to_contain_text("Porto")
    expect(heads.nth(0).get_by_test_id("stop-nights-inline")).to_contain_text("2 nights")
    expect(heads.nth(0).locator("button[data-act=nights]")).to_have_count(0)
    expect(tid(lee, "stop-menu")).to_have_count(0)
    expect(tid(lee, "stop-edit")).to_have_count(0)
    # Cost pill: a viewer pays nothing, so the average with its label
    expect(tid(lee, "cost-pill")).to_contain_text(re.compile(r"[$€]\d+.*per person"))
    shot(lee, "viewer_plan_390")

    # Tapping an activity opens a clean read-only card
    l = User(lee)
    s = open_item(l, lee, "Tram 28")
    card = s.get_by_test_id("item-sheet")
    expect(card).to_have_attribute("data-readonly", "1")
    expect(s.locator("input, textarea, select")).to_have_count(0)
    expect(tid(s, "item-delete")).to_have_count(0)
    expect(tid(s, "suggest-banner")).to_have_count(0)
    expect(s).not_to_contain_text(re.compile(r"approval", re.I))
    expect(tid(s, "item-view-when")).to_contain_text(re.compile(r"Day 1 · Friday, May 14 · 10"))
    expect(tid(s, "item-view-cost")).to_contain_text(re.compile(r"[$€]25 per person"))
    expect(tid(s, "item-view-notes")).to_contain_text("Martim Moniz")
    expect(tid(s, "item-directions")).to_have_attribute("href", re.compile(r"google\.com/maps"))
    # Audit 11: an online trip has no placeholder seats, so Maya is its only traveler: no "Who's going" list
    # (it shows from two travelers on; the viewer Lee is not one).
    expect(tid(s, "item-view-going")).to_have_count(0)
    lee.wait_for_timeout(400)  # sheet slide-in
    shot(lee, "viewer_item_390")
    lee.keyboard.press("Escape")
    lee.wait_for_timeout(500)
    _no_approval_toast(lee)
    assert plan_json(lee)["suggestions"] == []
    # Nothing a viewer can reach in the list makes a suggestion either (backstop: the store refuses)
    lee.evaluate("() => App.store.addEvent(App.store.active().id, { title: 'Sneaky', date: '2027-05-14' })")
    lee.wait_for_timeout(300)
    _no_approval_toast(lee)
    assert plan_json(lee)["suggestions"] == []
    expect(item(lee, "Sneaky")).to_have_count(0)
    # Desktop: same card
    lee.set_viewport_size({"width": 1440, "height": 900})
    s = open_item(l, lee, "Tram 28")
    expect(s.locator("input, textarea, select")).to_have_count(0)
    lee.wait_for_timeout(400)
    shot(lee, "viewer_item_desktop")


def test_declined_notice_reaches_the_author_live(server, maya, new_page):
    """#10: Sam suggests; Maya declines on her device; Sam gets one toast, live."""
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 3)], start="2027-05-14", people=2)
    url = _invite_url(maya, u)
    sam = _own_ip(new_page("sam", mobile=True))
    _join(sam, url, "Sam")
    s = User(sam)
    s.type_enter(tid(sam, "day").nth(1).get_by_test_id("day-add-input"), "Fado night 9pm", wait_suggestions=False)
    prop = maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Fado night")
    expect(prop).to_be_visible(timeout=LIVE)
    expect(prop).to_contain_text(re.compile(r"Adding Fado night · 9pm"))  # under Saturday: no repeated day
    u.click(prop.get_by_test_id("decline"))
    notice = sam.get_by_test_id("toast").filter(has_text="Maya declined your suggestion: Add Fado night")
    expect(notice).to_have_count(1, timeout=LIVE)
    shot(sam, "declined_toast_390")
    # Once only: a reload doesn't repeat it
    sam.reload()
    expect(tid(sam, "trip")).to_be_visible(timeout=10000)
    sam.wait_for_timeout(1200)
    expect(sam.get_by_test_id("toast").filter(has_text="declined your suggestion")).to_have_count(0)


# ───────────────────────────── 2. Cost pill: my own share ─────────────────────────────
def test_cost_pill_shows_my_share_desktop(desktop, user):
    open_example(desktop)
    pill = tid(desktop, "cost-pill")
    expect(pill).to_contain_text(re.compile(r"\$[\d,]+ your share"))
    mine = MONEY.search(pill.inner_text()).group(0)
    me_as(desktop, "Bea")
    # Bea is out of something costed → her share differs from Alex's, and the pill follows the person
    open_item(user, desktop, "Zhangjiajie West → Guangzhou")
    user.click(tid(desktop, "rsvp-me"))
    desktop.keyboard.press("Escape")
    expect(pill).not_to_contain_text(mine)
    bea = MONEY.search(pill.inner_text()).group(0)
    user.click(pill)
    expect(tid(desktop, "costs-person").filter(has_text="Bea")).to_contain_text(bea)
    shot(desktop, "cost_pill_desktop")


def test_cost_pill_mobile_is_labelled(mobile):
    open_example(mobile)
    pill = tid(mobile, "cost-pill")
    txt = " ".join(pill.inner_text().split())
    assert re.fullmatch(r"You: \$[\d,]+", txt), txt
    shot(mobile, "cost_pill_390")


def test_cost_pill_solo_trip_per_person(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)], people=1)
    user.type_enter(tid(desktop, "day").first.get_by_test_id("day-add-input"), "Bouchon dinner", wait_suggestions=False)
    open_item(user, desktop, "Bouchon dinner")
    user.fill(tid(desktop, "item-cost"), "30")
    desktop.keyboard.press("Escape")
    expect(tid(desktop, "cost-pill")).to_have_text(re.compile(r"[$€]30\s*total"))


# ───────────────────────────── 3. Map credit on phones ─────────────────────────────
def test_map_credit_never_covers_the_list_on_phone(mobile):
    open_example(mobile)
    mobile.wait_for_timeout(1500)
    attrib = mobile.locator(".maplibregl-ctrl-attrib")
    if not attrib.count():
        pytest.skip("map didn't start in this browser")
    expect(attrib.first).to_be_hidden()
    shot(mobile, "list_no_credit_390")
    tid(mobile, "map-toggle").click()
    mobile.wait_for_timeout(800)
    # In the map view it's the compact (i) button, folded
    expect(attrib.first).to_be_visible()
    expect(mobile.locator(".maplibregl-ctrl-attrib-inner").first).to_be_hidden()
    shot(mobile, "map_credit_folded_390")


# ───────────────────────────── 4. Preview Day 1 ─────────────────────────────
@pytest.mark.parametrize("phone", [False, True], ids=["desktop", "phone"])
def test_preview_day1_shows_the_today_card(desktop, mobile, phone):
    page = mobile if phone else desktop
    set_today(page, "2026-12-17")
    goto_home(page)
    open_example(page)
    expect(tid(page, "today-card")).to_have_count(0)
    tid(page, "preview-day1").click()
    card = tid(page, "today-card")
    expect(card).to_be_visible()
    expect(card).to_be_in_viewport()
    expect(tid(card, "preview-tag")).to_have_text(re.compile("Preview", re.I))
    expect(card).to_contain_text("Day 1")
    expect(card).to_contain_text("Monday, December 28")
    expect(card).to_contain_text("Train G2445")  # Day 1's first thing, as the card will show it
    expect(tid(card, "today-directions")).to_be_visible()
    expect(card).to_contain_text("Tonight")
    expect(tid(page, "countdown-card")).to_have_count(0)
    shot(page, f"preview_day1_{'390' if phone else 'desktop'}")
    tid(card, "exit-preview").click()
    expect(tid(page, "today-card")).to_have_count(0)
    expect(tid(page, "countdown-card")).to_be_visible()


# ───────────────────────────── 5. Accepted / declined notice (local) ─────────────────────────────
def test_accepted_and_declined_notices_once(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    day = day_for(desktop, r"Jan\s*9\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Fado night 9pm", wait_suggestions=False)
    user.type_enter(day.get_by_test_id("day-add-input"), "Ice lantern walk", wait_suggestions=False)
    me_as(desktop, "Alex")
    expect(desktop.get_by_test_id("toast").filter(has_text="your suggestion")).to_have_count(0)
    day.get_by_test_id("proposal").filter(has_text="Fado night").get_by_test_id("decline").click()
    day.get_by_test_id("proposal").filter(has_text="Ice lantern").get_by_test_id("accept").click()
    # Alex decided: Alex isn't told about his own decisions
    expect(desktop.get_by_test_id("toast").filter(has_text="your suggestion")).to_have_count(0)
    me_as(desktop, "Bea")
    expect(desktop.get_by_test_id("toast").filter(has_text=re.compile(r"of your suggestions accepted, 1 declined|Alex (accepted|declined) your suggestion"))).to_have_count(1)
    # remembered per trip + member in localStorage (audit 8: a decision toast shows once, across reloads and tabs)
    seen = desktop.evaluate("""() => { const p = App.store.active();
        return JSON.parse(localStorage.getItem('tb.sugSeen.v2:' + p.id + ':' + App.group.meId(p)) || '[]'); }""")
    assert len(seen) == 2
    desktop.wait_for_timeout(7000)  # let it go
    me_as(desktop, "Alex")
    me_as(desktop, "Bea")
    desktop.wait_for_timeout(400)
    expect(desktop.get_by_test_id("toast").filter(has_text="your suggestion")).to_have_count(0)


def test_single_decline_notice_wording(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    day = day_for(desktop, r"Jan\s*9\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Fado night 9pm", wait_suggestions=False)
    me_as(desktop, "Alex")
    day.get_by_test_id("proposal").filter(has_text="Fado night").get_by_test_id("decline").click()
    me_as(desktop, "Bea")
    expect(desktop.get_by_test_id("toast").filter(has_text="Alex declined your suggestion: Add Fado night")).to_have_count(1)
    shot(desktop, "declined_toast_desktop")


# ───────────────────────────── 6. Book links + suggestion sentences ─────────────────────────────
def test_travel_card_has_no_duplicate_book_buttons(desktop, user):
    open_example(desktop)
    card = tid(desktop, "travel-card").filter(has_text="Train G2445").first
    btns = card.get_by_test_id("travel-book")
    texts = [t.strip() for t in btns.all_inner_texts()]
    assert texts, "the leg offers a booking link"
    assert len(set(texts)) == len(texts), texts
    hrefs = [btns.nth(i).get_attribute("href") for i in range(btns.count())]
    assert len(set(hrefs)) == len(hrefs), hrefs
    assert all(t != "Book ↗" for t in texts) or len(texts) == 1, texts
    s = open_item(user, desktop, "Train G2445")
    links = [t.strip() for t in s.locator(".si-links a").all_inner_texts()]
    assert len(set(links)) == len(links), links


def test_suggestion_sentences_read_naturally(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    stop = tid(desktop, "stop").first
    name = plan_json(desktop)["stays"][0]["name"]
    stop.locator("button[data-act=nights][data-d='1']").click()
    prop = stop.get_by_test_id("proposal").first
    expect(prop).to_contain_text(f"Changing {name}'s dates to Dec 28–Jan 1 (4 nights)")
    full = desktop.evaluate("() => { const p = App.store.active(); const s = p.suggestions.find(x => x.type === 'edit_stop' && x.status === 'open' && x.authorId === App.group.meId(p)); return App.plan.util.sentence(p, s); }")
    assert full == f"Bea suggests changing {name}'s dates to Dec 28–Jan 1 (4 nights)", full
    day = day_for(desktop, r"Jan\s*9\b")
    user.type_enter(day.get_by_test_id("day-add-input"), "Fado night 9pm", wait_suggestions=False)
    expect(day.get_by_test_id("proposal").filter(has_text="Fado night")).to_contain_text("Adding Fado night · 9pm")
    # An edit names the activity once, then says "its"
    s = open_item(user, desktop, "Beijing Road")
    user.fill(tid(desktop, "item-time"), "19:00")
    desktop.keyboard.press("Escape")
    # the item sheet saves on the next tick (so the plan never re-renders under a click): wait for it
    desktop.wait_for_function("() => { const p = App.store.active(); return p.suggestions.some(x => x.type === 'edit_event' && x.status === 'open' && x.authorId === App.group.meId(p)); }", timeout=3000)
    txt = desktop.evaluate("() => { const p = App.store.active(); const s = p.suggestions.filter(x => x.type === 'edit_event' && x.status === 'open' && x.authorId === App.group.meId(p)).pop(); return App.plan.util.sentence(p, s); }")
    assert re.match(r"Bea suggests changing Beijing Road.*'s time to 7pm", txt), txt
