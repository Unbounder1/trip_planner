#!/usr/bin/env python3
"""Tripboard server: accounts, shared plans, 3-way-merge sync and live updates (SSE).

Python 3.9+ standard library only. Serves the static app (the project root, i.e. the parent of this
directory) and a JSON API under /api/. See server/README.md for deployment and SERVER.md for the contract.

    python3 server/tripboard_server.py                 # http://127.0.0.1:8765/
    python3 server/tripboard_server.py --create-user you@example.com
    python3 server/tripboard_server.py --backup /backups/tripboard.sqlite3

Environment: HOST, PORT, DATA_DIR, PUBLIC_URL, SECURE_COOKIES, ALLOW_SIGNUP, MAX_BODY_MB, TRUST_PROXY, LOG_LEVEL,
ADMIN_EMAILS (comma-separated), ADMIN_MAX_BODY_MB.
GUIDES=0 turns off live city guides/photos (/api/guide, /api/photos; see server/guide_providers.py, docs/GUIDE_DATA.md).
FLIGHTS=0 turns off live flight options (/api/flights; see server/flight_providers.py, docs/FLIGHT_DATA.md).

Extension hook (used by the admin app, server/admin_jobs.py; optional):
    On startup the server tries `import admin_jobs` (from this directory). If found it calls
    `admin_jobs.init(ext)` with an `ExtContext` (see the class below: config, store (connect/read/tx/write_lock/path),
    hub, json_response(handler, status, payload), ApiError, current_user(handler), is_admin(user), app, log, ...).
    Every request to `/api/admin` / `/api/admin/*` and to `/api/hotels` is then passed to
        admin_jobs.handle(handler, method, path, query, body, user) -> bool
    after the server has already: checked the CSRF header (non-GET), required a signed-in user (401), and for
    /api/admin* required an admin (403; admins = ADMIN_EMAILS). `body` is the raw request bytes (limit
    ADMIN_MAX_BODY_MB for admin paths). Return True once a response has been written (e.g. via
    ext.json_response, or by streaming SSE on handler.wfile), False for "not mine" (-> 404 JSON). Raise
    ext.ApiError(status, code, message) for clean JSON errors. If `admin_jobs.shutdown()` exists it is called on
    graceful shutdown. Static files for the admin UI are served from admin/ at /admin/ (/admin redirects there).
"""
import argparse
import base64
import getpass
import hashlib
import hmac
import json
import logging
import os
import queue
import re
import secrets
import select
import shutil
import signal
import socket
import sqlite3
import sys
import threading
import time
import traceback
import urllib.parse
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "1.0.0"
SCHEMA_VERSION = 1
SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SERVER_DIR)

log = logging.getLogger("tripboard")

SESSION_COOKIE = "tb_session"
SESSION_DAYS = 30
VERSIONS_KEPT = 200
ROLE_RANK = {"viewer": 1, "editor": 2, "owner": 3}
COLORS = ["#1a73e8", "#d93025", "#188038", "#e37400", "#9334e6", "#00897b", "#c2185b", "#3949ab", "#6d4c41", "#0097a7"]
EMOJI = ["🦊", "🐼", "🐯", "🦉", "🐙", "🦁", "🐨", "🐸", "🦄", "🐳", "🐝", "🦋"]
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]+\.[^@\s]+$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_JSON_DEPTH = 64
PRESENCE_TTL = 60  # seconds a presence heartbeat keeps someone "online" without an SSE connection
MAX_STREAMS_PER_USER = 12


# ───────────────────────────── Config ─────────────────────────────
ANON_VIEW_LIMIT = 120      # anonymous view-only link fetches per IP per window (polling every ~20 s is 30 per 10 min)
ANON_VIEW_WINDOW = 600


def _env_bool(name, default):
    v = os.environ.get(name)
    if v is None or v.strip() == "":
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


class Config:
    def __init__(self, **overrides):
        self.host = os.environ.get("HOST", "127.0.0.1")
        self.port = int(os.environ.get("PORT", "8765"))
        self.data_dir = os.path.abspath(os.environ.get("DATA_DIR") or os.path.join(os.getcwd(), "data-server"))
        self.public_url = (os.environ.get("PUBLIC_URL") or "").rstrip("/")
        self.secure_cookies = _env_bool("SECURE_COOKIES", False)
        self.allow_signup = _env_bool("ALLOW_SIGNUP", True)
        self.max_body = int(float(os.environ.get("MAX_BODY_MB", "5")) * 1024 * 1024)
        # "auto": trust X-Forwarded-For/-Proto only from a loopback peer (a reverse proxy on the same host).
        self.trust_proxy = (os.environ.get("TRUST_PROXY") or "auto").strip().lower()
        self.admin_emails = {e.strip().lower() for e in (os.environ.get("ADMIN_EMAILS") or "").split(",") if e.strip()}
        self.admin_max_body = int(float(os.environ.get("ADMIN_MAX_BODY_MB", "100")) * 1024 * 1024)
        self.static_root = PROJECT_ROOT
        self.load_extensions = True
        self.load_guides = _env_bool("GUIDES", True)  # live city guides/photos (server/guide_providers.py)
        self.load_flights = _env_bool("FLIGHTS", True)  # live flight options (server/flight_providers.py)
        # CSP override: unset = built-in policy, "off" = no CSP header, anything else = used verbatim.
        csp_env = os.environ.get("CSP")
        self.csp = CSP if csp_env is None else ("" if csp_env.strip().lower() == "off" else csp_env)
        self.keepalive = 25.0
        self.login_fail_limit = 10      # failed logins per email per window
        self.login_ip_limit = 50        # failed logins per IP per window
        self.signup_ip_limit = 20       # signups per IP per window
        self.rate_window = 600.0
        for k, v in overrides.items():
            if not hasattr(self, k):
                raise TypeError("unknown config option %s" % k)
            setattr(self, k, v)
        self.data_dir = os.path.abspath(self.data_dir)


# ───────────────────────────── Helpers ─────────────────────────────
def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


JOIN_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"  # no 0/O/1/I to avoid typos


def new_join_code(c):
    """8 random characters (~40 bits), unique among invites. Lookups are rate-limited like other invite lookups."""
    while True:
        code = "".join(secrets.choice(JOIN_CODE_ALPHABET) for _ in range(8))
        if not c.execute("SELECT 1 FROM invites WHERE code = ?", (code,)).fetchone():
            return code


def normalize_join_code(s):
    s = re.sub(r"[\s-]", "", str(s or "")).upper()
    return s if len(s) == 8 and all(ch in JOIN_CODE_ALPHABET for ch in s) else None


def format_join_code(code):
    return f"{code[:4]}-{code[4:]}" if code else None


def sha256_hex(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def new_id(prefix):
    return "%s_%s" % (prefix, secrets.token_urlsafe(9).replace("-", "x").replace("_", "y"))


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def json_depth_ok(obj, limit=MAX_JSON_DEPTH):
    stack = [(obj, 1)]
    while stack:
        o, d = stack.pop()
        if d > limit:
            return False
        if isinstance(o, dict):
            stack.extend((v, d + 1) for v in o.values())
        elif isinstance(o, list):
            stack.extend((v, d + 1) for v in o)
    return True


class ApiError(Exception):
    def __init__(self, status, code, message, **extra):
        super().__init__(message)
        self.status, self.code, self.message, self.extra = status, code, message, extra


# Passwords: scrypt(n=2**14, r=8, p=1, dklen=64), 16-byte salt, constant-time compare.
# Some Python builds (e.g. macOS's /usr/bin/python3, linked against LibreSSL) lack hashlib.scrypt; there we fall
# back to PBKDF2-HMAC-SHA256 with 600k iterations. Hashes are tagged, and a PBKDF2 hash is upgraded to scrypt at
# the next sign-in on a Python that has scrypt.
HAS_SCRYPT = hasattr(hashlib, "scrypt")
PBKDF2_ITERS = 600000


def hash_password(pw):
    salt = os.urandom(16)
    if HAS_SCRYPT:
        h = hashlib.scrypt(pw.encode("utf-8"), salt=salt, n=2 ** 14, r=8, p=1, dklen=64, maxmem=64 * 1024 * 1024)
        return "scrypt$16384$8$1$%s$%s" % (b64url(salt), b64url(h))
    h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt, PBKDF2_ITERS, dklen=32)
    return "pbkdf2_sha256$%d$%s$%s" % (PBKDF2_ITERS, b64url(salt), b64url(h))


def _b64d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def verify_password(pw, stored):
    try:
        parts = stored.split("$")
        if parts[0] == "scrypt" and len(parts) == 6:
            if not HAS_SCRYPT:
                log.error("this password hash needs hashlib.scrypt, which this Python lacks; run the server with a "
                          "Python built against OpenSSL (e.g. python.org or Homebrew python3)")
                return False
            _, n, r, p, salt, h = parts
            expected = _b64d(h)
            got = hashlib.scrypt(pw.encode("utf-8"), salt=_b64d(salt), n=int(n), r=int(r), p=int(p),
                                 dklen=len(expected), maxmem=64 * 1024 * 1024)
        elif parts[0] == "pbkdf2_sha256" and len(parts) == 4:
            _, iters, salt, h = parts
            expected = _b64d(h)
            got = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), _b64d(salt), int(iters), dklen=len(expected))
        else:
            return False
        return hmac.compare_digest(got, expected)
    except Exception:
        return False


def needs_rehash(stored):
    return HAS_SCRYPT and not stored.startswith("scrypt$")


_DUMMY_HASH = None


def burn_password_time(pw):
    """Equalize timing for unknown emails."""
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        _DUMMY_HASH = hash_password("dummy-password")
    verify_password(pw, _DUMMY_HASH)


class RateLimiter:
    def __init__(self):
        self.lock = threading.Lock()
        self.hits = {}

    def _prune(self, key, window, now):
        dq = self.hits.get(key)
        if dq is None:
            return None
        while dq and dq[0] <= now - window:
            dq.popleft()
        if not dq:
            del self.hits[key]
            return None
        return dq

    def retry_after(self, key, limit, window):
        """Seconds until a new attempt is allowed, or 0 if allowed now."""
        now = time.time()
        with self.lock:
            dq = self._prune(key, window, now)
            if dq is None or len(dq) < limit:
                return 0
            return max(1, int(dq[0] + window - now) + 1)

    def hit(self, key):
        with self.lock:
            self.hits.setdefault(key, deque()).append(time.time())

    def reset(self, key):
        with self.lock:
            self.hits.pop(key, None)

    def sweep(self, window):
        now = time.time()
        with self.lock:
            for k in list(self.hits):
                self._prune(k, window, now)


# ───────────────────────────── 3-way merge ─────────────────────────────
MISSING = object()


def _is_id_list(*lists):
    for lst in lists:
        if not isinstance(lst, list):
            return False
        for x in lst:
            if not (isinstance(x, dict) and isinstance(x.get("id"), (str, int)) and not isinstance(x.get("id"), bool)):
                return False
    return True


def _index(lst):
    out = {}
    for x in lst:
        out.setdefault(x["id"], x)
    return out


def merge(base, ours, theirs, depth=0):
    """Three-way merge of JSON values. `ours` = server's current, `theirs` = client's edit, `base` = common ancestor.

    - unchanged on one side -> take the other side;
    - objects merge key by key; arrays whose items all have an `id` merge item by item (ours' order, new items
      from theirs appended);
    - deleted on one side and unchanged on the other -> deleted; deleted on one side but EDITED on the other ->
      the edited version is kept (an edit is never silently lost);
    - any other conflict (scalars, plain arrays, type changes) -> theirs wins (the latest writer).
    """
    if _eq(theirs, base):
        return ours
    if _eq(ours, base) or _eq(ours, theirs):
        return theirs
    if depth < MAX_JSON_DEPTH:
        if isinstance(ours, dict) and isinstance(theirs, dict):
            return _merge_dict(base if isinstance(base, dict) else {}, ours, theirs, depth)
        if isinstance(ours, list) and isinstance(theirs, list):
            b = base if isinstance(base, list) else []
            if _is_id_list(b, ours, theirs):
                return _merge_id_list(b, ours, theirs, depth)
    return theirs


def _eq(a, b):
    if a is MISSING or b is MISSING:
        return a is b
    return type(a) is type(b) and a == b if not isinstance(a, (dict, list)) else a == b


def _merge_dict(b, o, t, depth):
    out = {}
    for k, ov in o.items():
        if k in t:
            out[k] = merge(b.get(k, MISSING), ov, t[k], depth + 1)
        elif k in b:
            if not _eq(ov, b[k]):  # theirs deleted, ours edited -> keep the edit
                out[k] = ov
        else:
            out[k] = ov  # added by ours
    for k, tv in t.items():
        if k in o:
            continue
        if k in b:
            if not _eq(tv, b[k]):  # ours deleted, theirs edited -> keep the edit
                out[k] = tv
        else:
            out[k] = tv  # added by theirs
    return out


def _merge_id_list(b, o, t, depth):
    bm, om, tm = _index(b), _index(o), _index(t)
    out, seen = [], set()
    for item in o:
        i = item["id"]
        if i in seen:
            continue
        seen.add(i)
        if i in tm:
            out.append(merge(bm.get(i, MISSING), item, tm[i], depth + 1))
        elif i in bm:
            if not _eq(item, bm[i]):
                out.append(item)  # theirs deleted, ours edited -> keep
        else:
            out.append(item)  # ours added
    for item in t:
        i = item["id"]
        if i in seen:
            continue
        seen.add(i)
        if i in bm:
            if not _eq(item, bm[i]):
                out.append(item)  # ours deleted, theirs edited -> keep
        else:
            out.append(item)  # theirs added
    return out


# ───────────────────────────── Plan documents ─────────────────────────────
def validate_doc(doc):
    if not isinstance(doc, dict):
        raise ApiError(400, "invalid_plan", "The plan must be a JSON object.")
    if not json_depth_ok(doc):
        raise ApiError(400, "invalid_plan", "The plan is nested too deeply.")
    for key in ("stays", "events"):
        if not isinstance(doc.get(key), list):
            raise ApiError(400, "invalid_plan", "The plan must have a `%s` array." % key)
    for key in ("stays", "events", "members", "suggestions", "activity"):
        val = doc.get(key)
        if val is None and key not in ("stays", "events"):
            continue
        if not isinstance(val, list) or not all(isinstance(x, dict) for x in val):
            raise ApiError(400, "invalid_plan", "`%s` must be an array of objects." % key)
    for m in doc.get("members") or []:
        if not isinstance(m.get("id"), str) or not m["id"]:
            raise ApiError(400, "invalid_plan", "Every member needs a string `id`.")
    return doc


def free_emoji(used_emojis=(), preferred=None):
    """The account's emoji unless someone on the trip already has it, else the first unused one (None if all taken)."""
    used = set(used_emojis or ())
    if preferred and preferred not in used:
        return preferred
    return next((e for e in EMOJI if e not in used), None)


def member_from_user(user, member_id, used_colors=(), used_emojis=None):
    color = user["color"] if user["color"] else next((c for c in COLORS if c not in used_colors), COLORS[0])
    emoji = user["emoji"] if used_emojis is None else free_emoji(used_emojis, user["emoji"])
    return {"id": member_id, "name": user["name"], "color": color, "emoji": emoji, "role": "member"}


def plan_summary_fields(doc):
    return {k: doc.get(k) for k in ("name", "emoji", "startDate", "endDate")}


def log_activity(doc, actor_id, text, icon):
    act = doc.get("activity")
    if not isinstance(act, list):
        act = doc["activity"] = []
    act.append({"id": new_id("act"), "at": now_iso(), "actorId": actor_id, "text": text, "icon": icon, "ref": None})
    if len(act) > 300:
        del act[: len(act) - 300]


# ───────────────────────────── Storage ─────────────────────────────
SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL COLLATE NOCASE, name TEXT NOT NULL, emoji TEXT, color TEXT,
  pw_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, user_agent TEXT);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, doc TEXT NOT NULL, version INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT);
CREATE TABLE IF NOT EXISTS plan_versions (
  plan_id TEXT NOT NULL, version INTEGER NOT NULL, doc TEXT NOT NULL, created_at TEXT NOT NULL, user_id TEXT,
  PRIMARY KEY (plan_id, version));
CREATE TABLE IF NOT EXISTS access (
  plan_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, member_id TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, user_id));
CREATE INDEX IF NOT EXISTS access_user ON access(user_id);
CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, plan_id TEXT NOT NULL, role TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER, max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS invites_plan ON invites(plan_id);
"""


class Store:
    def __init__(self, data_dir):
        os.makedirs(data_dir, mode=0o700, exist_ok=True)
        self.path = os.path.join(data_dir, "tripboard.sqlite3")
        self.write_lock = threading.Lock()
        c = self.connect()
        try:
            c.execute("PRAGMA journal_mode=WAL")
            c.executescript(SCHEMA)
            c.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)", (str(SCHEMA_VERSION),))
            cols = {r[1] for r in c.execute("PRAGMA table_info(users)")}
            if "disabled" not in cols:
                c.execute("ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0")
            if "last_seen_at" not in cols:
                c.execute("ALTER TABLE users ADD COLUMN last_seen_at TEXT")
            icols = {r[1] for r in c.execute("PRAGMA table_info(invites)")}
            if "code" not in icols:  # short, typeable join code ("K7P4-QXMD") for each invite link
                c.execute("ALTER TABLE invites ADD COLUMN code TEXT")
                c.execute("CREATE UNIQUE INDEX IF NOT EXISTS invites_code ON invites(code)")
            c.commit()
        finally:
            c.close()
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass

    def connect(self):
        c = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("PRAGMA busy_timeout=10000")
        c.execute("PRAGMA synchronous=NORMAL")
        return c

    @contextmanager
    def read(self):
        c = self.connect()
        try:
            yield c
        finally:
            c.close()

    @contextmanager
    def tx(self):
        """Serialized write transaction (one writer at a time; readers continue under WAL)."""
        with self.write_lock:
            c = self.connect()
            try:
                c.execute("BEGIN IMMEDIATE")
                try:
                    yield c
                    c.execute("COMMIT")
                except BaseException:
                    c.execute("ROLLBACK")
                    raise
            finally:
                c.close()

    def backup(self, dest):
        src = self.connect()
        try:
            dst = sqlite3.connect(dest)
            with dst:
                src.backup(dst)
            dst.close()
        finally:
            src.close()


# ───────────────────────────── Live hub (SSE + presence) ─────────────────────────────
class Subscriber:
    def __init__(self, plan_id, user_id):
        self.plan_id, self.user_id = plan_id, user_id
        self.q = queue.Queue(maxsize=500)
        self.closed = False


def sse(event, data):
    return ("event: %s\ndata: %s\n\n" % (event, dumps(data))).encode("utf-8")


class Hub:
    def __init__(self):
        self.lock = threading.Lock()
        self.subs = {}   # plan_id -> set(Subscriber)
        self.beats = {}  # plan_id -> {user_id: (ts, viewing)}

    def _online(self, pid, now=None):
        now = now or time.time()
        users = {s.user_id for s in self.subs.get(pid, ())}
        viewing = {}
        for uid, (ts, v) in self.beats.get(pid, {}).items():
            if now - ts < PRESENCE_TTL:
                users.add(uid)
                if v:
                    viewing[uid] = v
        return sorted(users), viewing

    def online(self, pid):
        with self.lock:
            return self._online(pid)

    def _presence_msg(self, pid):
        online, viewing = self._online(pid)
        return sse("presence", {"online": online, "viewing": viewing})

    def _send_locked(self, pid, msg, only_user=None):
        for s in list(self.subs.get(pid, ())):
            if only_user and s.user_id != only_user:
                continue
            try:
                s.q.put_nowait(msg)
            except queue.Full:  # hopelessly slow client: drop it
                s.closed = True
                self.subs[pid].discard(s)
                try:
                    s.q.get_nowait()
                    s.q.put_nowait(None)
                except (queue.Empty, queue.Full):
                    pass

    def streams_for_user(self, uid):
        with self.lock:
            return sum(1 for subs in self.subs.values() for s in subs if s.user_id == uid)

    def subscribe(self, pid, uid):
        sub = Subscriber(pid, uid)
        with self.lock:
            before = self._online(pid)
            self.subs.setdefault(pid, set()).add(sub)
            if self._online(pid) != before:
                self._send_locked(pid, self._presence_msg(pid))  # everyone, including the newcomer
            else:
                sub.q.put_nowait(self._presence_msg(pid))
        return sub

    def unsubscribe(self, sub):
        with self.lock:
            subs = self.subs.get(sub.plan_id)
            if subs is None:
                return
            before = self._online(sub.plan_id)
            subs.discard(sub)
            if not subs:
                del self.subs[sub.plan_id]
            if self._online(sub.plan_id) != before:
                self._send_locked(sub.plan_id, self._presence_msg(sub.plan_id))

    def heartbeat(self, pid, uid, viewing):
        with self.lock:
            before = self._online(pid)
            self.beats.setdefault(pid, {})[uid] = (time.time(), viewing)
            after = self._online(pid)
            if after != before:
                self._send_locked(pid, self._presence_msg(pid))
            return after

    def publish(self, pid, event, data, only_user=None):
        with self.lock:
            self._send_locked(pid, sse(event, data), only_user)

    def kick(self, pid, uid=None, event=None, data=None):
        """Send a final event and close streams for a plan (all users, or one)."""
        with self.lock:
            if uid is not None:
                self.beats.get(pid, {}).pop(uid, None)
            else:
                self.beats.pop(pid, None)
            for s in list(self.subs.get(pid, ())):
                if uid is not None and s.user_id != uid:
                    continue
                if event:
                    try:
                        s.q.put_nowait(sse(event, data or {}))
                    except queue.Full:
                        pass
                try:
                    s.q.put_nowait(None)
                except queue.Full:
                    s.closed = True

    def sweep(self):
        """Expire presence heartbeats; broadcast presence where that changed who is online."""
        now = time.time()
        with self.lock:
            for pid in list(self.beats):
                beats = self.beats[pid]
                stale = [u for u, (ts, _) in beats.items() if now - ts >= PRESENCE_TTL]
                if not stale:
                    continue
                for uid in stale:
                    del beats[uid]
                if not beats:
                    del self.beats[pid]
                streaming = {s.user_id for s in self.subs.get(pid, ())}
                if any(u not in streaming for u in stale):
                    self._send_locked(pid, self._presence_msg(pid))

    def close_all(self):
        with self.lock:
            for subs in self.subs.values():
                for s in subs:
                    s.closed = True
                    try:
                        s.q.put_nowait(None)
                    except queue.Full:
                        pass


# ───────────────────────────── Application ─────────────────────────────
class Ctx:
    """Per-request context."""

    def __init__(self, handler, method, path, query, body, ip):
        self.handler, self.method, self.path, self.query, self.body, self.ip = handler, method, path, query, body, ip
        self.user = None
        self.session_hash = None
        self.cookies_out = []
        self._json = MISSING

    def json(self):
        if self._json is MISSING:
            if not self.body:
                self._json = {}
            else:
                try:
                    self._json = json.loads(self.body.decode("utf-8"))
                except (UnicodeDecodeError, ValueError, RecursionError):
                    raise ApiError(400, "invalid_json", "The request body is not valid JSON.")
            if not isinstance(self._json, dict):
                raise ApiError(400, "invalid_json", "The request body must be a JSON object.")
        return self._json


def public_user(row):
    return {"id": row["id"], "email": row["email"], "name": row["name"], "emoji": row["emoji"], "color": row["color"]}


class App:
    def __init__(self, config):
        self.cfg = config
        self.store = Store(config.data_dir)
        self.hub = Hub()
        self.limiter = RateLimiter()
        self.stopping = threading.Event()
        self.started_at = time.time()
        self.ext = None  # set by make_server via load_extension()
        self.routes = []
        P = r"/api/plans/(?P<pid>[^/]+)"
        for method, pattern, fn, auth in [
            ("GET", r"/api/health", self.health, False),
            ("GET", r"/api/me", self.get_me, True),
            ("PATCH", r"/api/me", self.patch_me, True),
            ("POST", r"/api/auth/signup", self.signup, False),
            ("POST", r"/api/auth/login", self.login, False),
            ("POST", r"/api/auth/logout", self.logout, False),
            ("GET", r"/api/plans", self.list_plans, True),
            ("POST", r"/api/plans", self.create_plan, True),
            ("GET", P, self.get_plan, True),
            ("PUT", P, self.put_plan, True),
            ("DELETE", P, self.delete_plan, True),
            ("POST", P + r"/leave", self.leave_plan, True),
            ("GET", P + r"/people", self.people, True),
            ("PATCH", P + r"/people/(?P<uid>[^/]+)", self.set_role, True),
            ("DELETE", P + r"/people/(?P<uid>[^/]+)", self.remove_person, True),
            ("POST", P + r"/invites", self.create_invite, True),
            ("GET", P + r"/invites", self.list_invites, True),
            ("GET", P + r"/history", self.history, True),
            ("GET", P + r"/history/(?P<ver>[0-9]+)", self.history_version, True),
            ("GET", P + r"/stream", self.stream, True),
            ("POST", P + r"/presence", self.presence, True),
            ("GET", r"/api/invites/(?P<token>[^/]+)", self.invite_info, False),
            ("GET", r"/api/invites/(?P<token>[^/]+)/plan", self.invite_plan, False),
            ("DELETE", r"/api/invites/(?P<token>[^/]+)", self.revoke_invite, True),
            ("POST", r"/api/invites/(?P<token>[^/]+)/accept", self.accept_invite, True),
        ]:
            self.routes.append((method, re.compile("^" + pattern + "$"), fn, auth))

    # ── sessions ──
    def authenticate(self, ctx, cookie_header):
        if not cookie_header:
            return
        try:
            jar = SimpleCookie()
            jar.load(cookie_header)
        except CookieError:
            return
        morsel = jar.get(SESSION_COOKIE)
        if not morsel or not morsel.value:
            return
        th = sha256_hex(morsel.value)
        now = int(time.time())
        with self.store.read() as c:
            row = c.execute("SELECT u.*, s.expires_at AS s_exp FROM sessions s JOIN users u ON u.id = s.user_id "
                            "WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0", (th, now)).fetchone()
        if not row:
            return
        ctx.user, ctx.session_hash = row, th
        # Sliding expiry: refresh at most once a day.
        if row["s_exp"] - now < (SESSION_DAYS - 1) * 86400:
            with self.store.tx() as c:
                c.execute("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", (now + SESSION_DAYS * 86400, th))
                c.execute("UPDATE users SET last_seen_at = ? WHERE id = ?", (now_iso(), row["id"]))
            ctx.cookies_out.append(self.cookie(morsel.value, SESSION_DAYS * 86400))

    def cookie(self, value, max_age):
        parts = ["%s=%s" % (SESSION_COOKIE, value), "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=%d" % max_age]
        if self.cfg.secure_cookies:
            parts.append("Secure")
        return "; ".join(parts)

    def start_session(self, ctx, c, user_id):
        token = b64url(secrets.token_bytes(32))
        now = int(time.time())
        ua = (ctx.handler.headers.get("User-Agent") or "")[:300]
        c.execute("INSERT INTO sessions(token_hash, user_id, created_at, expires_at, user_agent) VALUES (?,?,?,?,?)",
                  (sha256_hex(token), user_id, now_iso(), now + SESSION_DAYS * 86400, ua))
        ctx.cookies_out.append(self.cookie(token, SESSION_DAYS * 86400))

    # ── access helpers ──
    def plan_access(self, c, pid, user_id, min_role="viewer"):
        row = c.execute("SELECT p.*, a.role AS role, a.member_id AS member_id FROM plans p "
                        "JOIN access a ON a.plan_id = p.id AND a.user_id = ? WHERE p.id = ?", (user_id, pid)).fetchone()
        if not row:
            raise ApiError(404, "plan_not_found", "That plan doesn't exist or you don't have access to it.")
        if ROLE_RANK[row["role"]] < ROLE_RANK[min_role]:
            msg = {"editor": "You can view this plan but not edit it. Ask the owner for edit access.",
                   "owner": "Only the plan's owner can do that."}[min_role]
            raise ApiError(403, "forbidden", msg)
        return row

    def apply_links(self, c, pid, doc):
        """Re-apply server-authoritative fields: plan id and members[].userId links (from the access table).
        Every user with access keeps a member in the doc (re-added if an editor removed it)."""
        doc["id"] = pid
        members = doc.get("members")
        if not isinstance(members, list):
            members = doc["members"] = []
        rows = c.execute("SELECT a.user_id, a.member_id, a.role, u.name, u.emoji, u.color FROM access a "
                         "JOIN users u ON u.id = a.user_id WHERE a.plan_id = ? ORDER BY a.created_at", (pid,)).fetchall()
        links = {r["member_id"]: r["user_id"] for r in rows if r["member_id"]}
        viewers = {r["member_id"] for r in rows if r["member_id"] and r["role"] == "viewer"}
        seen, clean = set(), []
        for m in members:
            if m.get("id") in seen:
                continue  # duplicate member ids could be used to impersonate a linked member
            seen.add(m.get("id"))
            m.pop("userId", None)
            m.pop("viewer", None)
            if m.get("id") in links:
                m["userId"] = links[m["id"]]
            if m.get("id") in viewers:
                m["viewer"] = True  # view-only people aren't travelers (no cost share, no votes)
            clean.append(m)
        used = {m.get("color") for m in clean}
        for r in rows:
            if r["member_id"] and r["member_id"] not in seen:
                m = member_from_user(r, r["member_id"], used)
                m["userId"] = r["user_id"]
                if r["role"] == "viewer":
                    m["viewer"] = True
                clean.append(m)
        doc["members"] = clean
        return doc

    def save_version(self, c, pid, doc, version, user_id):
        text = dumps(doc)
        if len(text.encode("utf-8")) > self.cfg.max_body:
            raise ApiError(413, "plan_too_large", "This plan is too large to save.")
        at = now_iso()
        c.execute("UPDATE plans SET doc = ?, version = ?, updated_at = ?, updated_by = ? WHERE id = ?",
                  (text, version, at, user_id, pid))
        c.execute("INSERT OR REPLACE INTO plan_versions(plan_id, version, doc, created_at, user_id) VALUES (?,?,?,?,?)",
                  (pid, version, text, at, user_id))
        c.execute("DELETE FROM plan_versions WHERE plan_id = ? AND version <= ?", (pid, version - VERSIONS_KEPT))

    def bump(self, c, pid, user_id, mutate):
        """Load the current doc, mutate it, re-apply links and store a new version. Returns (doc, version)."""
        row = c.execute("SELECT doc, version FROM plans WHERE id = ?", (pid,)).fetchone()
        doc = json.loads(row["doc"])
        mutate(doc)
        self.apply_links(c, pid, doc)
        version = row["version"] + 1
        self.save_version(c, pid, doc, version, user_id)
        return doc, version

    def base_url(self, ctx):
        if self.cfg.public_url:
            return self.cfg.public_url
        h = ctx.handler
        host = h.headers.get("X-Forwarded-Host") if h.trusted_proxy() else None
        host = (host or h.headers.get("Host") or "").split(",")[0].strip()
        if not re.match(r"^[A-Za-z0-9.\-:\[\]]{1,255}$", host):
            host = "%s:%d" % (self.cfg.host, self.cfg.port)
        proto = "http"
        if h.trusted_proxy():
            fp = (h.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
            if fp in ("http", "https"):
                proto = fp
        return "%s://%s" % (proto, host)

    # ── endpoints: misc ──
    def allow_signup(self):
        """ALLOW_SIGNUP, unless an admin overrode it at runtime (meta key 'allow_signup' = '1' / '0')."""
        with self.store.read() as c:
            r = c.execute("SELECT value FROM meta WHERE key = 'allow_signup'").fetchone()
        return self.cfg.allow_signup if r is None else r["value"] == "1"

    def set_allow_signup(self, on):
        with self.store.tx() as c:
            c.execute("INSERT OR REPLACE INTO meta(key, value) VALUES ('allow_signup', ?)", ("1" if on else "0",))

    def is_admin(self, user):
        return bool(user) and (user["email"] or "").lower() in self.cfg.admin_emails

    def admin_setup_open(self):
        """True while some ADMIN_EMAILS address has no account yet (/admin then offers "Create your admin account")."""
        emails = sorted(self.cfg.admin_emails)
        if not emails:
            return False
        with self.store.read() as c:
            n = c.execute("SELECT COUNT(*) FROM users WHERE email IN (%s)" % ",".join("?" * len(emails)), emails).fetchone()[0]
        return n < len(emails)

    def health(self, ctx):
        return 200, {"ok": True, "version": VERSION, "allowSignup": self.allow_signup(), "adminSetup": self.admin_setup_open()}

    # ── endpoints: auth & profile ──
    def get_me(self, ctx):
        u = public_user(ctx.user)
        if self.is_admin(ctx.user):
            u["admin"] = True
        u["isAdmin"] = self.is_admin(ctx.user)
        return 200, {"user": u}

    @staticmethod
    def _clean_name(v, required=False):
        if v is None:
            if required:
                raise ApiError(400, "invalid_name", "Please enter your name.")
            return None
        if not isinstance(v, str) or not v.strip() or len(v.strip()) > 60:
            raise ApiError(400, "invalid_name", "Names must be 1 to 60 characters.")
        return re.sub(r"\s+", " ", v.strip())

    @staticmethod
    def _clean_emoji(v):
        if v is None or v == "":
            return None
        if not isinstance(v, str) or len(v) > 16 or re.search(r"[<>\"'&\s]", v):
            raise ApiError(400, "invalid_emoji", "Pick a single emoji.")
        return v

    @staticmethod
    def _clean_color(v):
        if v is None:
            return None
        if not isinstance(v, str) or not COLOR_RE.match(v):
            raise ApiError(400, "invalid_color", "Colors must look like #1a73e8.")
        return v.lower()

    @staticmethod
    def _check_password(pw):
        if not isinstance(pw, str) or len(pw) < 8:
            raise ApiError(400, "weak_password", "Passwords need at least 8 characters.")
        if len(pw) > 1024:
            raise ApiError(400, "weak_password", "That password is too long.")

    def _active_invite(self, c, token):
        if not isinstance(token, str) or not token or len(token) > 200:
            raise ApiError(404, "invite_not_found", "This invite link or code isn't valid. Check it, or ask for a new one.")
        inv = c.execute("SELECT * FROM invites WHERE token_hash = ?", (sha256_hex(token),)).fetchone()
        if not inv:  # also accept the short join code, typed with or without the dash, any case
            code = normalize_join_code(token)
            if code:
                inv = c.execute("SELECT * FROM invites WHERE code = ?", (code,)).fetchone()
        if not inv or not c.execute("SELECT 1 FROM plans WHERE id = ?", (inv["plan_id"],)).fetchone():
            raise ApiError(404, "invite_not_found", "This invite link or code isn't valid. Check it, or ask for a new one.")
        if inv["revoked"]:
            raise ApiError(410, "invite_revoked", "This invite link was turned off. Ask for a new one.")
        if inv["expires_at"] and inv["expires_at"] <= time.time():
            raise ApiError(410, "invite_expired", "This invite link has expired. Ask for a new one.")
        if inv["max_uses"] and inv["uses"] >= inv["max_uses"]:
            raise ApiError(410, "invite_used_up", "This invite link has already been used. Ask for a new one.")
        return inv

    def signup(self, ctx):
        body = ctx.json()
        ip_key = "signup-ip:" + ctx.ip
        wait = self.limiter.retry_after(ip_key, self.cfg.signup_ip_limit, self.cfg.rate_window)
        if wait:
            raise ApiError(429, "rate_limited", "Too many sign-ups from here. Try again in %d minutes." % max(1, wait // 60), retryAfter=wait)
        email = body.get("email")
        if not isinstance(email, str) or not EMAIL_RE.match(email.strip()) or len(email.strip()) > 254:
            raise ApiError(400, "invalid_email", "Please enter a valid email address.")
        email = email.strip().lower()
        pw = body.get("password")
        self._check_password(pw)
        name = self._clean_name(body.get("name")) or email.split("@")[0][:60]
        emoji = self._clean_emoji(body.get("emoji")) or secrets.choice(EMOJI)
        color = self._clean_color(body.get("color")) or secrets.choice(COLORS)
        admin_setup = bool(body.get("adminSetup"))  # from /admin: "Create your admin account"
        if admin_setup and email not in self.cfg.admin_emails:
            raise ApiError(403, "not_admin_email", "That email isn't an admin on this server. Admins are set by ADMIN_EMAILS on the server.")
        if not admin_setup and not self.allow_signup():
            with self.store.read() as c:
                try:
                    self._active_invite(c, body.get("invite"))
                except ApiError:
                    raise ApiError(403, "signup_closed", "Sign-ups are invite-only on this server. Open your invite link to create an account.")
        self.limiter.hit(ip_key)
        pw_hash = hash_password(pw)  # slow: outside the write lock
        uid = new_id("u")
        with self.store.tx() as c:
            if c.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone():
                raise ApiError(409, "email_taken", "There's already an account with that email. Try signing in.")
            c.execute("INSERT INTO users(id, email, name, emoji, color, pw_hash, created_at) VALUES (?,?,?,?,?,?,?)",
                      (uid, email, name, emoji, color, pw_hash, now_iso()))
            self.start_session(ctx, c, uid)
            user = c.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        log.info("signup user=%s", uid)
        return 201, {"user": dict(public_user(user), isAdmin=self.is_admin(user))}

    def login(self, ctx):
        body = ctx.json()
        email = body.get("email")
        pw = body.get("password")
        if not isinstance(email, str) or not isinstance(pw, str) or not email.strip() or not pw:
            raise ApiError(400, "missing_credentials", "Enter your email and password.")
        email = email.strip().lower()[:254]
        ekey, ikey = "login-email:" + email, "login-ip:" + ctx.ip
        wait = max(self.limiter.retry_after(ekey, self.cfg.login_fail_limit, self.cfg.rate_window),
                   self.limiter.retry_after(ikey, self.cfg.login_ip_limit, self.cfg.rate_window))
        if wait:
            raise ApiError(429, "rate_limited", "Too many sign-in attempts. Try again in %d minutes." % max(1, (wait + 59) // 60), retryAfter=wait)
        with self.store.read() as c:
            user = c.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
        ok = verify_password(pw[:1024], user["pw_hash"]) if user else (burn_password_time(pw[:1024]) or False)
        if not ok:
            self.limiter.hit(ekey)
            self.limiter.hit(ikey)
            raise ApiError(401, "bad_credentials", "That email and password don't match.")
        if user["disabled"]:
            raise ApiError(403, "account_disabled", "This account has been turned off. Contact the server's admin.")
        self.limiter.reset(ekey)
        new_hash = hash_password(pw) if needs_rehash(user["pw_hash"]) else None
        with self.store.tx() as c:
            if new_hash:
                c.execute("UPDATE users SET pw_hash = ? WHERE id = ?", (new_hash, user["id"]))
            c.execute("UPDATE users SET last_seen_at = ? WHERE id = ?", (now_iso(), user["id"]))
            self.start_session(ctx, c, user["id"])
        return 200, {"user": dict(public_user(user), isAdmin=self.is_admin(user))}

    def logout(self, ctx):
        if ctx.session_hash:
            with self.store.tx() as c:
                c.execute("DELETE FROM sessions WHERE token_hash = ?", (ctx.session_hash,))
        ctx.cookies_out.append(self.cookie("", 0))
        return 200, {"ok": True}

    def patch_me(self, ctx):
        body = ctx.json()
        uid = ctx.user["id"]
        changes = {}
        if "name" in body:
            changes["name"] = self._clean_name(body["name"], required=True)
        if "emoji" in body:
            changes["emoji"] = self._clean_emoji(body["emoji"])
        if "color" in body:
            changes["color"] = self._clean_color(body["color"]) or ctx.user["color"]
        new_hash = None
        if body.get("password") is not None:
            self._check_password(body["password"])
            key = "pwchange:" + uid
            wait = self.limiter.retry_after(key, self.cfg.login_fail_limit, self.cfg.rate_window)
            if wait:
                raise ApiError(429, "rate_limited", "Too many attempts. Try again later.", retryAfter=wait)
            cur = body.get("currentPassword")
            if not isinstance(cur, str) or not verify_password(cur[:1024], ctx.user["pw_hash"]):
                self.limiter.hit(key)
                raise ApiError(403, "bad_current_password", "Your current password is not correct.")
            new_hash = hash_password(body["password"])
        touched = []
        with self.store.tx() as c:
            if changes:
                c.execute("UPDATE users SET %s WHERE id = ?" % ", ".join("%s = ?" % k for k in changes),
                          tuple(changes.values()) + (uid,))
                # Keep the user's linked member in every plan in step with the profile.
                for a in c.execute("SELECT plan_id, member_id FROM access WHERE user_id = ?", (uid,)).fetchall():
                    def mutate(doc, mid=a["member_id"]):
                        for m in doc.get("members") or []:
                            if m.get("id") == mid:
                                m.update(changes)
                    before = c.execute("SELECT doc FROM plans WHERE id = ?", (a["plan_id"],)).fetchone()["doc"]
                    doc = json.loads(before)
                    mutate(doc)
                    if dumps(doc) != before:
                        _, v = self.bump(c, a["plan_id"], uid, mutate)
                        touched.append((a["plan_id"], v))
            if new_hash:
                c.execute("UPDATE users SET pw_hash = ? WHERE id = ?", (new_hash, uid))
                c.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", (uid, ctx.session_hash))
            user = c.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        for pid, v in touched:
            self.hub.publish(pid, "version", {"version": v, "by": uid})
        return 200, {"user": public_user(user)}

    # ── endpoints: plans ──
    def list_plans(self, ctx):
        uid = ctx.user["id"]
        out = []
        with self.store.read() as c:
            rows = c.execute("SELECT p.id, p.doc, p.version, p.updated_at, a.role, u.name AS owner_name FROM plans p "
                             "JOIN access a ON a.plan_id = p.id AND a.user_id = ? LEFT JOIN users u ON u.id = p.owner_id "
                             "ORDER BY p.updated_at DESC", (uid,)).fetchall()
        for r in rows:
            doc = json.loads(r["doc"])
            item = {"id": r["id"], **plan_summary_fields(doc), "updatedAt": r["updated_at"], "version": r["version"],
                    "role": r["role"], "owner": {"name": r["owner_name"]},
                    "people": [{"name": m.get("name"), "emoji": m.get("emoji"), "color": m.get("color")}
                               for m in doc.get("members") or [] if isinstance(m, dict)],
                    "variantOf": doc.get("variantOf")}
            out.append(item)
        return 200, {"plans": out}

    def create_plan(self, ctx):
        body = ctx.json()
        doc = validate_doc(body.get("plan"))
        user = ctx.user
        with self.store.tx() as c:
            pid = doc.get("id")
            if not (isinstance(pid, str) and ID_RE.match(pid)) or c.execute("SELECT 1 FROM plans WHERE id = ?", (pid,)).fetchone():
                pid = new_id("plan")
            members = [m for m in (doc.get("members") or [])]
            for m in members:
                m.pop("userId", None)
            # The creator's seat: the member the client names (a copy keeps its maker's own member), else the first.
            claim = body.get("claimMemberId")
            mine = next((m for m in members if isinstance(claim, str) and m.get("id") == claim), None) if claim else None
            if mine is not None:
                members.remove(mine)
                members.insert(0, mine)
                mine["role"] = "organizer"
            else:
                mine = members[0] if members else None
            if mine is None:
                mine = member_from_user(user, new_id("m"))
                mine["role"] = "organizer"
                members.append(mine)
            elif (mine.get("name") or "").strip() in ("", "Me", "Guest"):
                mine["name"] = user["name"]
                mine["emoji"] = mine.get("emoji") or user["emoji"]
            doc["members"] = members
            at = now_iso()
            c.execute("INSERT INTO plans(id, owner_id, doc, version, created_at, updated_at, updated_by) VALUES (?,?,?,?,?,?,?)",
                      (pid, user["id"], "{}", 0, at, at, user["id"]))
            c.execute("INSERT INTO access(plan_id, user_id, role, member_id, created_at) VALUES (?,?,?,?,?)",
                      (pid, user["id"], "owner", mine["id"], at))
            self.apply_links(c, pid, doc)
            self.save_version(c, pid, doc, 1, user["id"])
        log.info("plan created id=%s by=%s", pid, user["id"])
        return 201, {"plan": doc, "version": 1, "role": "owner"}

    def get_plan(self, ctx, pid):
        with self.store.read() as c:
            row = self.plan_access(c, pid, ctx.user["id"])
        return 200, {"plan": json.loads(row["doc"]), "version": row["version"], "role": row["role"]}

    def put_plan(self, ctx, pid):
        body = ctx.json()
        base = body.get("base")
        if not isinstance(base, int) or isinstance(base, bool):
            raise ApiError(400, "invalid_base", "`base` must be the version number you edited from.")
        theirs = validate_doc(body.get("plan"))
        uid = ctx.user["id"]
        with self.store.tx() as c:
            row = self.plan_access(c, pid, uid, "editor")
            current = row["version"]
            ours = json.loads(row["doc"])
            if base == current:
                result, merged = theirs, False
            else:
                brow = None
                if 0 < base < current:
                    brow = c.execute("SELECT doc FROM plan_versions WHERE plan_id = ? AND version = ?", (pid, base)).fetchone()
                if not brow:
                    raise ApiError(409, "stale_base", "This plan changed a lot since you last loaded it. It has been reloaded; please redo your last change.",
                                   plan=ours, version=current)
                result, merged = merge(json.loads(brow["doc"]), ours, theirs), True
            result = validate_doc(result)
            self.apply_links(c, pid, result)
            if result == ours:
                return 200, {"plan": ours, "version": current, "merged": merged}
            self.save_version(c, pid, result, current + 1, uid)
        self.hub.publish(pid, "version", {"version": current + 1, "by": uid})
        return 200, {"plan": result, "version": current + 1, "merged": merged}

    def delete_plan(self, ctx, pid):
        with self.store.tx() as c:
            self.plan_access(c, pid, ctx.user["id"], "owner")
            for table, col in (("plan_versions", "plan_id"), ("access", "plan_id"), ("invites", "plan_id"), ("plans", "id")):
                c.execute("DELETE FROM %s WHERE %s = ?" % (table, col), (pid,))
        self.hub.kick(pid, event="deleted", data={"by": ctx.user["id"]})
        log.info("plan deleted id=%s by=%s", pid, ctx.user["id"])
        return 200, {"ok": True}

    def leave_plan(self, ctx, pid):
        uid = ctx.user["id"]
        with self.store.tx() as c:
            row = self.plan_access(c, pid, uid)
            if row["role"] == "owner":
                raise ApiError(400, "owner_cannot_leave", "You own this plan. Make someone else the owner first, or delete it.")
            c.execute("DELETE FROM access WHERE plan_id = ? AND user_id = ?", (pid, uid))
            _, v = self.bump(c, pid, uid, lambda d: None)  # member stays as a guest (userId unlinked)
        self.hub.kick(pid, uid, "revoked", {"reason": "left"})
        self.hub.publish(pid, "version", {"version": v, "by": uid})
        self.hub.publish(pid, "people", {})
        return 200, {"ok": True}

    def people(self, ctx, pid):
        with self.store.read() as c:
            self.plan_access(c, pid, ctx.user["id"])
            rows = c.execute("SELECT a.user_id, a.role, a.member_id, u.name, u.email, u.emoji, u.color FROM access a "
                             "JOIN users u ON u.id = a.user_id WHERE a.plan_id = ? ORDER BY a.created_at", (pid,)).fetchall()
        online, _ = self.hub.online(pid)
        people = [{"userId": r["user_id"], "name": r["name"], "email": r["email"], "emoji": r["emoji"], "color": r["color"],
                   "role": r["role"], "memberId": r["member_id"], "online": r["user_id"] in online} for r in rows]
        people.sort(key=lambda p: -ROLE_RANK[p["role"]])
        return 200, {"people": people}

    def set_role(self, ctx, pid, uid):
        role = ctx.json().get("role")
        if role not in ROLE_RANK:
            raise ApiError(400, "invalid_role", "Role must be owner, editor or viewer.")
        me = ctx.user["id"]
        with self.store.tx() as c:
            self.plan_access(c, pid, me, "owner")
            if uid == me:
                raise ApiError(400, "cannot_change_self", "You can't change your own role. Make someone else the owner instead.")
            if not c.execute("SELECT 1 FROM access WHERE plan_id = ? AND user_id = ?", (pid, uid)).fetchone():
                raise ApiError(404, "person_not_found", "That person doesn't have access to this plan.")
            c.execute("UPDATE access SET role = ? WHERE plan_id = ? AND user_id = ?", (role, pid, uid))
            if role == "owner":  # transfer ownership; the previous owner becomes an editor
                c.execute("UPDATE access SET role = 'editor' WHERE plan_id = ? AND user_id = ?", (pid, me))
                c.execute("UPDATE plans SET owner_id = ? WHERE id = ?", (uid, pid))
            _, v = self.bump(c, pid, me, lambda d: None)  # re-apply member links/viewer flags
        self.hub.publish(pid, "version", {"version": v, "by": me})
        self.hub.publish(pid, "people", {})
        return 200, {"ok": True, "role": role}

    def remove_person(self, ctx, pid, uid):
        me = ctx.user["id"]
        with self.store.tx() as c:
            self.plan_access(c, pid, me, "owner")
            if uid == me:
                raise ApiError(400, "cannot_remove_self", "You can't remove yourself from a plan you own.")
            if not c.execute("DELETE FROM access WHERE plan_id = ? AND user_id = ?", (pid, uid)).rowcount:
                raise ApiError(404, "person_not_found", "That person doesn't have access to this plan.")
            _, v = self.bump(c, pid, me, lambda d: None)
        self.hub.kick(pid, uid, "revoked", {"reason": "removed"})
        self.hub.publish(pid, "version", {"version": v, "by": me})
        self.hub.publish(pid, "people", {})
        return 200, {"ok": True}

    # ── endpoints: invites ──
    def _invite_json(self, r, creator_name=None):
        now = time.time()
        active = not r["revoked"] and not (r["expires_at"] and r["expires_at"] <= now) and not (r["max_uses"] and r["uses"] >= r["max_uses"])
        return {"id": r["id"], "role": r["role"], "createdAt": r["created_at"],
                "expiresAt": datetime.fromtimestamp(r["expires_at"], timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z") if r["expires_at"] else None,
                "maxUses": r["max_uses"], "uses": r["uses"], "revoked": bool(r["revoked"]), "active": bool(active),
                "createdBy": {"id": r["created_by"], "name": creator_name}}

    def create_invite(self, ctx, pid):
        body = ctx.json()
        role = body.get("role", "editor")
        if role not in ("editor", "viewer"):
            raise ApiError(400, "invalid_role", "Invites can be for editors or viewers.")
        max_uses = body.get("maxUses")
        if max_uses is not None and (not isinstance(max_uses, int) or isinstance(max_uses, bool) or not 1 <= max_uses <= 1000):
            raise ApiError(400, "invalid_max_uses", "maxUses must be between 1 and 1000.")
        days = body.get("days", 14)
        if not isinstance(days, (int, float)) or isinstance(days, bool) or not 0 < days <= 365:
            raise ApiError(400, "invalid_days", "days must be between 1 and 365.")
        token = b64url(secrets.token_bytes(24))
        with self.store.tx() as c:
            acc = self.plan_access(c, pid, ctx.user["id"], "editor")
            if body.get("reuse") is True and max_uses is None:
                old = self._reusable_invite(c, acc, pid, role, ctx.user["id"])
                if old is not None:
                    # Same link + code as before (the token is stored hashed, so the link carries the code instead:
                    # codes are accepted wherever tokens are).
                    out = self._invite_json(old, old["creator"])
                    code = format_join_code(old["code"])
                    out.update(url="%s/#/join/%s" % (self.base_url(ctx), old["code"]), code=code, reused=True)
                    return 200, out
            iid = new_id("inv")
            code = new_join_code(c)
            c.execute("INSERT INTO invites(token_hash, id, plan_id, role, created_by, created_at, expires_at, max_uses, code) VALUES (?,?,?,?,?,?,?,?,?)",
                      (sha256_hex(token), iid, pid, role, ctx.user["id"], now_iso(), int(time.time() + days * 86400), max_uses, code))
            r = c.execute("SELECT * FROM invites WHERE id = ?", (iid,)).fetchone()
        out = self._invite_json(r, ctx.user["name"])
        out.update(token=token, url="%s/#/join/%s" % (self.base_url(ctx), token), code=format_join_code(r["code"]))
        return 201, out

    def _reusable_invite(self, c, acc, pid, role, me):
        """The newest open invite for this trip + role made by an organizer (the owner or a member with the organizer
        role) or by `me`, with a join code, no use limit, and at least a day left. None if there isn't one."""
        doc = json.loads(acc["doc"])
        org_members = {m.get("id") for m in doc.get("members") or [] if isinstance(m, dict) and m.get("role") == "organizer"}
        orgs = {r["user_id"] for r in c.execute("SELECT user_id, role, member_id FROM access WHERE plan_id = ?", (pid,))
                if r["role"] == "owner" or (r["role"] == "editor" and r["member_id"] in org_members)}
        rows = c.execute("SELECT i.*, u.name AS creator FROM invites i LEFT JOIN users u ON u.id = i.created_by "
                         "WHERE i.plan_id = ? AND i.role = ? AND i.revoked = 0 AND i.code IS NOT NULL AND i.max_uses IS NULL "
                         "AND (i.expires_at IS NULL OR i.expires_at > ?) ORDER BY i.created_at DESC LIMIT 50",
                         (pid, role, int(time.time() + 86400))).fetchall()
        orgs.add(me)
        return next((r for r in rows if r["created_by"] in orgs), None)

    def list_invites(self, ctx, pid):
        me = ctx.user["id"]
        with self.store.read() as c:
            row = self.plan_access(c, pid, me, "editor")
            q = "SELECT i.*, u.name AS creator FROM invites i LEFT JOIN users u ON u.id = i.created_by WHERE i.plan_id = ?"
            args = (pid,)
            if row["role"] != "owner":
                q += " AND i.created_by = ?"
                args = (pid, me)
            rows = c.execute(q + " ORDER BY i.created_at DESC LIMIT 200", args).fetchall()
        return 200, {"invites": [self._invite_json(r, r["creator"]) for r in rows]}

    def revoke_invite(self, ctx, token):
        me = ctx.user["id"]
        with self.store.tx() as c:
            inv = c.execute("SELECT * FROM invites WHERE token_hash = ? OR id = ?", (sha256_hex(token), token)).fetchone()
            if not inv:
                raise ApiError(404, "invite_not_found", "That invite doesn't exist.")
            acc = c.execute("SELECT role FROM access WHERE plan_id = ? AND user_id = ?", (inv["plan_id"], me)).fetchone()
            if not acc or not (acc["role"] == "owner" or (acc["role"] == "editor" and inv["created_by"] == me)):
                raise ApiError(404 if not acc else 403, "forbidden", "Only the plan's owner (or whoever made the link) can turn it off.")
            c.execute("UPDATE invites SET revoked = 1 WHERE id = ?", (inv["id"],))
        return 200, {"ok": True}

    def invite_info(self, ctx, token):
        # Failed lookups (wrong codes) are limited per IP so join codes can't be guessed by brute force.
        key = "invite-miss:" + ctx.ip
        wait = self.limiter.retry_after(key, 30, 600)
        if wait:
            raise ApiError(429, "rate_limited", "Too many wrong codes. Try again in a few minutes.", retryAfter=wait)
        with self.store.read() as c:
            try:
                inv = self._active_invite(c, token)
            except ApiError as e:
                if e.status == 404:
                    self.limiter.hit(key)
                raise
            plan = c.execute("SELECT doc FROM plans WHERE id = ?", (inv["plan_id"],)).fetchone()
            doc = json.loads(plan["doc"])
            claimed = {r["member_id"] for r in c.execute("SELECT member_id FROM access WHERE plan_id = ?", (inv["plan_id"],))}
            by = c.execute("SELECT name FROM users WHERE id = ?", (inv["created_by"],)).fetchone()
            already = bool(ctx.user and c.execute("SELECT 1 FROM access WHERE plan_id = ? AND user_id = ?",
                                                  (inv["plan_id"], ctx.user["id"])).fetchone())
        out = {"plan": plan_summary_fields(doc), "invitedBy": {"name": by["name"] if by else None}, "role": inv["role"],
               "members": [{"id": m.get("id"), "name": m.get("name"), "emoji": m.get("emoji"), "color": m.get("color"),
                            "claimed": m.get("id") in claimed} for m in doc.get("members") or []],
               "alreadyMember": already}
        if already:
            out["planId"] = inv["plan_id"]
        return 200, out

    def invite_plan(self, ctx, token):
        """View-only links work without an account: the trip itself (read-only), no emails or account ids.
        `?since=<version>` answers {version, unchanged: true} when nothing changed (cheap polling)."""
        key = "anon-view:" + ctx.ip
        wait = self.limiter.retry_after(key, ANON_VIEW_LIMIT, ANON_VIEW_WINDOW)
        if wait:
            raise ApiError(429, "rate_limited", "Too many requests. Try again in a minute.", retryAfter=wait)
        self.limiter.hit(key)
        with self.store.read() as c:
            inv = self._active_invite(c, token)
            if inv["role"] != "viewer":
                raise ApiError(403, "join_required", "This link is for joining the trip. Sign in or create an account to open it.")
            row = c.execute("SELECT doc, version FROM plans WHERE id = ?", (inv["plan_id"],)).fetchone()
        if not row:
            raise ApiError(404, "plan_not_found", "That trip doesn't exist anymore.")
        if str(ctx.query.get("since", "")) == str(row["version"]):
            return 200, {"version": row["version"], "unchanged": True}
        doc = json.loads(row["doc"])
        for m in doc.get("members") or []:
            if isinstance(m, dict):
                m.pop("userId", None)
                m.pop("email", None)
        return 200, {"plan": doc, "version": row["version"], "role": "viewer"}

    def accept_invite(self, ctx, token):
        body = ctx.json()
        member_id = body.get("memberId")
        if member_id is not None and not isinstance(member_id, str):
            raise ApiError(400, "invalid_member", "memberId must be a string.")
        user = ctx.user
        with self.store.tx() as c:
            inv = self._active_invite(c, token)
            pid = inv["plan_id"]
            acc = c.execute("SELECT role FROM access WHERE plan_id = ? AND user_id = ?", (pid, user["id"])).fetchone()
            if acc:
                if ROLE_RANK[inv["role"]] > ROLE_RANK[acc["role"]]:
                    c.execute("UPDATE access SET role = ? WHERE plan_id = ? AND user_id = ?", (inv["role"], pid, user["id"]))
                    _, v = self.bump(c, pid, user["id"], lambda d: None)  # re-apply viewer flags
                    self.hub.publish(pid, "version", {"version": v, "by": user["id"]})
                    self.hub.publish(pid, "people", {})
                return 200, {"planId": pid, "alreadyMember": True}
            doc = json.loads(c.execute("SELECT doc FROM plans WHERE id = ?", (pid,)).fetchone()["doc"])
            members = doc.get("members") or []
            if member_id:
                if not any(m.get("id") == member_id for m in members):
                    raise ApiError(404, "member_not_found", "That person is no longer in the plan. Pick another, or join as new.")
                if c.execute("SELECT 1 FROM access WHERE plan_id = ? AND member_id = ?", (pid, member_id)).fetchone():
                    raise ApiError(409, "member_claimed", "Someone already signed in as that person. Pick another, or join as new.")
                mid = member_id
            else:
                mid = new_id("m")
            c.execute("INSERT INTO access(plan_id, user_id, role, member_id, created_at) VALUES (?,?,?,?,?)",
                      (pid, user["id"], inv["role"], mid, now_iso()))
            c.execute("UPDATE invites SET uses = uses + 1 WHERE id = ?", (inv["id"],))

            def mutate(d):
                ms = d.setdefault("members", [])
                m = next((x for x in ms if x.get("id") == mid), None)
                taken = {x.get("emoji") for x in ms if x.get("emoji") and x.get("id") != mid}
                if m is None:
                    m = member_from_user(user, mid, {x.get("color") for x in ms}, taken)
                    ms.append(m)
                elif not m.get("emoji") and user["emoji"]:
                    m["emoji"] = free_emoji(taken, user["emoji"])
                log_activity(d, mid, "joined the group", "👋")
            _, v = self.bump(c, pid, user["id"], mutate)
        self.hub.publish(pid, "version", {"version": v, "by": user["id"]})
        self.hub.publish(pid, "people", {})
        return 200, {"planId": pid, "memberId": mid}

    # ── endpoints: history ──
    def history(self, ctx, pid):
        try:
            limit = max(1, min(VERSIONS_KEPT, int(ctx.query.get("limit", "50"))))
        except ValueError:
            limit = 50
        with self.store.read() as c:
            self.plan_access(c, pid, ctx.user["id"])
            rows = c.execute("SELECT v.version, v.created_at, v.user_id, u.name FROM plan_versions v LEFT JOIN users u ON u.id = v.user_id "
                             "WHERE v.plan_id = ? ORDER BY v.version DESC LIMIT ?", (pid, limit)).fetchall()
        return 200, [{"version": r["version"], "at": r["created_at"], "user": {"id": r["user_id"], "name": r["name"]}} for r in rows]

    def history_version(self, ctx, pid, ver):
        with self.store.read() as c:
            self.plan_access(c, pid, ctx.user["id"])
            r = c.execute("SELECT doc, version FROM plan_versions WHERE plan_id = ? AND version = ?", (pid, int(ver))).fetchone()
        if not r:
            raise ApiError(404, "version_not_found", "That version is no longer kept.")
        return 200, {"plan": json.loads(r["doc"]), "version": r["version"]}

    # ── endpoints: live ──
    def presence(self, ctx, pid):
        viewing = ctx.json().get("viewing")
        if viewing is not None and (not isinstance(viewing, str) or len(viewing) > 40):
            viewing = None
        with self.store.read() as c:
            self.plan_access(c, pid, ctx.user["id"])
        online = self.hub.heartbeat(pid, ctx.user["id"], viewing)
        return 200, {"online": online[0], "viewing": online[1]}

    def stream(self, ctx, pid):
        uid = ctx.user["id"]
        with self.store.read() as c:
            row = self.plan_access(c, pid, uid)
        if self.hub.streams_for_user(uid) >= MAX_STREAMS_PER_USER:
            raise ApiError(429, "too_many_streams", "Too many open live connections. Close some tabs.")
        h = ctx.handler
        sub = self.hub.subscribe(pid, uid)
        h.close_connection = True
        try:
            h.send_response(200)
            h.send_header("Content-Type", "text/event-stream; charset=utf-8")
            h.send_header("Cache-Control", "no-cache, no-transform")
            h.send_header("X-Accel-Buffering", "no")
            h.send_header("Connection", "close")
            for cookie in ctx.cookies_out:
                h.send_header("Set-Cookie", cookie)
            h.security_headers()
            h.end_headers()
            h.wfile.write(b"retry: 3000\n\n" + sse("hello", {"version": row["version"], "role": row["role"], "userId": uid}))
            h.wfile.flush()
            h.status_logged = 200
            last_write = time.time()
            sock = h.connection
            while not self.stopping.is_set() and not sub.closed:
                try:
                    msg = sub.q.get(timeout=1.0)
                except queue.Empty:
                    msg = b""
                if msg is None:
                    break
                if not msg:
                    # Detect a client that went away (readable + EOF) so presence updates promptly.
                    r, _, _ = select.select([sock], [], [], 0)
                    if r:
                        try:
                            if not sock.recv(1, socket.MSG_PEEK):
                                break
                        except OSError:
                            break
                    if time.time() - last_write < self.cfg.keepalive:
                        continue
                    msg = b": ping\n\n"
                h.wfile.write(msg)
                h.wfile.flush()
                last_write = time.time()
        except (BrokenPipeError, ConnectionResetError, socket.timeout, OSError):
            pass
        finally:
            self.hub.unsubscribe(sub)
        return None  # response already written

    # ── background ──
    def janitor(self):
        last_db = 0
        while not self.stopping.wait(5):
            try:
                self.hub.sweep()
                if time.time() - last_db > 3600:
                    last_db = time.time()
                    self.limiter.sweep(self.cfg.rate_window)
                    with self.store.tx() as c:
                        c.execute("DELETE FROM sessions WHERE expires_at <= ?", (int(time.time()),))
            except Exception:
                log.exception("janitor error")


# ───────────────────────────── Extension hook ─────────────────────────────


def is_ext_path(path):
    return path == "/api/admin" or path.startswith("/api/admin/") or path == "/api/hotels" or path.startswith("/api/hotels/")


class ExtContext:
    """What an extension module (admin_jobs) gets from the server. Stable surface; see the module docstring."""

    def __init__(self, app):
        self.app = app
        self.config = app.cfg
        self.store = app.store              # .connect() .read() .tx() .write_lock .path .backup(dest)
        self.db_path = app.store.path
        self.write_lock = app.store.write_lock
        self.connect = app.store.connect
        self.hub = app.hub                  # .publish(plan_id, event, data) for plan streams
        self.ApiError = ApiError
        self.project_root = PROJECT_ROOT
        self.data_dir = app.cfg.data_dir
        self.log = logging.getLogger("tripboard.admin")
        self.started_at = app.started_at
        self.version = VERSION
        self.sse = sse                      # sse(event, data) -> bytes, for extension-owned streams
        self.now_iso = now_iso
        self.hash_password = hash_password
        self.public_user = public_user

    def is_admin(self, user):
        return self.app.is_admin(user)

    def current_user(self, handler):
        """The signed-in user row (sqlite3.Row with id, email, name, emoji, color, disabled, ...) or None."""
        c = Ctx(handler, handler.command, "", {}, b"", handler.client_ip())
        self.app.authenticate(c, handler.headers.get("Cookie"))
        return c.user

    def json_response(self, handler, status, payload, headers=None):
        handler._json(status, payload, None, extra_headers=headers)

    def error(self, status, code, message, **extra):
        return ApiError(status, code, message, **extra)

    def allow_signup(self):
        return self.app.allow_signup()

    def set_allow_signup(self, on):
        self.app.set_allow_signup(on)


def load_extension(app):
    if not app.cfg.load_extensions:
        return None
    if SERVER_DIR not in sys.path:
        sys.path.insert(0, SERVER_DIR)
    try:
        import admin_jobs  # noqa: optional
    except ModuleNotFoundError as e:
        if e.name == "admin_jobs":
            return None
        log.exception("admin_jobs failed to import; admin features are off")
        return None
    except Exception:
        log.exception("admin_jobs failed to import; admin features are off")
        return None
    try:
        if hasattr(admin_jobs, "init"):
            admin_jobs.init(ExtContext(app))
    except Exception:
        log.exception("admin_jobs.init failed; admin features are off")
        return None
    log.info("admin extension loaded (admins: %s)", ", ".join(sorted(app.cfg.admin_emails)) or "none: set ADMIN_EMAILS")
    return admin_jobs


def load_guides(app):
    """Live guides/photos (server/guide_providers.py): /api/guide, /api/photos. Optional; None if missing."""
    if not app.cfg.load_guides:
        return None
    if SERVER_DIR not in sys.path:
        sys.path.insert(0, SERVER_DIR)
    try:
        import guide_providers  # noqa: optional
        return guide_providers.init(ExtContext(app))
    except Exception:
        log.exception("guide_providers failed to load; live guides are off")
        return None


def load_flights(app):
    """Live flight options (server/flight_providers.py): /api/flights. Optional; None if missing."""
    if not app.cfg.load_flights:
        return None
    if SERVER_DIR not in sys.path:
        sys.path.insert(0, SERVER_DIR)
    try:
        import flight_providers  # noqa: optional
        return flight_providers.init(ExtContext(app))
    except Exception:
        log.exception("flight_providers failed to load; live flights are off")
        return None


# ───────────────────────────── HTTP layer ─────────────────────────────
MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".avif": "image/avif", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".woff": "font/woff",
    ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json", ".webmanifest": "application/manifest+json",
    ".geojson": "application/geo+json", ".pdf": "application/pdf", ".csv": "text/csv; charset=utf-8",
}
BLOCKED_TOP = {"server", "data-server", "node_modules", "__pycache__"}
BLOCKED_EXT = {".py", ".pyc", ".md", ".sqlite", ".sqlite3", ".db", ".sh", ".env", ".ini", ".cfg", ".toml", ".lock", ".log"}
# Inline handlers used by the app: onerror="this.remove()" (allowed by hash, not 'unsafe-inline').
_HANDLER_HASH = "'sha256-%s'" % base64.b64encode(hashlib.sha256(b"this.remove()").digest()).decode()
CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self' https://unpkg.com 'unsafe-hashes' " + _HANDLER_HASH,
    "style-src 'self' 'unsafe-inline' https://unpkg.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https:",
    "connect-src 'self' https://unpkg.com https://tiles.openfreemap.org https://*.openfreemap.org "
    "https://server.arcgisonline.com https://*.arcgisonline.com https://tile.openstreetmap.org https://photon.komoot.io "
    "https://*.wikipedia.org https://*.wikimedia.org https://*.chasetravel.com https://*.cnxloyalty.com",
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
])


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Tripboard"
    sys_version = ""
    timeout = 120  # idle keep-alive connections are closed after this

    @property
    def app(self):
        return self.server.app

    def trusted_proxy(self):
        tp = self.app.cfg.trust_proxy
        if tp in ("1", "true", "yes", "on"):
            return True
        if tp == "auto":
            return self.client_address[0] in ("127.0.0.1", "::1", "::ffff:127.0.0.1")
        return False

    def client_ip(self):
        if self.trusted_proxy():
            xff = self.headers.get("X-Forwarded-For")
            if xff:
                return xff.split(",")[-1].strip()[:64] or self.client_address[0]
            xri = self.headers.get("X-Real-IP")
            if xri:
                return xri.strip()[:64]
        return self.client_address[0]

    def log_message(self, fmt, *args):
        log.debug("%s %s", self.address_string(), fmt % args)

    def log_request(self, code="-", size="-"):
        pass  # we log in _handle with timing

    def security_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        csp = self.app.cfg.csp
        if csp:
            self.send_header("Content-Security-Policy", csp)

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_PATCH(self):
        self._handle("PATCH")

    def do_DELETE(self):
        self._handle("DELETE")

    def do_OPTIONS(self):
        self._handle("OPTIONS")

    def _read_body(self):
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            self.close_connection = True
            raise ApiError(411, "length_required", "Chunked request bodies are not supported.")
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.close_connection = True
            raise ApiError(400, "bad_length", "Invalid Content-Length.")
        if n < 0:
            self.close_connection = True
            raise ApiError(400, "bad_length", "Invalid Content-Length.")
        if n > self.app.cfg.max_body:
            self._drain(n, self.app.cfg.max_body)
            raise ApiError(413, "too_large", "That's too much data for one request (limit %d MB)." % (self.app.cfg.max_body // (1024 * 1024)))
        return self.rfile.read(n) if n else b""

    def _drain(self, n, limit):
        """Discard an oversized body (up to 4x the limit) so the client can read our 413 instead of a reset."""
        self.close_connection = True
        if 0 < n <= 4 * limit:
            try:
                while n > 0:
                    chunk = self.rfile.read(min(n, 1 << 16))
                    if not chunk:
                        break
                    n -= len(chunk)
            except OSError:
                pass

    def _handle(self, method):
        t0 = time.time()
        self.status_logged = None
        ctx = None
        url = urllib.parse.urlsplit(self.path)
        path = url.path
        try:
            if is_ext_path(path):
                ctx = Ctx(self, method, path, dict(urllib.parse.parse_qsl(url.query)), b"", self.client_ip())
                self._ext(ctx)
            elif self._svc(path) is not None:
                if method not in ("GET", "HEAD"):
                    self._read_body()
                    raise ApiError(405, "method_not_allowed", "Method not allowed.")
                ctx = Ctx(self, method, path, dict(urllib.parse.parse_qsl(url.query)), b"", self.client_ip())
                self.app.authenticate(ctx, self.headers.get("Cookie"))
                if ctx.user is None:
                    raise ApiError(401, "unauthorized", "Please sign in.")
                self._svc(path).handle(self, "GET", path, ctx.query, ctx.user) or self._json(404, {"error": "Unknown API endpoint.", "code": "not_found"}, ctx)
            elif path == "/api" or path.startswith("/api/"):
                body = self._read_body() if method in ("POST", "PUT", "PATCH", "DELETE") else b""
                ctx = Ctx(self, method, path, dict(urllib.parse.parse_qsl(url.query)), body, self.client_ip())
                self._api(ctx)
            else:
                if method not in ("GET", "HEAD"):
                    self._read_body()
                    raise ApiError(405, "method_not_allowed", "Method not allowed.")
                self._static(path, method == "HEAD")
        except ApiError as e:
            self._json(e.status, dict({"error": e.message, "code": e.code}, **e.extra), ctx,
                       extra_headers={"Retry-After": str(e.extra["retryAfter"])} if "retryAfter" in e.extra else None)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            log.error("unhandled error on %s %s\n%s", method, path, traceback.format_exc())
            try:
                self._json(500, {"error": "Something went wrong on the server. Please try again.", "code": "internal"}, ctx)
            except Exception:
                self.close_connection = True
        finally:
            ms = (time.time() - t0) * 1000
            shown = re.sub(r"(/api/invites/)[^/]{6,}", lambda m: m.group(1) + "…", path)
            uid = ctx.user["id"] if ctx is not None and ctx.user is not None else "-"
            lvl = logging.INFO if path.startswith("/api/") else logging.DEBUG
            log.log(lvl, "%s %s %s %s %.0fms user=%s", self.client_ip(), method, shown, self.status_logged or "-", ms, uid)

    def _svc(self, path):
        """The optional GET-only service (live guides, live flights) that owns this path, or None."""
        return next((s for s in (getattr(self.app, "guides", None), getattr(self.app, "flights", None)) if s is not None and s.owns(path)), None)

    def _ext(self, ctx):
        """Extension paths: auth + CSRF checks first (before reading a possibly large body), then delegate."""
        app = self.app
        has_body = ctx.method in ("POST", "PUT", "PATCH", "DELETE")
        try:
            if has_body and self.headers.get("X-Tripboard") != "1":
                raise ApiError(403, "csrf", "Missing X-Tripboard header.")
            app.authenticate(ctx, self.headers.get("Cookie"))
            if ctx.user is None:
                raise ApiError(401, "unauthorized", "Please sign in.")
            is_admin_path = ctx.path.startswith("/api/admin")
            if is_admin_path and not app.is_admin(ctx.user):
                raise ApiError(403, "not_admin", "Admins only. Add your email to ADMIN_EMAILS on the server.")
            if app.ext is None or not hasattr(app.ext, "handle"):
                raise ApiError(404, "not_installed", "This server doesn't have the admin tools installed.")
        except ApiError:
            if has_body:
                self.close_connection = True  # the body was not read
            raise
        if has_body:
            limit = app.cfg.admin_max_body if is_admin_path else app.cfg.max_body
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = -1
            if n > limit or n < 0:
                self._drain(n, limit)
                raise ApiError(413, "too_large", "That's too much data for one request.")
            ctx.body = self.rfile.read(n) if n else b""
        self.status_logged = "ext"
        method = "GET" if ctx.method == "HEAD" else ctx.method
        if not app.ext.handle(self, method, ctx.path, ctx.query, ctx.body, ctx.user):
            raise ApiError(404, "not_found", "Unknown API endpoint.")

    def _api(self, ctx):
        app = self.app
        if ctx.method != "GET" and ctx.method != "HEAD":
            if self.headers.get("X-Tripboard") != "1":
                raise ApiError(403, "csrf", "Missing X-Tripboard header.")
            if ctx.body and not (self.headers.get("Content-Type") or "").lower().startswith("application/json"):
                raise ApiError(415, "json_required", "Send JSON with Content-Type: application/json.")
        method = "GET" if ctx.method == "HEAD" else ctx.method
        allowed = False
        for m, rx, fn, auth in app.routes:
            mt = rx.match(ctx.path)
            if not mt:
                continue
            allowed = True
            if m != method:
                continue
            app.authenticate(ctx, self.headers.get("Cookie"))
            if auth and ctx.user is None:
                raise ApiError(401, "unauthorized", "Please sign in.")
            params = {k: urllib.parse.unquote(v) for k, v in mt.groupdict().items()}
            res = fn(ctx, **params)
            if res is not None:
                status, payload = res
                self._json(status, payload, ctx)
            return
        if allowed:
            raise ApiError(405, "method_not_allowed", "Method not allowed.")
        raise ApiError(404, "not_found", "Unknown API endpoint.")

    def _json(self, status, payload, ctx=None, extra_headers=None):
        data = dumps(payload).encode("utf-8")
        self.status_logged = status
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for cookie in (ctx.cookies_out if ctx is not None else ()):
            self.send_header("Set-Cookie", cookie)
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.security_headers()
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _static(self, path, head):
        root = os.path.realpath(self.app.cfg.static_root)
        try:
            rel = urllib.parse.unquote(path, errors="strict")
        except UnicodeDecodeError:
            raise ApiError(400, "bad_path", "Bad path.")
        if "\x00" in rel or "\\" in rel:
            raise ApiError(404, "not_found", "Not found.")
        parts = [p for p in rel.split("/") if p]
        if not parts:
            parts = ["index.html"]
        data_rel = os.path.relpath(self.app.cfg.data_dir, root)
        blocked = set(BLOCKED_TOP)
        if not data_rel.startswith(".."):
            blocked.add(data_rel.split(os.sep)[0])
        if any(p.startswith(".") for p in parts) or parts[0] in blocked or any(p in ("__pycache__",) for p in parts) \
                or os.path.splitext(parts[-1])[1].lower() in BLOCKED_EXT:
            raise ApiError(404, "not_found", "Not found.")
        full = os.path.realpath(os.path.join(root, *parts))
        if full.startswith(root + os.sep) and os.path.isdir(full) and os.path.isfile(os.path.join(full, "index.html")):
            if not rel.endswith("/"):  # /admin -> /admin/ so relative URLs in the page resolve
                self.status_logged = 301
                self.send_response(301)
                self.send_header("Location", "/" + "/".join(urllib.parse.quote(p) for p in parts) + "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            full = os.path.join(full, "index.html")
        if not full.startswith(root + os.sep) or not os.path.isfile(full):
            raise ApiError(404, "not_found", "Not found.")
        ext = os.path.splitext(full)[1].lower()
        ctype = MIME.get(ext, "application/octet-stream")
        st = os.stat(full)
        etag = '"%x-%x"' % (int(st.st_mtime_ns), st.st_size)
        if self.headers.get("If-None-Match") == etag:
            self.status_logged = 304
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.status_logged = 200
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(st.st_size))
        self.send_header("ETag", etag)
        if ext in (".html", ".js", ".mjs", ".css", ".json", ".webmanifest"):
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=604800")
        self.security_headers()
        self.end_headers()
        if not head:
            with open(full, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 64 * 1024)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128

    def __init__(self, addr, app):
        self.app = app
        if ":" in addr[0]:
            self.address_family = socket.AF_INET6
        super().__init__(addr, Handler)

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError, socket.timeout)):
            return
        log.error("connection error from %s\n%s", client_address, traceback.format_exc())


def make_server(config):
    """Create (but don't start) a server. Returns (httpd, app). Call httpd.serve_forever()."""
    app = App(config)
    app.ext = load_extension(app)
    app.guides = load_guides(app)
    app.flights = load_flights(app)
    httpd = Server((config.host, config.port), app)
    threading.Thread(target=app.janitor, name="janitor", daemon=True).start()
    return httpd, app


def shutdown(httpd, app):
    app.stopping.set()
    app.hub.close_all()
    if app.ext is not None and hasattr(app.ext, "shutdown"):
        try:
            app.ext.shutdown()
        except Exception:
            log.exception("admin_jobs.shutdown failed")
    httpd.shutdown()


# ───────────────────────────── CLI ─────────────────────────────
def cli_create_user(cfg, email, name=None):
    email = email.strip().lower()
    if not EMAIL_RE.match(email):
        sys.exit("Not a valid email address: %s" % email)
    store = Store(cfg.data_dir)
    with store.read() as c:
        existing = c.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
    if name is None and not existing:
        name = input("Name [%s]: " % email.split("@")[0]).strip() or email.split("@")[0]
    while True:
        pw = getpass.getpass("New password for %s: " % email)
        if len(pw) < 8:
            print("Passwords need at least 8 characters.")
            continue
        if getpass.getpass("Repeat password: ") != pw:
            print("Passwords don't match.")
            continue
        break
    h = hash_password(pw)
    with store.tx() as c:
        if existing:
            c.execute("UPDATE users SET pw_hash = ? WHERE id = ?", (h, existing["id"]))
            c.execute("DELETE FROM sessions WHERE user_id = ?", (existing["id"],))
            print("Password updated for %s (existing sessions signed out)." % email)
        else:
            c.execute("INSERT INTO users(id, email, name, emoji, color, pw_hash, created_at) VALUES (?,?,?,?,?,?,?)",
                      (new_id("u"), email, name[:60], secrets.choice(EMOJI), secrets.choice(COLORS), h, now_iso()))
            print("Created user %s." % email)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Tripboard server (static app + JSON API + live sync).")
    ap.add_argument("--create-user", metavar="EMAIL", help="create a user (or reset their password); prompts for the password")
    ap.add_argument("--name", help="display name for --create-user")
    ap.add_argument("--backup", metavar="PATH", help="write a consistent copy of the database to PATH and exit")
    args = ap.parse_args(argv)
    logging.basicConfig(stream=sys.stdout, level=getattr(logging, os.environ.get("LOG_LEVEL", "INFO").upper(), logging.INFO),
                        format="%(asctime)s %(levelname)s %(message)s")
    cfg = Config()
    if args.create_user:
        cli_create_user(cfg, args.create_user, args.name)
        return
    if args.backup:
        dest = os.path.abspath(args.backup)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        Store(cfg.data_dir).backup(dest)
        print("Backed up %s -> %s" % (os.path.join(cfg.data_dir, "tripboard.sqlite3"), dest))
        return
    httpd, app = make_server(cfg)

    def on_signal(signum, frame):
        log.info("signal %s: shutting down", signum)
        threading.Thread(target=shutdown, args=(httpd, app), daemon=True).start()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    host = "localhost" if cfg.host in ("0.0.0.0", "::", "127.0.0.1") else cfg.host
    log.info("Tripboard %s serving %s with data in %s", VERSION, cfg.static_root, cfg.data_dir)
    log.info("signups: %s, secure cookies: %s, public url: %s", "open" if cfg.allow_signup else "invite-only",
             cfg.secure_cookies, cfg.public_url or "(from Host header)")
    print("Tripboard is running at http://%s:%d/  (Ctrl+C to stop)" % (host, httpd.server_address[1]), flush=True)
    try:
        httpd.serve_forever(poll_interval=0.5)
    finally:
        httpd.server_close()
        # Let an in-flight write transaction finish before the interpreter exits.
        if app.store.write_lock.acquire(timeout=10):
            app.store.write_lock.release()
        log.info("stopped")


if __name__ == "__main__":
    main()
