"""E. Money: total + per person, RSVP differences, who paid / settle up."""
import re

from playwright.sync_api import expect

from conftest import open_item, create_trip, goto_home, item, open_example, plan_json, sheet, tid

MONEY = re.compile(r"\$[\d,]+")


def test_e1_per_person_one_click(desktop, user):
    """E1: header shows '$N per person'; 1 click opens Costs with total + each person."""
    open_example(desktop)
    pill = tid(desktop, "cost-pill")
    expect(pill).to_contain_text(MONEY)
    # audit 3 #6: the pill shows *my* share ("$1,566 your share"); solo trips / viewers see "per person"
    expect(pill).to_contain_text(re.compile(r"per person|pp|your share", re.I))
    pp = MONEY.search(pill.inner_text()).group(0)
    with user.budget("see per-person cost"):
        user.click(pill)
        expect(tid(desktop, "costs-total")).to_be_visible()
    expect(tid(desktop, "costs-total")).to_contain_text(MONEY)
    expect(tid(desktop, "costs-person")).to_have_count(5)
    for name in ["Alex", "Bea", "Chen", "Dana", "Eli"]:
        expect(tid(desktop, "costs-person").filter(has_text=name)).to_have_count(1)
    # one per-person number everywhere (audit decision 3): the header figure is my row in the sheet
    expect(tid(desktop, "costs-person").filter(has_text="(you)")).to_contain_text(pp)


def test_e1_estimates_marked_and_by_category(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "cost-pill"))
    s = sheet(desktop)
    expect(s).to_contain_text(re.compile(r"estimat|approx|~", re.I))
    expect(s).to_contain_text(re.compile(r"travel|transport", re.I))
    expect(s).to_contain_text(re.compile(r"hotel|stay|lodging", re.I))


def test_e1_new_trip_cost_updates_when_cost_added(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Tokyo", 2)], people=2)
    add = tid(desktop, "day").first.get_by_test_id("day-add-input")
    user.type_enter(add, "teamLab")
    open_item(user, desktop, "teamLab")
    cost = tid(desktop, "item-cost")
    cost = cost if cost.evaluate("e => e.tagName") == "INPUT" else cost.locator("input").first
    user.fill(cost, "30")
    user.press(cost, "Tab")
    user.key("Escape")
    expect(tid(desktop, "cost-pill")).to_contain_text("¥")  # audit 3: a trip to Japan is in yen
    user.click(tid(desktop, "cost-pill"))
    expect(tid(desktop, "costs-total")).to_contain_text(re.compile(r"¥(30|60)\b"))


def test_e2_rsvp_difference_explained(desktop, user):
    """E2: per-person differences from RSVPs ('Chen pays $X less') - Chen is out of Canton Tower in the example."""
    open_example(desktop)
    # give Canton Tower a cost so Chen's 'out' matters
    open_item(user, desktop, "Canton Tower")
    cost = tid(desktop, "item-cost")
    cost = cost if cost.evaluate("e => e.tagName") == "INPUT" else cost.locator("input").first
    user.fill(cost, "33")
    user.press(cost, "Tab")
    user.key("Escape")
    user.click(tid(desktop, "cost-pill"))
    expect(sheet(desktop)).to_contain_text(re.compile(r"Chen.{0,30}\$33.{0,10}less|Chen.{0,40}less", re.I | re.S))
    chen = MONEY.search(tid(desktop, "costs-person").filter(has_text="Chen").inner_text()).group(0)
    bea = MONEY.search(tid(desktop, "costs-person").filter(has_text="Bea").inner_text()).group(0)
    assert chen != bea, f"Chen (out) and Bea should pay different amounts: {chen} vs {bea}"


def test_e3_who_paid_and_settle_up(desktop, user):
    """E3: record who paid on items; 'Settle up' shows the fewest transfers ('X owes Y $N')."""
    open_example(desktop)
    user.click(tid(desktop, "cost-pill"))
    s = sheet(desktop)
    user.click(s.get_by_text(re.compile(r"who paid", re.I)).first)
    payer = s.get_by_role("combobox").first
    expect(payer).to_be_visible()
    for i in range(min(3, s.get_by_role("combobox").count())):
        sel = s.get_by_role("combobox").nth(i)
        opts = sel.locator("option").all_inner_texts()
        lbl = next((o for o in opts if "Bea" in o), None)
        if lbl:
            user.select(sel, label=lbl)
    settle = s.get_by_role("button", name=re.compile(r"^settle up$", re.I))
    if settle.count():
        user.click(settle.first)
    expect(s).to_contain_text(re.compile(r"(owes?|pays?)\s+Bea\s+\$[\d,]+|→\s*Bea", re.I))
