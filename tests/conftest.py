"""Shared fixtures for the Tripboard "simple" end-to-end suite.

Run:  .venv/bin/python -m pytest tests -q
Options: --headed (pytest-playwright), -k <expr>.

Conventions
- Tests act like a user (click / fill / press) through the `User` helper, which counts actions for the click budget.
- App internals (window.App) are only touched for *setup* (e.g. "make me Bea", "today is Jan 2").
- Every page collects `pageerror` and console errors; any of them fails the test at teardown.
  Network noise from third-party CDNs/tiles ("Failed to load resource", AJAXError) is ignored.
"""
from __future__ import annotations

import difflib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from contextlib import contextmanager
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

ROOT = Path(__file__).resolve().parent.parent
INDEX = ROOT / "index.html"
INDEX_URL = INDEX.as_uri()
SERVER_SCRIPT = ROOT / "server" / "tripboard_server.py"
EXAMPLE_NAME = "Example Group Trip"

DESKTOP = {"width": 1440, "height": 900}
MOBILE = {"width": 390, "height": 844}

expect.set_options(timeout=6000)

# ───────────────────────────── Console / page errors ─────────────────────────────
IGNORED_CONSOLE = re.compile(
    r"Failed to load resource|net::ERR_|AJAXError|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|"
    r"status of 4\d\d|status of 5\d\d|Could not load image|Image .* could not be loaded|"
    r"favicon|tiles\.openfreemap|arcgisonline|wikimedia|wikipedia|photon\.komoot|"
    r"AbortError: The user aborted a request",  # MapLibre: in-flight style/tile fetch cancelled when the map is removed
    re.I,
)


class ErrorLog:
    def __init__(self):
        self.errors: list[str] = []
        self.ignored: list[str] = []

    def attach(self, page: Page, label: str):
        page.on("pageerror", lambda exc: self.errors.append(f"[{label}] pageerror: {exc}"))

        def on_console(msg):
            if msg.type != "error":
                return
            text = msg.text
            (self.ignored if IGNORED_CONSOLE.search(text) else self.errors).append(f"[{label}] console.error: {text}")

        page.on("console", on_console)


# ───────────────────────────── Place search mock (Photon) ─────────────────────────────
# Deterministic geocoder so place search works the same every run (and offline).
GAZETTEER = {
    "tokyo": ("Tokyo", 35.6812, 139.7671, "Japan", "city"),
    "kyoto": ("Kyoto", 35.0116, 135.7681, "Japan", "city"),
    "osaka": ("Osaka", 34.6937, 135.5023, "Japan", "city"),
    "japan": ("Japan", 36.2048, 138.2529, "Japan", "country"),
    "paris": ("Paris", 48.8566, 2.3522, "France", "city"),
    "lyon": ("Lyon", 45.764, 4.8357, "France", "city"),
    "lisbon": ("Lisbon", 38.7223, -9.1393, "Portugal", "city"),
    "porto": ("Porto", 41.1579, -8.6291, "Portugal", "city"),
    "rome": ("Rome", 41.9028, 12.4964, "Italy", "city"),
    "canton tower": ("Canton Tower", 23.1066, 113.3245, "China", "attraction"),
    "teamlab": ("teamLab Planets", 35.6491, 139.7898, "Japan", "museum"),
    "fushimi": ("Fushimi Inari Taisha", 34.9671, 135.7727, "Japan", "attraction"),
    "sumo": ("Sumo practice (Arashio-beya)", 35.6896, 139.7864, "Japan", "attraction"),
    "hotpot": ("Hotpot restaurant", 35.69, 139.70, "Japan", "restaurant"),
    "louvre": ("Louvre Museum", 48.8606, 2.3376, "France", "museum"),
    "belem tower": ("Tower of Belém", 38.6916, -9.2160, "Portugal", "attraction"),
    # A village spelled like the typo, ~60 km from the city (the real "Naning" problem): only a cities/towns-only search
    # (osm_tag=place:city / place:town) finds Nanning for "Naning".
    "naning": ("Naning", 22.960, 108.966, "China", "village", "Guangxi"),
    "nanning": ("Nanning", 22.8170, 108.3665, "China", "city", "Guangxi"),
}
PLACE_KINDS = {"city", "town", "village", "hamlet", "country", "state", "suburb"}


def _photon_response(q: str, osm_tags=()) -> dict:
    """osm_tags: Photon's osm_tag filters ("place:city", "place:town"): only those kinds, matched fuzzily like Photon
    does when the exact-spelled village is filtered out."""
    ql = (q or "").strip().lower()
    allowed = {t.split(":", 1)[1] for t in osm_tags if ":" in t}
    if allowed:
        keys = [k for k, v in GAZETTEER.items() if v[4] in allowed]
        hit_keys = [k for k in keys if k in ql or ql in k] or difflib.get_close_matches(ql, keys, n=5, cutoff=0.8)
        hits = [GAZETTEER[k] for k in hit_keys]
    else:
        hits = [v for k, v in GAZETTEER.items() if k in ql or ql in k]
        if not hits:
            # Unknown query: return a single deterministic place named after the query.
            h = abs(hash(ql)) % 1000
            hits = [(q.strip().title(), 10 + h / 100, 20 + h / 100, "Nowhere", "attraction")]
    feats = []
    for name, lat, lng, country, kind, *rest in hits[:8]:
        feats.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lng, lat]},
            "properties": {"name": name, "city": name if kind == "city" else None, "country": country, "state": rest[0] if rest else None,
                           "osm_key": "place" if kind in PLACE_KINDS else "tourism", "osm_value": kind, "type": kind},
        })
    return {"type": "FeatureCollection", "features": feats}


def install_mocks(context):
    def photon(route):
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(route.request.url).query)
        q = qs.get("q", [""])[0]
        route.fulfill(status=200, content_type="application/json", body=json.dumps(_photon_response(q, qs.get("osm_tag", []))),
                      headers={"Access-Control-Allow-Origin": "*"})

    context.route(re.compile(r"https://photon\.komoot\.io/.*"), photon)


INSTRUMENT_JS = r"""
(() => {
  // Test instrumentation (not app code): record clipboard writes, window.print calls and opened URLs.
  window.__copied = []; window.__printed = 0; window.__opened = [];
  try {
    const cb = navigator.clipboard;
    if (cb) { const orig = cb.writeText?.bind(cb); cb.writeText = (t) => { window.__copied.push(String(t)); return orig ? orig(t).catch(() => {}) : Promise.resolve(); }; }
  } catch (e) {}
  const execOrig = document.execCommand?.bind(document);
  document.execCommand = function (cmd, ...a) { if (cmd === "copy") { const s = String(window.getSelection?.() || document.activeElement?.value || ""); window.__copied.push(s); } return execOrig ? execOrig(cmd, ...a) : true; };
  window.print = () => { window.__printed++; };
  const openOrig = window.open; window.open = (u, ...a) => { window.__opened.push(String(u)); return null; };
})();
"""


def _new_page(browser, errors: ErrorLog, label: str, **ctx_kw):
    context = browser.new_context(accept_downloads=True, **ctx_kw)
    install_mocks(context)
    context.add_init_script(INSTRUMENT_JS)
    page = context.new_page()
    page.set_default_timeout(8000)
    page.set_default_navigation_timeout(20000)  # loading under a busy full run can exceed 8 s; UI waits stay strict
    errors.attach(page, label)
    return context, page


@pytest.fixture
def errors():
    log = ErrorLog()
    yield log
    if log.errors:
        pytest.fail("Page/console errors:\n" + "\n".join(dict.fromkeys(log.errors)), pytrace=False)


@pytest.fixture
def desktop(browser, errors) -> Page:
    context, page = _new_page(browser, errors, "desktop", viewport=DESKTOP)
    yield page
    context.close()


@pytest.fixture
def mobile(browser, errors) -> Page:
    context, page = _new_page(browser, errors, "mobile", viewport=MOBILE, has_touch=True, is_mobile=True, device_scale_factor=2)
    yield page
    context.close()


@pytest.fixture
def new_page(browser, errors):
    """Factory for extra pages/contexts (multi-user tests). new_page(label, mobile=False, base_url=None)."""
    made = []

    def make(label="extra", mobile=False):
        kw = dict(viewport=MOBILE, has_touch=True, is_mobile=True) if mobile else dict(viewport=DESKTOP)
        context, page = _new_page(browser, errors, label, **kw)
        made.append(context)
        return page

    yield make
    for c in made:
        c.close()


# ───────────────────────────── Navigation helpers ─────────────────────────────
def goto_home(page: Page, url: str = INDEX_URL):
    page.goto(url)
    page.wait_for_function("() => window.App && window.App.shell && window.App.shell.current", timeout=10000)
    return page


def set_today(page: Page, iso: str, hour: int = 10):
    """Pretend today is `iso` (YYYY-MM-DD). Applies on the next navigation/reload.

    Sets App.today and App.util.today before the app boots, and moves the browser clock to that day.
    """
    page.add_init_script(
        "(() => { const iso = %s; const A = (window.App = window.App || {}); A.today = () => iso;"
        " document.addEventListener('DOMContentLoaded', () => { if (window.App) { window.App.today = () => iso;"
        " if (window.App.util) window.App.util.today = () => iso; } }, { capture: true }); })();" % json.dumps(iso)
    )
    try:
        page.clock.set_system_time(f"{iso}T{hour:02d}:00:00")
    except Exception:
        try:
            page.clock.install(time=f"{iso}T{hour:02d}:00:00")
        except Exception:
            pass
    if page.url.startswith(("file:", "http")):
        page.reload()
        page.wait_for_function("() => window.App && window.App.shell && window.App.shell.current", timeout=10000)


def tid(page_or_loc, testid: str):
    return page_or_loc.get_by_test_id(testid)


def open_example(page: Page, user: "User | None" = None):
    """From Home, open the example trip like a user would (card click, or 'Explore an example')."""
    if not page.url.startswith("file:") and not page.url.startswith("http"):
        goto_home(page)
    if page.evaluate("() => window.App.shell.current") != "home":
        goto_home(page)
    card = page.get_by_test_id("trip-card").filter(has_text=EXAMPLE_NAME).first
    explore = page.get_by_role("button", name=re.compile(r"example", re.I)).or_(page.get_by_role("link", name=re.compile(r"example", re.I))).first
    target = card if card.count() else explore
    expect(target).to_be_visible()
    (user.click(target) if user else target.click())
    expect(page.get_by_test_id("trip")).to_be_visible()
    return page


def me_as(page: Page, name: str):
    """SETUP ONLY: act as another member of the active trip (local mode identity), e.g. a traveler."""
    page.evaluate(
        """(name) => { const G = App.group, p = App.store.active(); const m = G.members(p).find((x) => x.name === name);
             if (!m) throw new Error('no member ' + name); G.setMe(p.id, m.id); }""",
        name,
    )


def plan_json(page: Page):
    """Read-only peek at the active plan (assertion helper, not used to drive the UI)."""
    return page.evaluate("() => JSON.parse(JSON.stringify(App.store.active()))")


def no_h_overflow(page: Page, width: int = MOBILE["width"]):
    sw = page.evaluate("() => document.scrollingElement.scrollWidth")
    assert sw <= width, f"horizontal overflow: scrollWidth={sw} > {width}"


def toast(page: Page):
    return page.get_by_test_id("toast").last


def toast_undo(page: Page):
    return page.locator("[data-testid=toast-undo], [data-testid=toast-action]").filter(has_text=re.compile("undo", re.I)).last


def sheet(page: Page):
    # .last: while one sheet replaces another, the old one may still be in the DOM for a frame
    return page.get_by_test_id("sheet").last


def menu_item(page: Page, pattern: str):
    return page.get_by_role("menuitem", name=re.compile(pattern, re.I)).first


def typeahead_option(page: Page):
    return page.locator(".tb-typeahead.open .opt[role=option], [role=listbox] [role=option]").first


# ───────────────────────────── User + click budget ─────────────────────────────
BUDGETS: list[dict] = []  # {name, max, used, status, test}

# Click budgets from SIMPLE.md / the test plan (maximum user actions).
BUDGET_LIMITS = {
    "create a trip with one city": 3,
    "add an activity to a day": 2,
    "choose a hotel": 3,
    "vote": 1,
    "accept a suggestion": 1,
    "see per-person cost": 1,
    "today's directions on mobile": 1,
    "move an item to another day (mobile)": 3,
    "invite: copy link": 2,
    "add a stop": 3,
    "delete a trip + undo": 4,
}


class User:
    """Drives the page like a person and counts actions.

    Counting rule: each click/tap, each key press and each select = 1 action. Typing text into a field and confirming it
    with Enter (or picking the highlighted suggestion with Enter) counts as ONE action ("type Tokyo⏎"); typing without
    Enter counts as one action. Scrolling and waiting are free.
    """

    def __init__(self, page: Page):
        self.page = page
        self.count = 0
        self.log: list[str] = []

    def _rec(self, what):
        self.count += 1
        self.log.append(what)

    def click(self, loc, **kw):
        loc.click(**kw)
        self._rec("click")
        return loc

    tap = click

    def fill(self, loc, text):
        loc.fill(text)
        self._rec(f"type {text!r}")
        return loc

    def type_enter(self, loc, text, wait_suggestions=True, timeout=4000):
        """Type into a field, wait for place/guide suggestions if any, press Enter. One action."""
        loc.click()
        loc.fill(text)
        if wait_suggestions:
            try:
                typeahead_option(self.page).wait_for(state="visible", timeout=timeout)
            except Exception:
                pass
        loc.press("Enter")
        self._rec(f"type {text!r}⏎")
        return loc

    def press(self, loc, key):
        loc.press(key)
        self._rec(f"press {key}")

    def key(self, key):
        self.page.keyboard.press(key)
        self._rec(f"press {key}")

    def select(self, loc, **kw):
        loc.select_option(**kw)
        self._rec("select")

    @contextmanager
    def budget(self, name: str, maximum: int | None = None, test: str = "", soft: bool = False):
        maximum = maximum if maximum is not None else BUDGET_LIMITS.get(name)
        start = self.count
        rec = {"name": name, "max": maximum, "used": None, "status": "incomplete", "test": test or os.environ.get("PYTEST_CURRENT_TEST", "").split(" ")[0]}
        BUDGETS.append(rec)
        try:
            yield self
        except BaseException:
            rec["used"] = self.count - start
            rec["status"] = "flow failed"
            raise
        rec["used"] = self.count - start
        rec["status"] = "ok" if maximum is None or rec["used"] <= maximum else "OVER"
        assert soft or maximum is None or rec["used"] <= maximum, f"click budget '{name}': used {rec['used']} > {maximum} ({self.log[start:]})"


@pytest.fixture
def user(desktop) -> User:
    return User(desktop)


@pytest.fixture
def muser(mobile) -> User:
    return User(mobile)


def create_trip(user: User, stops=(("Tokyo", 3),), start: str | None = "2027-04-01", people: int | None = None, undated=False):
    """New trip flow through the UI. Returns the page on the Trip screen."""
    page = user.page
    btn = page.locator("button[data-testid=new-trip], a[data-testid=new-trip], [data-testid=new-trip][role=button]").or_(
        page.get_by_role("button", name=re.compile(r"new trip", re.I))).first
    user.click(btn)
    place = page.get_by_test_id("nt-place")
    expect(place).to_be_visible()
    for i, (name, nights) in enumerate(stops):
        user.type_enter(place, name)
        row = page.get_by_test_id("nt-stop").nth(i)
        expect(row).to_contain_text(name)
        default = _nights_in(row.inner_text()) or nights
        for _ in range(max(0, nights - default)):
            user.click(row.get_by_test_id("nt-nights-plus"))
        minus = row.get_by_test_id("nt-nights-minus").or_(row.get_by_role("button", name=re.compile(r"^−$|^-$|fewer|less|one night", re.I))).first
        for _ in range(max(0, default - nights)):
            user.click(minus)
        expect(row).to_contain_text(re.compile(rf"\b{nights}\s*night"))
    if undated:
        user.click(page.get_by_test_id("nt-undated").or_(page.get_by_label(re.compile(r"not set|no dates|don't have dates", re.I))).first)
    elif start:
        user.fill(page.get_by_test_id("nt-start"), start)
    if people is not None:
        _set_people(user, people)
    user.click(page.get_by_test_id("nt-create"))
    expect(page.get_by_test_id("trip")).to_be_visible()
    return page


def _nights_in(text):
    m = re.search(r"(\d+)\s*night", text)
    return int(m.group(1)) if m else None


def _set_people(user: User, n: int):
    page = user.page
    box = page.get_by_test_id("nt-people")
    inp = box if box.evaluate("e => e.tagName") == "INPUT" else box.locator("input")
    if inp.count():
        user.fill(inp.first, str(n))
        return
    for _ in range(20):
        cur = int(re.search(r"\d+", box.inner_text()).group(0))
        if cur == n:
            return
        b = box.get_by_role("button", name=re.compile(r"\+|more|add" if cur < n else r"−|-|less|remove", re.I)).first
        user.click(b)


def days(page):
    return page.get_by_test_id("day")


def day_for(page, label_regex: str):
    return page.get_by_test_id("day").filter(has_text=re.compile(label_regex)).first


def item(page, title: str):
    return page.get_by_test_id("item").filter(has_text=title).first


# ───────────────────────────── Server mode ─────────────────────────────
def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


@pytest.fixture(scope="session")
def server():
    """Start the Tripboard server with a temp DATA_DIR (skips while server/tripboard_server.py doesn't exist)."""
    if not SERVER_SCRIPT.exists():
        pytest.skip("server/tripboard_server.py not in this worktree yet")
    port = _free_port()
    data = tempfile.mkdtemp(prefix="tb-data-")
    env = {**os.environ, "PORT": str(port), "HOST": "127.0.0.1", "DATA_DIR": data, "ALLOW_SIGNUP": "1", "PUBLIC_URL": f"http://127.0.0.1:{port}", "XOTELO": "0", "HOTEL_CONTENT": "0",
           "FLIGHT_ROUTES": "0"}  # never ask the real Wikipedia for airline lists (tests/test_flights.py uses a fake)
    for k in ("LITEAPI_KEY", "SERPAPI_KEY", "TRAVELPAYOUTS_TOKEN", "GOOGLE_PLACES_KEY", "FOURSQUARE_KEY", "OPENTRIPMAP_KEY", "UNSPLASH_KEY"):
        env.pop(k, None)   # tests never call real third-party services, even if the developer's shell has keys
    # Log to a file, never an unread pipe: a full pipe buffer blocks the server mid-request in long runs.
    log_path = os.path.join(data, "server.log")
    log = open(log_path, "wb")
    proc = subprocess.Popen([sys.executable if Path(sys.executable).exists() else "python3", str(SERVER_SCRIPT)], cwd=str(ROOT), env=env,
                            stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    for _ in range(300):  # up to ~30 s on a busy machine
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)
    else:
        proc.kill()
        log.close()
        out = open(log_path, "rb").read().decode(errors="replace")
        pytest.fail(f"server didn't start:\n{out[-2000:]}")
    yield base
    proc.terminate()
    try:
        proc.wait(5)
    except Exception:
        proc.kill()
    log.close()
    shutil.rmtree(data, ignore_errors=True)


# ───────────────────────────── Reporting hooks ─────────────────────────────
def pytest_terminal_summary(terminalreporter, exitstatus, config):
    if not BUDGETS:
        return
    tr = terminalreporter
    tr.section("Click budget (user actions per task)")
    tr.write_line(f"{'task':42} {'max':>4} {'used':>5}  status   test")
    for b in BUDGETS:
        used = "-" if b["used"] is None else b["used"]
        mx = "-" if b["max"] is None else b["max"]
        tr.write_line(f"{b['name'][:42]:42} {mx:>4} {used:>5}  {b['status']:8} {b['test']}")


def pytest_sessionfinish(session, exitstatus):
    if not BUDGETS or os.environ.get("TB_NO_BUDGET_FILE"):
        return
    lines = [
        "# Click budget (measured)",
        "",
        "Generated by `tests/conftest.py` at the end of each pytest run. Counting rule: each click/tap, each key press and",
        "each select = 1 action; typing into a field and confirming with Enter counts as ONE action (\"type Tokyo⏎\").",
        "Scrolling/waiting is free. Status `flow failed` = the flow broke before finishing (count is partial).",
        "",
        f"Last run: {time.strftime('%Y-%m-%d %H:%M')}",
        "",
        "| Task | Max | Used | Status | Test |",
        "|---|---:|---:|---|---|",
    ]
    for b in BUDGETS:
        lines.append(f"| {b['name']} | {'-' if b['max'] is None else b['max']} | {'-' if b['used'] is None else b['used']} | {b['status']} | `{b['test']}` |")
    (Path(__file__).parent / "CLICK_BUDGET.md").write_text("\n".join(lines) + "\n")


def open_item(user: "User", page, title: str):
    """Open an item's sheet by clicking its title (not a Book ↗ / Directions link inside the card)."""
    it = item(page, title)
    it.scroll_into_view_if_needed()
    t = it.locator("b, strong, .sp-item-t, .title").filter(has_text=title).first
    user.click(t if t.count() else it)
    expect(page.get_by_test_id("sheet")).to_be_visible()
    return page.get_by_test_id("sheet")


def open_compare(user: "User", page):
    """Spec: ⋯ menu 'Compare versions' (also reachable from To decide). Uses whichever exists, menu first."""
    user.click(tid(page, "trip-menu"))
    mi = page.get_by_role("menuitem", name=re.compile(r"compare", re.I))
    if mi.count():
        user.click(mi.first)
    else:
        page.keyboard.press("Escape")
        pill = tid(page, "decide-pill")
        assert pill.count(), "no way to reach Compare: no ⋯ 'Compare versions' item and no 'To decide' pill"
        user.click(pill)
        user.click(page.get_by_test_id("compare-versions"))
    expect(page.get_by_test_id("sheet")).to_be_visible()
    return page.get_by_test_id("sheet")
