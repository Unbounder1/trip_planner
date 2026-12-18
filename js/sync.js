/* Tripboard online mode: accounts, invites and live sync against the Tripboard server (see SERVER.md).
 *
 * Loaded right after js/group.js. When the page is served over http(s) by the Tripboard server, App.gate (run by
 * App.start before any data loads) signs the person in, loads their plans from the server and returns { seed: false }.
 * From file:// (or a static host without the API) nothing here runs and the app works exactly as before.
 *
 * Public API
 *   App.auth = { user }                          signed-in account { id, email, name, emoji, color } (null when signed out / local)
 *   App.sync.online                              true when talking to a Tripboard server
 *   App.sync.status                              "local" | "saved" | "saving" | "offline" | "auth" | "error"
 *   App.sync.push(planId) / pull(planId)         force a save / fetch the latest copy
 *   App.sync.invite(planId)                      open the Share dialog (invite link + people with access; full UI)
 *   App.sync.createInvite(planId, role) → Promise<{token, url}>   make an invite link ("editor" | "viewer")
 *   App.sync.setAccess(planId, userId, role|null) → Promise       owner: change someone's access / revoke it (null)
 *   App.sync.accountButton() → HTMLElement      avatar button with the account menu (Profile, Sign out)
 *   App.sync.people(planId) → Promise<[{userId,name,email,emoji,color,role,memberId}]>
 *   App.sync.readOnly(planId) → bool             the signed-in person is a viewer of this plan
 *   App.sync.role(planId) → "owner"|"editor"|"viewer"|null
 *   App.sync.presence(planId) → [userId]         who has the plan open right now
 *   App.sync.signOut(), App.sync.editProfile(), App.sync.exploreExample()
 *   App.sync.renderBar(el, plan, {compact})      top-bar slot: presence, save status, account menu
 *                                                (old UI: js/groupbar.js; simple UI: the trip header in js/s/app.js)
 * Bus events: "sync:status" {status}, "sync:presence" {planId, online}, "sync:people" {planId}, "sync:role" {planId, role}
 *
 * Two UIs load this file: the full UI (js/shell.js top bar + js/groupbar.js, routes #/map …) and the simple UI
 * (js/s/*.js, routes #/ and #/trip/<id>, detected by App.sheets). Navigation goes through openTrip()/goHome().
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { $, $$, esc } = U;
  const G = () => App.group;
  const httpMode = /^https?:$/.test(location.protocol);
  const enc = encodeURIComponent;
  const LAST_USER = "tripboard.lastUser";

  const sync = (App.sync = { online: false });
  App.auth = App.auth || { user: null };

  // ───────────────────────────── Which UI is running ─────────────────────────────
  const simple = () => !!App.sheets;                          // js/s/app.js (simple UI) registers App.sheets
  function openTrip(id) {
    if (simple()) { App.router.go("trip", id); return; }
    S.setActive(id); App.router.go("map");
  }
  function goHome() { App.router.go(simple() ? "" : "map"); }
  /** Repaint the bits of chrome that depend on access (role changes, profile updates). */
  function chrome() {
    App.groupBar?.render?.();
    if (simple() && App.shell?.current === "trip") { const p = S.active(); App.shell.renderHeader?.(); if (p) App.plan?.render?.(p); App.sheets?.refresh?.(); }
    else if (simple() && App.shell?.current === "home") { const el = document.getElementById("s-app"); if (el) App.home?.render?.(el); }
  }

  // ───────────────────────────── State ─────────────────────────────
  let M = { plans: {}, deletes: [] };          // persisted per account: { plans: {id: {v, dirty, seq, onServer, role}}, deletes: [{id, role}] }
  let MKEY = null;
  const remote = {};                           // planId → { doc (last server copy), key (stable JSON) }
  const inflight = {};                         // planId → true while a PUT/POST is running
  const timers = {};                           // planId → debounce timer
  let authLost = false, netDown = false, booting = false, started = false, bootCreated = [];
  let presence = { planId: null, online: [] };
  let flash = null;                            // { memberId, until }: "Bea made changes"

  const meta = (id) => M.plans[id] || (M.plans[id] = { v: 0, dirty: false, seq: 0, onServer: false, role: "owner" });
  function loadMeta(uid) {
    MKEY = "tripboard.sync:" + uid;
    try { M = Object.assign({ plans: {}, deletes: [] }, JSON.parse(localStorage.getItem(MKEY) || "{}")); } catch (e) { M = { plans: {}, deletes: [] }; }
  }
  function saveMeta() { if (MKEY) try { localStorage.setItem(MKEY, JSON.stringify(M)); } catch (e) { /* storage full: core already warns */ } }

  /** JSON with sorted keys, so two copies of the same plan compare equal regardless of key order. */
  const stable = (o) => JSON.stringify(o, (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort().reduce((a, x) => ((a[x] = v[x]), a), {}) : v));
  const normCopy = (doc) => App.model.normalizePlan(U.clone(doc));
  function setRemote(id, doc) { const d = normCopy(doc); remote[id] = { doc: d, key: stable(d) }; }

  // ───────────────────────────── HTTP ─────────────────────────────
  async function api(method, path, body, { keepalive = false } = {}) {
    const opts = { method, credentials: "same-origin", headers: { Accept: "application/json" }, keepalive };
    if (method !== "GET") { opts.headers["X-Tripboard"] = "1"; opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body ?? {}); }
    let res;
    try { res = await fetch(path, opts); }
    catch (e) { const err = new Error("Can't reach the server. Check your connection and try again."); err.network = true; throw err; }
    let data = null;
    try { data = await res.json(); } catch (e) { /* empty or non-JSON body */ }
    if (!res.ok) {
      const err = new Error(data?.error || (res.status >= 500 ? "The server had a problem. Please try again in a moment." : `Something went wrong (${res.status}).`));
      err.status = res.status; err.code = data?.code; err.data = data;
      if (res.status >= 500 && !data) err.network = true;   // proxy in front of a stopped server
      throw err;
    }
    return data || {};
  }

  // ───────────────────────────── Status ─────────────────────────────
  function computeStatus() {
    if (!sync.online) return "local";
    if (authLost) return "auth";
    if (netDown) return "offline";
    const ms = Object.entries(M.plans);
    if (ms.some(([, m]) => m.error)) return "error";
    if (ms.some(([id, m]) => inflight[id] || m.dirty || (!m.onServer && S.get(id)))) return "saving";
    return "saved";
  }
  Object.defineProperty(sync, "status", { get: computeStatus, enumerable: true });
  let lastStatus = null;
  function setStatus() {
    const s = computeStatus();
    if (s !== lastStatus) { lastStatus = s; App.emit("sync:status", { status: s }); }
    paintStatus();
  }

  // ───────────────────────────── Gate (sign-in + initial load) ─────────────────────────────
  if (httpMode) App.gate = gate;

  async function gate() {
    let health = "down";
    try { const r = await fetch("/api/health", { credentials: "same-origin", cache: "no-store" }); health = r.ok && (await r.json().catch(() => null))?.ok ? "ok" : r.status >= 500 ? "down" : "absent"; }
    catch (e) { health = "down"; }
    const last = readLastUser();
    if (health === "absent" || (health === "down" && !last)) { localNote(); return {}; }

    sync.online = true;
    if (health === "down") {
      // Server unreachable but this browser was signed in: open the cached copy and sync when it's back.
      enterAccount(last);
      netDown = true;
      S.load({ seed: false });
      startProbe();
      booting = true;
      return { seed: false };
    }

    let user = null;
    try { user = (await api("GET", "/api/me")).user; } catch (e) { if (e.status !== 401) console.warn("me failed", e); }
    let joined = null;
    // Invite link → landing; "Not now" → sign-in page, which goes back to the invite if the link is opened again.
    for (;;) {
      const token = joinToken();
      if (token) {
        const r = await joinScreen(token, user);
        if (r.view && !user) { const ok = await startAnon(r.view); if (ok) return ok; continue; }
        user = r.user || user; joined = r.planId || null;
        if (joined && r.joined !== false) noticeFor = joined;     // "You joined … You're a traveler: …" once the trip is open
        if (simple()) App.router.replace(joined ? "trip" : "", joined); else App.router.replace("map");
      } else if (!user && simple() && localStorage.getItem(ANON_KEY)) {
        const ok = await startAnon(localStorage.getItem(ANON_KEY), { resume: true });   // reload while viewing without an account
        if (ok) return ok;
      }
      if (user) break;
      user = await welcomeScreen();                            // null: an invite link was opened meanwhile
      if (user) break;
    }
    localStorage.removeItem(ANON_KEY);
    enterAccount(user);

    let count = 0;
    for (;;) {
      try { count = await loadAll(joined); break; }
      catch (e) {
        if (e.status === 401) { user = await welcomeScreen(); enterAccount(user); continue; }
        await problemScreen(e.message || "Couldn't load your trips.");
      }
    }
    if (!count && !simple()) {                               // simple UI: Home's empty state offers the same two choices
      const choice = await homeScreen(user);
      if (choice && choice !== "new") await loadAll(choice);
    }
    closeScreen();
    booting = true;
    return { seed: false };
  }

  function enterAccount(user) {
    App.auth.user = user;
    sync.online = true;
    rememberUser(user);
    S.useNamespace(user.id);
    loadMeta(user.id);
  }
  function readLastUser() { try { return JSON.parse(localStorage.getItem(LAST_USER) || "null"); } catch (e) { return null; } }
  function rememberUser(u) { try { localStorage.setItem(LAST_USER, JSON.stringify({ id: u.id, email: u.email, name: u.name, emoji: u.emoji, color: u.color })); } catch (e) { /* ignore */ } }
  function joinToken() { const m = location.hash.match(/^#\/?join\/([^/?#]+)/); return m ? decodeURIComponent(m[1]) : null; }
  function localNote() {
    if (!httpMode || sessionStorage.getItem("tb.localNote")) return;
    sessionStorage.setItem("tb.localNote", "1");
    App.on("boot", () => setTimeout(() => App.ui?.toast?.("Working offline: changes are saved on this device."), 600));
  }

  /** Fetch every plan this account can open and hand them to the store (keeping unsynced local edits). */
  async function loadAll(preferId) {
    const { plans: list = [] } = await api("GET", "/api/plans");
    const full = await Promise.all(list.map((it) => api("GET", `/api/plans/${enc(it.id)}`).catch((e) => { if (e.status === 401) throw e; return null; })));
    S.load({ seed: false });                                  // cached copy (unsynced edits + prefs)
    const cachedOrder = S.plans().map((p) => p.id), cachedActive = S.active()?.id;
    const deleting = new Set(M.deletes.map((d) => d.id));
    const out = [];
    full.forEach((r) => {
      if (!r?.plan || deleting.has(r.plan.id)) return;
      const id = r.plan.id, m = meta(id), local = S.get(id);
      m.onServer = true; m.role = r.role || m.role; delete m.error;
      setRemote(id, r.plan);
      if (local && m.dirty && m.role !== "viewer") out.push(local);      // pushed (and merged) right after boot
      else { m.v = r.version; m.dirty = false; out.push(r.plan); }
    });
    S.plans().forEach((p) => { const m = M.plans[p.id]; if (m && !m.onServer && !out.includes(p)) out.push(p); });   // created offline
    const keep = new Set(out.map((p) => p.id));
    Object.keys(M.plans).forEach((id) => { if (!keep.has(id) && !deleting.has(id)) delete M.plans[id]; });
    saveMeta();
    const rank = (id) => { const i = cachedOrder.indexOf(id); return i < 0 ? 1e6 + list.findIndex((x) => x.id === id) : i; };
    const rootRank = (p) => rank(p.variantOf && out.some((x) => x.id === p.variantOf) ? p.variantOf : p.id) + (p.variantOf ? 0.5 : 0);
    out.sort((a, b) => rootRank(a) - rootRank(b) || rank(a.id) - rank(b.id));
    S.replaceAll(out, preferId || cachedActive);
    return out.length;
  }

  // After the store has loaded: drop plans group.js auto-created during boot (sample variants), then start syncing.
  App.on("boot", () => {
    if (!sync.online) return;
    booting = false; started = true;
    bootCreated.forEach((id) => { if (!M.plans[id]?.onServer) { delete M.plans[id]; S.forget(id); } });
    bootCreated = [];
    installWrappers();
    setStatus();
    if (netDown) return;
    afterConnect();
    nameMySeat();
    if (noticeFor) { const id = noticeFor; noticeFor = null; setTimeout(() => announceJoin(id), 300); }
  });
  function afterConnect() {
    Object.keys(M.plans).forEach((id) => { const m = M.plans[id]; if (!S.get(id)) return; if (!m.onServer) createOnServer(id); else if (m.dirty) push(id); });
    processDeletes();
    connectStream();
  }

  // ───────────────────────────── Sync engine ─────────────────────────────
  App.on("plan:created", (plan) => {
    if (!sync.online || !plan?.id) return;
    if (!started) { bootCreated.push(plan.id); return; }
    const m = meta(plan.id); Object.assign(m, { onServer: false, dirty: true, role: "owner", v: 0 }); saveMeta(); setStatus();
    setTimeout(() => createOnServer(plan.id), 60);           // let the caller finish setting it up (e.g. createVariant)
  });
  App.on("plan:changed", ({ plan, reason } = {}) => {
    if (!sync.online || !plan || reason === "remote" || !started) return;
    const m = M.plans[plan.id]; if (!m) return;
    if (m.role === "viewer") return blockViewer(plan.id);
    m.seq++; m.dirty = true; delete m.error; saveMeta(); setStatus();
    if (m.onServer) schedulePush(plan.id);
  });
  App.on("plan:deleted", (plan) => {
    if (!sync.online || !plan?.id) return;
    const m = M.plans[plan.id];
    if (!m) return;
    if (!m.onServer) { delete M.plans[plan.id]; saveMeta(); setStatus(); return; }
    M.deletes = M.deletes.filter((d) => d.id !== plan.id).concat({ id: plan.id, role: m.role, at: Date.now() });
    saveMeta();
    setTimeout(processDeletes, 7000);                          // the shell offers "Undo" for a few seconds
  });
  App.on("plan:switched", () => { if (sync.online && started) connectStream(); });

  function schedulePush(id, ms = 600) { clearTimeout(timers[id]); timers[id] = setTimeout(() => push(id), ms); }

  async function createOnServer(id) {
    const m = M.plans[id], p = S.get(id);
    if (!m || m.onServer) return;
    if (!p) { delete M.plans[id]; saveMeta(); return; }
    if (inflight[id] || netDown || authLost) return;
    inflight[id] = true; setStatus();
    const seq0 = m.seq;
    try {
      // Tell the server which member is me (a copy keeps my own seat; everyone else stays a guest).
      const claim = p.members?.find((x) => x.userId && x.userId === App.auth.user?.id)?.id;
      const r = await api("POST", "/api/plans", claim ? { plan: p, claimMemberId: claim } : { plan: p });
      netOk();
      const newId = r.plan.id;
      let doc = r.plan;
      if (m.seq !== seq0) {
        // Keep edits made while the upload was in flight, including people added meanwhile: take the server's view of
        // members it knows (account links, roles) and keep local-only members, instead of replacing the whole list.
        const local = U.clone(S.get(id) || r.plan), srv = new Map((r.plan.members || []).map((x) => [x.id, x]));
        const members = (local.members || []).map((x) => (srv.has(x.id) ? { ...x, ...srv.get(x.id) } : x));
        (r.plan.members || []).forEach((x) => { if (!members.some((y) => y.id === x.id)) members.push(x); });
        doc = { ...local, id: newId, members };
      }
      if (newId !== id) moveId(id, newId);
      const nm = meta(newId);
      Object.assign(nm, { onServer: true, v: r.version, role: "owner", dirty: m.seq !== seq0 });
      delete nm.error;
      setRemote(newId, r.plan);
      if (S.get(newId)) S.replacePlan(doc, { silent: false });
      saveMeta();
      if (nm.dirty) schedulePush(newId, 0);
      if (S.active()?.id === newId) connectStream();
    } catch (e) { handleError(e, id); }
    finally { inflight[id] = false; setStatus(); }
  }

  /** The server gave a new plan a different id: re-key it locally (store, prefs, variants, sync state). */
  function moveId(oldId, newId) {
    const local = S.get(oldId);
    M.plans[newId] = { ...M.plans[oldId] }; delete M.plans[oldId];
    if (local) {
      S.replacePlan({ ...U.clone(local), id: newId }, { silent: true });
      if (S.active()?.id === oldId) S.setActive(newId);
      S.forget(oldId);
    }
    ["group.suggest", "group.me"].forEach((k) => { const all = S.prefs()[k]; if (all && oldId in all) { S.setPref(k, { ...all, [newId]: all[oldId] }); } });
    S.plans().filter((p) => p.variantOf === oldId).forEach((p) => {
      S.replacePlan({ ...U.clone(p), variantOf: newId }, { silent: true });
      const vm = M.plans[p.id]; if (vm) { vm.dirty = true; vm.seq++; if (vm.onServer) schedulePush(p.id); }
    });
  }

  async function push(id, { keepalive = false } = {}) {
    clearTimeout(timers[id]);
    const m = M.plans[id], p = S.get(id);
    if (!m || !p) return;
    if (!m.onServer) return createOnServer(id);
    if (m.role === "viewer" || authLost) return;
    if (inflight[id]) { m.again = true; return; }
    if (remote[id] && stable(p) === remote[id].key) { m.dirty = false; saveMeta(); setStatus(); return; }
    if (netDown && !keepalive) { setStatus(); return; }
    inflight[id] = true; setStatus();
    const seq0 = m.seq, base = m.v;
    try {
      const r = await api("PUT", `/api/plans/${enc(id)}`, { base, plan: p }, { keepalive });
      netOk();
      const newer = m.seq !== seq0;
      setRemote(id, r.plan);
      if (!newer) {
        m.v = r.version; m.dirty = false;
        // Only replace when others' changes were merged in: replacing clears undo history.
        if (r.merged && stable(S.get(id)) !== remote[id].key) S.replacePlan(r.plan, { silent: false });
      } else if (!r.merged) {
        m.v = r.version;                                       // the server stored exactly what we sent; newer edits sit on top
      }                                                        // merged + newer edits: keep the old base so the re-send merges again
      delete m.error;
    } catch (e) { handleError(e, id); }
    finally {
      inflight[id] = false; saveMeta(); setStatus();
      if (M.plans[id] && !netDown && !authLost && m.role !== "viewer" && !m.error) {
        if (m.dirty || m.again) { m.again = false; schedulePush(id, m.dirty && m.seq !== seq0 ? 300 : 0); }
        else if ((m.latest || 0) > m.v) pull(id);
      }
    }
  }

  async function pull(id) {
    const m = M.plans[id];
    if (!m?.onServer || authLost) return;
    if (inflight[id]) { m.again = true; return; }
    if (m.dirty && m.role !== "viewer") return push(id);
    const seq0 = m.seq;
    try {
      const r = await api("GET", `/api/plans/${enc(id)}`);
      netOk();
      const roleChanged = r.role && r.role !== m.role;
      m.role = r.role || m.role;
      if (m.seq !== seq0 || m.dirty || inflight[id]) { if (m.role !== "viewer") schedulePush(id, 0); return; }
      setRemote(id, r.plan);
      if (r.version !== m.v || stable(S.get(id)) !== remote[id].key) { m.v = r.version; S.replacePlan(r.plan, { silent: false }); }
      if (roleChanged) { chrome(); App.ui?.toast?.(m.role === "viewer" ? "You can now only view this trip" : "You can now suggest changes and vote"); }
      saveMeta(); setStatus();
    } catch (e) { handleError(e, id); }
  }

  function handleError(e, id) {
    const m = M.plans[id];
    if (e.network || e.status === 429 || (e.status >= 500)) { goOffline(); return; }
    if (e.status === 401) { sessionExpired(); return; }
    if (e.status === 403) { if (m) { m.role = "viewer"; m.dirty = false; } saveMeta(); revert(id); toastOnce("ro", "You can only view this trip"); chrome(); return; }
    if (e.status === 404) { gone(id); return; }
    if (e.status === 409 && e.data?.plan) {
      const mine = S.get(id) ? U.clone(S.get(id)) : null;
      if (m) { m.v = e.data.version; m.dirty = false; }
      setRemote(id, e.data.plan); S.replacePlan(e.data.plan, { silent: false });
      App.ui?.toast?.("This trip changed a lot while you were away, so we loaded the latest version.", mine ? { ms: 9000, action: { label: "Keep my copy", fn: () => keepCopy(mine) } } : {});
      return;
    }
    if (m) m.error = e.message;
    toastOnce("err:" + id, `Couldn't save “${S.get(id)?.name || "this trip"}”: ${e.message}`);
  }
  function keepCopy(doc) {
    doc.name = `${doc.name} (my copy)`; delete doc.variantOf;
    (doc.members || []).forEach((x) => delete x.userId);
    const p = S.import(JSON.stringify({ plan: doc }));
    App.ui?.toast?.(`Saved your version as “${p.name}”`);
  }
  function gone(id) {
    const p = S.get(id), m = M.plans[id];
    const lost = p && m?.dirty ? U.clone(p) : null;
    delete M.plans[id]; saveMeta();
    if (p) {
      S.forget(id);
      App.ui?.toast?.(`“${p.name}” is no longer shared with you.`, lost ? { ms: 9000, action: { label: "Keep a copy", fn: () => keepCopy(lost) } } : {});
    }
    setStatus();
  }
  function revert(id) { if (remote[id]) S.replacePlan(U.clone(remote[id].doc), { silent: false }); }
  let lastBlock = 0;
  function blockViewer(id) {
    revert(id);
    if (Date.now() - lastBlock > 3500) { lastBlock = Date.now(); App.ui?.toast?.("You can only view this trip"); }
  }
  const toasted = {};
  function toastOnce(key, msg) { if (toasted[key] && Date.now() - toasted[key] < 15000) return; toasted[key] = Date.now(); App.ui?.toast?.(msg, { ms: 5000 }); }

  async function processDeletes() {
    if (netDown || authLost) return;
    for (const d of [...M.deletes]) {
      if (S.get(d.id)) { M.deletes = M.deletes.filter((x) => x !== d); continue; }     // undone
      if (Date.now() - (d.at || 0) < 6000) { setTimeout(processDeletes, 6500); continue; }
      try {
        if (d.role === "owner") await api("DELETE", `/api/plans/${enc(d.id)}`);
        else await api("POST", `/api/plans/${enc(d.id)}/leave`);
      } catch (e) {
        if (e.network || e.status >= 500) { goOffline(); return; }
        if (e.status === 401) { sessionExpired(); return; }
      }
      M.deletes = M.deletes.filter((x) => x !== d); delete M.plans[d.id];
    }
    saveMeta(); setStatus();
  }

  // ───────────────────────────── Connectivity ─────────────────────────────
  let probeTimer = null, probeDelay = 2000;
  function goOffline() { if (!netDown) { netDown = true; setStatus(); } startProbe(); }
  function netOk() { if (netDown) { netDown = false; probeDelay = 2000; clearTimeout(probeTimer); probeTimer = null; setStatus(); } }
  function startProbe() {
    if (probeTimer) return;
    probeTimer = setTimeout(async () => {
      probeTimer = null;
      try { const r = await fetch("/api/health", { cache: "no-store", credentials: "same-origin" }); if (!r.ok) throw new Error(); }
      catch (e) { probeDelay = Math.min(30000, probeDelay * 2); return startProbe(); }
      probeDelay = 2000;
      await reconnect();
    }, probeDelay);
  }
  async function reconnect() {
    try { const me = await api("GET", "/api/me"); if (me.user.id !== App.auth.user?.id) { location.reload(); return; } updateUser(me.user); }
    catch (e) { if (e.status === 401) { netDown = false; sessionExpired(); return; } if (e.network) { netDown = true; return startProbe(); } }
    netDown = false; setStatus();
    await reconcile();
    afterConnect();
  }
  window.addEventListener("online", () => { if (sync.online && netDown) { probeDelay = 500; clearTimeout(probeTimer); probeTimer = null; startProbe(); } });
  window.addEventListener("offline", () => { if (sync.online) goOffline(); });

  /** Bring the local list in line with the server after being offline or signed out. */
  async function reconcile() {
    let list;
    try { list = (await api("GET", "/api/plans")).plans || []; } catch (e) { return handleError(e, null); }
    const ids = new Set(list.map((x) => x.id));
    S.plans().forEach((p) => { const m = M.plans[p.id]; if (m?.onServer && !ids.has(p.id)) gone(p.id); });
    for (const it of list) {
      if (M.deletes.some((d) => d.id === it.id)) continue;
      const m = M.plans[it.id];
      if (!S.get(it.id) || !m) {
        try { const r = await api("GET", `/api/plans/${enc(it.id)}`); Object.assign(meta(it.id), { onServer: true, v: r.version, role: r.role, dirty: false }); setRemote(it.id, r.plan); S.replacePlan(r.plan, { silent: false }); } catch (e) { /* next time */ }
        continue;
      }
      m.role = it.role || m.role;
      if (m.dirty && m.role !== "viewer") push(it.id); else if (it.version !== m.v) pull(it.id);
    }
    saveMeta();
  }

  // Last-chance save when the tab closes (the local copy is kept either way and syncs on next visit).
  function flushOnExit() {
    if (!sync.online || netDown || authLost) return;
    Object.entries(M.plans).forEach(([id, m]) => {
      const p = S.get(id);
      if (!p || !m.onServer || !m.dirty || inflight[id] || m.role === "viewer") return;
      const body = JSON.stringify({ base: m.v, plan: p });
      if (body.length < 60000) push(id, { keepalive: true });
    });
  }
  window.addEventListener("pagehide", flushOnExit);
  window.addEventListener("beforeunload", flushOnExit);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushOnExit(); else if (sync.online && started && App.auth.user) { connectStream(); const id = S.active()?.id; if (id) pull(id); } });

  // ───────────────────────────── Live updates (SSE) ─────────────────────────────
  let es = null, esPlan = null, esDelay = 1000, esTimer = null;
  function closeStream() { clearTimeout(esTimer); if (es) { es.close(); es = null; } esPlan = null; setPresence(null, []); }
  function connectStream() {
    if (!sync.online || authLost || !window.EventSource) return;
    const id = S.active()?.id;
    if (id && esPlan === id && es && es.readyState !== 2) return;
    closeStream();
    if (!id || !M.plans[id]?.onServer || netDown) return;
    esPlan = id;
    const src = (es = new EventSource(`/api/plans/${enc(id)}/stream`));
    src.onopen = () => { esDelay = 1000; netOk(); };
    src.addEventListener("hello", (ev) => { let d; try { d = JSON.parse(ev.data); } catch (e) { return; } const m = M.plans[id]; if (!m) return;
      if (d.role && d.role !== m.role) { m.role = d.role; saveMeta(); chrome(); }
      m.latest = Math.max(m.latest || 0, d.version || 0);
      if (inflight[id]) m.again = true; else if (m.dirty && m.role !== "viewer") push(id); else if (d.version !== m.v) pull(id); });
    src.addEventListener("people", () => { pull(id); App.emit("sync:people", { planId: id }); });
    src.addEventListener("deleted", () => { if (src === es) closeStream(); const n = S.get(id)?.name; delete M.plans[id]; saveMeta(); if (S.get(id)) { S.forget(id); App.ui?.toast?.(`“${n}” was deleted by its organizer.`); } setStatus(); });
    src.addEventListener("revoked", (ev) => { let d = {}; try { d = JSON.parse(ev.data); } catch (e) { /* */ } if (src === es) closeStream(); if (d.reason !== "left") gone(id); });
    src.addEventListener("version", (ev) => { let d; try { d = JSON.parse(ev.data); } catch (e) { return; } onRemoteVersion(id, d); });
    src.addEventListener("presence", (ev) => { let d; try { d = JSON.parse(ev.data); } catch (e) { return; } setPresence(id, d.online || []); });
    src.onerror = () => {
      if (src !== es) return;
      if (src.readyState === 2) {                              // closed for good (401/403/404 or server gone): retry with backoff
        es = null; esPlan = null;
        clearTimeout(esTimer);
        esTimer = setTimeout(async () => {
          try { await api("GET", "/api/me"); } catch (e) { if (e.status === 401) return sessionExpired(); if (e.network) return goOffline(); }
          connectStream(); pull(id);
        }, esDelay);
        esDelay = Math.min(30000, esDelay * 2);
      }
    };
  }
  function onRemoteVersion(id, { version, by } = {}) {
    const m = M.plans[id]; if (!m || !version) return;
    m.latest = Math.max(m.latest || 0, version);
    if (version <= m.v) return;
    if (inflight[id]) { m.again = true; return; }
    const mine = by && by === App.auth.user?.id;
    (m.dirty && m.role !== "viewer" ? push(id) : pull(id)).then(() => {
      if (mine || !by) return;
      const who = G().members(S.get(id)).find((x) => x.userId === by);
      if (who) { flash = { memberId: who.id, until: Date.now() + 4500 }; paintStatus(); setTimeout(paintStatus, 4600); }
    });
  }
  function setPresence(planId, online) {
    presence = { planId, online: [...new Set(online)] };
    App.emit("sync:presence", { planId, online: presence.online });
    paintPresence();
  }

  // ───────────────────────────── Session expiry ─────────────────────────────
  function sessionExpired() {
    if (authLost) return;
    authLost = true; closeStream(); setStatus();
    let b = $("#sy-auth-banner");
    if (!b) {
      b = U.h(`<div id="sy-auth-banner" role="alert"><span class="sy-dot"></span><span><b>You've been signed out.</b> Your changes are kept on this device.</span><button class="tb-btn sm primary">Sign in again</button></div>`);
      document.body.appendChild(b);
      $("button", b).onclick = reauth;
    }
    requestAnimationFrame(() => b.classList.add("in"));
  }
  function reauth() {
    const u = App.auth.user || readLastUser() || {};
    const ov = overlay(`<div class="sy-card sy-narrow"><button class="tb-icon-btn sy-x" aria-label="Close">✕</button><div class="sy-head"><div class="sy-logo">🧭</div><h2>Sign in again</h2><p class="tb-muted">Your session ended. Nothing you changed is lost.</p></div></div>`, { modal: true });
    $(".sy-x", ov.el).onclick = ov.close;
    const form = authForm({ mode: "signin", email: u.email, lockMode: true, onAuthed: async (user) => {
      if (u.id && user.id !== u.id) { location.reload(); return; }
      ov.close(); authLost = false; updateUser(user);
      $("#sy-auth-banner")?.remove();
      setStatus(); await reconcile(); afterConnect();
      App.ui?.toast?.("Welcome back: everything is synced");
    } });
    $(".sy-card", ov.el).appendChild(form.el); form.focus();
  }

  // ───────────────────────────── Full-page screens ─────────────────────────────
  let screenEl = null;
  function screen(html) {
    if (!screenEl) { screenEl = U.h(`<div id="sy-screen" class="sy-screen"></div>`); document.body.appendChild(screenEl); requestAnimationFrame(() => screenEl.classList.add("in")); }
    screenEl.innerHTML = html;
    return screenEl;
  }
  function closeScreen() { const el = screenEl; screenEl = null; if (!el) return; el.classList.add("out"); setTimeout(() => el.remove(), 250); }
  /** Overlay card above the running app (re-auth, runtime invite). */
  function overlay(html, { modal = false } = {}) {
    const el = U.h(`<div class="sy-screen sy-overlay ${modal ? "sy-dim" : ""}">${html}</div>`);
    document.body.appendChild(el); requestAnimationFrame(() => el.classList.add("in"));
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    const close = () => { document.removeEventListener("keydown", onKey); el.classList.add("out"); setTimeout(() => el.remove(), 220); };
    return { el, close };
  }

  const PHOTOS = [["Victoria Peak", "Hong Kong"], ["harbin", "Harbin"], ["wulingyuan", "Zhangjiajie"], ["shanghai", "Shanghai"]];
  function collage() {
    const imgs = PHOTOS.map(([k, label]) => [App.data.placeImage(k), label]).filter(([src]) => src);
    if (!imgs.length) return `<div class="sy-collage sy-collage-empty"><span>🗺️</span></div>`;
    return `<div class="sy-collage">${imgs.map(([src, label], i) => `<figure class="c${i}"><img src="${esc(src)}" alt="" loading="eager" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('broken')"><figcaption>${esc(label)}</figcaption></figure>`).join("")}</div>`;
  }

  function welcomeScreen() {
    return new Promise((resolve) => {
      // Re-opening an invite link in this tab (after "Not now") shows the invite again.
      const onHash = () => { if (joinToken()) { window.removeEventListener("hashchange", onHash); resolve(null); } };
      window.addEventListener("hashchange", onHash);
      const el = screen(`<div class="sy-card sy-welcome">${collage()}<div class="sy-pane">
        <div class="sy-brand"><span>🧭</span> Tripboard</div>
        <p class="sy-pitch">${simple() ? "Plan a trip together: where you'll stay, what you'll do each day and what it costs." : "Plan trips with friends: one map, one calendar, and everyone's ideas in one place."}</p>
        <div class="sy-form-slot"></div></div></div>`);
      // A trip link (#/trip/…) means you've been here before, as does an account remembered on this browser: Sign in.
      const returning = !!localStorage.getItem(LAST_USER) || /^#\/?trip\//.test(location.hash);
      const form = authForm({ mode: returning ? "signin" : "signup", email: readLastUser()?.email, onAuthed: (u) => { window.removeEventListener("hashchange", onHash); resolve(u); } });
      $(".sy-form-slot", el).appendChild(form.el); form.focus();
    });
  }
  function problemScreen(message) {
    return new Promise((resolve) => {
      const el = screen(`<div class="sy-card sy-narrow"><div class="sy-head"><div class="sy-logo">🌥️</div><h2>Couldn't load your trips</h2><p class="tb-muted">${esc(message)}</p></div><button class="tb-btn primary sy-wide">Try again</button></div>`);
      $("button", el).onclick = () => { screen(`<div class="sy-card sy-narrow"><div class="sy-loading"><span class="sy-spin"></span>Loading your trips…</div></div>`); resolve(); };
    });
  }

  /** Sign-in / create-account form. opts: { mode, email, name, lockMode, labels: {signin, signup}, onAuthed(user) → may be async } */
  function authForm(opts = {}) {
    let mode = opts.mode || "signin";
    const labels = { signin: "Sign in", signup: "Create account", ...(opts.labels || {}) };
    const pwId = U.uid("pw");
    const el = U.h(`<form class="sy-auth" novalidate>
      ${opts.lockMode ? "" : `<div class="sy-tabs" role="tablist"><button type="button" role="tab" data-tab="signin">Sign in</button><button type="button" role="tab" data-tab="signup">Create account</button></div>`}
      <label class="tb-field sy-only-up"><span>Your name</span><input class="tb-input" name="name" data-testid="auth-name" autocomplete="name" placeholder="What friends call you" value="${esc(opts.name || "")}"></label>
      <label class="tb-field"><span>Email</span><input class="tb-input" name="email" data-testid="auth-email" type="email" autocomplete="email" inputmode="email" placeholder="you@example.com" value="${esc(opts.email || "")}"></label>
      <div class="tb-field"><label class="tb-lbl" for="${pwId}">Password</label><span class="sy-pw"><input class="tb-input" id="${pwId}" name="password" data-testid="auth-password" type="password" autocomplete="current-password" aria-describedby="${pwId}-hint"><button type="button" class="sy-eye" aria-label="Show password" aria-pressed="false">Show</button></span><small class="sy-hint sy-only-up" id="${pwId}-hint">At least 8 characters</small></div>
      <div class="sy-err" role="alert" hidden></div>
      <button class="tb-btn primary sy-submit sy-wide" type="submit" data-testid="auth-submit"></button>
      <p class="sy-note sy-only-in">Forgot your password? Ask the person who runs this Tripboard server to reset it.</p>
    </form>`);
    const f = (n) => el.elements[n], err = $(".sy-err", el), submit = $(".sy-submit", el);
    const setMode = (m) => {
      mode = m; el.dataset.mode = m;
      $$("[data-tab]", el).forEach((b) => { b.classList.toggle("on", b.dataset.tab === m); b.setAttribute("aria-selected", b.dataset.tab === m); });
      submit.textContent = labels[m];
      f("password").autocomplete = m === "signup" ? "new-password" : "current-password";
      showErr(null);
    };
    const showErr = (msg, field, extra) => {
      $$(".tb-input", el).forEach((i) => i.removeAttribute("aria-invalid"));
      err.hidden = !msg; err.innerHTML = msg ? esc(msg) + (extra || "") : "";
      if (field) { f(field).setAttribute("aria-invalid", "true"); f(field).focus(); }
      $("[data-switch]", err)?.addEventListener("click", () => { setMode("signin"); f("password").focus(); });
    };
    $$("[data-tab]", el).forEach((b) => (b.onclick = () => { setMode(b.dataset.tab); (mode === "signup" && !f("name").value ? f("name") : !f("email").value ? f("email") : f("password")).focus(); }));
    const eye = $(".sy-eye", el);
    eye.onclick = () => { const show = f("password").type === "password"; f("password").type = show ? "text" : "password"; eye.textContent = show ? "Hide" : "Show"; eye.setAttribute("aria-pressed", show); eye.setAttribute("aria-label", show ? "Hide password" : "Show password"); f("password").focus(); };
    el.addEventListener("input", (e) => { if (!err.hidden) { e.target.removeAttribute("aria-invalid"); } });
    el.onsubmit = async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      const name = f("name").value.trim(), email = f("email").value.trim(), password = f("password").value;
      if (mode === "signup" && !name) return showErr("Please add your name so friends know who you are.", "name");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showErr("That email doesn't look quite right.", "email");
      if (!password) return showErr("Please enter your password.", "password");
      if (mode === "signup" && password.length < 8) return showErr("Use at least 8 characters for your password.", "password");
      const pre = opts.check?.(); if (pre) return showErr(pre);
      showErr(null);
      submit.disabled = true; const label = submit.textContent; submit.innerHTML = `<span class="sy-spin light"></span>${mode === "signup" ? "Creating your account…" : "Signing in…"}`;
      try {
        const r = await api("POST", mode === "signup" ? "/api/auth/signup" : "/api/auth/login", mode === "signup" ? { name, email, password, ...(opts.extra || {}) } : { email, password });
        await opts.onAuthed?.(r.user);
      } catch (ex) {
        if (mode === "signup" && (ex.status === 409 || /exist|taken|already/i.test(ex.message))) showErr("That email already has an account.", "email", ` <button type="button" class="sy-link" data-switch>Sign in instead</button>`);
        else if (mode === "signin" && ex.status === 401) showErr(ex.message && !/^Something went wrong/.test(ex.message) ? ex.message : "That email and password don't match.", "password");
        else showErr(ex.message || "Something went wrong. Please try again.");
      } finally { submit.disabled = false; if (submit.isConnected) submit.textContent = label; }
    };
    setMode(mode);
    return { el, focus: () => requestAnimationFrame(() => (mode === "signup" && !f("name").value ? f("name") : !f("email").value ? f("email") : f("password")).focus()), setName: (n) => { if (!f("name").value || f("name").dataset.auto) { f("name").value = n; f("name").dataset.auto = "1"; } }, setMode };
  }

  /** First run with no trips: one friendly choice. Resolves "new" | "example". */
  function homeScreen(user) {
    return new Promise((resolve) => {
      const img = App.data.placeImage("wulingyuan") || App.data.placeImage("harbin");
      const first = esc((user.name || "").split(/\s+/)[0] || "there");
      const el = screen(`<div class="sy-card sy-home">
        <div class="sy-head"><div class="sy-logo">👋</div><h2>Welcome, ${first}!</h2><p class="tb-muted">How would you like to start?</p></div>
        <div class="sy-choices">
          <button class="sy-choice" data-c="new"><span class="sy-choice-ic">✏️</span><b>Plan a new trip</b><small>Pick where and when. Invite friends whenever you're ready.</small></button>
          <button class="sy-choice photo" data-c="example">${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ""}<span class="sy-choice-ic">🧭</span><b>Explore the example trip</b><small>A 3-week China trip with 5 friends, their suggestions and votes. It's your own copy to play with.</small></button>
        </div>
        <div class="sy-err" role="alert" hidden></div>
        <p class="sy-note">Joining friends? Open the invite link they sent you.</p></div>`);
      $$(".sy-choice", el).forEach((b) => (b.onclick = async () => {
        if (b.dataset.c === "new") return resolve("new");
        $$(".sy-choice", el).forEach((x) => (x.disabled = true));
        b.classList.add("busy"); $("small", b).innerHTML = `<span class="sy-spin"></span> Setting up your copy…`;
        try { resolve(await createExample(user)); }
        catch (e) { const er = $(".sy-err", el); er.hidden = false; er.textContent = e.message; $$(".sy-choice", el).forEach((x) => (x.disabled = false)); b.classList.remove("busy"); $("small", b).textContent = "Try again"; }
      }));
      $(".sy-choice", el).focus();
    });
  }

  /** Create the sample trip (plus Dana's alternative version) on the server as this user's own copy. */
  async function createExample(user = App.auth.user) {
    const seed = App.seed?.build?.();
    if (!seed) throw new Error("The example trip isn't available on this server.");
    App.model.normalizePlan(seed);
    G().seedSample(seed);
    const me = seed.members.find((m) => m.id === "m_alex") || seed.members[0];
    if (me && user) Object.assign(me, { name: user.name || me.name, ...(user.emoji ? { emoji: user.emoji } : {}), ...(user.color ? { color: user.color } : {}) });
    const r = await api("POST", "/api/plans", { plan: seed });
    const root = { ...r.plan, seed: r.plan.seed || seed.seed };
    const variant = G().seedSampleVariant?.(root);
    if (variant) await api("POST", "/api/plans", { plan: variant }).catch((e) => console.warn("sample version not created", e));
    return r.plan.id;
  }
  sync.exploreExample = async function () {
    const ex = S.plans().find((p) => p.seed && !p.variantOf);
    if (ex) { openTrip(ex.id); return ex; }
    try {
      App.ui.toast("Setting up the example trip…");
      const id = await createExample();
      await reconcile();
      if (S.get(id)) openTrip(id);
      return S.get(id);
    } catch (e) { App.ui.toast(e.message); return null; }
  };

  // ───────────────────────────── View without an account (view-only links) ─────────────────────────────
  // sync.anon = { token, v, planId } while someone looks at a trip through a view-only link without signing in.
  // The trip is read-only (App.readOnly), lives in its own storage namespace, and refreshes every ~20 s.
  const ANON_KEY = "tb.anonView", ANON_POLL = 20000;
  let anonTimer = null;
  async function startAnon(token, { resume = false } = {}) {
    let r;
    try { r = await api("GET", `/api/invites/${enc(token)}/plan`); }
    catch (e) {
      localStorage.removeItem(ANON_KEY);
      if (resume) return null;
      await problemScreen(e.status === 410 || e.status === 404 ? "This link doesn't work anymore. Ask whoever sent it for a new one." : e.message || "Couldn't open the trip.");
      return null;
    }
    sync.anon = { token, v: r.version, planId: r.plan.id };
    sync.online = false;                                       // no account: nothing is saved or sent from here
    localStorage.setItem(ANON_KEY, token);
    S.useNamespace("anon-view");
    S.load({ seed: false });
    S.replaceAll([r.plan], r.plan.id);
    closeScreen();
    if (!resume || App.router.parse().view !== "trip") App.router.replace("trip", r.plan.id);
    return { seed: false };
  }
  async function pollAnon() {
    const a = sync.anon; if (!a) return;
    try {
      const r = await api("GET", `/api/invites/${enc(a.token)}/plan?since=${a.v}`);
      if (r.unchanged || !r.plan) return;
      a.v = r.version; a.planId = r.plan.id;
      S.replacePlan(r.plan, { silent: false });
    } catch (e) {
      if (e.status === 410 || e.status === 404) {
        clearInterval(anonTimer); anonTimer = null;
        App.ui?.toast?.("This view-only link was turned off. Ask for a new one to keep following the trip.", { ms: 8000 });
      }
    }
  }
  function anonBar() {
    if (!simple() || $("#sy-anon-bar")) return;
    const b = U.h(`<div id="sy-anon-bar" class="sy-anon-bar" data-testid="anon-bar" role="status"><span>👁 <b>View only</b><span class="sy-anon-sub"> · no account needed</span></span>
      <button type="button" class="tb-btn sm primary" data-testid="anon-save">Save to my trips</button></div>`);
    document.body.appendChild(b); document.body.classList.add("sy-anon");
    $("button", b).onclick = () => {
      const ov = overlay(`<div class="sy-join-host"></div>`, { modal: true });
      joinScreen(sync.anon.token, null, { host: $(".sy-join-host", ov.el), saveOnly: true }).then((r) => {
        ov.close();
        if (!r.planId) return;
        localStorage.removeItem(ANON_KEY);
        location.replace(location.pathname + "#/trip/" + enc(r.planId));
        location.reload();
      });
    };
  }
  App.on("boot", () => {
    if (!sync.anon) return;
    setTimeout(anonBar, 0);                                    // after the shell has drawn the page
    anonTimer = setInterval(pollAnon, ANON_POLL);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pollAnon(); });
  });
  sync.pollAnon = pollAnon;

  // ───────────────────────────── Invite landing (#/join/<token>) ─────────────────────────────
  /** Resolves { user, planId } (planId null if the person chose not to join). */
  function joinScreen(token, user, { host, saveOnly = false } = {}) {
    return new Promise(async (resolve) => {
      const put = (html) => (host ? (host.innerHTML = html, host) : screen(html));
      put(`<div class="sy-card sy-narrow"><div class="sy-loading"><span class="sy-spin"></span>Opening your invite…</div></div>`);
      let inv;
      try { inv = await api("GET", `/api/invites/${enc(token)}`); }
      catch (e) {
        const expired = e.status === 404 || e.status === 410;
        const el = put(`<div class="sy-card sy-narrow"><div class="sy-head"><div class="sy-logo">${expired ? "⌛" : "🌥️"}</div>
          <h2>${expired ? "This invite link doesn't work anymore" : "Couldn't open this invite"}</h2>
          <p class="tb-muted">${expired ? "It may have expired or been turned off. Ask whoever sent it for a new link." : esc(e.message)}</p></div>
          ${expired ? "" : `<button class="tb-btn primary sy-wide" data-retry>Try again</button>`}
          <button class="tb-btn sy-wide" data-go>${user ? "Go to my trips" : "Continue to Tripboard"}</button></div>`);
        $("[data-go]", el).onclick = () => resolve({ user, planId: null });
        $("[data-retry]", el)?.addEventListener("click", () => joinScreen(token, user, { host }).then(resolve));
        return;
      }
      if (inv.alreadyMember && inv.planId && user) {
        const el = put(`<div class="sy-card sy-narrow"><div class="sy-invite-head"><div class="sy-plan-emoji">${esc(inv.plan?.emoji || "🧳")}</div>
          <p class="sy-kicker">You're already part of</p><h2>${esc(inv.plan?.name || "this trip")}</h2><p class="tb-muted">${esc(U.fmtRange(inv.plan?.startDate, inv.plan?.endDate))}</p></div>
          <button class="tb-btn primary sy-wide" data-open data-testid="join-accept">Open the trip</button></div>`);
        $("[data-open]", el).onclick = () => resolve({ user, planId: inv.planId, joined: false });
        $("[data-open]", el).focus();
        return;
      }
      let picked = null;
      // Auto-made seats ("Traveler 2" from "How many people?") aren't real names: don't ask about them; a new
      // traveler quietly takes the first free one (and renames it after joining). Viewers never take a seat.
      const free = (inv.members || []).filter((m) => !m.claimed);
      const unclaimed = inv.role === "viewer" ? [] : free.filter((m) => !autoSeat(m));
      const spare = inv.role === "viewer" ? null : free.find(autoSeat);
      const claimedPeople = (inv.members || []).filter((m) => m.claimed);
      if (user) picked = unclaimed.find((m) => sameName(m.name, user.name))?.id || null;
      if (!unclaimed.length) picked = "new";
      const plan = inv.plan || {};
      const roleLine = inv.role === "viewer" ? "You'll be able to view the plan." : "You'll be able to suggest changes and vote.";
      const el = put(`<div class="sy-card sy-join">
        <div class="sy-invite-head">
          <div class="sy-plan-emoji">${esc(plan.emoji || "🧳")}</div>
          <p class="sy-kicker">${esc(inv.invitedBy?.name || "A friend")} invited you to</p>
          <h2>${esc(plan.name || "a trip")}</h2>
          <p class="tb-muted">${esc(U.fmtRange(plan.startDate, plan.endDate))}${claimedPeople.length ? ` · with ${esc(listNames(claimedPeople.map((m) => m.name)))}` : ""}</p>
          <p class="sy-role" data-testid="join-role">${inv.role === "viewer" ? "👁" : "✏️"} ${esc(roleLine)}</p>
        </div>
        ${unclaimed.length ? `<div class="sy-who"><h3>Which one is you?</h3><p class="tb-muted sy-sub">${esc(inv.invitedBy?.name || "They")} already added some people. Pick yourself so your name lines up.</p>
          <div class="sy-who-grid" role="group" aria-label="Which one is you?">
            ${unclaimed.map((m) => `<button type="button" class="sy-who-opt" data-id="${esc(m.id)}" style="--c:${esc(m.color || "#1a73e8")}">${G().avatar(m, 44)}<b>${esc(m.name)}</b></button>`).join("")}
            <button type="button" class="sy-who-opt new" data-id="new"><span class="gp-av" style="width:44px;height:44px;font-size:20px;background:var(--bg-3);color:var(--muted)">＋</span><b>I'm new</b></button>
          </div></div>` : ""}
        <div class="sy-join-act"></div>
        <div class="sy-err" role="alert" hidden></div>
        <button type="button" class="sy-link sy-skip" data-skip>${user ? "Not now, go to my trips" : "Not now"}</button>
      </div>`);
      const act = $(".sy-join-act", el), errEl = $(".sy-err", el);
      const paintPick = () => {
        $$(".sy-who-opt", el).forEach((b) => { const on = b.dataset.id === picked; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); });
        const btn = $("[data-accept]", el); if (btn) { btn.disabled = !picked; btn.textContent = joinLabel(); }
        const nm = unclaimed.find((m) => m.id === picked)?.name;
        if (form && nm) form.setName(nm);
      };
      const joinLabel = () => (!picked ? "Pick who you are" : `Join as ${picked === "new" ? user?.name || "me" : unclaimed.find((m) => m.id === picked)?.name}`);
      let form = null;
      const accept = async (u) => {
        if (!picked) { errEl.hidden = false; errEl.textContent = "Pick who you are first."; throw Object.assign(new Error("Pick who you are first."), { quiet: true }); }
        try {
          const r = await api("POST", `/api/invites/${enc(token)}/accept`, picked && picked !== "new" ? { memberId: picked } : spare ? { memberId: spare.id } : {});
          if (r.memberId && spare && r.memberId === spare.id) renameSeat = { planId: r.planId, memberId: r.memberId };
          resolve({ user: u, planId: r.planId, joined: !r.alreadyMember });
        } catch (e) {
          if (e.code === "member_claimed" || e.code === "member_not_found") { App.ui?.toast?.(e.message); joinScreen(token, u, { host }).then(resolve); return; }
          throw e;
        }
      };
      if (user) {
        act.innerHTML = `<button class="tb-btn primary sy-wide" data-accept data-testid="join-accept"></button><p class="sy-note">Signed in as <b>${esc(user.email || user.name)}</b> · <button type="button" class="sy-link" data-signout>Not you?</button></p>`;
        $("[data-accept]", el).onclick = async (e) => {
          const b = e.currentTarget; b.disabled = true; b.innerHTML = `<span class="sy-spin light"></span>Joining…`;
          try { await accept(user); } catch (ex) { if (!ex.quiet) { errEl.hidden = false; errEl.textContent = ex.message; } b.disabled = false; b.textContent = joinLabel(); }
        };
        $("[data-signout]", el).onclick = async () => { await api("POST", "/api/auth/logout").catch(() => {}); App.auth.user = null; joinScreen(token, null, { host }).then(resolve); };
      } else if (inv.role === "viewer") {
        // View-only links work without an account; an account just keeps the trip in "Your trips".
        act.innerHTML = `${saveOnly ? "" : `<button class="tb-btn primary sy-wide" data-view data-testid="join-view">View the trip</button>
          <p class="sy-note">No account needed.</p>
          <p class="sy-or"><span>or</span></p>`}
          <p class="sy-sub sy-auth-intro" data-testid="join-save">Create an account to save it to your trips</p>`;
        form = authForm({ mode: "signup", extra: { invite: token }, labels: { signin: "Sign in & save", signup: "Create account & save" }, onAuthed: async (u) => { App.auth.user = u; try { await accept(u); } catch (ex) { if (!ex.quiet) { errEl.hidden = false; errEl.textContent = ex.message; } user = u; } } });
        act.appendChild(form.el);
        $("[data-view]", act)?.addEventListener("click", () => resolve({ user: null, planId: null, view: token }));
      } else {
        act.innerHTML = `<p class="sy-sub sy-auth-intro">${unclaimed.length ? "Then sign in or create an account to join." : "Sign in or create an account to join."}</p>`;
        form = authForm({ mode: "signup", extra: { invite: token }, check: () => (picked ? null : "Pick who you are first (or “I'm new”)."), labels: { signin: "Sign in & join", signup: "Create account & join" }, onAuthed: async (u) => { App.auth.user = u; if (!picked) { joinScreen(token, u, { host }).then(resolve); return; } try { await accept(u); } catch (ex) { if (!ex.quiet) { errEl.hidden = false; errEl.textContent = ex.message; } user = u; } } });
        act.appendChild(form.el);
      }
      $$(".sy-who-opt", el).forEach((b) => (b.onclick = () => { picked = b.dataset.id; errEl.hidden = true; paintPick(); }));
      $("[data-skip]", el).onclick = () => resolve({ user: App.auth.user || user, planId: null });
      if (saveOnly) $("[data-skip]", el).textContent = "Keep viewing";
      paintPick();
      if (!unclaimed.length && inv.role !== "viewer") form?.focus();
      else if (inv.role === "viewer" && !user) $("[data-view]", el)?.focus();
    });
  }
  const autoSeat = (m) => /^Traveler \d+$/i.test((m?.name || "").trim());
  let noticeFor = null;                                        // trip joined through the boot-time invite landing
  let renameSeat = null;                                       // { planId, memberId } taken from an auto seat on join
  /** After joining into an auto seat ("Traveler 2"), put the account's name on it. */
  function nameMySeat() {
    const r = renameSeat; renameSeat = null;
    const u = App.auth.user, p = r && S.get(r.planId), m = p && G().member(p, r.memberId);
    if (!u || !m || !autoSeat(m) || M.plans[r.planId]?.role === "viewer") return;
    const emoji = u.emoji && !G().emojiTaken(p, u.emoji, m.id) ? u.emoji : m.emoji || G().freeEmoji(p, G().EMOJI, m.id);
    G().updateMember(r.planId, m.id, { name: u.name || m.name, ...(emoji ? { emoji } : {}), ...(u.color ? { color: u.color } : {}), placeholder: false });
  }

  /** Right after joining, say once what this person can do, in plain words. */
  function joinNotice(planId) {
    const p = S.get(planId); if (!p) return "";
    const me = G().me(p), name = me?.name ? ` as ${me.name}` : "";
    const role = M.plans[planId]?.role === "viewer" ? "viewer" : G().isOrganizer(p) ? "organizer" : "editor";
    const orgs = G().members(p).filter((m) => m.role === "organizer" && m.id !== me?.id).map((m) => m.name.split(" ")[0]);
    const org = orgs.length ? orgs.slice(0, 2).join(" or ") : "the organizer";
    const what = role === "viewer" ? "You can view this trip."
      : role === "organizer" ? "You're an organizer: you can change anything."
      : G().approval(p) === "organizers" ? `You're a traveler: your changes go to ${org} for approval.`
      : "You're a traveler: you can change the trip and vote.";
    return `You joined “${p.name}”${name}. ${what}`;
  }
  function announceJoin(planId) {
    const msg = joinNotice(planId);
    if (msg) setTimeout(() => App.ui?.toast?.(msg, { ms: 9000 }), 0);
  }
  sync.joinNotice = joinNotice;

  /** The seat to take without asking: undefined when there's a real choice (show the landing), null = join as new. */
  function obviousSeat(inv, user) {
    if (inv.role === "viewer") return null;
    const free = (inv.members || []).filter((m) => !m.claimed), named = free.filter((m) => !autoSeat(m));
    const mine = user ? named.filter((m) => sameName(m.name, user.name)) : [];
    if (mine.length === 1) return mine[0].id;
    if (named.length) return undefined;
    return free.find(autoSeat)?.id || null;
  }

  /** Home → "Join a trip" → code: join straight away when there's nothing to choose (no "Which one is you?").
   *  Resolves { error } to show next to the code, or { ok }. */
  sync.joinByCode = async function (code) {
    let inv;
    try { inv = await api("GET", `/api/invites/${enc(code)}`); }
    catch (e) { return { error: e.status === 404 ? "No trip has that code. Check it, or ask your friend for a new one." : e.message }; }
    const user = App.auth.user;
    if (inv.alreadyMember && inv.planId) {
      if (!S.get(inv.planId)) await reconcile();
      if (S.get(inv.planId)) { openTrip(inv.planId); App.ui.toast(`You're already on “${S.get(inv.planId).name}”`); }
      return { ok: true };
    }
    const seat = obviousSeat(inv, user);
    if (seat === undefined) { App.router.go("join", code); return { ok: true, landing: true }; }
    let r;
    try { r = await api("POST", `/api/invites/${enc(code)}/accept`, seat ? { memberId: seat } : {}); }
    catch (e) {
      if (e.code === "member_claimed" || e.code === "member_not_found") { App.router.go("join", code); return { ok: true, landing: true }; }
      return { error: e.message };
    }
    const spare = (inv.members || []).find((m) => m.id === seat && autoSeat(m));
    if (spare && r.memberId === spare.id) renameSeat = { planId: r.planId, memberId: r.memberId };
    await reconcile();
    if (!S.get(r.planId)) return { error: "Joined, but couldn't open the trip yet. Pull to refresh in a moment." };
    nameMySeat(); openTrip(r.planId); announceJoin(r.planId);
    return { ok: true };
  };
  const sameName = (a, b) => { const f = (s) => (s || "").trim().split(/\s+/)[0].toLowerCase(); return !!f(a) && f(a) === f(b); };
  const listNames = (ns) => (ns.length <= 2 ? ns.join(" and ") : `${ns.slice(0, 2).join(", ")} and ${ns.length - 2} more`);

  // An invite link opened while the app is already running.
  App.on("route", ({ view, args }) => {
    if (sync.anon && view === "join" && args[0]) { localStorage.removeItem(ANON_KEY); location.reload(); return; }
    if (!sync.online || !started || view !== "join" || !args[0] || !App.auth.user) return;
    if (!simple()) App.router.replace("map");
    const ov = overlay(`<div class="sy-join-host"></div>`, { modal: true });
    joinScreen(args[0], App.auth.user, { host: $(".sy-join-host", ov.el) }).then(async (r) => {
      ov.close();
      if (!r.planId) { if (simple()) goHome(); return; }
      await reconcile();
      if (S.get(r.planId)) { nameMySeat(); openTrip(r.planId); if (r.joined !== false) announceJoin(r.planId); }
      else if (simple()) goHome();
    });
  });

  // ───────────────────────────── Top-bar slot: presence · status · account ─────────────────────────────
  let barEl = null;
  sync.renderBar = function (el, plan, { compact = false, account = true } = {}) {
    barEl = el;
    el.innerHTML = `<span class="sy-presence"></span><button class="sy-status" type="button" data-testid="sync-status"></button>`;
    const acct = account && sync.accountButton({ compact });
    if (acct) el.appendChild(acct);
    $(".sy-status", el).onclick = onStatusClick;
    paintPresence(); paintStatus();
  };
  /** The account avatar button (Home header, trip header, old top bar). compact = avatar only. */
  sync.accountButton = function ({ compact = false } = {}) {
    const u = App.auth.user;
    if (!u) return null;
    const first = esc((u.name || "").split(/\s+/)[0]);
    const b = U.h(`<button class="sy-acct ${compact ? "compact" : ""}" type="button" aria-haspopup="menu" data-testid="account" title="${esc(u.name || "Your account")}" aria-label="Account: ${esc(u.name || "")}">${G().avatar(accountMember(), compact ? 30 : 32)}${compact ? "" : `<span class="sy-acct-name">${first}</span><span class="caret">▾</span>`}</button>`);
    b.onclick = (e) => accountMenu(e.currentTarget);
    return b;
  };
  const accountMember = () => { const u = App.auth.user || {}; const m = simple() && App.shell?.current !== "trip" ? null : G().me(S.active()); return { name: u.name || m?.name || "Me", emoji: u.emoji ?? m?.emoji ?? null, color: u.color || m?.color || "#1a73e8" }; };

  function paintStatus() {
    const b = barEl && $(".sy-status", barEl); if (!b?.isConnected) return;
    const st = computeStatus(), p = S.active();
    let cls = st, html, title;
    if (flash && flash.until > Date.now() && st === "saved") {
      const m = G().member(p, flash.memberId);
      cls = "remote"; html = `${G().avatar(m, 16)}<span>${esc(m?.name || "Someone")} made changes</span>`; title = "Just now";
    } else if (st === "saved" && p && M.plans[p.id]?.role === "viewer") { cls = "viewer"; html = `👁 <span>Viewer (can only view)</span>`; title = "You can only view this trip"; }
    else ({ html, title } = {
      saved: { html: `<span>Saved</span> ✓`, title: "Everything is saved and shared with your group" },
      saving: { html: `<span class="sy-spin"></span><span>Saving…</span>`, title: "Saving your changes" },
      offline: { html: `<span class="sy-dot"></span><span>Offline</span>`, title: "You're offline. Changes are kept on this device and will sync when you're back." },
      auth: { html: `<span class="sy-dot"></span><span>Sign in again</span>`, title: "Your session ended. Click to sign in again; your changes are kept." },
      error: { html: `<span class="sy-dot"></span><span>Not saved</span>`, title: "Some changes couldn't be saved. Click to try again." },
      local: { html: "", title: "" },
    }[st]);
    b.className = "sy-status " + cls; b.innerHTML = html; b.title = title; b.setAttribute("aria-label", title);
    b.hidden = st === "local";
  }
  function onStatusClick() {
    const st = computeStatus();
    if (st === "auth") return reauth();
    if (st === "error") { Object.values(M.plans).forEach((m) => delete m.error); Object.keys(M.plans).forEach((id) => M.plans[id].dirty && push(id)); return; }
    if (st === "offline") { probeDelay = 300; clearTimeout(probeTimer); probeTimer = null; startProbe(); App.ui.toast("Trying to reconnect…"); return; }
    const p = S.active(); if (p) App.ui.toast(M.plans[p.id]?.role === "viewer" ? "You can only view this trip" : "All changes saved. Everyone in the group sees them right away.");
  }
  function paintPresence() {
    const el = barEl && $(".sy-presence", barEl); if (!el?.isConnected) return;
    const p = S.active(), me = App.auth.user?.id;
    const here = p && presence.planId === p.id ? G().members(p).filter((m) => m.userId && m.userId !== me && presence.online.includes(m.userId)) : [];
    if (!here.length) { el.innerHTML = ""; el.hidden = true; return; }
    el.hidden = false;
    const label = `${listNames(here.map((m) => m.name))} ${here.length === 1 ? "is" : "are"} here`;
    el.title = label; el.setAttribute("aria-label", label); el.setAttribute("role", "button"); el.tabIndex = 0;
    // Simple UI: the Invite button already shows everyone's avatars, so presence is just "● 2 online" (UX audit 12).
    if (simple()) el.innerHTML = `<span class="sy-online" data-testid="presence-online"><i aria-hidden="true"></i>${here.length === 1 ? esc(here[0].name) : `${here.length} others`} online</span>`;
    else el.innerHTML = here.slice(0, 3).map((m) => `<span class="sy-here" title="${esc(m.name)} is here">${G().avatar(m, 28, { ring: true })}<i></i></span>`).join("") + (here.length > 3 ? `<span class="sy-more">+${here.length - 3}</span>` : "");
    el.onclick = el.onkeydown = (e) => { if (e.type === "keydown" && e.key !== "Enter") return; if (simple()) App.sheets.open("people"); else App.router.go("group", "people"); };
  }
  App.on("plan:switched", () => { flash = null; paintPresence(); paintStatus(); });

  function accountMenu(anchor) {
    const u = App.auth.user, p = S.active(), role = p ? M.plans[p.id]?.role : null;
    const items = [
      { header: u?.email || u?.name || "Account" },
      { icon: G().avatar(accountMember(), 22), label: simple() ? "Profile" : u?.name || "Me", sub: simple() ? u?.name || "" : "Edit name, emoji and color", onClick: () => sync.editProfile() },
      { divider: true },
    ];
    if (p && !simple()) {                                      // simple UI: invite/versions live in the trip (People sheet, ⋯ menu)
      items.push({ icon: "🔗", label: role === "viewer" ? "People with access" : "Invite people…", sub: role === "viewer" ? "See who's on this trip" : "Share a link to this trip", onClick: () => sync.invite(p.id) });
      if (role !== "viewer") {
        items.push({ icon: "＋", label: "Add someone who isn't here yet…", sub: "A placeholder they can claim later", onClick: () => App.groupHub?.addPerson?.(p.id) || quickAdd(p.id) });
        items.push({ icon: "🔀", label: "Make my own version…", sub: "Try a different plan and compare", onClick: () => App.compare?.createVersion?.(p.id) || App.router.go("group", "compare") });
      }
      items.push({ divider: true });
    }
    if (u?.isAdmin || u?.admin) items.push({ icon: "⚙", label: "Admin console", sub: "Hotel data, live prices, users", onClick: () => { location.href = "/admin/"; } });
    items.push({ icon: "↪", label: "Sign out", onClick: () => sync.signOut() });
    App.ui.menu(anchor, items);
  }
  async function quickAdd(planId) {
    const name = await App.ui.prompt("Name", { title: "Add a person" });
    if (name) { const m = G().addMember(planId, { name }); App.ui.toast(`${m.name} added. Send them an invite link to join.`); }
    return true;
  }

  // ───────────────────────────── Profile ─────────────────────────────
  sync.editProfile = function () {
    const u = App.auth.user; if (!u) return;
    let emoji = u.emoji ?? G().me(S.active())?.emoji ?? null, color = u.color || G().me(S.active())?.color || G().COLORS[0];
    const body = U.h(`<div class="sy-profile">
      <div class="sy-prof-preview"></div>
      <label class="tb-field"><span>Name</span><input class="tb-input" name="name" value="${esc(u.name || "")}" autocomplete="name"></label>
      <div class="tb-field"><span>Emoji</span><div class="sy-emojis" role="radiogroup" aria-label="Emoji"><button type="button" data-e="" title="Use my initials">${esc(G().initials(u.name))}</button>${G().EMOJI.map((e) => `<button type="button" data-e="${e}">${e}</button>`).join("")}</div></div>
      <div class="tb-field"><span>Color</span><div class="sy-colors" role="radiogroup" aria-label="Color">${G().COLORS.map((c) => `<button type="button" data-c="${c}" style="--c:${c}" aria-label="${c}"></button>`).join("")}</div></div>
      <details class="sy-pwbox"><summary>Change password</summary>
        <label class="tb-field"><span>Current password</span><input class="tb-input" name="cur" type="password" autocomplete="current-password"></label>
        <label class="tb-field"><span>New password</span><input class="tb-input" name="pw" type="password" autocomplete="new-password" placeholder="At least 8 characters"></label></details>
      <p class="tb-muted tb-small">Signed in as ${esc(u.email || "")}. Your name and avatar show up on every trip you're part of.</p>
      <div class="sy-err" role="alert" hidden></div></div>`);
    const paint = () => {
      const name = $("[name=name]", body).value.trim() || u.name;
      $(".sy-prof-preview", body).innerHTML = `${G().avatar({ name, emoji, color }, 56)}<b>${esc(name)}</b>`;
      $$(".sy-emojis button", body).forEach((b) => { const on = (b.dataset.e || null) === (emoji || null); b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
      $$(".sy-colors button", body).forEach((b) => { const on = b.dataset.c === color; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
      $(".sy-emojis button[data-e='']", body).textContent = G().initials(name);
    };
    $$(".sy-emojis button", body).forEach((b) => (b.onclick = () => { emoji = b.dataset.e || null; paint(); }));
    $$(".sy-colors button", body).forEach((b) => (b.onclick = () => { color = b.dataset.c; paint(); }));
    $("[name=name]", body).oninput = paint;
    paint();
    const errEl = $(".sy-err", body);
    App.ui.modal({ title: "Your profile", width: 460, body, actions: [{ label: "Cancel" }, { label: "Save", kind: "primary", onClick: async () => {
      const name = $("[name=name]", body).value.trim(), cur = $("[name=cur]", body).value, pw = $("[name=pw]", body).value;
      const fail = (m) => { errEl.hidden = false; errEl.textContent = m; return false; };
      if (!name) return fail("Please add your name.");
      if (pw && pw.length < 8) return fail("Use at least 8 characters for the new password.");
      if (pw && !cur) return fail("Enter your current password to set a new one.");
      const patch = { name, emoji: emoji || "", color };
      if (pw) Object.assign(patch, { password: pw, currentPassword: cur });
      try { const r = await api("PATCH", "/api/me", patch); updateUser(r.user || { ...u, name, emoji, color }); reconcile(); }
      catch (e) { if (e.status === 401 && !pw) { sessionExpired(); return true; } return fail(e.message); }
      App.ui.toast(pw ? "Profile and password updated" : "Profile updated");
    } }] });
  };
  /** The server keeps the account's member in every plan in step (name, emoji, color); we just pull the new versions. */
  function updateUser(user) {
    App.auth.user = { ...App.auth.user, ...user }; rememberUser(App.auth.user);
    chrome();
  }

  // ───────────────────────────── Share dialog: invite links + people with access ─────────────────────────────
  sync.people = async (planId) => (await api("GET", `/api/plans/${enc(planId)}/people`)).people || [];
  /** `reuse`: hand back this trip's open invite for that role (same link + code every time) when there is one. */
  sync.createInvite = async (planId, role = "editor", { reuse = false } = {}) => {
    if (!M.plans[planId]?.onServer) await waitOnServer(planId);
    const r = await api("POST", `/api/plans/${enc(planId)}/invites`, reuse ? { role, reuse: true } : { role });
    return { ...r, url: r.url || `${location.origin}${location.pathname}#/join/${r.token || String(r.code || "").replace(/-/g, "")}` };
  };
  /** Owner: change someone's access ("editor" | "viewer") or revoke it (null). */
  sync.setAccess = async (planId, userId, role) => {
    if (role) await api("PATCH", `/api/plans/${enc(planId)}/people/${enc(userId)}`, { role });
    else await api("DELETE", `/api/plans/${enc(planId)}/people/${enc(userId)}`);
    pull(planId);
  };
  /** A just-created trip may still be on its way to the server: wait for it (max ~10 s). */
  async function waitOnServer(planId) {
    for (let i = 0; i < 50 && !M.plans[planId]?.onServer; i++) {
      if (!inflight[planId] && M.plans[planId] && !netDown) createOnServer(planId);
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!M.plans[planId]?.onServer) throw new Error(netDown ? "You're offline. Try again when you're back online." : "This trip isn't saved on the server yet. Try again in a moment.");
  }
  sync.invite = function (planId) {
    const p = S.get(planId); if (!p) return;
    const role = M.plans[planId]?.role || "owner", isOwner = role === "owner", canInvite = role !== "viewer";
    if (!M.plans[planId]?.onServer) { App.ui.toast("Saving this trip first… try again in a moment"); return; }
    const body = U.h(`<div class="sy-share">
      ${canInvite ? `<section><h3>Invite with a link</h3>
        <p class="tb-muted tb-small">Anyone with the link can join. They'll pick their name from the group or join as someone new.</p>
        <div class="sy-link-row"><select class="tb-select" aria-label="What invited people can do"><option value="editor">Traveler (suggests &amp; votes)</option><option value="viewer">Viewer (can only view)</option></select><button class="tb-btn primary" data-create>Create link</button></div>
        <div class="sy-newlink" hidden><input class="tb-input" readonly aria-label="Invite link"><button class="tb-btn" data-copy>Copy</button></div>
        <p class="sy-newlink-note tb-muted tb-small" hidden></p></section>` : ""}
      <section><h3>People with access</h3><div class="sy-people"><div class="tb-skeleton" style="height:44px"></div></div></section>
      ${isOwner ? `<section class="sy-links-sec" hidden><h3>Active links</h3><div class="sy-links"></div></section>` : ""}
    </div>`);
    const m = App.ui.modal({ title: `Share “${p.name}”`, width: 520, body, actions: [{ label: "Done", kind: "primary" }] });
    const copy = async (text, btn) => {
      try { await navigator.clipboard.writeText(text); } catch (e) { const i = $(".sy-newlink input", body); i.select(); document.execCommand?.("copy"); }
      btn.textContent = "Copied ✓"; btn.classList.add("ok"); setTimeout(() => { btn.textContent = "Copy"; btn.classList.remove("ok"); }, 1800);
    };
    if (canInvite) {
      const sel = $("select", body);
      $("[data-create]", body).onclick = async (e) => {
        const b = e.currentTarget; b.disabled = true; b.textContent = "Creating…";
        try {
          const r = await api("POST", `/api/plans/${enc(planId)}/invites`, { role: sel.value });
          const url = r.url || `${location.origin}/#/join/${r.token}`;
          $(".sy-newlink", body).hidden = false; const inp = $(".sy-newlink input", body); inp.value = url; inp.select();
          const note = $(".sy-newlink-note", body); note.hidden = false;
          note.textContent = `${sel.value === "viewer" ? "People who open it can see the trip, but not change it or vote." : "People who open it can suggest changes and vote."}${r.expiresAt || r.expires_at ? ` Works until ${fmtWhen(r.expiresAt || r.expires_at)}.` : ""}`;
          copy(url, $("[data-copy]", body));
          loadLinks();
        } catch (ex) { App.ui.toast(ex.message); }
        finally { b.disabled = false; b.textContent = "Create new link"; }
      };
      $("[data-copy]", body).onclick = (e) => copy($(".sy-newlink input", body).value, e.currentTarget);
    }
    const loadPeople = async () => {
      const box = $(".sy-people", body);
      let people;
      try { people = await sync.people(planId); } catch (e) { box.innerHTML = `<p class="tb-muted">${esc(e.message)}</p>`; return; }
      const me = App.auth.user?.id;
      const ROLE = { owner: "Organizer", editor: "Traveler (suggests & votes)", viewer: "Viewer (can only view)" };
      box.innerHTML = people.map((x) => `<div class="sy-person">${G().avatar({ name: x.name, emoji: x.emoji, color: x.color || "#5f6368" }, 32)}
        <span class="sy-person-txt"><b>${esc(x.name)}${x.userId === me ? ` <span class="tb-muted">(you)</span>` : ""}</b><small>${esc(x.email || "")}</small></span>
        ${isOwner && x.role !== "owner" ? `<select class="tb-select sy-role-sel" data-uid="${esc(x.userId)}" aria-label="Access for ${esc(x.name)}"><option value="editor" ${x.role === "editor" ? "selected" : ""}>Traveler (suggests &amp; votes)</option><option value="viewer" ${x.role === "viewer" ? "selected" : ""}>Viewer (can only view)</option><option value="remove">Remove access…</option></select>`
          : `<span class="tb-chip ${x.role === "owner" ? "blue" : ""}">${ROLE[x.role] || esc(x.role)}</span>`}</div>`).join("")
        + (G().members(p).some((x) => !x.userId) ? `<p class="tb-muted tb-small sy-pending">Not joined yet: ${esc(listNames(G().members(p).filter((x) => !x.userId).map((x) => x.name)))}. Send them a link.</p>` : "");
      $$(".sy-role-sel", box).forEach((s) => (s.onchange = async () => {
        const uid = s.dataset.uid, person = people.find((x) => x.userId === uid);
        if (s.value === "remove") {
          if (!(await App.ui.confirm(`${person.name} won't be able to open “${p.name}” anymore. Their name stays on things they suggested.`, { title: `Remove ${person.name}?`, ok: "Remove", danger: true }))) { s.value = person.role; return; }
          try { await api("DELETE", `/api/plans/${enc(planId)}/people/${enc(uid)}`); App.ui.toast(`${person.name} no longer has access`); } catch (e) { App.ui.toast(e.message); }
        } else {
          try { await api("PATCH", `/api/plans/${enc(planId)}/people/${enc(uid)}`, { role: s.value }); App.ui.toast(`${person.name} ${s.value === "viewer" ? "can now only view" : "can now suggest & vote"}`); } catch (e) { App.ui.toast(e.message); }
        }
        loadPeople();
      }));
    };
    const loadLinks = async () => {
      if (!isOwner) return;
      const sec = $(".sy-links-sec", body), box = $(".sy-links", body);
      let list;
      try { const r = await api("GET", `/api/plans/${enc(planId)}/invites`); list = (r.invites || []).filter((i) => i.active !== false && !i.revoked); } catch (e) { return; }
      sec.hidden = !list.length;
      box.innerHTML = list.map((i) => `<div class="sy-linkitem"><span class="sy-link-ic">🔗</span><span class="sy-person-txt"><b>${i.role === "viewer" ? "Viewer (can only view)" : "Traveler (suggests &amp; votes)"}</b>
        <small>${[i.createdBy?.name || i.created_by_name ? `by ${esc(i.createdBy?.name || i.created_by_name)}` : "", i.uses != null ? `used ${i.uses}${i.maxUses || i.max_uses ? ` of ${i.maxUses || i.max_uses}` : ""} time${i.uses === 1 ? "" : "s"}` : "", i.expiresAt || i.expires_at ? `until ${fmtWhen(i.expiresAt || i.expires_at)}` : ""].filter(Boolean).join(" · ")}</small></span>
        <button class="tb-btn sm" data-revoke="${esc(i.token || i.id)}">Turn off</button></div>`).join("");
      $$("[data-revoke]", box).forEach((b) => (b.onclick = async () => {
        b.disabled = true;
        try { await api("DELETE", `/api/invites/${enc(b.dataset.revoke)}`); App.ui.toast("Link turned off. It won't work anymore."); } catch (e) { App.ui.toast(e.message); }
        loadLinks();
      }));
    };
    loadPeople(); loadLinks();
    return m;
  };
  const fmtWhen = (v) => { const d = typeof v === "number" ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v); return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric" }); };

  // ───────────────────────────── Sign out ─────────────────────────────
  sync.signOut = async function () {
    const unsynced = Object.entries(M.plans).filter(([id, m]) => S.get(id) && (m.dirty || !m.onServer)).length;
    if (unsynced && !(await App.ui.confirm(`${unsynced === 1 ? "One trip has" : `${unsynced} trips have`} changes that haven't reached the server yet${netDown ? " (you're offline)" : ""}. If you sign out now, they'll be lost.`, { title: "Sign out anyway?", ok: "Sign out", danger: true }))) return;
    if (!unsynced) Object.keys(M.plans).forEach((id) => M.plans[id].dirty && push(id));
    await api("POST", "/api/auth/logout").catch(() => {});
    const uid = App.auth.user?.id;
    closeStream();
    try { localStorage.removeItem("tripboard.v1:" + uid); localStorage.removeItem("tripboard.sync:" + uid); } catch (e) { /* ignore */ }
    MKEY = null; App.auth.user = null;
    location.replace(location.pathname + "#/");
    location.reload();
  };

  // ───────────────────────────── Online-only tweaks to shared UI ─────────────────────────────
  let wrapped = false;
  function installWrappers() {
    if (wrapped || !App.ui) return; wrapped = true;
    // Deleting a shared plan affects everyone (owner) or means leaving (others): say so in the shell's confirm.
    const confirm = App.ui.confirm;
    App.ui.confirm = (message, o = {}) => {
      const mm = sync.online && typeof message === "string" && message.match(/^Delete “(.+)”\? This removes it from this browser\.$/);
      const p = mm && S.active();
      if (p && p.name === mm[1]) {
        const role = M.plans[p.id]?.role, others = G().members(p).filter((x) => x.userId && x.userId !== App.auth.user?.id);
        if (role && role !== "owner") return confirm(`You'll stop seeing “${p.name}”. Your suggestions and votes stay with the group, and anyone with an invite link can add you back.`, { ...o, title: "Leave this trip?", ok: "Leave" });
        if (others.length) return confirm(`This deletes “${p.name}” for everyone: ${listNames(others.map((x) => x.name))} will lose it too.`, { ...o, title: "Delete for everyone?", ok: "Delete for everyone" });
        return confirm(`Delete “${p.name}” from your account on every device?`, o);
      }
      return confirm(message, o);
    };
    // "Explore the sample plan" (new-plan wizard) creates a server copy instead of a local one.
    S.resetSeed = () => { sync.exploreExample(); };
  }

  sync.push = (id) => push(id || S.active()?.id);
  sync.pull = (id) => pull(id || S.active()?.id);
  sync.role = (id) => (sync.anon ? "viewer" : sync.online ? M.plans[id]?.role || null : null);
  sync.readOnly = (id) => !!sync.anon || (sync.online && M.plans[id || S.active()?.id]?.role === "viewer");
  sync.presence = (id) => (presence.planId === (id || S.active()?.id) ? [...presence.online] : []);
  sync.api = api;
})();
