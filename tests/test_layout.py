"""Resizable layout: plan/map split, side panels and the phone bottom panel can be resized by dragging; sizes are
saved in this browser (survive a reload); double-click resets."""
from playwright.sync_api import expect

from conftest import open_example, tid


def _drag(page, handle, dx=0, dy=0):
    b = handle.bounding_box()
    x, y = b["x"] + b["width"] / 2, b["y"] + b["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + dx / 2, y + dy / 2, steps=4)
    page.mouse.move(x + dx, y + dy, steps=4)
    page.mouse.up()
    page.wait_for_timeout(150)


def test_plan_map_split_resizes_and_is_remembered(desktop):
    open_example(desktop)
    plan = desktop.locator("#s-plan")
    w0 = plan.bounding_box()["width"]
    handle = desktop.locator(".s-body > [data-testid=resizer]")
    expect(handle).to_be_visible()
    _drag(desktop, handle, dx=-200)
    w1 = plan.bounding_box()["width"]
    assert w1 < w0 - 150, (w0, w1)
    desktop.reload()
    expect(tid(desktop, "trip")).to_be_visible()
    w2 = desktop.locator("#s-plan").bounding_box()["width"]
    assert abs(w2 - w1) < 4, ("plan width should be remembered", w1, w2)
    # double-click resets to the default split
    desktop.locator(".s-body > [data-testid=resizer]").dblclick()
    desktop.wait_for_timeout(150)
    assert abs(desktop.locator("#s-plan").bounding_box()["width"] - w0) < 4


def test_side_panel_width_resizes_and_is_remembered(desktop):
    open_example(desktop)
    tid(desktop, "cost-pill").click()
    sheet = tid(desktop, "sheet")
    expect(sheet).to_be_visible()
    desktop.wait_for_timeout(300)
    w0 = sheet.bounding_box()["width"]
    _drag(desktop, sheet.locator("[data-testid=resizer].edge-l"), dx=-150)  # left edge of a right-hand panel: drag left = wider
    w1 = sheet.bounding_box()["width"]
    assert w1 > w0 + 100, (w0, w1)
    desktop.keyboard.press("Escape")
    desktop.reload()
    expect(tid(desktop, "trip")).to_be_visible()
    tid(desktop, "cost-pill").click()
    desktop.wait_for_timeout(300)
    assert abs(tid(desktop, "sheet").bounding_box()["width"] - w1) < 4, "panel width should be remembered"


def test_keyboard_can_resize_too(desktop):
    open_example(desktop)
    handle = desktop.locator(".s-body > [data-testid=resizer]")
    w0 = desktop.locator("#s-plan").bounding_box()["width"]
    handle.focus()
    for _ in range(3):
        desktop.keyboard.press("ArrowLeft")
    w1 = desktop.locator("#s-plan").bounding_box()["width"]
    assert w0 - w1 > 50, (w0, w1)


def test_phone_bottom_panel_height_resizes_and_is_remembered(mobile):
    open_example(mobile)
    tid(mobile, "cost-pill").click()
    sheet = tid(mobile, "sheet")
    expect(sheet).to_be_visible()
    mobile.wait_for_timeout(300)
    h0 = sheet.bounding_box()["height"]
    grip = sheet.locator("[data-testid=resizer].edge-t")
    expect(grip).to_be_visible()
    _drag(mobile, grip, dy=250)  # drag the grab bar down = shorter panel
    h1 = sheet.bounding_box()["height"]
    assert h1 < h0 - 150, (h0, h1)
    mobile.keyboard.press("Escape")
    mobile.reload()
    expect(tid(mobile, "trip")).to_be_visible()
    tid(mobile, "cost-pill").click()
    mobile.wait_for_timeout(300)
    assert abs(tid(mobile, "sheet").bounding_box()["height"] - h1) < 6, "panel height should be remembered"
