"""D. Group decisions (local-mode equivalents): approval setting, proposals, votes, To decide, accept/decline, RSVP, versions.

Example trip members: Alex (organizer, = me by default in local mode), Bea, Chen, Dana, Eli. Open suggestions:
 s1 Bea: add 'Hotpot dinner' Jan 7 (Alex voted 👍)   s2 Chen: glass bridge real plan (Alex not voted)
 s3 Dana: remove Window of the World (Alex 👍)        s4 Eli: Canton Tower 17:00 (Alex not voted)   s5 Alex: idea Tiger Park feeding
"""
import re

from playwright.sync_api import expect

from conftest import (open_compare, open_item, create_trip, day_for, goto_home, item, me_as, menu_item, open_example, plan_json, sheet, tid,
                      toast)


def _sug(page, sid):
    return next(s for s in plan_json(page)["suggestions"] if s["id"] == sid)


def _pill_n(page):
    return int(re.search(r"\d+", tid(page, "decide-pill").inner_text()).group(0))


def _open_decide(page, user):
    user.click(tid(page, "decide-pill"))
    expect(sheet(page)).to_be_visible()
    return sheet(page)


def test_d5_to_decide_pill_and_sheet(desktop, user):
    """D5: 'To decide N' pill → one place listing everything that needs my input; my-vote-needed first."""
    open_example(desktop)
    pill = tid(desktop, "decide-pill")
    expect(pill).to_contain_text(re.compile(r"To decide\s*\d+", re.I))
    n = _pill_n(desktop)
    s = _open_decide(desktop, user)
    props = s.get_by_test_id("proposal")
    expect(props.first).to_be_visible()
    assert props.count() >= n, f"pill says {n}, sheet lists {props.count()}"
    first = props.first.inner_text()
    assert "Hotpot" not in first and "Window of the World" not in first, f"proposals needing my vote should come first, got: {first[:80]}"
    expect(props.first).to_contain_text(re.compile(r"Chen|Eli"))
    expect(s).to_contain_text(re.compile(r"compare", re.I))  # 'Compare plan versions' entry (Dana's version exists)


def test_d3_vote_is_one_click(desktop, user):
    """D3: 👍 on a proposal = 1 action; my vote is recorded and the button shows it."""
    open_example(desktop)
    s = _open_decide(desktop, user)
    card = s.get_by_test_id("proposal").filter(has_text="Canton").first
    with user.budget("vote"):
        user.click(card.get_by_test_id("vote-up"))
    desktop.wait_for_function("() => App.store.active().suggestions.find(s => s.id === 'sug_s4').votes.m_alex === 1", timeout=3000)
    up = s.get_by_test_id("proposal").filter(has_text="Canton").first.get_by_test_id("vote-up")
    state = (up.get_attribute("aria-pressed") or "") + " " + (up.get_attribute("class") or "")
    assert re.search(r"true|on|active|voted|mine|sel", state), f"vote-up should look pressed, got {state!r}"


def test_d3_proposals_inline_in_day(desktop, user):
    """Proposals from others render inline in the day as dashed cards with 👍/👎 and (organizer) Accept / Not now."""
    open_example(desktop)
    day = day_for(desktop, r"Jan\s*7\b")
    prop = day.get_by_test_id("proposal").filter(has_text="Hotpot").first
    expect(prop).to_be_visible()
    expect(prop.get_by_test_id("vote-up")).to_be_visible()
    expect(prop.get_by_test_id("vote-down")).to_be_visible()
    expect(prop.get_by_test_id("accept")).to_be_visible()
    expect(prop.get_by_test_id("decline")).to_be_visible()
    user.click(prop.get_by_test_id("vote-down"))
    desktop.wait_for_function("() => App.store.active().suggestions.find(s => s.id === 'sug_s1').votes.m_alex === -1", timeout=3000)


def test_d6_accept_is_one_click(desktop, user):
    """D6: Accept moves the proposal into the plan, pill decreases, activity feed records it."""
    open_example(desktop)
    n = _pill_n(desktop)
    s = _open_decide(desktop, user)
    card = s.get_by_test_id("proposal").filter(has_text="Hotpot").first
    with user.budget("accept a suggestion"):
        user.click(card.get_by_test_id("accept"))
    expect(day_for(desktop, r"Jan\s*7\b").get_by_test_id("item").filter(has_text="Hotpot dinner")).to_have_count(1)
    assert _sug(desktop, "sug_s1")["status"] == "accepted"
    if n > 1:
        expect(tid(desktop, "decide-pill")).to_contain_text(str(n - 1))
    acts = [a["text"] for a in plan_json(desktop)["activity"]]
    assert any(re.search(r"accept", a, re.I) for a in acts), "activity feed should say the idea was accepted (D6)"


def test_d6_decline_not_now(desktop, user):
    open_example(desktop)
    s = _open_decide(desktop, user)
    card = s.get_by_test_id("proposal").filter(has_text="Window of the World").first
    expect(card.get_by_test_id("decline")).to_contain_text(re.compile(r"not now", re.I))
    user.click(card.get_by_test_id("decline"))
    desktop.wait_for_function("() => App.store.active().suggestions.find(s => s.id === 'sug_s3').status === 'declined'", timeout=3000)
    expect(item(desktop, "Window of the World")).to_have_count(1)


def test_d5_proposal_plain_sentence_with_before_after(desktop, user):
    open_example(desktop)
    s = _open_decide(desktop, user)
    card = s.get_by_test_id("proposal").filter(has_text="Canton").first
    # 'before/after': old time (none / all day) and new time 5pm
    expect(card).to_contain_text(re.compile(r"5\s*(pm|PM)|17:00"))
    expect(card).to_contain_text("Eli")
    expect(card.get_by_role("textbox").or_(card.get_by_placeholder(re.compile("comment", re.I)))).not_to_have_count(0)


def test_d5_comment_on_proposal(desktop, user):
    open_example(desktop)
    s = _open_decide(desktop, user)
    card = s.get_by_test_id("proposal").filter(has_text="Canton").first
    box = card.get_by_placeholder(re.compile("comment|reply|say", re.I)).first
    user.type_enter(box, "Sunset sounds great", wait_suggestions=False)
    desktop.wait_for_function("() => App.store.active().suggestions.find(s => s.id === 'sug_s4').comments.some(c => c.text === 'Sunset sounds great')", timeout=3000)


def test_d2_approval_setting_in_people_sheet(desktop, user):
    """D2: People sheet has the one approval switch ("Travelers' changes need my approval"); default = on."""
    open_example(desktop)
    user.click(tid(desktop, "invite-btn"))
    s = sheet(desktop)
    setting = tid(desktop, "approval-setting")
    expect(setting).to_be_visible()
    expect(setting).to_contain_text(re.compile(r"approv", re.I)) if setting.evaluate("e => e.tagName") != "SELECT" else None
    assert (plan_json(desktop).get("approval") or "organizers") == "organizers"
    # switch approval off (audit 2: one switch "Travelers' changes need my approval", on by default)
    sw = setting.get_by_role("switch")
    expect(sw).to_be_checked()
    user.click(setting)
    desktop.wait_for_function("() => App.store.active().approval === 'everyone'", timeout=3000)
    # people listed with roles
    expect(s).to_contain_text("Organizer")
    for name in ["Alex", "Bea", "Chen", "Dana", "Eli"]:
        expect(s).to_contain_text(name)


def test_d4_traveler_edit_becomes_suggestion(desktop, user):
    """D4: as a traveler with approval on, adding to a day creates a proposal with clear copy."""
    open_example(desktop)
    me_as(desktop, "Bea")  # setup: I'm Bea (traveler)
    n_sugs = len(plan_json(desktop)["suggestions"])
    day = day_for(desktop, r"Jan\s*9\b")
    n_items = day.get_by_test_id("item").count()
    user.type_enter(day.get_by_test_id("day-add-input"), "Hotpot dinner?", wait_suggestions=False)
    expect(toast(desktop)).to_contain_text(re.compile(r"sent|approval|suggest", re.I))
    expect(day.get_by_test_id("proposal").filter(has_text="Hotpot dinner")).to_have_count(1)
    assert day.get_by_test_id("item").count() == n_items
    assert len(plan_json(desktop)["suggestions"]) == n_sugs + 1
    # travelers can vote, but not accept
    prop = day.get_by_test_id("proposal").filter(has_text="Hotpot dinner").first
    expect(prop.get_by_test_id("accept")).to_have_count(0)


def test_d4_item_sheet_says_changes_need_approval(desktop, user):
    open_example(desktop)
    me_as(desktop, "Bea")
    open_item(user, desktop, "Beijing Road")
    expect(sheet(desktop)).to_contain_text(re.compile(r"(sent to|for approval).*", re.I))
    expect(sheet(desktop)).to_contain_text("Alex")
    t = tid(desktop, "item-title")
    t = t if t.evaluate("e => e.tagName") in ("INPUT", "TEXTAREA") else t.locator("input").first
    user.fill(t, "Beijing Road shopping")
    user.key("Escape")
    try:
        desktop.wait_for_function("() => App.store.active().suggestions.some(s => s.type === 'edit_event' && s.authorId === 'm_bea' && s.status === 'open')", timeout=3000)
    except Exception:
        pass
    p = plan_json(desktop)
    assert any(e["title"] == "Beijing Road" for e in p["events"]), "original must be unchanged until approved"
    assert any(s["type"] == "edit_event" and s["authorId"] == "m_bea" and s["status"] == "open" for s in p["suggestions"]), "a proposal should be created on close"


def test_d4_everyone_can_edit_applies_directly(desktop, user):
    open_example(desktop)
    desktop.evaluate("() => App.store.update(App.store.active().id, p => { p.approval = 'everyone'; })")  # setup
    me_as(desktop, "Bea")
    day = day_for(desktop, r"Jan\s*9\b")
    n = day.get_by_test_id("item").count()
    user.type_enter(day.get_by_test_id("day-add-input"), "Ice lantern walk", wait_suggestions=False)
    expect(day.get_by_test_id("item")).to_have_count(n + 1)


def test_d7_im_out_changes_cost_share(desktop, user):
    """D7 + E2: 'I'm out' on a costed item → badge, my per-person cost drops."""
    open_example(desktop)
    pp_before = tid(desktop, "cost-pill").inner_text()
    open_item(user, desktop, "Zhangjiajie West → Guangzhou")
    user.click(tid(desktop, "rsvp-me"))
    user.key("Escape")
    expect(item(desktop, "Zhangjiajie West → Guangzhou")).to_contain_text(re.compile(r"(Alex|You).{0,10}out", re.I))
    ev = [e for e in plan_json(desktop)["events"] if "Zhangjiajie West → Guangzhou" in e["title"]][0]
    assert (ev.get("rsvp") or {}).get("m_alex") == "no", ev.get("rsvp")
    user.click(tid(desktop, "cost-pill"))
    alex = tid(desktop, "costs-person").filter(has_text="Alex").first
    expect(alex).to_be_visible()
    expect(sheet(desktop)).to_contain_text(re.compile(r"Alex.{0,40}(less|\$73)", re.I | re.S))


def test_d8_make_copy_and_compare(desktop, user):
    """D8: ⋯ → 'Make a copy to try something' → change → Compare → 'Use this version'."""
    open_example(desktop)
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"copy|try (a )?different|another version"))
    user.click(tid(desktop, "version-create"))  # audit 2: a short confirm sheet, never a one-tap fork
    expect(tid(desktop, "trip")).to_be_visible()
    desktop.wait_for_function("() => App.store.active()?.id !== 'china-2026'", timeout=4000)
    p = plan_json(desktop)
    assert p.get("variantOf") == "china-2026", "the copy should be a version of the example trip"
    s = open_compare(user, desktop)
    expect(s.get_by_role("button", name=re.compile(r"use this version", re.I)).first).to_be_visible()
    # versions are not cards on Home
    tid(desktop, "back-home").click()
    # (the main card now says "2 versions", so look for the copy's own name)
    expect(tid(desktop, "trip-card").filter(has_text=re.compile(r"copy|'s version", re.I))).to_have_count(0)


def test_d8_compare_example_versions_and_vote(desktop, user):
    open_example(desktop)
    s = _open_decide(desktop, user)
    user.click(s.get_by_test_id("compare-versions").or_(s.get_by_role("button", name=re.compile(r"compare", re.I))).first)
    s = sheet(desktop)
    expect(s).to_contain_text("Dana")
    expect(s).to_contain_text(re.compile(r"Shenzhen", re.I))
    # vote for a version (spec: vote; the app calls it "Favorite")
    before = s.get_by_text("No votes yet").count()
    vote = s.get_by_test_id("vote-up").or_(s.get_by_role("button", name=re.compile(r"favorite|vote|👍", re.I))).first
    user.click(vote)
    expect(s.get_by_text("No votes yet")).to_have_count(max(0, before - 1))


def test_solo_trip_has_no_group_ui(desktop, user):
    """Scenario 8 / audit: solo trips never show votes, proposals or 'To decide'."""
    goto_home(desktop)
    create_trip(user, stops=[("Paris", 3)], people=1)
    expect(tid(desktop, "decide-pill")).to_have_count(0)
    expect(tid(desktop, "proposal")).to_have_count(0)
    expect(tid(desktop, "vote-up")).to_have_count(0)
    user.click(tid(desktop, "day").first.get_by_test_id("day-add-input"))
    user.type_enter(tid(desktop, "day").first.get_by_test_id("day-add-input"), "Louvre")
    open_item(user, desktop, "Louvre")
    expect(tid(desktop, "rsvp-me")).to_have_count(0)
    expect(sheet(desktop)).not_to_contain_text(re.compile(r"who's going|approval|vote", re.I))
