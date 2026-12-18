"""Audit 8 (first-time-user walkthrough, round 8) fixes, group side.

1. "Your suggestions N" counts only suggestions still waiting; each "Maya accepted your suggestion" toast shows once.
7. Join by code: nothing to choose → joined right away ("You joined … as Sam"); the dialog says "Join", not "OK".
8. After joining, one notice says the role in plain words; one role vocabulary in the invite dropdown and the member
   list; the approval switch is for organizers only.
9. Inline suggestion cards and the To decide sheet: Accept first; "To decide 1" goes to the inline card.
13. No two people on a trip get the same emoji.
14. People sheet: approval explained once, "Copy code" on its own line, the same link + code on every visit.
15. Home: one "Join a trip" button.
"""
import itertools
import re

import pytest
from playwright.sync_api import expect

from conftest import User, create_trip, goto_home, me_as, plan_json, sheet, tid

LIVE = 8000
_ips = itertools.count(1)


def _own_ip(page):
    """Each person signs up from their own address so the server's per-IP sign-up limit isn't used up."""
    n = next(_ips)
    ip = f"10.88.{n // 250}.{n % 250 + 1}"
    page.context.route(re.compile(r".*/api/auth/signup$"), lambda route: route.continue_(headers={**route.request.headers, "x-forwarded-for": ip}))
    return page


def _person(server, new_page, name, mobile=False):
    from test_server import signup
    page = _own_ip(new_page(name.lower(), mobile=mobile))
    signup(page, server, name)
    expect(tid(page, "home").or_(tid(page, "new-trip")).first).to_be_visible(timeout=10000)
    page.keyboard.press("Escape")
    return page


def _set_account_emoji(page, emoji):
    page.evaluate("""async (e) => { const r = await fetch('/api/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Tripboard': '1' },
        body: JSON.stringify({ emoji: e }) }); if (!r.ok) throw new Error('profile ' + r.status); App.auth.user.emoji = e; }""", emoji)


def _saved(page):
    page.wait_for_function("() => App.sync.status === 'saved'", timeout=10000)


def _join_code(page, user):
    user.click(tid(page, "invite-btn"))
    code = tid(page, "join-code")
    expect(code).to_have_text(re.compile(r"^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$"), timeout=10000)
    return code.inner_text().strip()


def _join_buttons(page):
    return page.get_by_role("button", name=re.compile(r"join a trip", re.I))


# ───────────────────────────── 7, 8, 13, 14, 15: joining by code ─────────────────────────────
@pytest.mark.server
def test_join_by_code_is_immediate_and_says_the_role(server, new_page):
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14")
    _saved(maya)
    maya_emoji = plan_json(maya)["members"][0]["emoji"]

    # 14. People sheet: the code has its own line for "Copy code"; approval is explained once
    code = _join_code(maya, u)
    s = sheet(maya)
    code_box = tid(s, "join-code").bounding_box()
    copy_box = s.get_by_role("button", name="Copy code").bounding_box()
    assert copy_box["y"] >= code_box["y"] + code_box["height"] - 1, (code_box, copy_box)
    expect(tid(s, "invite-help")).to_have_count(0)  # audit 9: no sentence repeating the approval switch
    expect(tid(s, "approval-setting")).to_contain_text("Travelers' changes need my approval")
    link = tid(s, "invite-link").input_value()
    # 8. One role vocabulary: the invite dropdown says the same words as the member list
    assert [o.strip() for o in tid(s, "invite-role").locator("option").all_inner_texts()] == ["Traveler (suggests & votes)", "Viewer (can only view)"]
    # 14. The same link and code on every visit (and after a reload), not a new one each time
    tid(maya, "sheet-close").last.click()
    expect(tid(maya, "sheet")).to_have_count(0)
    assert _join_code(maya, u) == code
    maya.keyboard.press("Escape")
    maya.reload()
    expect(tid(maya, "trip")).to_be_visible(timeout=10000)
    assert _join_code(maya, u) == code
    assert tid(sheet(maya), "invite-link").input_value().rsplit("/", 1)[-1] in (link.rsplit("/", 1)[-1], code.replace("-", ""))
    maya.keyboard.press("Escape")

    # 15. A new person's Home: exactly one "Join a trip"
    sam = _person(server, new_page, "Sam", mobile=True)
    expect(tid(sam, "home")).to_be_visible()
    expect(_join_buttons(sam)).to_have_count(1)
    _set_account_emoji(sam, maya_emoji)        # 13. Sam's account emoji is the one Maya has on the trip
    s_ = User(sam)
    # 7. Code → joined (nobody to pick): 2 actions, no landing screen
    with s_.budget("join a trip with a code (no choice)", 2):
        s_.click(_join_buttons(sam).first)
        box = tid(sam, "join-code-input")
        expect(box).to_have_attribute("placeholder", "8-character code")
        expect(sam.locator(".tb-modal").get_by_role("button", name="Join", exact=True)).to_be_visible()
        expect(sam.locator(".tb-modal").get_by_role("button", name="OK")).to_have_count(0)
        box.fill(code.lower())
        s_.key("Enter")
        expect(tid(sam, "trip-name")).to_have_value(re.compile("Lisbon"), timeout=10000)
    expect(sam.get_by_text(re.compile(r"invited you", re.I))).to_have_count(0)
    # 8. One notice with the role in plain words
    notice = sam.get_by_test_id("toast").filter(has_text="You joined")
    expect(notice).to_contain_text(re.compile(r"You joined “Lisbon.*” as Sam\. You're a traveler: your changes go to Maya for approval\."))
    # 13. Different emojis on the trip
    sam.wait_for_function("() => App.store.active().members.length >= 2")
    emojis = [m.get("emoji") for m in plan_json(sam)["members"] if m.get("emoji")]
    assert len(emojis) == len(set(emojis)) and len(emojis) >= 2, emojis
    # 8. The traveler doesn't get the organizer's switch, just one sentence; roles use the same words
    s_.click(tid(sam, "invite-btn"))
    ps = sheet(sam)
    expect(tid(ps, "approval-setting")).to_have_count(0)
    expect(tid(ps, "approval-note")).to_have_text("Travelers' changes go to Maya for approval. Votes and “I'm out” are always direct.")
    expect(ps.get_by_test_id("person").filter(has_text="Sam")).to_contain_text("Traveler (suggests & votes)", timeout=LIVE)
    expect(ps.get_by_test_id("person").filter(has_text="Maya")).to_contain_text("Organizer")
    sam.keyboard.press("Escape")
    # Maya's member list names Sam's role with the dropdown's words
    u.click(tid(maya, "invite-btn"))
    sel = sheet(maya).get_by_test_id("person").filter(has_text="Sam").locator("select")
    expect(sel).to_be_visible(timeout=LIVE)
    expect(sel.locator("option:checked")).to_have_text("Traveler (suggests & votes)")
    maya.keyboard.press("Escape")
    # 15. With a trip on Home: still exactly one "Join a trip" (the header one)
    tid(sam, "back-home").click()
    expect(tid(sam, "home")).to_be_visible()
    expect(_join_buttons(sam)).to_have_count(1)
    expect(tid(sam, "join-trip-btn")).to_be_visible()


@pytest.mark.server
def test_join_by_code_with_a_real_choice_keeps_the_landing(server, new_page):
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Porto", 2)], start="2027-06-01")
    maya.evaluate("() => App.group.addMember(App.store.active().id, { name: 'Bea' })")
    # wait until the SERVER has Bea (status can read 'saved' before the debounced save even starts)
    maya.wait_for_function("""async () => { const id = App.store.active().id;
        const r = await fetch('/api/plans/' + id, { credentials: 'same-origin' }); if (!r.ok) return false;
        const j = await r.json(); const doc = j.doc || j.plan || j;
        return (doc.members || []).some(m => m.name === 'Bea'); }""", timeout=10000, polling=300)
    code = _join_code(maya, u)
    maya.keyboard.press("Escape")

    tom = _person(server, new_page, "Tom")
    t = User(tom)
    # a wrong code: said in the dialog, which stays open
    t.click(_join_buttons(tom).first)
    tid(tom, "join-code-input").fill("ABCD-EFGH")
    t.key("Enter")
    expect(tid(tom, "join-code-error")).to_contain_text("No trip has that code")
    # the right one: Bea hasn't joined, so "Which one is you?" is a real choice → the landing
    tid(tom, "join-code-input").fill(code)
    t.key("Enter")
    expect(tom.get_by_text(re.compile(r"which one is you", re.I)).first).to_be_visible(timeout=10000)
    tom.get_by_role("button", name="I'm new").click()
    t.click(tid(tom, "join-accept"))
    expect(tid(tom, "trip-name")).to_have_value(re.compile("Porto"), timeout=10000)
    expect(tom.get_by_test_id("toast").filter(has_text="You joined")).to_contain_text("You're a traveler: your changes go to Maya for approval.")


@pytest.mark.server
def test_view_only_code_joins_with_a_viewer_notice(server, new_page):
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Madrid", 2)], start="2027-06-01")
    _saved(maya)
    u.click(tid(maya, "invite-btn"))
    u.select(tid(maya, "invite-role"), value="viewer")
    code = tid(maya, "join-code")
    expect(code).to_have_text(re.compile(r"^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$"), timeout=10000)
    code = code.inner_text().strip()
    maya.keyboard.press("Escape")
    mom = _person(server, new_page, "Mom")
    _join_buttons(mom).first.click()
    tid(mom, "join-code-input").fill(code)
    mom.keyboard.press("Enter")
    expect(tid(mom, "trip-name")).to_have_value(re.compile("Madrid"), timeout=10000)
    expect(mom.get_by_test_id("toast").filter(has_text="You joined")).to_contain_text("You can view this trip.")


# ───────────────────────────── 1: your suggestions + decision toast once ─────────────────────────────
@pytest.mark.server
def test_your_suggestions_pill_counts_waiting_only_and_toast_shows_once(server, new_page):
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14")
    _saved(maya)
    code = _join_code(maya, u)
    maya.keyboard.press("Escape")
    sam = _person(server, new_page, "Sam")
    _join_buttons(sam).first.click()
    tid(sam, "join-code-input").fill(code)
    sam.keyboard.press("Enter")
    expect(tid(sam, "trip")).to_be_visible(timeout=10000)
    s = User(sam)
    s.type_enter(tid(sam, "day").first.get_by_test_id("day-add-input"), "Belem Tower", wait_suggestions=False)
    expect(tid(sam, "yours-pill")).to_contain_text("1")
    # Maya accepts inline
    card = maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Belem Tower").first
    expect(card).to_be_visible(timeout=LIVE)
    u.click(card.get_by_test_id("accept"))
    # Sam: told once; the pill is gone (nothing is waiting any more)
    expect(sam.get_by_test_id("toast").filter(has_text="Maya accepted your suggestion")).to_be_visible(timeout=LIVE)
    expect(tid(sam, "yours-pill")).to_have_count(0)
    for _ in range(2):
        sam.reload()
        expect(tid(sam, "trip")).to_be_visible(timeout=10000)
        sam.wait_for_timeout(1200)
        expect(sam.get_by_text("accepted your suggestion")).to_have_count(0)
        expect(tid(sam, "yours-pill")).to_have_count(0)
    # a second tab of Sam's doesn't bring it back either
    sam2 = sam.context.new_page()
    sam2.goto(sam.url)
    expect(tid(sam2, "trip")).to_be_visible(timeout=10000)
    sam2.wait_for_timeout(1200)
    expect(sam2.get_by_text("accepted your suggestion")).to_have_count(0)
    sam2.close()


# ───────────────────────────── 9: one button order; "To decide 1" goes to the card ─────────────────────────────
def _local_trip_with_one_suggestion(page, user):
    goto_home(page)
    create_trip(user, stops=[("Kyoto", 3)], start="2027-01-02", people=2)
    org = next(m["name"] for m in plan_json(page)["members"] if m["role"] == "organizer")
    other = next(m["name"] for m in plan_json(page)["members"] if m["role"] != "organizer")
    me_as(page, other)
    user.type_enter(tid(page, "day").nth(2).get_by_test_id("day-add-input"), "Fushimi Inari", wait_suggestions=False)
    me_as(page, org)
    return org


def test_decide_pill_goes_to_the_single_inline_card_and_accept_comes_first(desktop, user):
    _local_trip_with_one_suggestion(desktop, user)
    pill = tid(desktop, "decide-pill")
    expect(pill).to_contain_text("1")
    card = desktop.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Fushimi Inari").first
    desktop.evaluate("() => document.querySelector('[data-testid=plan]').closest('.s-plan, .s-body, main')?.scrollTo?.(0, 0)")
    with user.budget("see the one thing to decide", 1):
        user.click(pill)
    expect(tid(desktop, "sheet")).to_have_count(0)
    expect(card).to_have_class(re.compile(r"\bs-flash\b"))
    expect(card).to_be_in_viewport()
    # Accept before Not now, like the To decide sheet
    a, d = card.get_by_test_id("accept").bounding_box(), card.get_by_test_id("decline").bounding_box()
    assert a["x"] < d["x"], (a, d)
    desktop.evaluate("() => App.sheets.open('decide')")
    sc = sheet(desktop).get_by_test_id("proposal").first
    a2, d2 = sc.get_by_test_id("accept").bounding_box(), sc.get_by_test_id("decline").bounding_box()
    assert a2["x"] < d2["x"], (a2, d2)


def test_decide_pill_opens_the_sheet_for_several(desktop, user):
    _local_trip_with_one_suggestion(desktop, user)
    org = next(m["name"] for m in plan_json(desktop)["members"] if m["role"] == "organizer")
    other = next(m["name"] for m in plan_json(desktop)["members"] if m["role"] != "organizer")
    me_as(desktop, other)
    user.type_enter(tid(desktop, "day").nth(1).get_by_test_id("day-add-input"), "Nishiki Market", wait_suggestions=False)
    me_as(desktop, org)
    expect(tid(desktop, "decide-pill")).to_contain_text("2")
    user.click(tid(desktop, "decide-pill"))
    expect(sheet(desktop).get_by_test_id("proposal")).to_have_count(2)


# ───────────────────────────── 13: distinct emojis for local adds ─────────────────────────────
def test_travelers_added_locally_get_distinct_emojis(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Seoul", 2)], start="2027-03-01")
    user.click(tid(desktop, "invite-btn"))
    form = tid(desktop, "add-traveler")
    for name in ("Ann", "Ben", "Cat"):
        user.type_enter(form.locator("input[name=name]"), name, wait_suggestions=False)
    # a taken emoji isn't offered, and the API refuses to hand it out twice
    taken = [m["emoji"] for m in plan_json(desktop)["members"] if m.get("emoji")]
    for e in taken:
        expect(form.locator(f"[data-emoji='{e}']")).to_have_count(0)
    desktop.evaluate("(e) => App.group.addMember(App.store.active().id, { name: 'Dee', emoji: e })", taken[0])
    emojis = [m.get("emoji") for m in plan_json(desktop)["members"] if m.get("emoji")]
    assert len(emojis) == len(set(emojis)) and len(emojis) >= 4, emojis


# ───────────────────────────── Admin console link in the account menu ─────────────────────────────
@pytest.mark.server
def test_account_menu_admin_link_only_for_admins(server, new_page):
    """The test server sets no ADMIN_EMAILS: a normal user has no "Admin console"; an account the server marks
    isAdmin (simulated on the client) gets it, linking to /admin/."""
    ann = _person(server, new_page, "Ann")
    assert ann.evaluate("async () => (await (await fetch('/api/me')).json()).user.isAdmin") is False
    tid(ann, "account").first.click()
    expect(ann.get_by_role("menuitem", name=re.compile("Sign out"))).to_be_visible()
    expect(ann.get_by_role("menuitem", name=re.compile("Admin console"))).to_have_count(0)
    ann.keyboard.press("Escape")
    ann.evaluate("() => { App.auth.user.isAdmin = true; }")
    tid(ann, "account").first.click()
    expect(ann.get_by_role("menuitem", name=re.compile("Admin console"))).to_be_visible()
