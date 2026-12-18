"""Usability audit 8, issue 6: getting into /admin on a fresh server, and seeing at a glance whether live data is on.

- /admin on a fresh server (ADMIN_EMAILS set, no account yet, sign-ups invite-only) offers "Create your admin account"
  right on the sign-in card; a wrong password for a non-admin says how admins are set.
- Every admin page has a status strip: "Live hotel prices: On (LiteAPI)" / "Off: set LITEAPI_KEY or SERPAPI_KEY and
  restart" and "Guides: On (...)" (audit 9: "Guides", the app's word).
- The Server tab's Configuration card lists the live price providers; Amadeus (closed to new users) only shows when it is
  already configured (audit 9); the hotel stats say "with a stored USD price"; the guide card is called "Guides".
- /api/me has isAdmin (the trip app uses it for an "Admin" link).
Each test runs its own Tripboard server (no real network: Overpass points at a dead local port, on-demand OSM is off).
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path

import pytest
from playwright.sync_api import expect

from conftest import ROOT, SERVER_SCRIPT, _free_port

pytestmark = pytest.mark.server

ADMIN_EMAIL = "owner-admin@example.test"
PASSWORD = "correct horse battery"


@contextmanager
def run_server(**extra_env):
    port = _free_port()
    data = tempfile.mkdtemp(prefix="tb-audit8-admin-")
    env = {**os.environ, "PORT": str(port), "HOST": "127.0.0.1", "DATA_DIR": data, "PUBLIC_URL": f"http://127.0.0.1:{port}",
           "ADMIN_EMAILS": ADMIN_EMAIL, "OVERPASS_URL": "http://127.0.0.1:9/interpreter", "HOTEL_LIVE_OSM": "0",
           "XOTELO": "0", "HOTEL_CONTENT": "0", **extra_env}   # no real third-party calls in tests
    for k in ("SERPAPI_KEY", "HOTEL_LIVE_PROVIDERS", "AMADEUS_KEY", "AMADEUS_SECRET"):
        env.pop(k, None)
    if "LITEAPI_KEY" not in extra_env:
        env.pop("LITEAPI_KEY", None)
    log = open(os.path.join(data, "server.log"), "wb")
    proc = subprocess.Popen([sys.executable if Path(sys.executable).exists() else "python3", str(SERVER_SCRIPT)], cwd=str(ROOT), env=env,
                            stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    try:
        for _ in range(300):
            try:
                with urllib.request.urlopen(base + "/api/health", timeout=1) as r:
                    if r.status == 200:
                        break
            except Exception:
                time.sleep(0.1)
        else:
            pytest.fail("server didn't start: " + open(os.path.join(data, "server.log"), "rb").read().decode(errors="replace")[-2000:])
        yield base
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        log.close()
        shutil.rmtree(data, ignore_errors=True)


def test_fresh_server_create_admin_account_and_status_strip(new_page):
    """Sign-ups invite-only, no keys: the owner creates the admin account on /admin and sees what is off."""
    with run_server(ALLOW_SIGNUP="0") as base:
        page = new_page("admin-setup")
        page.goto(base + "/admin/")
        expect(page.locator("#gate-msg")).to_have_text("Sign in with your Tripboard account. Admins are set by ADMIN_EMAILS on the server.")
        offer = page.get_by_test_id("admin-setup-offer")
        expect(offer).to_be_visible()

        # Trying to sign in first (the audit's dead end) points at the create button
        page.locator("#login-email").fill(ADMIN_EMAIL)
        page.locator("#login-password").fill(PASSWORD)
        page.get_by_role("button", name="Sign in").click()
        expect(page.locator("#login-error")).to_contain_text("create it below")
        page.get_by_role("button", name="Create your admin account").click()

        form = page.locator("#setup-form")
        expect(form).to_be_visible()
        expect(page.locator("#setup-email")).to_have_value(ADMIN_EMAIL)
        expect(page.locator("#setup-password")).to_have_value(PASSWORD)

        # A non-admin email is refused with a clear reason
        page.locator("#setup-email").fill("someone@example.test")
        page.locator("#setup-name").fill("Ada")
        form.get_by_role("button", name="Create admin account").click()
        expect(page.locator("#setup-error")).to_contain_text("isn't an admin on this server")

        page.locator("#setup-email").fill(ADMIN_EMAIL)
        form.get_by_role("button", name="Create admin account").click()
        expect(page.locator("#app")).to_be_visible(timeout=10000)
        expect(page.locator("#me")).to_contain_text("Ada")

        # Status strip on the landing page (Hotels) ...
        live = page.get_by_test_id("status-live")
        guides = page.get_by_test_id("status-guides")
        expect(live).to_have_text("Live hotel prices: Off: set LITEAPI_KEY or SERPAPI_KEY and restart")
        expect(live).to_have_class(re.compile(r"\boff\b"))
        expect(guides).to_have_text(re.compile(r"^Guides: On \(Wikivoyage, Wikipedia, OpenStreetMap"))
        expect(page.locator("#providers")).not_to_contain_text("Amadeus")  # audit 9: hidden unless configured

        # ... and on every other page; it links to the Server tab
        for view in ("jobs", "scripts", "users"):
            page.locator(f".nav a[data-view={view}]").click()
            expect(live).to_be_visible()
            expect(guides).to_be_visible()
        live.click()
        expect(page.locator("#view-server")).to_be_visible()

        cfg = page.locator("#server-config")
        expect(cfg).to_contain_text("Live prices: LiteAPI")
        expect(cfg).to_contain_text("not configured (LITEAPI_KEY)")
        expect(cfg).to_contain_text("Live prices: Google Hotels (SerpApi)")
        expect(cfg).not_to_contain_text("Amadeus")
        expect(page.locator("#server-kpis")).to_contain_text("with a stored USD price")
        expect(page.get_by_test_id("hotel-price-stats")).to_contain_text("From live price lookups")
        expect(page.locator("#h-guides")).to_have_text("Guides")

        me = page.request.get(base + "/api/me").json()["user"]
        assert me["isAdmin"] is True

        # Once the admin exists the offer is gone
        page.locator("#signout").click()
        expect(page.locator("#login-form")).to_be_visible()
        expect(page.get_by_test_id("admin-setup-offer")).to_be_hidden()


def test_signed_up_admin_sees_live_prices_on_and_non_admin_gets_clear_text(new_page):
    with run_server(ALLOW_SIGNUP="1", LITEAPI_KEY="fake-key") as base:
        admin = new_page("admin-live-on")
        r = admin.request.post(base + "/api/auth/signup", data={"name": "Ada", "email": ADMIN_EMAIL, "password": PASSWORD},
                               headers={"X-Tripboard": "1"})
        assert r.status == 201, r.text()
        admin.goto(base + "/admin/#server")
        expect(admin.get_by_test_id("status-live")).to_have_text("Live hotel prices: On (LiteAPI)")
        expect(admin.get_by_test_id("status-live")).to_have_class(re.compile(r"\bon\b"))
        expect(admin.locator("#server-config")).to_contain_text(re.compile(r"Live prices: LiteAPI\s*configured"))
        assert "fake-key" not in admin.content()

        # A regular user with a wrong password: no "create" offer (the admin exists), clear text about ADMIN_EMAILS
        other = new_page("not-admin")
        r = other.request.post(base + "/api/auth/signup", data={"name": "Joe", "email": "joe@example.test", "password": PASSWORD},
                               headers={"X-Tripboard": "1", "X-Forwarded-For": "10.0.0.2"})
        assert r.status == 201, r.text()
        assert other.request.get(base + "/api/me").json()["user"]["isAdmin"] is False
        other.request.post(base + "/api/auth/logout", data={}, headers={"X-Tripboard": "1"})
        other.goto(base + "/admin/")
        expect(other.locator("#login-form")).to_be_visible()
        expect(other.get_by_test_id("admin-setup-offer")).to_be_hidden()
        other.locator("#login-email").fill("joe@example.test")
        other.locator("#login-password").fill("wrong password!")
        other.get_by_role("button", name="Sign in").click()
        expect(other.locator("#login-error")).to_have_text(
            "That email and password don't match. Sign in with your Tripboard account. Admins are set by ADMIN_EMAILS on the server.")
