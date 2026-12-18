"""C. Filling the days: add, guide, ideas, move, booked/cost, day map, auto-fill, before you go."""
import re

from playwright.sync_api import expect

from conftest import (open_item, day_for, goto_home, item, menu_item, open_example, plan_json, sheet, tid, toast, toast_undo,
                      create_trip)

JAN2 = r"Jan\s*2\b"


def _sel(loc):
    """item-day/item-time may be the control itself or a wrapper."""
    tag = loc.evaluate("e => e.tagName")
    return loc if tag in ("INPUT", "SELECT", "TEXTAREA") else loc.locator("input, select").first


def test_c1_add_activity_inline_within_budget(desktop, user):
    """C1: type 'Canton Tower' in the day's add box, Enter → added, time empty ('Any time'). ≤ 2 actions."""
    open_example(desktop)
    day = day_for(desktop, JAN2)
    before = day.get_by_test_id("item").count()
    with user.budget("add an activity to a day"):
        user.type_enter(day.get_by_test_id("day-add-input"), "Canton Tower")
        expect(day.get_by_test_id("item")).to_have_count(before + 1)
    new = day.get_by_test_id("item").filter(has_text="Canton Tower").first
    expect(new).to_be_visible()
    ev = [e for e in plan_json(desktop)["events"] if e["title"].startswith("Canton Tower") and e["date"] == "2027-01-02"]
    assert ev and ev[0]["start"] is None, "default time must be empty"
    assert ev[0]["lat"] is not None, "place search result should give the activity a location"


def test_c1_add_box_placeholder_and_suggestions(desktop, user):
    open_example(desktop)
    add = day_for(desktop, JAN2).get_by_test_id("day-add-input")
    expect(add).to_have_attribute("placeholder", re.compile(r"add", re.I))
    add.fill("Can")
    # place results and/or guide suggestions for that stop
    expect(desktop.locator("[role=option], .tb-typeahead .opt").first).to_be_visible()


def test_c1_add_undo_toast(desktop, user):
    open_example(desktop)
    day = day_for(desktop, JAN2)
    n = day.get_by_test_id("item").count()
    user.type_enter(day.get_by_test_id("day-add-input"), "Some noodle place", wait_suggestions=False)
    expect(day.get_by_test_id("item")).to_have_count(n + 1)
    desktop.locator("body").click(position={"x": 5, "y": 400})
    desktop.keyboard.press("Meta+z")
    expect(day.get_by_test_id("item")).to_have_count(n)


def test_c2_add_from_city_guide(desktop, user):
    """C2: Guide link → photo cards → ＋ Add ▾ → pick the day → toast 'Added to <day>' with Undo (the day is chosen up
    front now, so the old 'Move…' step is gone)."""
    open_example(desktop)
    stop = tid(desktop, "stop").filter(has_text="Guangzhou").first
    user.click(stop.get_by_test_id("guide-link"))
    s = sheet(desktop)
    expect(s).to_be_visible()
    expect(s).to_contain_text(re.compile(r"Places", re.I))
    expect(s).to_contain_text(re.compile(r"Food", re.I))
    expect(s.locator("img").first).to_be_visible()
    n_events = len(plan_json(desktop)["events"])
    user.click(tid(desktop, "guide-add").first)
    user.click(desktop.get_by_role("menuitem").nth(1))  # the stop's second day
    expect(toast(desktop)).to_contain_text(re.compile(r"added to", re.I))
    expect(toast(desktop)).to_contain_text(re.compile(r"undo", re.I))
    assert len(plan_json(desktop)["events"]) == n_events + 1


def test_c3_ideas_list_and_assign_to_day(desktop, user):
    """C3: an item set to 'Idea, no day' shows in the stop's Ideas list; 'Move to day…' puts it back."""
    open_example(desktop)
    it = item(desktop, "Shamian Island")
    user.click(it)
    day_sel = _sel(tid(desktop, "item-day"))
    opts = day_sel.locator("option").all_inner_texts()
    idea_label = next(o for o in opts if re.search(r"idea", o, re.I))
    user.select(day_sel, label=idea_label)
    user.key("Escape")
    ideas = tid(desktop, "stop").filter(has_text="Guangzhou").first.get_by_test_id("ideas")
    expect(ideas).to_be_visible()
    if "Shamian" not in ideas.inner_text():
        user.click(ideas.get_by_text(re.compile(r"idea", re.I)).first)  # expand the collapsed list
    expect(ideas).to_contain_text("Shamian")
    ev = [e for e in plan_json(desktop)["events"] if e["title"] == "Shamian Island"][0]
    assert not ev["date"], "idea should have no day"
    # assign back to a day
    idea_item = ideas.get_by_test_id("item").filter(has_text="Shamian Island").first
    move = idea_item.get_by_role("button", name=re.compile(r"move|day", re.I))
    if move.count():
        user.click(move.first)
        user.click(desktop.get_by_role("menuitem", name=re.compile(r"Jan\s*3\b")).or_(desktop.get_by_role("button", name=re.compile(r"Jan\s*3\b"))).first)
    else:
        user.click(idea_item)
        day_sel = _sel(tid(desktop, "item-day"))
        lbl = next(o for o in day_sel.locator("option").all_inner_texts() if re.search(r"Jan\s*3\b", o))
        user.select(day_sel, label=lbl)
        user.key("Escape")
    ev = [e for e in plan_json(desktop)["events"] if e["title"] == "Shamian Island"][0]
    assert ev["date"] == "2027-01-03", ev["date"]


def test_c4_move_item_to_another_day(desktop, user):
    """C4: item sheet day select (phone 'Move to…') moves the item."""
    open_example(desktop)
    open_item(user, desktop, "Beijing Road")
    day_sel = _sel(tid(desktop, "item-day"))
    lbl = next(o for o in day_sel.locator("option").all_inner_texts() if re.search(r"Jan\s*1\b", o))
    user.select(day_sel, label=lbl)
    user.key("Escape")
    expect(day_for(desktop, r"Jan\s*1\b").get_by_test_id("item").filter(has_text="Beijing Road")).to_have_count(1)
    expect(day_for(desktop, JAN2).get_by_test_id("item").filter(has_text="Beijing Road")).to_have_count(0)


def test_c4_set_time_reorders_day(desktop, user):
    open_example(desktop)
    day = day_for(desktop, JAN2)
    user.click(day.get_by_test_id("item").filter(has_text="Beijing Road").first)
    t = _sel(tid(desktop, "item-time"))
    user.fill(t, "08:00")
    user.press(t, "Tab")
    user.key("Escape")
    # audit 6: "Any time" activities come first (like all-day items), so 8am is the first *timed* item
    first = day.get_by_test_id("item").filter(has=desktop.locator(".sp-time", has_text=re.compile(r"\d"))).first
    expect(first).to_contain_text("Beijing Road")
    expect(first).to_contain_text(re.compile(r"8(:00)?\s*(am|AM)|08:00"))


def test_c5_booked_confirmation_and_cost(desktop, user):
    """C5: booked toggle + confirmation + cost → badges on the item; autosave, no Save button."""
    open_example(desktop)
    open_item(user, desktop, "Chen Clan Ancestral Hall")
    s = sheet(desktop)
    expect(s.get_by_role("button", name=re.compile(r"^save$", re.I))).to_have_count(0)
    cost = _sel(tid(desktop, "item-cost"))
    user.fill(cost, "12")
    user.press(cost, "Tab")
    booked = s.get_by_role("checkbox", name=re.compile("booked", re.I)).or_(s.get_by_role("button", name=re.compile(r"booked", re.I))).or_(
        s.get_by_label(re.compile("booked", re.I))).first
    user.click(booked)
    conf = s.get_by_placeholder(re.compile(r"confirmation|link|note", re.I)).first
    if conf.count():
        user.fill(conf, "ABC123")
        user.press(conf, "Tab")
    user.key("Escape")
    it = item(desktop, "Chen Clan Ancestral Hall")
    expect(it).to_contain_text(re.compile(r"booked", re.I))
    expect(it).to_contain_text("$12")
    ev = [e for e in plan_json(desktop)["events"] if e["title"].startswith("Chen Clan")][0]
    assert ev["status"] == "booked" and ev["cost"] and ev["cost"]["usd"] == 12, ev


def test_c5_delete_item_with_undo(desktop, user):
    open_example(desktop)
    open_item(user, desktop, "Chen Clan Ancestral Hall")
    user.click(tid(desktop, "item-delete"))
    expect(item(desktop, "Chen Clan Ancestral Hall")).to_have_count(0)
    user.click(toast_undo(desktop))
    expect(item(desktop, "Chen Clan Ancestral Hall")).to_have_count(1)


def test_c6_day_on_map_numbered(desktop, user):
    """C6: selecting a day shows its places on the map, numbered in order."""
    open_example(desktop)
    m = tid(desktop, "map")
    expect(m).to_be_visible()
    user.click(day_for(desktop, JAN2).locator("header, h3, .s-day-head").first)
    expect(m.locator(".maplibregl-canvas, canvas").first).to_be_visible(timeout=10000)
    markers = m.locator(".maplibregl-marker")
    expect(markers.first).to_be_attached(timeout=10000)
    texts = " ".join(markers.all_inner_texts())
    assert re.search(r"\b1\b", texts) and re.search(r"\b2\b", texts), f"expected numbered pins, got {texts!r}"


def test_c6_hover_item_highlights_pin(desktop, user):
    open_example(desktop)
    day = day_for(desktop, JAN2)
    # Instrument the map library (not the app) to observe highlight filters: activity pins are WebGL symbols.
    desktop.wait_for_function("() => window.maplibregl && document.querySelector('[data-testid=map] canvas')", timeout=10000)
    desktop.evaluate("""() => { window.__hl = []; const P = maplibregl.Map.prototype, o = P.setFilter, s = P.setFeatureState, pp = P.setPaintProperty;
        P.setFilter = function (l, f, ...a) { window.__hl.push(['filter', l, JSON.stringify(f)]); return o.call(this, l, f, ...a); };
        P.setFeatureState = function (t, st) { window.__hl.push(['state', JSON.stringify(t), JSON.stringify(st)]); return s.call(this, t, st); };
        P.setPaintProperty = function (l, k, v) { window.__hl.push(['paint', l, JSON.stringify(v)]); return pp.call(this, l, k, v); }; }""")
    desktop.wait_for_timeout(1500)
    it = day.get_by_test_id("item").filter(has_text="Shamian").first
    ev_id = it.get_attribute("data-id")
    # the map applies highlights only once its style has loaded (network): re-hover until it does (≤ 15 s)
    for _ in range(15):
        desktop.mouse.move(5, 5)
        it.hover()
        try:
            desktop.wait_for_function("(id) => window.__hl.some((c) => c.join(' ').includes(id))", arg=ev_id, timeout=1000)
            break
        except Exception:
            continue
    else:
        raise AssertionError("hovering an item never highlighted its pin on the map")


def test_c7_fill_this_day_for_me(desktop, user):
    """C7: day ⋯ → 'Fill this day for me' adds activities (never suggestions), with undo."""
    open_example(desktop)
    day = day_for(desktop, r"Jan\s*5\b")  # HK day with one activity
    n = day.get_by_test_id("item").count()
    sugs = len(plan_json(desktop).get("suggestions", []))
    user.click(day.get_by_test_id("day-menu").or_(day.get_by_role("button", name=re.compile(r"⋯|more|day menu", re.I))).first)
    user.click(menu_item(desktop, r"fill this day"))
    preview = desktop.get_by_role("button", name=re.compile(r"^(add|keep|add these|use these)", re.I))
    if preview.count():
        user.click(preview.first)
    expect(day.get_by_test_id("item")).not_to_have_count(n)
    assert day.get_by_test_id("item").count() > n
    assert len(plan_json(desktop).get("suggestions", [])) == sugs, "auto-fill must create activities, not suggestions"
    expect(toast_undo(desktop)).to_be_visible()


def test_c8_before_you_go_checklist(desktop, user):
    """C8: ⋯ → 'Before you go' → checklist with progress."""
    open_example(desktop)
    user.click(tid(desktop, "trip-menu"))
    user.click(menu_item(desktop, r"before you go"))
    s = sheet(desktop)
    expect(s).to_be_visible()
    boxes = s.get_by_role("checkbox")
    expect(boxes.first).to_be_visible()
    progress_before = s.inner_text()
    user.click(boxes.first)
    assert s.inner_text() != progress_before, "checking an item should update progress"


def test_before_you_go_hidden_without_guides(desktop, user):
    """'Before you go' only when guides/essentials exist."""
    goto_home(desktop)
    create_trip(user, stops=[("Lyon", 2)])
    user.click(tid(desktop, "trip-menu"))
    expect(desktop.get_by_role("menuitem", name=re.compile(r"before you go", re.I))).to_have_count(0)
