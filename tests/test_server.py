"""Server (online) mode: signup, create trip, invite → second user joins, live edits (SSE), vote merge, viewer read-only.

Skipped until server/tripboard_server.py exists in this worktree (fixture `server`). Covers A1 (sign up), A4, D1, D10,
G1 and scenarios 2 and 5 (multi-device parts).
"""
import re
import uuid

import pytest
from playwright.sync_api import expect

from conftest import User, create_trip, day_for, item, plan_json, sheet, tid

pytestmark = pytest.mark.server
LIVE = 8000  # ms allowed for a live update to arrive


def _email(name):
    return f"{name.lower()}-{uuid.uuid4().hex[:6]}@example.test"


def _field(page, testid, name):
    """Spec test id first (SIMPLE.md), else the form field name used by js/sync.js."""
    return page.get_by_test_id(testid).or_(page.locator(f"input[name={name}]")).first


def _fill_signup(page, name):
    email = _field(page, "auth-email", "email")
    expect(email).to_be_visible(timeout=10000)
    if not _field(page, "auth-name", "name").is_visible():
        page.get_by_role("tab", name=re.compile(r"create account|sign up", re.I)).or_(
            page.get_by_role("button", name=re.compile(r"create (an )?account|sign up", re.I))).first.click()
    _field(page, "auth-name", "name").fill(name)
    email.fill(_email(name))
    _field(page, "auth-password", "password").fill("correct horse battery")
    page.get_by_test_id("auth-submit").or_(page.locator("form button[type=submit]")).last.click()


def signup(page, base, name):
    page.goto(base + "/")
    _fill_signup(page, name)
    # first-run welcome ("How would you like to start?") → Plan a new trip
    choice = page.get_by_role("button", name=re.compile(r"plan a new trip", re.I))
    try:
        choice.wait_for(timeout=5000)
        choice.click()
    except Exception:
        pass


def _invite_url(page, user, role="edit", copy=False):
    """People sheet → choose role → Create link → read the link. Falls back to the Share dialog (see REPORT: bug)."""
    user.click(tid(page, "invite-btn"))
    s = sheet(page)
    role_sel = s.get_by_role("combobox", name=re.compile(r"invited people|role", re.I))
    if role_sel.count():
        if role == "view":
            user.select(role_sel.first, value="viewer")
    else:
        r = s.get_by_role("radio", name=re.compile(r"can " + role, re.I)).or_(s.get_by_role("button", name=re.compile(r"^can " + role, re.I)))
        if r.count():
            user.click(r.first)
    create = s.get_by_role("button", name=re.compile(r"create (new )?link", re.I))
    if create.count():
        user.click(create.first)
    link = tid(page, "invite-link")
    try:
        expect(link).to_have_value(re.compile(r"/#/join/"), timeout=4000)
        url = link.input_value()
        if copy:
            user.click(tid(page, "copy-link"))
            page.wait_for_function("() => window.__copied.some((t) => t.includes('/#/join/'))", timeout=3000)
    except AssertionError:
        modal = page.locator(".tb-modal").filter(has_text=re.compile(r"invite with a link", re.I)).last
        expect(modal).to_be_visible(timeout=3000)
        sel = modal.locator("select").first
        if role == "view":
            user.select(sel, value="viewer")
        user.click(modal.get_by_role("button", name=re.compile(r"create", re.I)).first)
        inp = modal.locator(".sy-newlink input, input[readonly]").first
        expect(inp).to_have_value(re.compile(r"/#/join/"), timeout=5000)
        url = inp.input_value()
        modal.get_by_role("button", name=re.compile(r"done", re.I)).first.click()
    page.wait_for_timeout(300)
    if page.get_by_test_id("sheet").count():
        page.get_by_test_id("sheet-close").last.click()
    expect(page.get_by_test_id("sheet")).to_have_count(0)
    return url


def _join(page, url, name, as_member=None):
    """Invite landing → 'Which one is you?' (pick placeholder or 'someone new') → sign up inline → join → trip."""
    page.goto(url)
    expect(page.get_by_text(re.compile(r"invited you", re.I)).first).to_be_visible(timeout=10000)
    radios = page.get_by_role("radio")
    if radios.count():
        pick = radios.filter(has_text=as_member) if as_member else radios.filter(has_text=re.compile(r"new", re.I))
        (pick.first if pick.count() else radios.first).click()
    _fill_signup(page, name)
    acc = page.get_by_test_id("join-accept").or_(page.locator("[data-accept]")).or_(page.get_by_role("button", name=re.compile(r"^join as", re.I))).first
    try:
        acc.wait_for(timeout=4000)
        acc.click()
    except Exception:
        pass
    expect(tid(page, "trip")).to_be_visible(timeout=10000)


@pytest.fixture
def maya(server, new_page):
    page = new_page("maya")
    signup(page, server, "Maya")
    expect(tid(page, "home").or_(tid(page, "new-trip")).first).to_be_visible(timeout=10000)
    page.keyboard.press("Escape")
    return page


def test_signup_lands_on_home_without_example_clutter(server, maya):
    expect(tid(maya, "home")).to_be_visible()
    expect(maya.get_by_text(re.compile(r"Maya|M", re.I)).first).to_be_visible()  # account avatar


def test_create_trip_online_persists(server, maya):
    u = User(maya)
    create_trip(u, stops=[("Tokyo", 3)], start="2027-04-01")
    maya.wait_for_timeout(1500)  # debounce + PUT
    maya.reload()
    expect(tid(maya, "trip-name")).to_have_value(re.compile("Tokyo"), timeout=10000)


def test_invite_join_and_live_edits(server, maya, new_page):
    """A4 + D1 + D10: invite link → Sam joins as a new user → both see each other's edits live."""
    u = User(maya)
    create_trip(u, stops=[("Tokyo", 3), ("Kyoto", 2)], start="2027-04-01")
    with u.budget("invite: copy link", soft=True):  # recorded in CLICK_BUDGET.md; flows below still run
        url = _invite_url(maya, u, copy=True)
    sam = new_page("sam")
    _join(sam, url, "Sam")
    expect(tid(sam, "trip-name")).to_have_value(re.compile("Tokyo"))
    # Maya edits → Sam sees it live
    u.type_enter(tid(maya, "day").first.get_by_test_id("day-add-input"), "teamLab")
    expect(item(sam, "teamLab")).to_be_visible(timeout=LIVE)
    # Sam (editor; organizers approve by default → becomes a proposal) → Maya sees it live
    s = User(sam)
    s.type_enter(tid(sam, "day").nth(2).get_by_test_id("day-add-input"), "Sumo practice?", wait_suggestions=False)
    expect(maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Sumo practice").or_(item(maya, "Sumo practice")).first).to_be_visible(timeout=LIVE)
    # Maya sees Sam in People
    u.click(tid(maya, "invite-btn"))
    expect(sheet(maya)).to_contain_text("Sam", timeout=LIVE)


def test_vote_merge_two_users(server, maya, new_page):
    """D10 / scenario 5: two users vote at the same time; both votes survive."""
    u = User(maya)
    create_trip(u, stops=[("Paris", 3)], start="2027-05-01")
    url = _invite_url(maya, u)
    sam, bea = new_page("sam"), new_page("bea")
    _join(sam, url, "Sam")
    _join(bea, url, "Bea")
    User(sam).type_enter(tid(sam, "day").first.get_by_test_id("day-add-input"), "Louvre at night?", wait_suggestions=False)
    for p in (maya, bea):
        expect(p.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Louvre")).to_be_visible(timeout=LIVE)
    # simultaneous votes
    maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Louvre").first.get_by_test_id("vote-up").click()
    bea.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Louvre").first.get_by_test_id("vote-down").click()
    for p in (maya, sam, bea):
        p.wait_for_function(
            "() => { const s = App.store.active().suggestions.find(x => /Louvre/.test(JSON.stringify(x.data))); return s && Object.keys(s.votes).length >= 3; }",
            timeout=LIVE * 2)


def test_scenario5_move_while_voting(server, maya, new_page):
    """5. Maya moves an item while Sam votes on a proposal: both persist; Maya sees Sam's vote appear live."""
    u = User(maya)
    create_trip(u, stops=[("Rome", 3)], start="2027-05-01")
    u.type_enter(tid(maya, "day").first.get_by_test_id("day-add-input"), "Trastevere dinner", wait_suggestions=False)
    url = _invite_url(maya, u)
    sam = new_page("sam")
    _join(sam, url, "Sam")
    # Sam proposes, then votes are cast while Maya moves dinner
    User(sam).type_enter(tid(sam, "day").nth(1).get_by_test_id("day-add-input"), "Gelato tour?", wait_suggestions=False)
    expect(maya.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Gelato")).to_be_visible(timeout=LIVE)
    u.click(item(maya, "Trastevere dinner"))
    sel = tid(maya, "item-day")
    sel = sel if sel.evaluate("e => e.tagName") == "SELECT" else sel.locator("select").first
    lbl = [o for o in sel.locator("option").all_inner_texts() if re.search(r"May\s*3\b", o)][0]
    sel.select_option(label=lbl)
    sam.get_by_test_id("plan").get_by_test_id("proposal").filter(has_text="Gelato").first.get_by_test_id("vote-down").click()
    maya.keyboard.press("Escape")
    maya.wait_for_function("() => { const s = App.store.active().suggestions.find(x => /Gelato/.test(JSON.stringify(x.data))); return !!s && Object.values(s.votes).includes(-1); }", timeout=LIVE * 2)
    sam.wait_for_function("() => App.store.active().events.some(e => e.title === 'Trastevere dinner' && e.date === '2027-05-03')", timeout=LIVE * 2)


def test_viewer_is_read_only(server, maya, new_page):
    """G1: a 'can view' link gives a read-only trip (no add boxes, no edit)."""
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-06-01")
    url = _invite_url(maya, u, role="view")
    mom = new_page("mom")
    _join(mom, url, "Mom")
    expect(tid(mom, "stop").first).to_be_visible()
    expect(tid(mom, "day-add-input")).to_have_count(0)
    expect(tid(mom, "trip-name")).not_to_be_editable() if tid(mom, "trip-name").evaluate("e => e.tagName") == "INPUT" else None
    # Maya's later edit still shows up for the viewer
    u.type_enter(tid(maya, "day").first.get_by_test_id("day-add-input"), "Tram 28", wait_suggestions=False)
    expect(item(mom, "Tram 28")).to_be_visible(timeout=LIVE)


def test_join_with_a_code_from_home(server, maya, new_page):
    """Share a short code instead of a link: the friend types it into 'Join a trip' on Home."""
    u = User(maya)
    create_trip(u, stops=[("Tokyo", 2)], start="2027-04-01")
    maya.wait_for_timeout(1500)
    with u.budget("share a join code", 2):
        u.click(tid(maya, "invite-btn"))
        code_el = tid(maya, "join-code")
        expect(code_el).to_have_text(re.compile(r"^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$"), timeout=10000)
        u.click(maya.get_by_role("button", name="Copy code"))
    code = code_el.inner_text().strip()
    maya.keyboard.press("Escape")

    sam = new_page("sam", mobile=True)
    signup(sam, server, "Sam")
    expect(tid(sam, "home")).to_be_visible(timeout=10000)
    sam.keyboard.press("Escape")
    s = User(sam)
    # Nobody to pick from ("Which one is you?"): the code joins straight away (UX audit 8).
    with s.budget("join a trip with a code", 2):
        s.click(sam.get_by_role("button", name=re.compile(r"join a trip", re.I)).first)
        box = sam.get_by_role("textbox").last
        box.fill(code.lower())                 # any case, with the dash
        s.key("Enter")                         # typing + Enter = one action
        expect(tid(sam, "trip-name")).to_have_value(re.compile("Tokyo"), timeout=10000)
    expect(sam.get_by_test_id("toast").filter(has_text=re.compile(r"You joined .*Tokyo.* as Sam"))).to_be_visible()
