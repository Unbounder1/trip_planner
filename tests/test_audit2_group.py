"""Audit 2 (UX_AUDIT_2.md) fixes: versions trap, one permission vocabulary, hotel dead end + totals, stale decisions,
new-trip duplicate cities, cost visibility + trip currency.

Local-mode tests use the example trip (Alex = organizer; Bea, Chen, Dana, Eli = travelers; rooms = 3) or a fresh trip.
The server tests (marked `server`) cover the invite landing words and the traveler's ⋯ menu ("Leave trip").
"""
import json
import re
import urllib.parse
import uuid

import pytest
from playwright.sync_api import expect

from conftest import (User, create_trip, goto_home, me_as, menu_item, open_example, plan_json, set_today, sheet, tid,
                      typeahead_option)

MONEY = re.compile(r"[\d,]+")


def _menu_labels(page, user):
    user.click(tid(page, "trip-menu"))
    labels = " | ".join(page.get_by_role("menuitem").all_inner_texts())
    page.keyboard.press("Escape")
    return labels


def _money(n):
    return f"${round(n):,}"


# ───────────────────────────── 1. Versions ─────────────────────────────
def test_try_another_version_needs_confirm_and_versions_stay_reachable(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"private version"))
    s = sheet(desktop)
    expect(s).to_contain_text("Make your own version to try changes without touching the main trip?")
    expect(s).to_contain_text("You can compare and switch back anytime.")
    assert plan_json(desktop)["id"] == "china-2026", "opening the sheet must not fork the trip"
    # Cancel leaves everything as it was
    user.click(s.get_by_role("button", name="Cancel"))
    expect(tid(desktop, "sheet")).to_have_count(0)
    assert desktop.evaluate("() => App.store.plans().filter(p => p.variantOf === 'china-2026').length") == 1
    # Create makes the copy
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"private version"))
    user.click(tid(desktop, "version-create"))
    desktop.wait_for_function("() => App.store.active()?.variantOf === 'china-2026'", timeout=4000)
    # Home: the main card says "3 versions" (Dana's + mine); no separate cards
    tid(desktop, "back-home").click()
    card = tid(desktop, "trip-card").filter(has_text="Example Group Trip").first
    expect(card.get_by_test_id("card-versions")).to_have_text(re.compile(r"3 versions"))
    expect(tid(desktop, "trip-card").filter(has_text=re.compile(r"'s version", re.I))).to_have_count(0)
    user.click(card.get_by_test_id("card-versions"))
    expect(tid(desktop, "trip")).to_be_visible()
    s = sheet(desktop)
    expect(s).to_have_attribute("data-sheet", "compare")
    for name in ["Main trip", "Dana", "Alex's version"]:
        expect(s).to_contain_text(name)


def test_travelers_menu_has_no_rename_or_delete(desktop, user):
    open_example(desktop)
    org = _menu_labels(desktop, user)
    for want in [r"Rename", r"private version", r"Delete trip"]:
        assert re.search(want, org), f"organizer menu misses {want}: {org}"
    me_as(desktop, "Bea")  # setup: I'm a traveler
    labels = _menu_labels(desktop, user)
    for gone in [r"Rename", r"Delete trip"]:
        assert not re.search(gone, labels), f"traveler menu shows {gone}: {labels}"
    # audit 3: everyone who can suggest can make their own (private) version
    assert re.search(r"private version", labels), labels
    assert re.search(r"Print", labels) and re.search(r"Compare versions", labels), labels
    assert not re.search(r"Leave trip", labels), "local mode has no 'Leave trip' (nobody to leave)"


# ───────────────────────────── 2. Permissions wording ─────────────────────────────
def test_people_sheet_has_one_approval_switch(desktop, user):
    """Audit 9: local mode (a device-only trip nobody can join) has no approval switch, roles or join status: the list
    is just the names costs split between. The switch itself is tested online (test_audit9_words, test_audit8_group)."""
    open_example(desktop)
    user.click(tid(desktop, "invite-btn"))
    s = sheet(desktop)
    expect(s.get_by_test_id("person").first).to_be_visible()
    expect(tid(desktop, "approval-setting")).to_have_count(0)
    expect(tid(desktop, "approval-note")).to_have_count(0)
    for old in [r"Who can change", r"Everyone can edit", r"Organizers approve", r"Can edit\b", r"add ideas", r"Not joined yet"]:
        expect(s).not_to_contain_text(re.compile(old))
    expect(s.locator("select[data-role]")).to_have_count(0)


def test_online_invite_words_and_traveler_menu(server, new_page):
    from test_server import _invite_url, _join, signup  # same helpers as the server suite

    maya = new_page("maya")
    signup(maya, server, "Maya")
    expect(tid(maya, "home").or_(tid(maya, "new-trip")).first).to_be_visible(timeout=10000)
    maya.keyboard.press("Escape")
    u = User(maya)
    create_trip(u, stops=[("Tokyo", 2)], start="2027-04-01", people=2)
    # People sheet: link roles in the shared words
    u.click(tid(maya, "invite-btn"))
    role = tid(maya, "invite-role")
    assert [o.strip() for o in role.locator("option").all_inner_texts()] == ["Traveler (suggests & votes)", "Viewer (can only view)"]
    expect(tid(maya, "invite-help")).to_have_count(0)  # audit 9: the role dropdown + approval switch say it
    expect(tid(maya, "approval-setting")).to_contain_text("Travelers' changes need my approval")
    tid(maya, "sheet-close").last.click()
    expect(tid(maya, "sheet")).to_have_count(0)
    edit_url = _invite_url(maya, u)
    view_url = _invite_url(maya, u, role="view")

    peek = new_page("peek")
    peek.goto(view_url)
    expect(tid(peek, "join-role")).to_have_text(re.compile(r"You'll be able to view the plan\."), timeout=10000)

    sam = new_page("sam")
    sam.goto(edit_url)
    expect(tid(sam, "join-role")).to_have_text(re.compile(r"You'll be able to suggest changes and vote\."), timeout=10000)
    expect(sam.locator("body")).not_to_contain_text(re.compile(r"edit together|add ideas", re.I))
    _join(sam, edit_url, "Sam")
    su = User(sam)
    labels = _menu_labels(sam, su)
    assert re.search(r"Leave trip", labels), labels
    for gone in [r"Delete trip", r"Rename"]:
        assert not re.search(gone, labels), f"traveler sees {gone}: {labels}"
    assert re.search(r"private version", labels), f"audit 3: travelers can make their own version: {labels}"
    # Maya (owner) still deletes, never "leaves"
    labels = _menu_labels(maya, u)
    assert re.search(r"Delete trip", labels) and not re.search(r"Leave trip", labels), labels
