"""Audit 4 (UX_AUDIT_4.md) fixes: currency label on costs, no stacked duplicate toasts, phone Home has one
"New trip" entry and no unlabelled icon, compare notes missing hotel prices, view-only menu has no Import."""
import re

from playwright.sync_api import expect

from conftest import create_trip, goto_home, open_example, sheet, tid


def test_cost_label_uses_trip_currency(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=(("Tokyo", 2),))
    desktop.evaluate("App.store.update(App.store.active().id, (p) => { p.currency = 'JPY'; }, 'currency')")
    tid(desktop, "day-add-input").first.fill("Sushi lunch")
    tid(desktop, "day-add-input").first.press("Enter")
    desktop.get_by_test_id("item").filter(has_text="Sushi lunch").first.click()
    s = sheet(desktop)
    expect(s.get_by_text("(JPY)")).to_be_visible()
    expect(s.get_by_text("(USD)")).to_have_count(0)


def test_identical_toasts_do_not_stack(desktop):
    open_example(desktop)
    desktop.evaluate("App.ui.toast('Dates updated'); App.ui.toast('Dates updated')")
    expect(desktop.get_by_test_id("toast").filter(has_text="Dates updated")).to_have_count(1)


def test_phone_home_has_one_new_trip_entry_and_no_bare_icon(mobile):
    goto_home(mobile)
    expect(tid(mobile, "home")).to_be_visible()
    visible_new = [b for b in mobile.get_by_role("button", name=re.compile(r"new trip", re.I)).all() if b.is_visible()]
    assert len(visible_new) == 1, f"expected one visible 'New trip' entry on phones, got {len(visible_new)}"
    imp = mobile.locator(".sh-import")
    assert not imp.is_visible(), "the unlabelled import icon should not show on phones"


def test_compare_mentions_missing_hotel_prices(desktop):
    open_example(desktop)
    # Dana's version skips Shenzhen; no hotels are picked in the sample, but bundled hotel lists exist → no note.
    desktop.evaluate("App.sheets.open('compare')")
    s = sheet(desktop)
    expect(s.get_by_text(re.compile(r"per person"))).not_to_have_count(0)
    # A stop with no hotel data and no pick makes the cost difference unreliable: the note must say so.
    desktop.evaluate("""(() => {
      const v = App.store.get('china-2026-dana');
      App.store.update(v.id, (p) => { p.stays.push(App.model.normalizeStay({ name: 'Nowhere Town', checkin: '2027-01-13', checkout: '2027-01-15' }, 9)); }, 'test');
      App.store.update(v.id, (p) => { p.events.push(App.model.normalizeEvent({ title: 'Pricey thing', date: '2027-01-13', cost: { usd: 900, perPerson: true } })); }, 'test');
      App.sheets.close(); App.sheets.open('compare');
    })()""")
    expect(sheet(desktop).get_by_text(re.compile(r"no hotel price yet for .*Nowhere Town"))).to_be_visible()
