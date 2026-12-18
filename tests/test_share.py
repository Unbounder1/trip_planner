"""G. Sharing and output from the trip ⋯ menu: Print, Add to calendar (.ics), Copy as text, Export/Import file."""
import json
import re

from playwright.sync_api import expect

from conftest import goto_home, menu_item, open_example, plan_json, tid, toast


def _menu(page, user, pattern):
    user.click(tid(page, "trip-menu"))
    user.click(menu_item(page, pattern))


def test_trip_menu_contents(desktop, user):
    open_example(desktop)
    user.click(tid(desktop, "trip-menu"))
    labels = " | ".join(desktop.get_by_role("menuitem").all_inner_texts())
    for want in [r"private version|another version|different version", r"compare", r"before you go", r"print", r"calendar", r"copy as text|copy.*text",
                 r"export", r"delete"]:
        assert re.search(want, labels, re.I), f"⋯ menu is missing /{want}/: {labels}"
    # removed from the simple UI
    assert not re.search(r"undo|redo|palette|⌘K", labels, re.I)


def test_g2_print(desktop, user):
    open_example(desktop)
    _menu(desktop, user, r"^.*print")
    desktop.wait_for_function("() => window.__printed > 0", timeout=3000)


def test_g2_print_stylesheet_hides_map(desktop):
    open_example(desktop)
    desktop.emulate_media(media="print")
    expect(tid(desktop, "map")).to_be_hidden()
    expect(tid(desktop, "stop").first).to_be_visible()
    expect(tid(desktop, "trip-menu")).to_be_hidden()
    desktop.emulate_media(media="screen")


def test_g3_add_to_calendar_ics(desktop, user):
    open_example(desktop)
    with desktop.expect_download() as dl:
        _menu(desktop, user, r"calendar")
    d = dl.value
    assert d.suggested_filename.endswith(".ics"), d.suggested_filename
    text = open(d.path(), encoding="utf-8").read()
    assert "BEGIN:VCALENDAR" in text and text.count("BEGIN:VEVENT") >= 20, "ics should hold the trip's activities"
    assert "Canton Tower" in text


def test_g4_copy_as_text(desktop, user):
    open_example(desktop)
    _menu(desktop, user, r"copy as text|copy.*text")
    desktop.wait_for_function("() => window.__copied.length > 0", timeout=3000)
    text = desktop.evaluate("() => window.__copied.at(-1)")
    assert "Example Group Trip" in text or "Harbin" in text, text[:200]
    assert "Canton Tower" in text and re.search(r"Jan\s*1", text), "text should list days and activities"
    expect(toast(desktop)).to_contain_text(re.compile(r"copied", re.I))


def test_g5_export_then_import(desktop, user):
    open_example(desktop)
    with desktop.expect_download() as dl:
        _menu(desktop, user, r"export")
    d = dl.value
    assert d.suggested_filename.endswith(".json"), d.suggested_filename
    data = json.loads(open(d.path(), encoding="utf-8").read())
    assert (data.get("plan") or data).get("stays"), "export should contain the trip"
    n_trips = desktop.evaluate("() => App.store.plans().length")
    # Import: from Home (or the trip menu)
    tid(desktop, "back-home").click()
    imp = desktop.get_by_role("button", name=re.compile(r"import", re.I)).or_(desktop.get_by_role("link", name=re.compile(r"import", re.I))).first
    with desktop.expect_file_chooser() as fc:
        user.click(imp)
    fc.value.set_files(d.path())
    expect(toast(desktop)).to_contain_text(re.compile(r"import", re.I))
    assert desktop.evaluate("() => App.store.plans().length") == n_trips + 1
