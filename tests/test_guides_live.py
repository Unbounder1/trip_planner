"""Live city guides (server mode): a stop without a bundled guide (Lisbon) gets a guide from /api/guide with places,
food, photos and credits, and "＋ Add" puts a place on a day. Upstreams are fake local servers (no real network):
see server/test_guides_live.py (FakeUpstream). Also: stop hero photo comes from /api/photos.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

import pytest
from playwright.sync_api import expect

from conftest import ROOT, SERVER_SCRIPT, _free_port, create_trip, item, plan_json, sheet, tid, toast, User
from test_server import signup

def _load_fake_upstream():
    """server/test_guides_live.py has the same module name as this file: load it by path."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("server_test_guides_live", ROOT / "server" / "test_guides_live.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.FakeUpstream


FakeUpstream = _load_fake_upstream()

pytestmark = pytest.mark.server


@pytest.fixture(scope="module")
def upstream():
    up = FakeUpstream()
    yield up
    up.stop()


@pytest.fixture(scope="module")
def guide_server(upstream):
    """A Tripboard server whose guide providers point at the fake upstreams (CSP off so the fake http images load)."""
    port = _free_port()
    data = tempfile.mkdtemp(prefix="tb-guides-")
    env = {**os.environ, **upstream.env(), "PORT": str(port), "HOST": "127.0.0.1", "DATA_DIR": data, "ALLOW_SIGNUP": "1",
           "PUBLIC_URL": f"http://127.0.0.1:{port}", "CSP": "off"}
    for k in ("OPENTRIPMAP_KEY", "FOURSQUARE_KEY", "GOOGLE_PLACES_KEY", "UNSPLASH_KEY"):
        env.pop(k, None)
    log = open(os.path.join(data, "server.log"), "wb")
    proc = subprocess.Popen([sys.executable, str(SERVER_SCRIPT)], cwd=str(ROOT), env=env, stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    for _ in range(300):
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)
    else:
        proc.kill()
        pytest.fail("server didn't start")
    yield base
    proc.terminate()
    try:
        proc.wait(5)
    except Exception:
        proc.kill()
    log.close()
    shutil.rmtree(data, ignore_errors=True)


def test_live_guide_for_a_city_without_bundled_guide(guide_server, upstream, new_page):
    page = new_page("lisbon")
    signup(page, guide_server, "Lia")
    expect(tid(page, "home").or_(tid(page, "new-trip")).first).to_be_visible(timeout=10000)
    page.keyboard.press("Escape")
    user = User(page)
    create_trip(user, stops=(("Lisbon", 3),), start="2027-04-01")

    # Stop hero photo: /api/photos (Commons via the fake Wikipedia/Commons), not bundled data.
    stop = tid(page, "stop").filter(has_text="Lisbon").first
    expect(stop.locator(".sp-stop-photo").first).to_have_attribute("style", re.compile(re.escape(upstream.base) + "/img/"), timeout=8000)

    with user.budget("see things to do and food for any city", 1):
        user.click(stop.get_by_test_id("guide-link"))
        s = sheet(page)
        expect(s).to_be_visible()
        expect(s.get_by_text("Belém Tower").first).to_be_visible(timeout=8000)
    expect(s).to_contain_text("Places")
    expect(s).to_contain_text("Food")
    expect(s).to_contain_text("Cervejaria Ramiro")          # OpenStreetMap restaurant
    expect(s).to_contain_text("Time Out Market")            # Wikivoyage Eat listing
    expect(s).to_contain_text("Capital and largest city of Portugal")
    cards = s.locator(".gd-card img")
    expect(cards.first).to_have_attribute("src", re.compile(re.escape(upstream.base) + "/img/"))
    assert cards.first.get_attribute("title").startswith("Photo: Jane Photographer")
    expect(tid(page, "guide-photo-credit")).to_contain_text("Wikimedia Commons")
    expect(tid(page, "guide-live-credit")).to_contain_text("Wikivoyage")
    s.get_by_text(re.compile(r"Good to know")).click()
    expect(s).to_contain_text("pickpockets")
    s.get_by_text(re.compile(r"Sources \(")).click()
    expect(s.get_by_role("link", name=re.compile(r"Wikivoyage: Lisbon"))).to_be_visible()

    # ＋ Add on a live card works like a bundled guide card.
    n = len(plan_json(page)["events"])
    card = s.locator(".gd-card").filter(has_text="Belém Tower").first
    user.click(card.get_by_test_id("guide-add"))
    user.click(page.get_by_role("menuitem").first)  # the day picker: first day
    expect(toast(page)).to_contain_text(re.compile(r"added", re.I))
    ev = plan_json(page)["events"]
    assert len(ev) == n + 1
    added = next(e for e in ev if e["title"] == "Belém Tower")
    assert (added["lat"], added["lng"]) == (38.6916, -9.216)
    assert added["date"] and added["links"][0]["url"] == "https://www.torrebelem.gov.pt/"
    expect(card).to_contain_text("In your trip")

    # Reopening is instant (memory cache): no loading skeleton.
    page.keyboard.press("Escape")
    hits = dict(upstream.hits)
    user.click(stop.get_by_test_id("guide-link"))
    expect(tid(page, "guide-loading")).to_have_count(0)
    expect(sheet(page).get_by_text("Belém Tower").first).to_be_visible()
    assert upstream.hits.get("/wv") == hits.get("/wv")
    page.keyboard.press("Escape")
    # The added activity gets its photo from the live guide.
    expect(item(page, "Belém Tower").locator("img.sp-thumb")).to_have_attribute("src", re.compile("/img/"), timeout=8000)
