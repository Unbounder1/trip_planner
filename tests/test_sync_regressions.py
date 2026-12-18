"""Sync regressions found by the round-9 review (server mode)."""
import json
import re
import time

import pytest
from playwright.sync_api import expect

from conftest import User, create_trip
from test_audit8_group import _person


@pytest.mark.server
def test_people_added_while_a_new_trip_uploads_are_not_lost(server, new_page):
    """Adding someone while the trip's first upload is in flight used to drop them (members were overwritten)."""
    maya = _person(server, new_page, "Maya")
    # Add Bea exactly while the trip's first upload (POST /api/plans) is in flight.
    maya.evaluate("""() => { const f = window.fetch; window.__added = false;
        window.fetch = function (url, opts) {
          const p = f.apply(this, arguments);
          if (!window.__added && String(url).endsWith('/api/plans') && (opts?.method || 'GET') === 'POST') {
            window.__added = true;
            setTimeout(() => App.group.addMember(App.store.active().id, { name: 'Bea' }), 0);
            return p.then((r) => new Promise((res) => setTimeout(() => res(r), 800)));  // the reply arrives after the edit
          }
          return p; }; }""")
    create_trip(User(maya), stops=[("Porto", 2)], start="2027-06-01")
    maya.wait_for_function("() => window.__added", timeout=10000)
    maya.wait_for_timeout(2500)
    maya.wait_for_function("() => App.sync.status === 'saved'", timeout=10000)
    # Bea is still on the page and on the server
    assert "Bea" in [m["name"] for m in maya.evaluate("() => App.store.active().members")]
    srv = maya.evaluate("""async () => { const id = App.store.active().id;
        const j = await (await fetch('/api/plans/' + id)).json(); return (j.plan.members || []).map(m => m.name); }""")
    assert "Bea" in srv, srv
