#!/usr/bin/env python3
"""Tests for the Tripboard server. Run from the project root:

    python3 -m unittest server/test_server.py -v      (or: python3 server/test_server.py)

Each test class starts a real server on a random port in a background thread with a temporary DATA_DIR and a
temporary static root, and talks to it over HTTP with http.client (one cookie jar per simulated user).
"""
import http.client
import json
import os
import shutil
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tripboard_server as tb  # noqa: E402

tb.logging.getLogger("tripboard").setLevel(tb.logging.CRITICAL)


# ───────────────────────────── helpers ─────────────────────────────
class Client:
    """A browser-ish client: keeps the tb_session cookie, sends the CSRF header + JSON."""

    def __init__(self, port, ip=None):
        self.port, self.cookie, self.ip = port, None, ip

    def request(self, method, path, body=None, headers=None, csrf=True, raw=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        h = {}
        if self.cookie:
            h["Cookie"] = "tb_session=" + self.cookie
        if self.ip:
            h["X-Forwarded-For"] = self.ip
        data = None
        if raw is not None:
            data = raw
        elif body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        if csrf and method not in ("GET", "HEAD"):
            h["X-Tripboard"] = "1"
        h.update(headers or {})
        conn.request(method, path, body=data, headers=h)
        res = conn.getresponse()
        payload = res.read()
        for k, v in res.getheaders():
            if k.lower() == "set-cookie" and v.startswith("tb_session="):
                val = v.split(";")[0].split("=", 1)[1]
                self.cookie = val or None
        conn.close()
        try:
            js = json.loads(payload) if payload else None
        except ValueError:
            js = None
        res.json, res.body = js, payload
        return res

    def get(self, path, **kw):
        return self.request("GET", path, **kw)

    def post(self, path, body=None, **kw):
        return self.request("POST", path, body if body is not None else {}, **kw)

    def put(self, path, body, **kw):
        return self.request("PUT", path, body, **kw)

    def patch(self, path, body, **kw):
        return self.request("PATCH", path, body, **kw)

    def delete(self, path, **kw):
        return self.request("DELETE", path, **kw)


def make_plan(pid="plan_test", members=None, **extra):
    p = {"id": pid, "name": "China trip", "emoji": "🐼", "startDate": "2026-12-20", "endDate": "2026-12-30",
         "stays": [{"id": "s1", "name": "Shanghai", "checkin": "2026-12-20", "checkout": "2026-12-24"}],
         "events": [{"id": "e1", "title": "Bund walk", "date": "2026-12-21"},
                    {"id": "e2", "title": "Dumplings", "date": "2026-12-22"}],
         "members": members if members is not None else [{"id": "m_me", "name": "Me", "color": "#1a73e8", "emoji": None, "role": "organizer"},
                                                         {"id": "m_bea", "name": "Bea", "color": "#d93025", "emoji": "🐼", "role": "member"}],
         "suggestions": [{"id": "sug1", "authorId": "m_me", "type": "idea", "status": "open", "data": {"title": "Disneyland?"},
                          "votes": {}, "comments": []}],
         "activity": []}
    p.update(extra)
    return p


class ServerCase(unittest.TestCase):
    config_overrides = {}

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="tripboard-test-")
        cls.static = os.path.join(cls.tmp, "site")
        for rel, content in {
            "index.html": "<!doctype html><title>Tripboard</title>",
            "js/app.js": "console.log(1)",
            "css/app.css": "body{}",
            "img/a.png": "PNG",
            "admin/index.html": "<!doctype html><title>Admin</title>",
            "server/secret.py": "SECRET=1",
            "data-server/tripboard.sqlite3": "nope",
            ".git/HEAD": "ref: x",
            ".env": "KEY=1",
            "notes.md": "# private",
            "tool.py": "print(1)",
        }.items():
            path = os.path.join(cls.static, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w") as f:
                f.write(content)
        opts = dict(host="127.0.0.1", port=0, data_dir=os.path.join(cls.tmp, "data"), static_root=cls.static,
                    keepalive=1.0, load_extensions=False, allow_signup=True, public_url="", secure_cookies=False,
                    trust_proxy="auto", admin_emails=set())
        opts.update(cls.config_overrides)
        cls.cfg = tb.Config(**opts)
        cls.httpd, cls.app = tb.make_server(cls.cfg)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        cls.thread.start()
        cls._n = 0

    @classmethod
    def tearDownClass(cls):
        tb.shutdown(cls.httpd, cls.app)
        cls.httpd.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def client(self, ip=None):
        return Client(self.port, ip)

    def user(self, name="Ann", ip=None):
        type(self)._n += 1
        c = self.client(ip or "10.0.%d.%d" % (self._n // 250, self._n % 250))
        email = "%s%d@example.com" % (name.lower(), self._n)
        r = c.post("/api/auth/signup", {"name": name, "email": email, "password": "correct horse"})
        self.assertEqual(r.status, 201, r.json)
        c.user, c.email = r.json["user"], email
        return c

    def db(self):
        c = sqlite3.connect(self.app.store.path)
        c.row_factory = sqlite3.Row
        return c

    def new_plan(self, owner, **kw):
        r = owner.post("/api/plans", {"plan": make_plan(**kw)})
        self.assertEqual(r.status, 201, r.json)
        return r.json["plan"]["id"], r.json

    def invite(self, owner, pid, role="editor", **kw):
        r = owner.post("/api/plans/%s/invites" % pid, dict(role=role, **kw))
        self.assertEqual(r.status, 201, r.json)
        return r.json["token"]

    def join(self, owner, pid, role="editor", name="Bea", member_id=None):
        u = self.user(name)
        tok = self.invite(owner, pid, role)
        r = u.post("/api/invites/%s/accept" % tok, {"memberId": member_id} if member_id else {})
        self.assertEqual(r.status, 200, r.json)
        return u


# ───────────────────────────── merge (pure) ─────────────────────────────
class MergeTests(unittest.TestCase):
    def setUp(self):
        self.base = make_plan()

    def clone(self):
        return json.loads(json.dumps(self.base))

    def test_concurrent_votes_on_same_suggestion_both_survive(self):
        ours, theirs = self.clone(), self.clone()
        ours["suggestions"][0]["votes"]["m_me"] = 1
        theirs["suggestions"][0]["votes"]["m_bea"] = -1
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual(out["suggestions"][0]["votes"], {"m_me": 1, "m_bea": -1})

    def test_vote_retracted_on_one_side_added_on_other(self):
        self.base["suggestions"][0]["votes"] = {"m_me": 1}
        ours, theirs = self.clone(), self.clone()
        del ours["suggestions"][0]["votes"]["m_me"]
        theirs["suggestions"][0]["votes"]["m_bea"] = 1
        self.assertEqual(tb.merge(self.base, ours, theirs)["suggestions"][0]["votes"], {"m_bea": 1})

    def test_concurrent_comments_both_kept(self):
        ours, theirs = self.clone(), self.clone()
        ours["suggestions"][0]["comments"].append({"id": "c1", "text": "yes"})
        theirs["suggestions"][0]["comments"].append({"id": "c2", "text": "no"})
        ids = [c["id"] for c in tb.merge(self.base, ours, theirs)["suggestions"][0]["comments"]]
        self.assertEqual(ids, ["c1", "c2"])

    def test_concurrent_edits_to_different_events_both_survive(self):
        ours, theirs = self.clone(), self.clone()
        ours["events"][0]["title"] = "Bund at night"
        theirs["events"][1]["date"] = "2026-12-23"
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual(out["events"][0]["title"], "Bund at night")
        self.assertEqual(out["events"][1]["date"], "2026-12-23")

    def test_different_fields_of_same_event_both_survive(self):
        ours, theirs = self.clone(), self.clone()
        ours["events"][0]["title"] = "A"
        theirs["events"][0]["date"] = "2026-12-25"
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual((out["events"][0]["title"], out["events"][0]["date"]), ("A", "2026-12-25"))

    def test_same_field_conflict_theirs_wins(self):
        ours, theirs = self.clone(), self.clone()
        ours["events"][0]["title"] = "Ours"
        theirs["events"][0]["title"] = "Theirs"
        self.assertEqual(tb.merge(self.base, ours, theirs)["events"][0]["title"], "Theirs")

    def test_delete_vs_unchanged_is_deleted(self):
        ours, theirs = self.clone(), self.clone()
        theirs["events"] = [e for e in theirs["events"] if e["id"] != "e1"]
        ours["name"] = "Renamed"  # something else changed on ours so it's a real merge
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual([e["id"] for e in out["events"]], ["e2"])
        self.assertEqual(out["name"], "Renamed")
        # and the mirror image
        ours, theirs = self.clone(), self.clone()
        ours["events"] = [e for e in ours["events"] if e["id"] != "e2"]
        theirs["name"] = "Other"
        self.assertEqual([e["id"] for e in tb.merge(self.base, ours, theirs)["events"]], ["e1"])

    def test_edit_vs_delete_keeps_the_edit(self):
        ours, theirs = self.clone(), self.clone()
        ours["events"][0]["title"] = "Edited by ours"
        theirs["events"] = [e for e in theirs["events"] if e["id"] != "e1"]
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual(out["events"][0], ours["events"][0])
        ours, theirs = self.clone(), self.clone()
        ours["events"] = [e for e in ours["events"] if e["id"] != "e1"]
        theirs["events"][0]["title"] = "Edited by theirs"
        out = tb.merge(self.base, ours, theirs)
        self.assertIn("Edited by theirs", [e["title"] for e in out["events"]])

    def test_new_items_from_both_sides(self):
        ours, theirs = self.clone(), self.clone()
        ours["events"].append({"id": "e_ours", "title": "O"})
        theirs["events"].append({"id": "e_theirs", "title": "T"})
        theirs["stays"].append({"id": "s2", "name": "Harbin"})
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual([e["id"] for e in out["events"]], ["e1", "e2", "e_ours", "e_theirs"])
        self.assertEqual([s["id"] for s in out["stays"]], ["s1", "s2"])

    def test_new_items_into_previously_empty_list(self):
        self.base["suggestions"] = []
        ours, theirs = self.clone(), self.clone()
        ours["suggestions"].append({"id": "a", "votes": {}})
        theirs["suggestions"].append({"id": "b", "votes": {}})
        self.assertEqual([s["id"] for s in tb.merge(self.base, ours, theirs)["suggestions"]], ["a", "b"])

    def test_keys_added_both_sides_and_removed(self):
        base = {"a": 1, "b": 2, "rsvp": {"m1": "going"}}
        ours = {"a": 1, "rsvp": {"m1": "going", "m2": "maybe"}, "x": 1}
        theirs = {"a": 1, "b": 2, "rsvp": {"m1": "no"}, "y": 2}
        self.assertEqual(tb.merge(base, ours, theirs), {"a": 1, "rsvp": {"m1": "no", "m2": "maybe"}, "x": 1, "y": 2})

    def test_plain_arrays_and_scalars(self):
        base = {"links": ["a"], "n": 1}
        self.assertEqual(tb.merge(base, {"links": ["a", "b"], "n": 1}, {"links": ["a"], "n": 2}), {"links": ["a", "b"], "n": 2})
        self.assertEqual(tb.merge(base, {"links": ["b"], "n": 1}, {"links": ["c"], "n": 1}), {"links": ["c"], "n": 1})

    def test_ours_order_preserved(self):
        ours, theirs = self.clone(), self.clone()
        ours["events"].reverse()
        theirs["events"][0]["title"] = "X"
        out = tb.merge(self.base, ours, theirs)
        self.assertEqual([e["id"] for e in out["events"]], ["e2", "e1"])
        self.assertEqual(out["events"][1]["title"], "X")

    def test_type_change_and_bool_int(self):
        self.assertEqual(tb.merge({"v": 1}, {"v": 1}, {"v": True}), {"v": True})
        self.assertEqual(tb.merge({"h": None}, {"h": {"name": "A"}}, {"h": None}), {"h": {"name": "A"}})


# ───────────────────────────── auth & basics ─────────────────────────────
class AuthTests(ServerCase):
    def test_health(self):
        r = self.client().get("/api/health")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.json["ok"], True)
        self.assertIn("version", r.json)
        self.assertTrue(r.json["allowSignup"])

    def test_signup_login_me_logout(self):
        c = self.client("10.9.0.1")
        r = c.post("/api/auth/signup", {"name": "  Ann  Lee ", "email": "Ann@Example.COM", "password": "password123"})
        self.assertEqual(r.status, 201, r.json)
        self.assertEqual(r.json["user"]["name"], "Ann Lee")
        self.assertEqual(r.json["user"]["email"], "ann@example.com")
        cookie = r.getheader("Set-Cookie")
        for flag in ("HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"):
            self.assertIn(flag, cookie)
        self.assertNotIn("Secure", cookie)
        token = c.cookie
        self.assertEqual(c.get("/api/me").json["user"]["email"], "ann@example.com")
        # tokens are stored hashed
        with self.db() as d:
            hashes = [r[0] for r in d.execute("SELECT token_hash FROM sessions")]
            pw = d.execute("SELECT pw_hash FROM users WHERE email='ann@example.com'").fetchone()[0]
        self.assertNotIn(token, hashes)
        self.assertIn(tb.sha256_hex(token), hashes)
        self.assertTrue(pw.startswith("scrypt$" if tb.HAS_SCRYPT else "pbkdf2_sha256$"))
        self.assertNotIn("password123", pw)
        # duplicate (case-insensitive)
        r = self.client("10.9.0.2").post("/api/auth/signup", {"name": "X", "email": "ANN@example.com", "password": "password123"})
        self.assertEqual((r.status, r.json["code"]), (409, "email_taken"))
        # logout
        r = c.post("/api/auth/logout")
        self.assertEqual(r.status, 200)
        self.assertIn("Max-Age=0", r.getheader("Set-Cookie"))
        c.cookie = token
        self.assertEqual(c.get("/api/me").status, 401)
        # login
        c2 = self.client("10.9.0.3")
        self.assertEqual(c2.post("/api/auth/login", {"email": "ann@EXAMPLE.com", "password": "nope-nope"}).status, 401)
        r = c2.post("/api/auth/login", {"email": "ann@EXAMPLE.com", "password": "password123"})
        self.assertEqual(r.status, 200, r.json)
        self.assertEqual(c2.get("/api/me").status, 200)

    def test_signup_validation(self):
        c = self.client("10.9.1.1")
        self.assertEqual(c.post("/api/auth/signup", {"email": "bad", "password": "password123"}).json["code"], "invalid_email")
        self.assertEqual(c.post("/api/auth/signup", {"email": "a@b.co", "password": "short"}).json["code"], "weak_password")
        self.assertEqual(c.post("/api/auth/signup", {"email": "a@b.co", "password": "longenough", "color": "red"}).json["code"], "invalid_color")
        self.assertEqual(c.post("/api/auth/signup", {"email": "a@b.co", "password": "longenough", "name": "x" * 61}).json["code"], "invalid_name")
        r = c.post("/api/auth/signup", {"email": "noname@b.co", "password": "longenough"})
        self.assertEqual(r.json["user"]["name"], "noname")

    def test_unauthenticated(self):
        c = self.client()
        for path in ("/api/me", "/api/plans", "/api/plans/x", "/api/plans/x/stream"):
            r = c.get(path)
            self.assertEqual(r.status, 401, path)
            self.assertEqual(r.json["code"], "unauthorized")
        c.cookie = "garbage-token"
        self.assertEqual(c.get("/api/me").status, 401)

    def test_csrf_and_content_type(self):
        u = self.user()
        r = u.post("/api/plans", {"plan": make_plan()}, csrf=False)
        self.assertEqual((r.status, r.json["code"]), (403, "csrf"))
        r = u.request("POST", "/api/plans", raw=b'{"plan":{}}', headers={"Content-Type": "text/plain"})
        self.assertEqual((r.status, r.json["code"]), (415, "json_required"))
        r = self.client().post("/api/auth/login", {"email": "a@b.c", "password": "x"}, csrf=False)
        self.assertEqual(r.status, 403)

    def test_bad_json_and_body_limit(self):
        u = self.user()
        r = u.request("POST", "/api/plans", raw=b"{not json", headers={"Content-Type": "application/json"})
        self.assertEqual((r.status, r.json["code"]), (400, "invalid_json"))
        r = u.request("POST", "/api/plans", raw=b"[1,2]", headers={"Content-Type": "application/json"})
        self.assertEqual(r.status, 400)
        big = b'{"plan":"' + b"x" * (self.cfg.max_body + 10) + b'"}'
        r = u.request("POST", "/api/plans", raw=big, headers={"Content-Type": "application/json"})
        self.assertEqual(r.status, 413)

    def test_unknown_endpoint_and_method(self):
        u = self.user()
        self.assertEqual(u.get("/api/nope").status, 404)
        r = u.request("PATCH", "/api/plans", {})
        self.assertEqual((r.status, r.json["code"]), (405, "method_not_allowed"))

    def test_patch_me_and_password_change(self):
        u = self.user("Cara")
        other = self.client(u.ip)
        self.assertEqual(other.post("/api/auth/login", {"email": u.email, "password": "correct horse"}).status, 200)
        pid, _ = self.new_plan(u, pid="plan_cara")
        r = u.patch("/api/me", {"name": "Cara B", "emoji": "🦄", "color": "#00897B"})
        self.assertEqual(r.status, 200, r.json)
        self.assertEqual((r.json["user"]["name"], r.json["user"]["emoji"], r.json["user"]["color"]), ("Cara B", "🦄", "#00897b"))
        me = [m for m in u.get("/api/plans/" + pid).json["plan"]["members"] if m.get("userId") == u.user["id"]][0]
        self.assertEqual((me["name"], me["emoji"]), ("Cara B", "🦄"))
        self.assertEqual(u.patch("/api/me", {"emoji": "<script>"}).status, 400)
        r = u.patch("/api/me", {"password": "new password!", "currentPassword": "wrong"})
        self.assertEqual((r.status, r.json["code"]), (403, "bad_current_password"))
        r = u.patch("/api/me", {"password": "new password!", "currentPassword": "correct horse"})
        self.assertEqual(r.status, 200)
        self.assertEqual(u.get("/api/me").status, 200)          # this session survives
        self.assertEqual(other.get("/api/me").status, 401)      # other sessions are signed out
        self.assertEqual(self.client("10.8.8.8").post("/api/auth/login", {"email": u.email, "password": "new password!"}).status, 200)

    def test_login_rate_limit(self):
        u = self.user("Rate")
        c = self.client("10.7.7.7")
        for _ in range(self.cfg.login_fail_limit):
            self.assertEqual(c.post("/api/auth/login", {"email": u.email, "password": "wrong-pass"}).status, 401)
        r = c.post("/api/auth/login", {"email": u.email, "password": "correct horse"})
        self.assertEqual((r.status, r.json["code"]), (429, "rate_limited"))
        self.assertTrue(int(r.getheader("Retry-After")) > 0)

    def test_disabled_user(self):
        u = self.user("Dis")
        with self.db() as d:
            d.execute("UPDATE users SET disabled = 1 WHERE id = ?", (u.user["id"],))
        self.assertEqual(u.get("/api/me").status, 401)
        r = self.client("10.6.6.6").post("/api/auth/login", {"email": u.email, "password": "correct horse"})
        self.assertEqual((r.status, r.json["code"]), (403, "account_disabled"))

    def test_password_hash_formats(self):
        h = tb.hash_password("abcdefgh")
        self.assertTrue(tb.verify_password("abcdefgh", h))
        self.assertFalse(tb.verify_password("abcdefgi", h))
        self.assertFalse(tb.verify_password("x", "garbage"))


# ───────────────────────────── static files ─────────────────────────────
class StaticTests(ServerCase):
    def test_index_and_mime(self):
        c = self.client()
        r = c.get("/")
        self.assertEqual(r.status, 200)
        self.assertIn(b"Tripboard", r.body)
        self.assertEqual(r.getheader("Content-Type"), "text/html; charset=utf-8")
        self.assertEqual(r.getheader("Cache-Control"), "no-cache")
        self.assertEqual(r.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(r.getheader("Referrer-Policy"), "same-origin")
        self.assertIn("frame-ancestors 'none'", r.getheader("Content-Security-Policy"))
        self.assertEqual(c.get("/js/app.js").getheader("Content-Type"), "text/javascript; charset=utf-8")
        self.assertEqual(c.get("/css/app.css").getheader("Content-Type"), "text/css; charset=utf-8")
        r = c.get("/img/a.png")
        self.assertEqual(r.getheader("Content-Type"), "image/png")
        self.assertIn("max-age", r.getheader("Cache-Control"))
        r = c.request("HEAD", "/js/app.js")
        self.assertEqual((r.status, r.body), (200, b""))

    def test_etag(self):
        c = self.client()
        etag = c.get("/js/app.js").getheader("ETag")
        self.assertEqual(c.get("/js/app.js", headers={"If-None-Match": etag}).status, 304)

    def test_blocked_paths(self):
        c = self.client()
        for path in ("/server/secret.py", "/data-server/tripboard.sqlite3", "/.git/HEAD", "/.env", "/notes.md", "/tool.py",
                     "/../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/js/..%2f..%2fserver/secret.py", "/js/%2e%2e/server/secret.py",
                     "/js", "/nope.html", "/js/app.js%00.html", "/js\\..\\server\\secret.py", "/SERVER/secret.py"):
            r = c.get(path)
            self.assertIn(r.status, (404, 400), path)
            self.assertNotIn(b"SECRET", r.body)
        self.assertEqual(c.request("POST", "/index.html", {}).status, 405)

    def test_admin_dir(self):
        c = self.client()
        r = c.get("/admin")
        self.assertEqual((r.status, r.getheader("Location")), (301, "/admin/"))
        r = c.get("/admin/")
        self.assertEqual(r.status, 200)
        self.assertIn(b"Admin", r.body)

    def test_symlink_escape(self):
        outside = os.path.join(self.tmp, "outside.txt")
        with open(outside, "w") as f:
            f.write("SECRET outside")
        link = os.path.join(self.static, "js", "link.txt")
        try:
            os.symlink(outside, link)
        except OSError:
            self.skipTest("no symlinks")
        self.assertEqual(self.client().get("/js/link.txt").status, 404)


# ───────────────────────────── plans ─────────────────────────────
class PlanTests(ServerCase):
    def test_create_claims_first_member_and_strips_userids(self):
        u = self.user("Ann")
        members = [{"id": "m_me", "name": "Me", "color": "#1a73e8", "userId": "u_attacker"},
                   {"id": "m_bea", "name": "Bea", "color": "#d93025", "userId": "u_someone"}]
        pid, js = self.new_plan(u, pid="plan_claim", members=members)
        self.assertEqual(pid, "plan_claim")
        self.assertEqual((js["version"], js["role"]), (1, "owner"))
        ms = js["plan"]["members"]
        self.assertEqual(ms[0]["userId"], u.user["id"])
        self.assertEqual(ms[0]["name"], "Ann")
        self.assertNotIn("userId", ms[1])
        # id collision -> fresh id
        pid2, _ = self.new_plan(u, pid="plan_claim")
        self.assertNotEqual(pid2, "plan_claim")
        # no members -> one added from profile
        r = u.post("/api/plans", {"plan": {"stays": [], "events": [], "id": "../../bad id"}})
        self.assertEqual(r.status, 201)
        self.assertTrue(r.json["plan"]["id"].startswith("plan_"))
        self.assertEqual(r.json["plan"]["members"][0]["userId"], u.user["id"])

    def test_invalid_docs(self):
        u = self.user()
        for doc in ({}, {"stays": []}, {"stays": {}, "events": []}, {"stays": [], "events": [1]},
                    {"stays": [], "events": [], "members": [{"name": "no id"}]}, {"stays": [], "events": [], "members": "x"}, "str"):
            r = u.post("/api/plans", {"plan": doc})
            self.assertEqual((r.status, r.json["code"]), (400, "invalid_plan"), doc)
        deep = {"stays": [], "events": []}
        cur = deep
        for _ in range(100):
            cur["x"] = {}
            cur = cur["x"]
        self.assertEqual(u.post("/api/plans", {"plan": deep}).status, 400)

    def test_list_get_put(self):
        u = self.user("Ann")
        pid, _ = self.new_plan(u, pid="plan_lgp")
        r = u.get("/api/plans")
        item = [p for p in r.json["plans"] if p["id"] == pid][0]
        self.assertEqual((item["name"], item["emoji"], item["startDate"], item["endDate"], item["role"], item["version"]),
                         ("China trip", "🐼", "2026-12-20", "2026-12-30", "owner", 1))
        self.assertEqual(item["owner"]["name"], "Ann")
        self.assertEqual([p["name"] for p in item["people"]], ["Ann", "Bea"])
        self.assertIn("updatedAt", item)
        r = u.get("/api/plans/" + pid)
        self.assertEqual((r.json["version"], r.json["role"]), (1, "owner"))
        doc = r.json["plan"]
        doc["name"] = "Renamed"
        doc["id"] = "plan_hijack"
        doc["members"][1]["userId"] = u.user["id"]  # try to link a second member to myself
        r = u.put("/api/plans/" + pid, {"base": 1, "plan": doc})
        self.assertEqual(r.status, 200, r.json)
        self.assertEqual((r.json["version"], r.json["merged"], r.json["plan"]["name"], r.json["plan"]["id"]), (2, False, "Renamed", pid))
        self.assertNotIn("userId", r.json["plan"]["members"][1])
        # no-op write doesn't bump the version
        r = u.put("/api/plans/" + pid, {"base": 2, "plan": r.json["plan"]})
        self.assertEqual(r.json["version"], 2)
        self.assertEqual(u.put("/api/plans/" + pid, {"base": "2", "plan": doc}).json["code"], "invalid_base")
        self.assertEqual(u.put("/api/plans/nope", {"base": 1, "plan": doc}).status, 404)

    def test_put_merges_concurrent_edits(self):
        a = self.user("Ann")
        pid, js = self.new_plan(a, pid="plan_merge")
        b = self.join(a, pid, "editor", "Bea", member_id="m_bea")
        base_doc = b.get("/api/plans/" + pid).json
        v = base_doc["version"]
        doc_a = json.loads(json.dumps(base_doc["plan"]))
        doc_b = json.loads(json.dumps(base_doc["plan"]))
        doc_a["suggestions"][0]["votes"]["m_me"] = 1
        doc_a["events"][0]["title"] = "Bund at night"
        doc_b["suggestions"][0]["votes"]["m_bea"] = 1
        doc_b["events"][1]["date"] = "2026-12-23"
        doc_b["events"].append({"id": "e3", "title": "Yu Garden"})
        r1 = a.put("/api/plans/" + pid, {"base": v, "plan": doc_a})
        self.assertEqual((r1.json["version"], r1.json["merged"]), (v + 1, False))
        r2 = b.put("/api/plans/" + pid, {"base": v, "plan": doc_b})
        self.assertEqual(r2.status, 200, r2.json)
        self.assertEqual((r2.json["version"], r2.json["merged"]), (v + 2, True))
        p = r2.json["plan"]
        self.assertEqual(p["suggestions"][0]["votes"], {"m_me": 1, "m_bea": 1})
        self.assertEqual(p["events"][0]["title"], "Bund at night")
        self.assertEqual(p["events"][1]["date"], "2026-12-23")
        self.assertEqual([e["id"] for e in p["events"]], ["e1", "e2", "e3"])
        self.assertEqual(a.get("/api/plans/" + pid).json["plan"], p)

    def test_stale_base(self):
        a = self.user()
        pid, js = self.new_plan(a, pid="plan_stale")
        doc = js["plan"]
        for i in range(3):
            doc["name"] = "v%d" % i
            doc = a.put("/api/plans/" + pid, {"base": i + 1, "plan": doc}).json["plan"]
        with self.db() as d:
            d.execute("DELETE FROM plan_versions WHERE plan_id = ? AND version = 1", (pid,))
        r = a.put("/api/plans/" + pid, {"base": 1, "plan": doc})
        self.assertEqual((r.status, r.json["code"], r.json["version"]), (409, "stale_base", 4))
        self.assertEqual(r.json["plan"]["name"], "v2")
        r = a.put("/api/plans/" + pid, {"base": 99, "plan": doc})
        self.assertEqual((r.status, r.json["code"]), (409, "stale_base"))

    def test_versions_pruned(self):
        a = self.user()
        pid, js = self.new_plan(a, pid="plan_prune")
        old = tb.VERSIONS_KEPT
        tb.VERSIONS_KEPT = 5
        try:
            doc = js["plan"]
            for i in range(8):
                doc["name"] = "n%d" % i
                doc = a.put("/api/plans/" + pid, {"base": i + 1, "plan": doc}).json["plan"]
        finally:
            tb.VERSIONS_KEPT = old
        with self.db() as d:
            vs = [r[0] for r in d.execute("SELECT version FROM plan_versions WHERE plan_id = ? ORDER BY version", (pid,))]
        self.assertEqual(vs, [5, 6, 7, 8, 9])

    def test_authorization(self):
        a, stranger = self.user("Ann"), self.user("Eve")
        pid, js = self.new_plan(a, pid="plan_authz")
        viewer = self.join(a, pid, "viewer", "Vic")
        for c, status in ((stranger, 404), (viewer, 200)):
            self.assertEqual(c.get("/api/plans/" + pid).status, status)
        self.assertNotIn(pid, [p["id"] for p in stranger.get("/api/plans").json["plans"]])
        r = viewer.put("/api/plans/" + pid, {"base": 2, "plan": js["plan"]})
        self.assertEqual((r.status, r.json["code"]), (403, "forbidden"))
        self.assertEqual(stranger.put("/api/plans/" + pid, {"base": 1, "plan": js["plan"]}).status, 404)
        for c in (stranger, viewer):
            self.assertIn(c.delete("/api/plans/" + pid).status, (403, 404))
            self.assertIn(c.get("/api/plans/%s/people" % pid).status, (200, 404))
            self.assertIn(c.patch("/api/plans/%s/people/%s" % (pid, a.user["id"]), {"role": "viewer"}).status, (403, 404))
            self.assertIn(c.post("/api/plans/%s/invites" % pid, {"role": "editor"}).status, (403, 404))
        self.assertEqual(stranger.get("/api/plans/%s/history" % pid).status, 404)
        self.assertEqual(stranger.get("/api/plans/%s/stream" % pid).status, 404)
        self.assertEqual(stranger.post("/api/plans/%s/presence" % pid, {}).status, 404)

    def test_editor_cannot_steal_member_links(self):
        a = self.user("Ann")
        pid, js = self.new_plan(a, pid="plan_links")
        b = self.join(a, pid, "editor", "Bea", member_id="m_bea")
        doc = b.get("/api/plans/" + pid).json
        plan = doc["plan"]
        plan["members"] = [m for m in plan["members"] if m["id"] != "m_me"]  # remove Ann's member
        plan["members"].append({"id": "m_bea", "name": "Fake Bea"})          # duplicate id
        r = b.put("/api/plans/" + pid, {"base": doc["version"], "plan": plan})
        ms = r.json["plan"]["members"]
        self.assertEqual(sorted(m["id"] for m in ms), ["m_bea", "m_me"])
        self.assertEqual({m["id"]: m.get("userId") for m in ms}, {"m_me": a.user["id"], "m_bea": b.user["id"]})

    def test_delete_and_leave(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_del")
        b = self.join(a, pid, "editor", "Bea", member_id="m_bea")
        self.assertEqual(a.post("/api/plans/%s/leave" % pid).json["code"], "owner_cannot_leave")
        self.assertEqual(b.post("/api/plans/%s/leave" % pid).status, 200)
        self.assertEqual(b.get("/api/plans/" + pid).status, 404)
        bea = [m for m in a.get("/api/plans/" + pid).json["plan"]["members"] if m["id"] == "m_bea"][0]
        self.assertNotIn("userId", bea)  # stays as a guest
        self.assertEqual(a.delete("/api/plans/" + pid).status, 200)
        self.assertEqual(a.get("/api/plans/" + pid).status, 404)
        with self.db() as d:
            for t in ("plan_versions", "access", "invites"):
                self.assertEqual(d.execute("SELECT COUNT(*) FROM %s WHERE plan_id = ?" % t, (pid,)).fetchone()[0], 0)

    def test_history(self):
        a = self.user("Ann")
        pid, js = self.new_plan(a, pid="plan_hist")
        doc = js["plan"]
        doc["name"] = "Two"
        a.put("/api/plans/" + pid, {"base": 1, "plan": doc})
        r = a.get("/api/plans/%s/history?limit=1" % pid)
        self.assertEqual(r.status, 200)
        self.assertEqual(len(r.json), 1)
        self.assertEqual((r.json[0]["version"], r.json[0]["user"]["name"]), (2, "Ann"))
        self.assertIn("at", r.json[0])
        self.assertEqual(len(a.get("/api/plans/%s/history" % pid).json), 2)
        self.assertEqual(a.get("/api/plans/%s/history/1" % pid).json["plan"]["name"], "China trip")
        self.assertEqual(a.get("/api/plans/%s/history/77" % pid).status, 404)


# ───────────────────────────── people & invites ─────────────────────────────
class PeopleInviteTests(ServerCase):
    def test_invite_flow_claim_member(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_inv")
        r = a.post("/api/plans/%s/invites" % pid, {"role": "editor", "maxUses": 2, "days": 7})
        self.assertEqual(r.status, 201, r.json)
        tok = r.json["token"]
        self.assertEqual(r.json["url"], "http://127.0.0.1:%d/#/join/%s" % (self.port, tok))
        self.assertEqual((r.json["role"], r.json["maxUses"], r.json["active"]), ("editor", 2, True))
        # preview without auth
        r = self.client().get("/api/invites/" + tok)
        self.assertEqual(r.status, 200, r.json)
        self.assertEqual(r.json["plan"]["name"], "China trip")
        self.assertEqual(r.json["invitedBy"]["name"], "Ann")
        self.assertEqual(r.json["role"], "editor")
        self.assertEqual([(m["name"], m["claimed"]) for m in r.json["members"]], [("Ann", True), ("Bea", False)])
        self.assertNotIn("userId", json.dumps(r.json))
        # accept requires auth
        self.assertEqual(self.client().post("/api/invites/%s/accept" % tok, {}).status, 401)
        b = self.user("Bea")
        self.assertFalse(b.get("/api/invites/" + tok).json["alreadyMember"])
        r = b.post("/api/invites/%s/accept" % tok, {"memberId": "m_bea"})
        self.assertEqual((r.status, r.json["planId"]), (200, pid))
        plan = b.get("/api/plans/" + pid).json
        self.assertEqual(plan["role"], "editor")
        bea = [m for m in plan["plan"]["members"] if m["id"] == "m_bea"][0]
        self.assertEqual(bea["userId"], b.user["id"])
        self.assertEqual(plan["plan"]["activity"][-1]["text"], "joined the group")
        info = b.get("/api/invites/" + tok).json
        self.assertTrue(info["alreadyMember"])
        self.assertEqual(info["planId"], pid)
        # someone else can't claim the same member
        c = self.user("Cy")
        r = c.post("/api/invites/%s/accept" % tok, {"memberId": "m_bea"})
        self.assertEqual((r.status, r.json["code"]), (409, "member_claimed"))
        r = c.post("/api/invites/%s/accept" % tok, {"memberId": "m_nope"})
        self.assertEqual((r.status, r.json["code"]), (404, "member_not_found"))
        # join as new member uses the second (last) use
        r = c.post("/api/invites/%s/accept" % tok, {})
        self.assertEqual(r.status, 200)
        names = [m["name"] for m in c.get("/api/plans/" + pid).json["plan"]["members"]]
        self.assertEqual(names, ["Ann", "Bea", "Cy"])
        # used up
        d = self.user("Di")
        r = d.get("/api/invites/" + tok)
        self.assertEqual((r.status, r.json["code"]), (410, "invite_used_up"))
        self.assertEqual(d.post("/api/invites/%s/accept" % tok, {}).status, 410)
        # already member re-accepting is fine and doesn't count
        self.assertTrue(b.post("/api/invites/%s/accept" % self.invite(a, pid), {}).json["alreadyMember"])

    def test_join_code_works_like_the_link(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_code")
        r = a.post("/api/plans/%s/invites" % pid, {"role": "editor"})
        code = r.json["code"]
        self.assertRegex(code, r"^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$")
        # preview + accept by code: any case, with or without the dash
        typed = code.replace("-", "").lower()
        info = self.client().get("/api/invites/" + typed)
        self.assertEqual((info.status, info.json["plan"]["name"]), (200, "China trip"))
        b = self.user("Ben")
        r = b.post("/api/invites/%s/accept" % typed, {})
        self.assertEqual((r.status, r.json["planId"]), (200, pid))
        self.assertEqual(b.get("/api/plans/" + pid).json["role"], "editor")
        # wrong codes are 404, and many wrong guesses get rate-limited
        bad = self.client()
        self.assertEqual(bad.get("/api/invites/ABCD-EFGH").status, 404)
        statuses = [bad.get("/api/invites/ZZZZ%04d" % i).status for i in range(40)]
        self.assertIn(429, statuses)

    def test_reuse_returns_the_open_invite(self):
        """People sheet asks with reuse: the organizer sees the same link + code on every visit (UX audit 8)."""
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_reuse")
        first = a.post("/api/plans/%s/invites" % pid, {"role": "editor", "reuse": True})
        self.assertEqual(first.status, 201, first.json)   # nothing to reuse yet: a new one
        again = a.post("/api/plans/%s/invites" % pid, {"role": "editor", "reuse": True})
        self.assertEqual(again.status, 200, again.json)
        self.assertTrue(again.json["reused"])
        self.assertEqual((again.json["id"], again.json["code"]), (first.json["id"], first.json["code"]))
        self.assertNotIn("token", again.json)
        raw = first.json["code"].replace("-", "")
        self.assertEqual(again.json["url"], "http://127.0.0.1:%d/#/join/%s" % (self.port, raw))
        # the link built from the code works like the original link
        self.assertEqual(self.client("10.77.0.1").get("/api/invites/" + raw).json["plan"]["name"], "China trip")
        # per role: a view-only invite is a different one, and reused too
        v1 = a.post("/api/plans/%s/invites" % pid, {"role": "viewer", "reuse": True}).json
        v2 = a.post("/api/plans/%s/invites" % pid, {"role": "viewer", "reuse": True}).json
        self.assertNotEqual(v1["id"], first.json["id"])
        self.assertEqual(v1["id"], v2["id"])
        # a traveler gets the organizer's open invite instead of minting their own
        b = self.user("Bea")
        b.post("/api/invites/%s/accept" % raw, {"memberId": "m_bea"})
        self.assertEqual(b.post("/api/plans/%s/invites" % pid, {"role": "editor", "reuse": True}).json["id"], first.json["id"])
        # without reuse, or with a use limit, a new invite is made as before
        self.assertEqual(a.post("/api/plans/%s/invites" % pid, {"role": "editor"}).status, 201)
        self.assertEqual(a.post("/api/plans/%s/invites" % pid, {"role": "editor", "reuse": True, "maxUses": 1}).status, 201)
        # revoked or nearly expired invites aren't handed out again
        newest = a.post("/api/plans/%s/invites" % pid, {"role": "editor", "reuse": True}).json
        self.assertEqual(a.delete("/api/invites/" + newest["id"]).status, 200)
        with self.db() as c:
            c.execute("UPDATE invites SET expires_at = ? WHERE plan_id = ? AND role = 'editor'", (int(time.time()) + 3600, pid))
        fresh = a.post("/api/plans/%s/invites" % pid, {"role": "editor", "reuse": True})
        self.assertEqual(fresh.status, 201)
        self.assertNotEqual(fresh.json["id"], newest["id"])

    def test_joiner_gets_an_emoji_nobody_on_the_trip_has(self):
        a = self.user("Ann")
        self.assertEqual(a.patch("/api/me", {"emoji": "🦊"}).status, 200)   # not Bea's 🐼 (sign-up emojis are random)
        pid, _ = self.new_plan(a, pid="plan_emoji")   # Bea (unjoined) has 🐼
        tok = self.invite(a, pid)
        sam = self.user("Sam")
        self.assertEqual(sam.patch("/api/me", {"emoji": "🐼"}).status, 200)
        mid = sam.post("/api/invites/%s/accept" % tok, {}).json["memberId"]
        members = a.get("/api/plans/" + pid).json["plan"]["members"]
        mine = [m for m in members if m["id"] == mid][0]
        self.assertTrue(mine["emoji"])
        self.assertNotEqual(mine["emoji"], "🐼")
        emojis = [m["emoji"] for m in members if m.get("emoji")]
        self.assertEqual(len(emojis), len(set(emojis)))
        # a free account emoji is kept
        tia = self.user("Tia")
        # accounts get a random emoji at sign-up, so pick one nobody on the trip has right now
        taken = {m.get("emoji") for m in a.get("/api/plans/" + pid).json["plan"]["members"]}
        free = next(e for e in tb.EMOJI if e not in taken)
        self.assertEqual(tia.patch("/api/me", {"emoji": free}).status, 200)
        mid = tia.post("/api/invites/%s/accept" % tok, {}).json["memberId"]
        self.assertEqual([m for m in a.get("/api/plans/" + pid).json["plan"]["members"] if m["id"] == mid][0]["emoji"], free)

    def test_viewer_members_are_flagged_and_upgrade_clears_it(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_view")
        tok = a.post("/api/plans/%s/invites" % pid, {"role": "viewer"}).json["token"]
        mom = self.user("Mom")
        mid = mom.post("/api/invites/%s/accept" % tok, {}).json["memberId"]
        m = [x for x in a.get("/api/plans/" + pid).json["plan"]["members"] if x["id"] == mid][0]
        self.assertTrue(m.get("viewer"), "view-only joiners are flagged so clients don't count them as travelers")
        # a client can't clear the flag by editing the doc
        r = a.get("/api/plans/" + pid).json
        for x in r["plan"]["members"]:
            x.pop("viewer", None)
        put = a.put("/api/plans/" + pid, {"base": r["version"], "plan": r["plan"]})
        self.assertTrue([x for x in put.json["plan"]["members"] if x["id"] == mid][0].get("viewer"))
        # raising access to editor clears it
        self.assertEqual(a.patch("/api/plans/%s/people/%s" % (pid, mom.user["id"]), {"role": "editor"}).status, 200)
        m = [x for x in a.get("/api/plans/" + pid).json["plan"]["members"] if x["id"] == mid][0]
        self.assertFalse(m.get("viewer"))

    def test_invite_errors_revoke_expire_list(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_inv2")
        self.assertEqual(a.post("/api/plans/%s/invites" % pid, {"role": "owner"}).status, 400)
        self.assertEqual(a.post("/api/plans/%s/invites" % pid, {"maxUses": 0}).status, 400)
        self.assertEqual(a.post("/api/plans/%s/invites" % pid, {"days": 1000}).status, 400)
        self.assertEqual(self.client().get("/api/invites/doesnotexist").status, 404)
        tok = self.invite(a, pid, "viewer")
        lst = a.get("/api/plans/%s/invites" % pid).json["invites"]
        self.assertEqual(len(lst), 1)
        self.assertNotIn("token", lst[0])
        self.assertEqual(lst[0]["createdBy"]["name"], "Ann")
        # editors can create links and see/revoke only theirs
        ed = self.join(a, pid, "editor", "Ed")
        etok = self.invite(ed, pid, "viewer")
        self.assertEqual(len(ed.get("/api/plans/%s/invites" % pid).json["invites"]), 1)
        self.assertEqual(ed.delete("/api/invites/" + tok).status, 403)
        self.assertEqual(ed.delete("/api/invites/" + etok).status, 200)
        # owner revokes by id
        self.assertEqual(a.delete("/api/invites/" + lst[0]["id"]).status, 200)
        r = self.client().get("/api/invites/" + tok)
        self.assertEqual((r.status, r.json["code"]), (410, "invite_revoked"))
        tok2 = self.invite(a, pid)
        with self.db() as d:
            d.execute("UPDATE invites SET expires_at = 1 WHERE token_hash = ?", (tb.sha256_hex(tok2),))
        self.assertEqual(self.client().get("/api/invites/" + tok2).json["code"], "invite_expired")
        self.assertEqual(self.user().delete("/api/invites/" + tok2).status, 404)
        # viewer accept gives viewer role; a later editor invite upgrades
        v = self.user("Vi")
        v.post("/api/invites/%s/accept" % self.invite(a, pid, "viewer"), {})
        self.assertEqual(v.get("/api/plans/" + pid).json["role"], "viewer")
        v.post("/api/invites/%s/accept" % self.invite(a, pid, "editor"), {})
        self.assertEqual(v.get("/api/plans/" + pid).json["role"], "editor")

    def test_people_roles_transfer_remove(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_ppl")
        b = self.join(a, pid, "editor", "Bea", member_id="m_bea")
        r = b.get("/api/plans/%s/people" % pid)
        ppl = r.json["people"]
        self.assertEqual([(p["name"], p["role"], p["memberId"]) for p in ppl], [("Ann", "owner", "m_me"), ("Bea", "editor", "m_bea")])
        self.assertEqual(set(ppl[0]), {"userId", "name", "email", "emoji", "color", "role", "memberId", "online"})
        self.assertEqual(b.patch("/api/plans/%s/people/%s" % (pid, a.user["id"]), {"role": "viewer"}).status, 403)
        self.assertEqual(a.patch("/api/plans/%s/people/%s" % (pid, b.user["id"]), {"role": "boss"}).status, 400)
        self.assertEqual(a.patch("/api/plans/%s/people/%s" % (pid, a.user["id"]), {"role": "viewer"}).status, 400)
        self.assertEqual(a.patch("/api/plans/%s/people/u_nope" % pid, {"role": "viewer"}).status, 404)
        self.assertEqual(a.patch("/api/plans/%s/people/%s" % (pid, b.user["id"]), {"role": "viewer"}).status, 200)
        self.assertEqual(b.get("/api/plans/" + pid).json["role"], "viewer")
        # transfer ownership
        self.assertEqual(a.patch("/api/plans/%s/people/%s" % (pid, b.user["id"]), {"role": "owner"}).status, 200)
        self.assertEqual((a.get("/api/plans/" + pid).json["role"], b.get("/api/plans/" + pid).json["role"]), ("editor", "owner"))
        self.assertEqual(b.get("/api/plans").json["plans"][0]["owner"]["name"], "Bea")
        # new owner removes the old one; their member stays as a guest
        self.assertEqual(b.delete("/api/plans/%s/people/%s" % (pid, b.user["id"])).status, 400)
        self.assertEqual(b.delete("/api/plans/%s/people/%s" % (pid, a.user["id"])).status, 200)
        self.assertEqual(a.get("/api/plans/" + pid).status, 404)
        ann = [m for m in b.get("/api/plans/" + pid).json["plan"]["members"] if m["id"] == "m_me"][0]
        self.assertNotIn("userId", ann)
        self.assertEqual(b.delete("/api/plans/%s/people/%s" % (pid, a.user["id"])).status, 404)


class InviteOnlyTests(ServerCase):
    config_overrides = {"allow_signup": False, "public_url": "https://trips.example.com"}

    def test_invite_only_signup(self):
        c = self.client("10.5.0.1")
        self.assertFalse(c.get("/api/health").json["allowSignup"])
        r = c.post("/api/auth/signup", {"email": "x@y.co", "password": "password123"})
        self.assertEqual((r.status, r.json["code"]), (403, "signup_closed"))
        # bootstrap an owner the way --create-user does
        with self.app.store.tx() as d:
            d.execute("INSERT INTO users(id,email,name,emoji,color,pw_hash,created_at) VALUES ('u_boss','boss@y.co','Boss',NULL,'#1a73e8',?,?)",
                      (tb.hash_password("password123"), tb.now_iso()))
        boss = self.client("10.5.0.2")
        self.assertEqual(boss.post("/api/auth/login", {"email": "boss@y.co", "password": "password123"}).status, 200)
        r = boss.post("/api/plans", {"plan": make_plan("plan_io")})
        tok = boss.post("/api/plans/plan_io/invites", {"role": "editor"}).json
        self.assertEqual(tok["url"], "https://trips.example.com/#/join/" + tok["token"])
        r = c.post("/api/auth/signup", {"email": "x@y.co", "password": "password123", "invite": tok["token"]})
        self.assertEqual(r.status, 201, r.json)
        # runtime toggle (admin)
        self.app.set_allow_signup(True)
        self.assertTrue(c.get("/api/health").json["allowSignup"])
        self.app.set_allow_signup(False)


# ───────────────────────────── live: SSE + presence ─────────────────────────────
class Stream:
    def __init__(self, client, pid):
        self.conn = http.client.HTTPConnection("127.0.0.1", client.port, timeout=6)
        self.conn.request("GET", "/api/plans/%s/stream" % pid, headers={"Cookie": "tb_session=" + client.cookie})
        self.res = self.conn.getresponse()

    def next_event(self, want=None, timeout=6):
        """Return (event, data) of the next event (skipping pings, and events != want)."""
        deadline = time.time() + timeout
        event, data = None, None
        while time.time() < deadline:
            line = self.res.fp.readline()
            if not line:
                raise EOFError("stream closed")
            line = line.decode().rstrip("\n")
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: "):
                data = json.loads(line[6:])
            elif line == "" and event:
                if want is None or event == want:
                    return event, data
                event, data = None, None
            elif line.startswith(": ping"):
                if want == "ping":
                    return "ping", None
        raise TimeoutError(want)

    def close(self):
        try:
            self.res.fp.raw._sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        self.conn.close()


class LiveTests(ServerCase):
    def test_stream_versions_presence_and_ping(self):
        a = self.user("Ann")
        pid, js = self.new_plan(a, pid="plan_live")
        b = self.join(a, pid, "editor", "Bea", member_id="m_bea")
        sa = Stream(a, pid)
        try:
            self.assertEqual(sa.res.status, 200)
            self.assertEqual(sa.res.getheader("Content-Type"), "text/event-stream; charset=utf-8")
            self.assertEqual(sa.res.getheader("X-Accel-Buffering"), "no")
            ev, data = sa.next_event("hello")
            self.assertEqual((data["version"], data["role"], data["userId"]), (2, "owner", a.user["id"]))
            ev, data = sa.next_event("presence")
            self.assertEqual(data["online"], [a.user["id"]])
            # b comes online -> a sees presence with both
            sb = Stream(b, pid)
            ev, data = sa.next_event("presence")
            self.assertEqual(sorted(data["online"]), sorted([a.user["id"], b.user["id"]]))
            # b edits -> a gets a version event
            doc = b.get("/api/plans/" + pid).json
            doc["plan"]["name"] = "Live!"
            b.put("/api/plans/" + pid, {"base": doc["version"], "plan": doc["plan"]})
            ev, data = sa.next_event("version")
            self.assertEqual(data, {"version": doc["version"] + 1, "by": b.user["id"]})
            # keepalive ping (keepalive = 1 s in tests)
            self.assertEqual(sa.next_event("ping", timeout=4)[0], "ping")
            # b disconnects -> presence drops b promptly
            sb.close()
            ev, data = sa.next_event("presence", timeout=6)
            self.assertEqual(data["online"], [a.user["id"]])
            # heartbeat presence (no stream) counts as online, with what they're viewing
            r = b.post("/api/plans/%s/presence" % pid, {"viewing": "calendar"})
            self.assertEqual(r.status, 200)
            self.assertIn(b.user["id"], r.json["online"])
            ev, data = sa.next_event("presence")
            self.assertEqual(data["viewing"], {b.user["id"]: "calendar"})
            self.assertTrue(b.get("/api/plans/%s/people" % pid).json["people"][1]["online"])
        finally:
            sa.close()

    def test_removed_user_stream_is_closed_and_delete_notifies(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_kick")
        b = self.join(a, pid, "editor", "Bea")
        sb = Stream(b, pid)
        sa = Stream(a, pid)
        try:
            sb.next_event("hello")
            a.delete("/api/plans/%s/people/%s" % (pid, b.user["id"]))
            ev, data = sb.next_event("revoked")
            self.assertEqual(data["reason"], "removed")
            with self.assertRaises((EOFError, OSError)):
                sb.next_event("never", timeout=3)
            a.delete("/api/plans/" + pid)
            ev, _ = sa.next_event("deleted")
            self.assertEqual(ev, "deleted")
        finally:
            sb.close()
            sa.close()


# ───────────────────────────── extension hook ─────────────────────────────
class ExtensionTests(ServerCase):
    config_overrides = {"load_extensions": True, "admin_emails": {"boss1@example.com"}}

    @classmethod
    def setUpClass(cls):
        mod = types.ModuleType("admin_jobs")
        mod.calls = []

        def init(ext):
            mod.ext = ext

        def handle(handler, method, path, query, body, user):
            mod.calls.append((method, path, query, body, user["email"]))
            if path == "/api/admin/stats":
                mod.ext.json_response(handler, 200, {"users": 1, "admin": mod.ext.is_admin(user)})
                return True
            if path == "/api/hotels":
                mod.ext.json_response(handler, 200, {"hotels": [], "bbox": query.get("bbox")})
                return True
            if path == "/api/admin/fail":
                raise mod.ext.ApiError(400, "bad_area", "Pick an area.")
            return False

        mod.init, mod.handle = init, handle
        sys.modules["admin_jobs"] = mod
        cls.mod = mod
        try:
            super().setUpClass()
        finally:
            del sys.modules["admin_jobs"]

    def test_admin_routing(self):
        boss = self.user("Boss")  # boss1@example.com (first user in this class)
        self.assertEqual(boss.email, "boss1@example.com")
        self.assertTrue(boss.get("/api/me").json["user"]["admin"])
        other = self.user("Joe")
        self.assertNotIn("admin", other.get("/api/me").json["user"])
        self.assertEqual(self.client().get("/api/admin/stats").status, 401)
        r = other.get("/api/admin/stats")
        self.assertEqual((r.status, r.json["code"]), (403, "not_admin"))
        r = boss.get("/api/admin/stats")
        self.assertEqual((r.status, r.json), (200, {"users": 1, "admin": True}))
        r = boss.post("/api/admin/stats", {"x": 1}, csrf=False)
        self.assertEqual(r.status, 403)
        r = boss.post("/api/admin/fail", {"area": None})
        self.assertEqual((r.status, r.json["code"]), (400, "bad_area"))
        self.assertEqual(self.mod.calls[-1][3], b'{"area": null}')
        self.assertEqual(boss.get("/api/admin/unknown").status, 404)
        # hotels: any signed-in user
        r = other.get("/api/hotels?bbox=1,2,3,4")
        self.assertEqual((r.status, r.json["bbox"]), (200, "1,2,3,4"))
        self.assertEqual(self.client().get("/api/hotels").status, 401)
        self.assertEqual(self.mod.ext.current_user is not None, True)


class NoExtensionTests(ServerCase):
    def test_admin_absent(self):
        u = self.user()
        self.assertEqual(u.get("/api/admin/stats").status, 403)  # not an admin
        self.assertEqual(u.get("/api/hotels").json["code"], "not_installed")


class ShutdownTests(unittest.TestCase):
    def test_graceful_shutdown_closes_streams(self):
        tmp = tempfile.mkdtemp(prefix="tripboard-test-")
        try:
            cfg = tb.Config(host="127.0.0.1", port=0, data_dir=tmp, load_extensions=False, keepalive=1.0, signup_ip_limit=100)
            httpd, app = tb.make_server(cfg)
            t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            t.start()
            c = Client(httpd.server_address[1])
            c.post("/api/auth/signup", {"email": "s@x.co", "password": "password123"})
            pid = c.post("/api/plans", {"plan": make_plan("plan_sd")}).json["plan"]["id"]
            s = Stream(c, pid)
            s.next_event("hello")
            t0 = time.time()
            tb.shutdown(httpd, app)
            httpd.server_close()
            t.join(5)
            self.assertFalse(t.is_alive())
            with self.assertRaises((EOFError, OSError)):
                s.next_event("never", timeout=3)
            self.assertLess(time.time() - t0, 5)
            s.close()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class Audit3Tests(ServerCase):
    """UX audit 3: private copies keep their maker's seat; view-only links open without an account."""

    def test_copy_claims_the_named_member_and_keeps_others_as_guests(self):
        maya = self.user("Maya")
        pid, _ = self.new_plan(maya, pid="plan_a3_src")
        sam = self.join(maya, pid, "editor", "Sam", member_id="m_bea")
        doc = sam.get("/api/plans/" + pid).json["plan"]
        # Sam's private copy: his own member first (the client keeps his id), Maya as a guest
        copy = json.loads(json.dumps(doc))
        copy["id"] = "plan_a3_copy"
        r = sam.post("/api/plans", {"plan": copy, "claimMemberId": "m_bea"})
        self.assertEqual(r.status, 201, r.json)
        ms = r.json["plan"]["members"]
        self.assertEqual([m["id"] for m in ms], ["m_bea", "m_me"])
        self.assertEqual(ms[0]["userId"], sam.user["id"])
        self.assertEqual(ms[0]["role"], "organizer")
        self.assertNotIn("userId", ms[1], "the others are guests in a copy")
        self.assertEqual(len(ms), 2, "no extra 'not joined' copy of Sam")
        # private: Maya can't open it
        self.assertEqual(maya.get("/api/plans/" + r.json["plan"]["id"]).status, 404)
        # an unknown claimMemberId falls back to the first member (old behaviour)
        r = sam.post("/api/plans", {"plan": make_plan("plan_a3_x"), "claimMemberId": "m_nobody"})
        self.assertEqual(r.json["plan"]["members"][0]["userId"], sam.user["id"])
        self.assertEqual(r.json["plan"]["members"][0]["id"], "m_me")

    def test_view_only_link_opens_without_an_account(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_a3_view")
        self.join(a, pid, "editor", "Bea", member_id="m_bea")
        vtok = self.invite(a, pid, "viewer")
        anon = self.client(ip="10.9.9.9")
        r = anon.get("/api/invites/%s/plan" % vtok)
        self.assertEqual(r.status, 200, r.json)
        self.assertEqual(r.json["plan"]["name"], "China trip")
        self.assertEqual(r.json["role"], "viewer")
        text = json.dumps(r.json)
        self.assertNotIn("userId", text)
        self.assertNotIn("@example.com", text)
        v = r.json["version"]
        # cheap polling: nothing changed
        r = anon.get("/api/invites/%s/plan?since=%d" % (vtok, v))
        self.assertEqual(r.json, {"version": v, "unchanged": True})
        # an edit shows up on the next poll
        cur = a.get("/api/plans/" + pid).json
        cur["plan"]["name"] = "China trip 2"
        self.assertEqual(a.put("/api/plans/" + pid, {"base": cur["version"], "plan": cur["plan"]}).status, 200)
        r = anon.get("/api/invites/%s/plan?since=%d" % (vtok, v))
        self.assertEqual(r.json["plan"]["name"], "China trip 2")
        self.assertGreater(r.json["version"], v)
        # editor links still need an account; bad / revoked links don't work
        etok = self.invite(a, pid, "editor")
        r = anon.get("/api/invites/%s/plan" % etok)
        self.assertEqual((r.status, r.json["code"]), (403, "join_required"))
        self.assertEqual(anon.get("/api/invites/nope/plan").status, 404)
        a.delete("/api/invites/" + vtok)
        self.assertEqual(anon.get("/api/invites/%s/plan" % vtok).status, 410)
        # the anonymous view never grants access
        self.assertEqual(anon.get("/api/plans/" + pid).status, 401)

    def test_view_only_link_is_rate_limited(self):
        a = self.user("Ann")
        pid, _ = self.new_plan(a, pid="plan_a3_rl")
        vtok = self.invite(a, pid, "viewer")
        anon = self.client(ip="10.9.9.10")
        old = tb.ANON_VIEW_LIMIT
        tb.ANON_VIEW_LIMIT = 3
        try:
            codes = [anon.get("/api/invites/%s/plan" % vtok).status for _ in range(4)]
        finally:
            tb.ANON_VIEW_LIMIT = old
        self.assertEqual(codes, [200, 200, 200, 429])


if __name__ == "__main__":
    unittest.main(verbosity=2)
