"""Round-13 review fixes: word-order place matching (G'), no repeated name in the place line (J)."""
import re

from playwright.sync_api import expect

from conftest import create_trip, goto_home, plan_json, tid
from test_audit12 import _slow_photon


def test_enter_matches_a_place_with_the_words_in_another_order(desktop, user):
    """'Belem Tower' + Enter takes the shown 'Tower of Belém' (with its location), shown or arriving late."""
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2)], start="2027-05-14")
    inp = tid(desktop, "day").first.get_by_test_id("day-add-input")
    # results already shown
    user.type_enter(inp, "Belem Tower")
    ev = next(e for e in plan_json(desktop)["events"] if "Bel" in e["title"])
    assert ev.get("lat") is not None and abs(ev["lat"] - 38.6916) < 0.01, ev
    # Enter before the results arrive: the late result is attached once
    _slow_photon(desktop)
    inp = tid(desktop, "day").nth(1).get_by_test_id("day-add-input")
    inp.click()
    inp.fill("Belem Tower")
    inp.press("Enter")
    desktop.wait_for_function("""() => App.store.active().events.filter((e) => /Bel/.test(e.title) && e.lat != null).length === 2""", timeout=5000)


def test_place_line_does_not_repeat_the_title(desktop, user):
    goto_home(desktop)
    create_trip(user, stops=[("Lisbon", 2)], start="2027-05-14")
    desktop.evaluate("""() => { const p = App.store.active();
        App.store.addEvent(p.id, { title: 'Jerónimos Monastery', kind: 'activity', date: p.stays[0].checkin,
          location: 'Jerónimos Monastery, Lisbon, Portugal', lat: 38.6979, lng: -9.2068 }); }""")
    row = tid(desktop, "item").filter(has_text="Jerónimos Monastery").first
    expect(row).to_contain_text("Lisbon, Portugal")
    assert row.inner_text().count("Jerónimos Monastery") == 1, row.inner_text()
