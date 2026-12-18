"""Audit 9 (first-time-user walkthrough, round 9): duplicated words and leftovers.

6.  Hotel sheet: one line about live prices. To decide: the day and the count once each. Guide intro: two sources
    saying the same thing are deduped and never glued together ("Tagus.Lisbon").
9.  Travelers' header pill says "To vote N" (organizers: "To decide N"). Local mode People sheet: no join status, role
    dropdown or approval switch, and no "You / You".
14. People sheet: no sentence repeating what the approval switch says.
15/10. Import only on Home; "Make a private version to try changes"; one name for the custom hotel form, which takes a
    price per night or the stay's total; "Who paid? · Settle up" is a real button.
Admin: Amadeus hidden unless configured; the status strip scrolls to its card; the guide card is "Guides".
"""
from __future__ import annotations

import re

import pytest
from playwright.sync_api import expect

from conftest import User, create_trip, goto_home, me_as, menu_item, open_example, plan_json, sheet, tid
from test_hotels_live import STATE, live_server, open_hotel_sheet  # noqa: F401  (module-scoped fake LiteAPI server)
from test_server import signup


def _menu_labels(page, user):
    user.click(tid(page, "trip-menu"))
    labels = " | ".join(page.get_by_role("menuitem").all_inner_texts())
    page.keyboard.press("Escape")
    return labels


# ───────────────────────────── 6. Live prices: one line ─────────────────────────────
def test_live_prices_are_one_line(live_server, new_page):  # noqa: F811
    STATE.update(requests=[], fail=False)
    page = new_page("live-a9")
    signup(page, live_server, "Lena")
    page.keyboard.press("Escape")
    create_trip(User(page), stops=[("Tokyo", 3)], start="2027-04-01")
    open_hotel_sheet(page, "Tokyo")
    note = tid(page, "hotel-live-note")
    expect(note).to_have_text(re.compile(r"^Live prices for your dates · updated .+ · taxes may differ on the booking site$"), timeout=10000)
    expect(sheet(page).locator(".ht-live-box p")).to_have_count(1)
    expect(sheet(page)).not_to_contain_text("Price for your dates")


# ───────────────────────────── 6. To decide: day and count once ─────────────────────────────
def test_decide_sheet_says_the_day_and_count_once(desktop, user):
    open_example(desktop)
    p = plan_json(desktop)
    stay = p["stays"][1]
    desktop.evaluate("""([sid, day]) => { const p = App.store.active(), G = App.group;
        const bea = G.members(p).find((m) => m.name === 'Bea'); G.setMe(p.id, bea.id);
        G.suggest(p.id, { type: 'add_event', data: { title: 'Belem Tower', date: day, stayId: sid } });
        G.setMe(p.id, G.members(p).find((m) => m.role === 'organizer').id); }""", [stay["id"], stay["checkin"]])
    pill = tid(desktop, "decide-pill")
    expect(pill).to_contain_text("To decide")
    desktop.evaluate("App.sheets.open('decide')")
    s = sheet(desktop)
    card = s.get_by_test_id("proposal").filter(has_text="Belem Tower").first
    meta = card.locator(".sg-meta")
    expect(meta).to_contain_text(re.compile(r"\w{3}, \w{3} \d+"))
    weekday = re.search(r"(\w{3}), \w{3} \d+", meta.inner_text()).group(1)
    expect(card.locator(".sg-text")).to_have_text(re.compile(r"suggests adding Belem Tower$"))
    expect(card.locator(".sg-text")).not_to_contain_text(re.compile(rf"·\s*{weekday}\b"))
    # Every card: the day is never in both the sentence and the line under it
    for i in range(s.get_by_test_id("proposal").count()):
        c = s.get_by_test_id("proposal").nth(i)
        m = re.search(r"(\w{3}), \w{3} \d+", c.locator(".sg-meta").inner_text())
        if m:
            assert not re.search(rf"·\s*{m.group(1)}\b", c.locator(".sg-text").inner_text()), c.inner_text()
    # The count is in the title only
    expect(s.locator(".s-sheet-head h2")).to_have_text(re.compile(r"^To decide · \d+$"))
    need = tid(s, "decide-need-h")
    expect(need).to_have_text("Needs your decision")
    expect(need.locator(".sg-n")).to_have_count(0)


# ───────────────────────────── 6. Guide intro ─────────────────────────────
def test_guide_intro_dedupes_sources_and_spaces_sentences(desktop, user):
    open_example(desktop)
    stop = plan_json(desktop)["stays"][0]
    desktop.evaluate("""(sid) => { const orig = App.data.guideFor;
        App.data.guideFor = (stay) => stay.id === sid ? { tagline: 'Capital and largest city of Portugal', live: true,
          summary: 'Lisbon is the capital and largest city of Portugal. It sits on seven hills above the Tagus.Lisbon is the hilly, coastal capital city of Portugal.\\n\\nLisbon is the hilly, coastal capital city of Portugal. Trams rattle up steep lanes.',
          places: [{ name: 'Belém Tower', category: 'sight', summary: 'A tower.' }], food: [] } : orig(stay); }""", stop["id"])
    desktop.evaluate("(sid) => App.sheets.open('guide', { stayId: sid })", stop["id"])
    intro = tid(sheet(desktop), "guide-intro")
    expect(intro).to_be_visible()
    text = intro.inner_text()
    assert "Tagus.Lisbon" not in text and ".Trams" not in text, text
    assert "It sits on seven hills above the Tagus. Trams rattle up steep lanes." in re.sub(r"\s+", " ", text), text
    assert "hilly, coastal capital" not in text, text            # repeats the first source
    assert "capital and largest city" not in text, text          # repeats the subtitle


# ───────────────────────────── 9. "To vote" for travelers ─────────────────────────────
def test_travelers_pill_says_to_vote(desktop, user):
    open_example(desktop)
    expect(tid(desktop, "decide-pill")).to_contain_text(re.compile(r"^To decide\s*\d+$"))
    me_as(desktop, "Bea")
    pill = tid(desktop, "decide-pill")
    expect(pill).to_contain_text(re.compile(r"^To vote\s*\d+$"))
    expect(pill).not_to_contain_text("decide")


# ───────────────────────────── 9. Local People sheet ─────────────────────────────
def test_local_people_sheet_is_just_names(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2)], start="2027-05-14", people=2)
    user.click(tid(desktop, "invite-btn"))
    s = sheet(desktop)
    rows = s.get_by_test_id("person")
    expect(rows).to_have_count(2)
    for gone in ["Not joined yet", "Traveler (suggests", "Organizer", "approval"]:
        expect(s.locator(".pp-list")).not_to_contain_text(gone)
    expect(s.locator("select")).to_have_count(0)
    expect(tid(s, "approval-setting")).to_have_count(0)
    expect(tid(s, "approval-note")).to_have_count(0)
    me = rows.first.locator(".pp-name").inner_text().split("\n")
    assert [x.strip() for x in me if x.strip()].count("You") <= 1, me  # never "You / You"
    # Placeholders can still be removed (they're who costs split between)
    expect(rows.nth(1).locator("[data-remove]")).to_have_count(1)


# ───────────────────────────── 9 + 14. Online People sheet ─────────────────────────────
@pytest.mark.server
def test_people_sheet_online_approval_switch(server, new_page):
    from test_audit8_group import _person
    maya = _person(server, new_page, "Maya")
    u = User(maya)
    create_trip(u, stops=[("Lisbon", 2)], start="2027-05-14", people=2)
    u.click(tid(maya, "invite-btn"))
    s = sheet(maya)
    expect(tid(s, "invite-link")).to_have_value(re.compile(r"/#/join/"), timeout=10000)
    # 14: what invited travelers can do is said once, by the switch (and the role dropdown), not again under the link
    expect(tid(s, "invite-help")).to_have_count(0)
    expect(s).not_to_contain_text("People who open it")
    sw = tid(s, "approval-setting")
    expect(sw).to_contain_text("Travelers' changes need my approval")
    expect(sw.get_by_role("switch")).to_be_checked()
    expect(sw).to_contain_text("suggestions you accept or skip")
    # 9: online, people who haven't joined yet are said in one line (audit 11: no placeholder "Traveler 2" rows)
    expect(tid(s, "people-waiting")).to_contain_text("2 travelers planned · 1 hasn't joined yet", timeout=8000)
    expect(s.get_by_test_id("person").filter(has_text="Traveler 2")).to_have_count(0)
    u.click(sw)
    maya.wait_for_function("() => App.store.active().approval === 'everyone'", timeout=3000)
    expect(tid(maya, "approval-setting")).to_contain_text("Off: travelers change the trip directly")


# ───────────────────────────── 15. Import only on Home; private version ─────────────────────────────
def test_import_only_on_home_and_private_copy_label(desktop, mobile, user):
    open_example(desktop)
    labels = _menu_labels(desktop, user)
    assert not re.search(r"import", labels, re.I), labels
    assert re.search(r"export", labels, re.I), labels
    assert "Make a private version to try changes" in labels and "another version" not in labels, labels
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"private version"))
    expect(sheet(desktop)).to_contain_text("Make a private version to try changes")
    desktop.keyboard.press("Escape")
    # Home: Import in the header on desktop ...
    tid(desktop, "back-home").click()
    expect(tid(desktop, "home")).to_be_visible()
    expect(desktop.locator(".sh-import")).to_be_visible()
    expect(tid(desktop, "import-sm")).to_be_hidden()
    # ... and a labelled button on phones (the header's icon is desktop only)
    goto_home(mobile)
    expect(tid(mobile, "home")).to_be_visible()
    expect(mobile.locator(".sh-import")).to_be_hidden()
    imp = tid(mobile, "import-sm")
    expect(imp).to_be_visible()
    expect(imp).to_have_text("⤓ Import a trip file")
    with mobile.expect_file_chooser():
        imp.click()


# ───────────────────────────── 15. Custom hotel form ─────────────────────────────
def test_custom_hotel_form_one_name_and_stay_total(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 3)], start="2027-05-01", people=4)   # 3 nights, 2 rooms
    user.click(tid(desktop, "hotel-row").first)
    form = tid(desktop, "hotel-add-form")
    if not form.count():
        user.click(tid(desktop, "hotel-add-own"))
    s = sheet(desktop)
    expect(form.locator("h4")).to_have_text("Add your own hotel")
    expect(s).not_to_contain_text("Add the hotel you booked")
    per = tid(desktop, "hotel-add-per")
    assert [o.strip() for o in per.locator("option").all_inner_texts()] == ["per night, per room", "total for the stay (3 nights, 2 rooms)"]
    user.fill(tid(desktop, "hotel-add-place"), "Hotel du Parc")
    user.select(per, value="stay")
    expect(tid(desktop, "hotel-add-price")).to_have_attribute("placeholder", "total")
    user.fill(tid(desktop, "hotel-add-price"), "900")
    user.click(tid(desktop, "hotel-add-save"))
    desktop.wait_for_function("() => App.store.active().stays[0].hotel?.name === 'Hotel du Parc'", timeout=3000)
    assert plan_json(desktop)["stays"][0]["hotel"]["pn"] == 150   # 900 ÷ 3 nights ÷ 2 rooms
    user.click(tid(desktop, "hotel-row").first)
    expect(tid(desktop, "hotel-chosen").get_by_test_id("hotel-total")).to_have_text(re.compile(r"Total for 2 rooms · 3 nights: €900"))


# ───────────────────────────── 15. Settle up button ─────────────────────────────
def test_settle_up_is_a_button(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "cost-pill"))
    s = sheet(desktop)
    btn = s.get_by_role("button", name=re.compile(r"Who paid\? · Settle up"))
    expect(btn).to_be_visible()
    expect(btn).to_have_attribute("aria-expanded", "false")
    expect(s.locator("select[data-paid]").first).to_be_hidden()
    expect(s.locator("details.co-paid")).to_have_count(0)
    user.click(btn)
    expect(btn).to_have_attribute("aria-expanded", "true")
    expect(s.locator("select[data-paid]").first).to_be_visible()
    # Stays open after picking who paid (the sheet re-renders)
    sel = s.locator("select[data-paid]").first
    lbl = next(o for o in sel.locator("option").all_inner_texts() if "Bea" in o)
    user.select(sel, label=lbl)
    expect(s.get_by_role("button", name=re.compile(r"Who paid"))).to_have_attribute("aria-expanded", "true")
    expect(s.get_by_test_id("settle-transfer").first).to_contain_text("Bea")


# ───────────────────────────── Admin ─────────────────────────────
@pytest.mark.server
def test_admin_hides_amadeus_and_strip_scrolls_to_card(new_page):
    from test_audit8_admin import ADMIN_EMAIL, PASSWORD, run_server
    with run_server(ALLOW_SIGNUP="1") as base:
        page = new_page("admin-a9")
        r = page.request.post(base + "/api/auth/signup", data={"name": "Ada", "email": ADMIN_EMAIL, "password": PASSWORD},
                              headers={"X-Tripboard": "1"})
        assert r.ok, r.text()
        page.goto(base + "/admin/")
        expect(page.locator("#app")).to_be_visible(timeout=10000)
        expect(page.locator("#providers label").first).to_be_visible()
        expect(page.locator("#providers")).not_to_contain_text("Amadeus")
        expect(page.get_by_test_id("status-guides")).to_have_text(re.compile(r"^Guides: On"))
        # The strip goes to the Live prices card on the Server tab, below the fold
        page.set_viewport_size({"width": 1280, "height": 600})
        page.get_by_test_id("status-live").click()
        expect(page.locator("#view-server")).to_be_visible()
        card = page.locator("#live-panel")
        expect(card).to_be_in_viewport(timeout=5000)
        expect(page.locator("#server-config")).not_to_contain_text("Amadeus")
        # ... and, already on the Server tab, the Guides item goes to the Guides card
        page.get_by_test_id("status-guides").click()
        expect(page.locator("#guide-panel")).to_be_in_viewport(timeout=5000)
        expect(page.locator("#h-guides")).to_have_text("Guides")
