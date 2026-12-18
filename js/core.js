/* Tripboard core: namespace, utilities, event bus, data model + persistence, router, data access.
 *
 * Loaded first (classic script, works from file://). Every other module attaches to window.App and
 * must only *register* at load time; real work starts in App.start() after DOMContentLoaded.
 *
 * ── Plan model (persisted in localStorage) ───────────────────────────────────────────────────────
 * Plan {
 *   id, name, emoji, people, rooms, startDate "YYYY-MM-DD", endDate "YYYY-MM-DD", currency "USD",
 *   origin: {name, lat, lng} | null,             // where the trip starts (shown as a hollow pin)
 *   stays: Stay[],                               // ordered; each is a place you sleep
 *   events: Event[],                             // everything on the calendar
 *   checklist: { [taskKey]: true },              // essentials checklist state
 *   budgetExtras: [{ id, label, usd, perPerson }],
 *   seed: "china-2026" | null,                   // built-in sample plan id (links to bundled data)
 *   seedStamp, userEdited, createdAt, updatedAt, version
 * }
 * Stay {
 *   id, name, lat, lng, checkin, checkout, color, notes,
 *   dataKey: string | null,                      // key into App.data.hotels / guides (bundled research)
 *   hotel: { name, pn, total, lat, lng, url, images, theEdit, selectHotelCredit, refundable, stars, rating } | null
 * }
 * Event {
 *   id, kind: "activity"|"meal"|"travel"|"lodging"|"free"|"shopping"|"nightlife"|"note",
 *   title, date "YYYY-MM-DD", start "HH:MM"|null, end "HH:MM"|null (null start = all-day / unscheduled),
 *   endDate "YYYY-MM-DD"|null (multi-day; rarely used), stayId|null,
 *   location: string, lat|null, lng|null,
 *   mode: "train"|"flight"|"car"|"bus"|"ferry"|"walk"|"metro"|null,  // travel only
 *   from: {name, lat, lng}|null, to: {name, lat, lng}|null,           // travel only; intercity ends may also carry
 *                                                // kind "airport"|"station", code, city {name, lat, lng} (js/places.js)
 *   intercity: bool,                             // travel between stays (drawn as a route on the map)
 *   cost: { usd: number, perPerson: bool, label?: string } | null,
 *   status: "idea"|"planned"|"booked",
 *   notes, links: [{label, url}], ref: { aid?, place?, food? } | null, optional: bool, color: string|null
 * }
 */
(function () {
  "use strict";
  const App = (window.App = window.App || {});

  // ───────────────────────────── Utilities ─────────────────────────────
  const U = (App.util = {});
  U.$ = (s, el = document) => el.querySelector(s);
  U.$$ = (s, el = document) => [...el.querySelectorAll(s)];
  U.esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  U.money = (n, opts = {}) => (n == null || isNaN(n) ? "—" : (n < 0 ? "−$" : "$") + Math.abs(opts.cents ? Math.round(n * 100) / 100 : Math.round(n)).toLocaleString());
  U.uid = (p = "id") => p + "_" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
  U.clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  U.debounce = (fn, ms = 150) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  U.clone = (o) => JSON.parse(JSON.stringify(o));
  U.h = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };

  // Dates are local calendar dates "YYYY-MM-DD" (no time zones involved).
  U.dt = (iso) => new Date(iso + "T12:00:00");
  U.iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  U.today = () => U.iso(new Date());
  U.addDays = (iso, n) => { const d = U.dt(iso); d.setDate(d.getDate() + n); return U.iso(d); };
  U.daysBetween = (a, b) => Math.round((U.dt(b) - U.dt(a)) / 86400000);
  U.dateRange = (a, b) => { const out = []; for (let d = a; d <= b; d = U.addDays(d, 1)) out.push(d); return out; };
  U.fmtDate = (iso, o = { month: "short", day: "numeric" }) => (iso ? U.dt(iso).toLocaleDateString("en-US", o) : "");
  U.fmtDay = (iso) => U.fmtDate(iso, { weekday: "short", month: "short", day: "numeric" });
  U.fmtDayLong = (iso) => U.fmtDate(iso, { weekday: "long", month: "long", day: "numeric" });
  U.fmtRange = (a, b) => {
    if (!a) return "";
    const da = U.dt(a), db = U.dt(b || a);
    const sameYear = da.getFullYear() === db.getFullYear();
    const left = U.fmtDate(a, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
    const right = U.fmtDate(b || a, { month: "short", day: "numeric", year: "numeric" });
    return a === b ? right : `${left} – ${right}`;
  };
  U.weekStart = (iso, startDow = 0) => { const d = U.dt(iso); const diff = (d.getDay() - startDow + 7) % 7; return U.addDays(iso, -diff); };
  // Times "HH:MM" <-> minutes since midnight
  U.toMin = (t) => { if (!t) return null; const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0); };
  U.toHHMM = (min) => { min = Math.max(0, Math.min(24 * 60 - 1, Math.round(min))); return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`; };
  U.fmtTime = (t) => {
    if (!t) return "";
    const [h, m] = t.split(":").map(Number);
    const ap = h >= 12 ? "pm" : "am", hh = h % 12 || 12;
    return m ? `${hh}:${String(m).padStart(2, "0")}${ap}` : `${hh}${ap}`;
  };
  U.fmtTimeRange = (a, b) => (a ? (b ? `${U.fmtTime(a)} – ${U.fmtTime(b)}` : U.fmtTime(a)) : "All day");
  U.duration = (a, b) => { const m = U.toMin(b) - U.toMin(a); if (!(m > 0)) return ""; const h = Math.floor(m / 60), r = m % 60; return h ? (r ? `${h}h ${r}m` : `${h}h`) : `${r}m`; };

  // Geo
  U.km = (a, b) => {
    const R = 6371, r = (x) => (x * Math.PI) / 180;
    const h = Math.sin(r(b[1] - a[1]) / 2) ** 2 + Math.cos(r(a[1])) * Math.cos(r(b[1])) * Math.sin(r(b[0] - a[0]) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };
  U.travelMinutes = (k) => (k < 1.6 ? Math.max(2, Math.round((k / 4.8) * 60)) : Math.max(5, Math.round((k / 25) * 60 + 5)));
  U.travelText = (k) => (k < 1.6 ? `${k.toFixed(1)} km · ~${U.travelMinutes(k)} min walk` : `${k.toFixed(1)} km · ~${U.travelMinutes(k)} min by taxi`);

  U.PALETTE = ["#1a73e8", "#d93025", "#188038", "#e37400", "#9334e6", "#00897b", "#c2185b", "#5f6368", "#3949ab", "#6d4c41", "#0097a7", "#7cb342"];
  U.KIND = {
    activity: { label: "Activity", icon: "📍", color: null },
    meal: { label: "Meal", icon: "🍜", color: "#e37400" },
    travel: { label: "Travel", icon: "🚆", color: "#3c4043" },
    lodging: { label: "Hotel", icon: "🏨", color: "#5f6368" },
    free: { label: "Free time", icon: "☕", color: "#80868b" },
    shopping: { label: "Shopping", icon: "🛍️", color: "#c2185b" },
    nightlife: { label: "Night out", icon: "🌃", color: "#3949ab" },
    note: { label: "Note", icon: "📝", color: "#80868b" },
  };
  U.MODE_ICON = { train: "🚄", flight: "✈️", car: "🚗", bus: "🚌", ferry: "⛴️", walk: "🚶", metro: "🚇" };
  U.eventIcon = (e) => (e.kind === "travel" ? U.MODE_ICON[e.mode] || "🚆" : (U.KIND[e.kind] || U.KIND.activity).icon);

  // ───────────────────────────── Event bus ─────────────────────────────
  const listeners = {};
  App.on = (name, fn) => { (listeners[name] = listeners[name] || new Set()).add(fn); return () => listeners[name].delete(fn); };
  App.emit = (name, data) => { (listeners[name] || []).forEach((fn) => { try { fn(data); } catch (e) { console.error(`[${name}]`, e); } }); };

  // ───────────────────────────── Bundled data ─────────────────────────────
  App.data = {
    get trip() { return window.TRIP || null; },
    get hotels() { return window.HOTELS || {}; },
    get guides() { return window.GUIDES || {}; },
    get essentials() { return window.ESSENTIALS || null; },
    get places() { return window.PLACES || {}; },
    get flights() { return window.FLIGHTS || null; },
    get trains() { return window.TRAINS || null; },
    get activities() { return window.ACTIVITIES || null; },
    guideFor(stay) { return stay?.dataKey ? this.guides[stay.dataKey] || null : null; },
    hotelsFor(stay) { return stay?.dataKey ? this.hotels[stay.dataKey]?.hotels || [] : []; },
    placeImage(key) { return this.places[key]?.image || null; },
  };

  // ───────────────────────────── Store ─────────────────────────────
  const KEY = "tripboard.v1";
  let KEY_NS = KEY;
  const S = (App.store = {});
  let db = { plans: {}, order: [], activeId: null, prefs: {} };
  const undoStack = [], redoStack = [];

  function persist() {
    try { localStorage.setItem(KEY_NS, JSON.stringify(db)); }
    catch (e) { console.error("save failed", e); App.ui?.toast?.("Couldn't save: browser storage is full or blocked."); }
  }
  S.load = function ({ seed: useSeed = true } = {}) {
    try { const raw = localStorage.getItem(KEY_NS); if (raw) db = Object.assign(db, JSON.parse(raw)); } catch (e) { console.warn("bad saved data; starting fresh", e); }
    db.order = db.order.filter((id) => db.plans[id]);
    Object.values(db.plans).forEach((p) => App.model.normalizePlan(p));
    // Sample plan: create on first run; rebuild if the bundled research changed and the user hasn't edited it.
    const seed = useSeed ? App.seed?.build?.() : null;
    if (seed) {
      const cur = db.plans[seed.id];
      if (!cur) { db.plans[seed.id] = seed; db.order.unshift(seed.id); }
      else if ((!cur.userEdited && cur.seedStamp !== seed.seedStamp) || (cur.seedVersion || 0) < (seed.seedVersion || 0)) { seed.stays.forEach((s) => { const old = cur.stays.find((o) => o.id === s.id); if (old?.hotel) s.hotel = old.hotel; });
        ["members", "suggestions", "activity", "groupSeeded"].forEach((k) => { if (cur[k] !== undefined) seed[k] = cur[k]; });
        db.plans[seed.id] = seed; }
    }
    if (!db.activeId || !db.plans[db.activeId]) db.activeId = db.order[0] || null;
    persist();
  };
  // ── Remote-sync hooks (used by js/sync.js when running against the Tripboard server) ──
  /** Replace one plan with a copy from the server (no undo; clears undo history since it may no longer apply). */
  S.replacePlan = function (plan, { silent = false } = {}) {
    if (!plan?.id) return;
    const isNew = !db.plans[plan.id];
    db.plans[plan.id] = App.model.normalizePlan(plan);
    if (isNew && !db.order.includes(plan.id)) db.order.push(plan.id);
    undoStack.length = redoStack.length = 0;
    persist();
    if (!silent) App.emit("plan:changed", { plan: db.plans[plan.id], reason: "remote" });
  };
  /** Replace the whole plan list (e.g. after signing in). */
  S.replaceAll = function (plans, activeId) {
    db.plans = {}; db.order = [];
    plans.forEach((p) => { db.plans[p.id] = App.model.normalizePlan(p); db.order.push(p.id); });
    db.activeId = db.plans[activeId] ? activeId : db.order[0] || null;
    undoStack.length = redoStack.length = 0;
    persist(); App.emit("plan:switched", S.active());
  };
  /** Remove a plan locally without emitting plan:deleted (e.g. access revoked on the server). */
  S.forget = function (id) {
    if (!db.plans[id]) return;
    delete db.plans[id]; db.order = db.order.filter((x) => x !== id);
    if (db.activeId === id) db.activeId = db.order[0] || null;
    persist(); App.emit("plan:switched", S.active());
  };
  /** Storage key can be namespaced per signed-in user so accounts on one browser don't mix. */
  S.useNamespace = function (ns) { KEY_NS = ns ? `${KEY}:${ns}` : KEY; };
  S.prefs = () => db.prefs;
  S.setPref = (k, v) => { db.prefs[k] = v; persist(); };
  S.plans = () => db.order.map((id) => db.plans[id]).filter(Boolean);
  S.get = (id) => db.plans[id] || null;
  S.active = () => db.plans[db.activeId] || null;
  S.setActive = (id) => { if (!db.plans[id] || db.activeId === id) return; db.activeId = id; undoStack.length = redoStack.length = 0; persist(); App.emit("plan:switched", S.active()); };

  /** Mutate a plan: S.update(planId, (plan) => { ... }, "reason"). Saves, records undo, emits plan:changed. */
  S.update = function (id, mutate, reason = "edit", { undoable = true, silent = false } = {}) {
    const plan = db.plans[id];
    if (!plan) return null;
    const before = JSON.stringify(plan);
    mutate(plan);
    App.model.normalizePlan(plan);
    App.places?.fixPlan?.(plan); // flights start/end at airports (js/places.js)
    plan.updatedAt = new Date().toISOString();
    if (reason !== "seed" && reason !== "auto") plan.userEdited = true;
    if (undoable) { undoStack.push({ id, json: before, reason }); if (undoStack.length > 60) undoStack.shift(); redoStack.length = 0; }
    persist();
    if (!silent) App.emit("plan:changed", { plan, reason });
    return plan;
  };
  S.canUndo = () => undoStack.length > 0;
  S.canRedo = () => redoStack.length > 0;
  S.undo = function () {
    const u = undoStack.pop(); if (!u) return false;
    redoStack.push({ id: u.id, json: JSON.stringify(db.plans[u.id]), reason: u.reason });
    db.plans[u.id] = JSON.parse(u.json); persist(); App.emit("plan:changed", { plan: db.plans[u.id], reason: "undo" }); return u.reason;
  };
  S.redo = function () {
    const r = redoStack.pop(); if (!r) return false;
    undoStack.push({ id: r.id, json: JSON.stringify(db.plans[r.id]), reason: r.reason });
    db.plans[r.id] = JSON.parse(r.json); persist(); App.emit("plan:changed", { plan: db.plans[r.id], reason: "redo" }); return r.reason;
  };

  S.create = function (partial = {}) {
    const start = partial.startDate || U.today();
    const plan = App.model.normalizePlan({
      id: U.uid("plan"), name: "Untitled trip", emoji: "🧳", people: 2, rooms: 1, startDate: start, endDate: U.addDays(start, 4),
      currency: "USD", origin: null, stays: [], events: [], checklist: {}, budgetExtras: [], seed: null,
      createdAt: new Date().toISOString(), ...partial,
    });
    App.places?.fixPlan?.(plan);
    plan.userEdited = true;
    db.plans[plan.id] = plan; db.order.unshift(plan.id); db.activeId = plan.id; persist();
    App.emit("plan:created", plan); App.emit("plan:switched", plan);
    return plan;
  };
  /** Add a fully-formed plan (e.g. sample data) without making it active or recording undo. */
  S.adopt = function (plan) {
    if (!plan?.id || db.plans[plan.id]) return null;
    db.plans[plan.id] = App.model.normalizePlan(plan); db.order.push(plan.id); persist(); App.emit("plan:created", plan);
    return plan;
  };
  S.duplicate = function (id) {
    const src = db.plans[id]; if (!src) return null;
    const copy = U.clone(src);
    copy.id = U.uid("plan"); copy.name = src.name + " (copy)"; copy.seed = null; copy.userEdited = true; copy.createdAt = new Date().toISOString();
    db.plans[copy.id] = copy; db.order.splice(db.order.indexOf(id) + 1, 0, copy.id); db.activeId = copy.id; persist();
    App.emit("plan:created", copy); App.emit("plan:switched", copy);
    return copy;
  };
  S.remove = function (id) {
    if (!db.plans[id]) return null;
    const removed = db.plans[id], idx = db.order.indexOf(id);
    delete db.plans[id]; db.order = db.order.filter((x) => x !== id);
    if (db.activeId === id) db.activeId = db.order[0] || null;
    persist(); App.emit("plan:deleted", removed); App.emit("plan:switched", S.active());
    return { restore: () => { db.plans[id] = removed; db.order.splice(Math.max(0, idx), 0, id); db.activeId = id; persist(); App.emit("plan:switched", removed); } };
  };
  S.resetSeed = function () {
    const seed = App.seed?.build?.(); if (!seed) return;
    db.plans[seed.id] = seed; if (!db.order.includes(seed.id)) db.order.unshift(seed.id); db.activeId = seed.id; persist();
    App.emit("plan:switched", seed);
  };
  S.export = (id) => JSON.stringify({ tripboard: 1, exportedAt: new Date().toISOString(), plan: db.plans[id] }, null, 2);
  S.import = function (text) {
    const parsed = JSON.parse(text);
    const plan = parsed.plan || parsed;
    if (!plan || !Array.isArray(plan.stays) || !Array.isArray(plan.events)) throw new Error("This file isn't a Tripboard plan.");
    plan.id = U.uid("plan"); plan.seed = null; plan.userEdited = true;
    db.plans[plan.id] = App.model.normalizePlan(plan); App.places?.fixPlan?.(plan); db.order.unshift(plan.id); db.activeId = plan.id; persist();
    App.emit("plan:created", plan); App.emit("plan:switched", plan);
    return plan;
  };

  // Convenience mutators (all go through S.update so undo + events work)
  S.addEvent = (planId, ev, reason = "add event") => { let created; S.update(planId, (p) => { created = normalizeEvent({ ...ev, id: ev.id || U.uid("ev") }); p.events.push(created); }, reason); return created; };
  S.updateEvent = (planId, evId, patch, reason = "edit event") => S.update(planId, (p) => { const e = p.events.find((x) => x.id === evId); if (e) Object.assign(e, patch); }, reason);
  S.deleteEvent = (planId, evId) => S.update(planId, (p) => { p.events = p.events.filter((x) => x.id !== evId); }, "delete event");
  S.addStay = (planId, stay) => { let created; S.update(planId, (p) => { created = normalizeStay({ ...stay, id: stay.id || U.uid("stay") }, p.stays.length); p.stays.push(created); sortStays(p); }, "add stop"); return created; };
  S.updateStay = (planId, stayId, patch) => S.update(planId, (p) => { const s = p.stays.find((x) => x.id === stayId); if (s) Object.assign(s, patch); sortStays(p); }, "edit stop");
  S.deleteStay = (planId, stayId) => S.update(planId, (p) => { p.stays = p.stays.filter((x) => x.id !== stayId); p.events.forEach((e) => { if (e.stayId === stayId) e.stayId = null; }); }, "delete stop");
  S.setHotel = (planId, stayId, hotel) => S.update(planId, (p) => { const s = p.stays.find((x) => x.id === stayId); if (s) s.hotel = hotel ? pickHotelFields(hotel) : null; }, hotel ? "pick hotel" : "remove hotel");

  function pickHotelFields(h) {
    const keep = ["name", "pn", "total", "lat", "lng", "url", "images", "theEdit", "selectHotelCredit", "refundable", "stars", "rating", "area", "points", "pointsBoost"];
    return Object.fromEntries(keep.filter((k) => h[k] !== undefined).map((k) => [k, h[k]]));
  }
  App.util.pickHotelFields = pickHotelFields;

  function sortStays(p) { p.stays.sort((a, b) => (a.checkin || "").localeCompare(b.checkin || "")); }
  function normalizeStay(s, i = 0) {
    return Object.assign({ id: U.uid("stay"), name: "New stop", lat: null, lng: null, checkin: null, checkout: null, color: U.PALETTE[i % U.PALETTE.length], notes: "", dataKey: null, hotel: null }, s);
  }
  function normalizeEvent(e) {
    const ev = Object.assign({ id: U.uid("ev"), kind: "activity", title: "Untitled", date: null, start: null, end: null, endDate: null, stayId: null, location: "", lat: null, lng: null, mode: null, from: null, to: null, intercity: false, cost: null, status: "planned", notes: "", links: [], ref: null, optional: false, color: null }, e);
    if (ev.start && ev.end && U.toMin(ev.end) <= U.toMin(ev.start) && !ev.endDate) ev.end = U.toHHMM(U.toMin(ev.start) + 60);
    return ev;
  }
  function normalizePlan(p) {
    p.version = 1;
    p.stays = (p.stays || []).map((s, i) => normalizeStay(s, i));
    p.events = (p.events || []).map(normalizeEvent);
    p.checklist = p.checklist || {};
    p.budgetExtras = p.budgetExtras || [];
    p.people = Math.max(1, +p.people || 1);
    p.rooms = Math.max(1, +p.rooms || Math.ceil(p.people / 2));
    sortStays(p);
    if (p.stays.length) {
      const first = p.stays[0].checkin, last = p.stays[p.stays.length - 1].checkout;
      if (first && (!p.startDate || first < p.startDate)) p.startDate = first;
      if (last && (!p.endDate || last > p.endDate)) p.endDate = last;
    }
    return p;
  }
  App.model = { normalizeEvent, normalizeStay, normalizePlan };

  // ───────────────────────────── Plan queries ─────────────────────────────
  const Q = (App.q = {});
  Q.days = (p) => (p?.startDate && p?.endDate ? U.dateRange(p.startDate, p.endDate) : []);
  Q.stay = (p, id) => p?.stays.find((s) => s.id === id) || null;
  /** The stay you sleep at on the night of `iso` (falls back to the last stay on the final day). */
  Q.stayForDate = (p, iso) => p?.stays.find((s) => iso >= s.checkin && iso < s.checkout) || (iso >= (p?.stays.at(-1)?.checkout || "~") ? p.stays.at(-1) : p?.stays.find((s) => iso < s.checkin) || null);
  Q.eventsOn = (p, iso) => (p?.events || []).filter((e) => e.date === iso || (e.endDate && e.date <= iso && iso <= e.endDate)).sort(Q.cmpEvents);
  Q.cmpEvents = (a, b) => (a.date || "").localeCompare(b.date || "") || (U.toMin(a.start) ?? -1) - (U.toMin(b.start) ?? -1) || (U.toMin(a.end) ?? 0) - (U.toMin(b.end) ?? 0);
  Q.colorOf = (p, e) => e.color || (e.kind !== "activity" && U.KIND[e.kind]?.color) || Q.stay(p, e.stayId)?.color || "#1a73e8";
  Q.nights = (s) => (s?.checkin && s?.checkout ? U.daysBetween(s.checkin, s.checkout) : 0);
  Q.intercity = (p) => (p?.events || []).filter((e) => e.kind === "travel" && e.intercity).sort(Q.cmpEvents);
  Q.unscheduled = (p) => (p?.events || []).filter((e) => !e.date);
  Q.located = (p) => (p?.events || []).filter((e) => e.lat != null && e.lng != null && e.kind !== "travel");

  // ───────────────────────────── Router ─────────────────────────────
  // #/<view>[/<arg>[/<arg2>]]   e.g. #/map, #/calendar/week/2026-12-28, #/guides/harbin, #/itinerary
  const R = (App.router = {});
  R.parse = () => { const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent); return { view: parts[0] || "map", args: parts.slice(1) }; };
  R.go = (view, ...args) => { const h = "#/" + [view, ...args].filter((x) => x != null && x !== "").map(encodeURIComponent).join("/"); if (location.hash !== h) location.hash = h; else App.emit("route", R.parse()); };
  R.replace = (view, ...args) => { const h = "#/" + [view, ...args].filter(Boolean).map(encodeURIComponent).join("/"); history.replaceState(null, "", h); };
  window.addEventListener("hashchange", () => App.emit("route", R.parse()));

  // ───────────────────────────── Views registry ─────────────────────────────
  // App.views.register("calendar", { title, icon, order, mount(el), show(args), hide(), refresh(plan) })
  const views = {};
  App.views = {
    register(id, def) { views[id] = { id, ...def }; },
    get: (id) => views[id],
    all: () => Object.values(views).sort((a, b) => (a.order ?? 99) - (b.order ?? 99)),
  };

  // ───────────────────────────── Geocoding (Photon / OSM, no key) ─────────────────────────────
  App.geo = {
    /** near: [lng, lat] (or { lng, lat, withinKm }) biases results; withinKm also drops anything farther away.
     *  Results with the same name within 2 km of each other (e.g. a node and a building) are merged. */
    async search(q, { limit = 8, near, withinKm, tags } = {}) {
      q = (q || "").trim(); if (q.length < 2) return [];
      if (near && !Array.isArray(near)) { withinKm = withinKm ?? near.withinKm; near = near.lng != null && near.lat != null ? [near.lng, near.lat] : null; }
      const radius = near && withinKm > 0 ? withinKm : null;
      const url = new URL("https://photon.komoot.io/api/");
      url.searchParams.set("q", q); url.searchParams.set("limit", radius ? Math.min(20, limit * 3) : limit + 2); url.searchParams.set("lang", "en");
      if (near) { url.searchParams.set("lat", near[1]); url.searchParams.set("lon", near[0]); }
      (tags || []).forEach((t) => url.searchParams.append("osm_tag", t)); // e.g. place:city, place:town
      if (radius) {
        const dLat = radius / 111, dLng = radius / (111 * Math.max(0.05, Math.cos((near[1] * Math.PI) / 180)));
        url.searchParams.set("bbox", [near[0] - dLng, near[1] - dLat, near[0] + dLng, near[1] + dLat].map((x) => x.toFixed(4)).join(","));
      }
      const res = await fetch(url); if (!res.ok) throw new Error("Place search failed");
      const json = await res.json();
      const all = json.features.map((f) => {
        const p = f.properties, [lng, lat] = f.geometry.coordinates;
        const parts = [p.name, p.city !== p.name ? p.city : null, p.state, p.country].filter(Boolean);
        return { name: p.name || p.city || parts[0], label: [...new Set(parts)].join(", "), lat, lng, type: p.osm_value || p.type, osmKey: p.osm_key || null, country: p.country, city: p.city, state: p.state || null };
      });
      const key = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
      const out = [];
      all.forEach((r) => {
        if (radius && (r.lat == null || U.km(near, [r.lng, r.lat]) > radius)) return;
        if (out.some((o) => key(o.name) === key(r.name) && o.lat != null && r.lat != null && U.km([o.lng, o.lat], [r.lng, r.lat]) <= 2)) return;
        out.push(r);
      });
      return out.slice(0, limit);
    },
    /** "City", "Town", "Village", "Country", "Airport", … for a search row (from Photon's osm_key/osm_value). */
    kind(r) {
      const v = String(r?.type || "").toLowerCase(), k = String(r?.osmKey || "").toLowerCase();
      const map = { city: "City", town: "Town", village: "Village", hamlet: "Village", locality: "Place", suburb: "Neighbourhood", quarter: "Neighbourhood",
        neighbourhood: "Neighbourhood", borough: "District", district: "District", county: "County", state: "Region", province: "Region", region: "Region",
        country: "Country", island: "Island", aerodrome: "Airport", airport: "Airport", station: "Station", hotel: "Hotel" };
      if (map[v]) return map[v];
      if (k === "boundary" && v === "administrative") return "Area";
      return v ? v.charAt(0).toUpperCase() + v.slice(1).replace(/_/g, " ") : "Place";
    },
    /** Is `name` a close spelling of what was typed (typos, a missing letter, or still typing)? "Naning" → Nanning. */
    closeName(typed, name) {
      const f = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
      const a = f(typed), b = f(name); if (!a || !b) return false;
      if (b.startsWith(a) || a === b) return true;
      const tol = a.length <= 4 ? 0 : a.length <= 7 ? 1 : 2;
      if (!tol) return false;
      const lev = (x, y) => {
        let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
        for (let i = 1; i <= x.length; i++) {
          const cur = [i];
          for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
          prev = cur;
        }
        return prev[y.length];
      };
      return lev(a, b) <= tol || (b.length > a.length && lev(a, b.slice(0, a.length)) <= tol);
    },
    /** Search for a place to stay (a stop): the normal search plus a cities/towns-only search in parallel, so a typo
     *  ("Naning") finds the city (Nanning) and not just a village that happens to be spelled that way. Cities and towns
     *  whose name is a close spelling of the query come first; each row is labelled "City · Guangxi, China". */
    async searchStops(q, opts = {}) {
      const [all, cities] = await Promise.all([
        App.geo.search(q, opts).catch((e) => e),
        App.geo.search(q, { ...opts, limit: 6, tags: ["place:city", "place:town"] }).catch((e) => e),
      ]);
      if (all instanceof Error && cities instanceof Error) throw all;
      const A = Array.isArray(all) ? all : [], C = Array.isArray(cities) ? cities : [];
      const isCity = (r) => ["city", "town"].includes(String(r.type || "").toLowerCase());
      const close = (r) => isCity(r) && App.geo.closeName(q, r.name);
      const fold = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
      const out = [];
      const push = (r) => {
        if (!r?.name) return;
        if (out.some((o) => fold(o.name) === fold(r.name) && (o.lat == null || r.lat == null || U.km([o.lng, o.lat], [r.lng, r.lat]) <= 30))) return;
        out.push(r);
      };
      [...C, ...A].filter(close).forEach(push);
      A.forEach(push);
      C.forEach(push);
      return out.slice(0, opts.limit || 8).map((r) => {
        const kind = App.geo.kind(r);
        const region = [...new Set([r.state, r.country].filter((x) => x && fold(x) !== fold(r.name)))].join(", ");
        return { ...r, kind, label: region ? `${kind} · ${region}` : kind };
      });
    },
    async wiki(title) {
      const r = await fetch("https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(title.replace(/ /g, "_")));
      if (!r.ok) return null;
      const d = await r.json();
      return { title: d.title, extract: d.extract, image: d.originalimage?.source || d.thumbnail?.source || null, page: d.content_urls?.desktop?.page };
    },

    // ── Live guides + photos from the Tripboard server (server/guide_providers.py) ──
    // Only when signed in to a server that has them; otherwise callers keep their Wikipedia fallback.
    /** True when /api/guide and /api/photos can be used (signed in, server reachable, not known to be missing). */
    live() { return !!(App.sync?.online && App.auth?.user && App.sync.status !== "offline" && !liveOff && navigator.onLine !== false); },
    /** Live guide for a stop: resolves to a guide object (data/guides/SCHEMA.md shape + image/imageCredit/live) or null.
     *  Rejects with { timeout: true } after `timeout` ms (the server keeps building and caches it for the next call). */
    guide(stay, { timeout = 6000 } = {}) {
      const k = guideKey(stay);
      if (guideMem[k] && guideMem[k] !== "pending") return Promise.resolve(guideMem[k]);
      const p = new URLSearchParams({ name: String(stay.name || "").split(/[·,]/)[0].trim(), lang: "en" });
      if (stay.lat != null && stay.lng != null) { p.set("lat", (+stay.lat).toFixed(4)); p.set("lng", (+stay.lng).toFixed(4)); }
      return apiGet("/api/guide?" + p, timeout).then((g) => { if (g && (g.places?.length || g.food?.length || g.summary)) { if (!g.partial) guideMem[k] = g; return g; } return null; });
    },
    /** A finished live guide already in memory (no request). */
    guideCached(stay) { const g = guideMem[guideKey(stay)]; return g && g !== "pending" ? g : null; },
    /** Best photo for a place or city: { url, credit, page } | null. Server (Commons, credits) when live, else Wikipedia.
     *  Cached in memory + localStorage (7 days). */
    async photo(q, near = {}) {
      q = String(q || "").trim(); if (q.length < 2) return null;
      const k = q.toLowerCase() + (near.lat != null ? `@${(+near.lat).toFixed(2)},${(+near.lng).toFixed(2)}` : "");
      const hit = photoStore()[k];
      if (hit && Date.now() - hit.t < 7 * 864e5) return hit.v;
      if (photoMem[k]) return photoMem[k];
      const job = (async () => {
        let v = null, ok = false;
        if (App.geo.live()) {
          try {
            const p = new URLSearchParams({ q });
            if (near.lat != null && near.lng != null) { p.set("lat", (+near.lat).toFixed(4)); p.set("lng", (+near.lng).toFixed(4)); }
            const r = await apiGet("/api/photos?" + p, 8000);
            const ph = r?.photos?.[0]; v = ph ? { url: ph.thumb || ph.url, credit: ph.credit || null, page: ph.page || null } : null; ok = true;
          } catch (e) { /* fall back below */ }
        }
        if (!ok && near.wiki !== false) {
          let w = null;
          try { w = await App.geo.wiki(q); ok = true; } catch (e) { ok = false; } // network error: don't remember "no photo"
          v = w?.image ? { url: w.image, credit: { source: "Wikipedia", url: w.page }, page: w.page } : null;
        }
        if (ok) { const s = photoStore(); s[k] = { v, t: Date.now() }; savePhotos(s); }
        delete photoMem[k];
        return v;
      })();
      photoMem[k] = job;
      return job;
    },
    /** Synchronous peek at the photo cache (undefined = never looked up). */
    photoCached(q, near = {}) {
      const k = String(q || "").trim().toLowerCase() + (near.lat != null ? `@${(+near.lat).toFixed(2)},${(+near.lng).toFixed(2)}` : "");
      const hit = photoStore()[k];
      return hit && Date.now() - hit.t < 7 * 864e5 ? hit.v : undefined;
    },
  };
  let liveOff = false;
  const guideMem = {}, photoMem = {};
  let photoCache = null;
  const PHOTO_KEY = "tb.photos.v1";
  const guideKey = (s) => `${String(s?.name || "").toLowerCase()}@${s?.lat != null ? (+s.lat).toFixed(2) : ""},${s?.lng != null ? (+s.lng).toFixed(2) : ""}`;
  function photoStore() {
    if (!photoCache) { try { photoCache = JSON.parse(localStorage.getItem(PHOTO_KEY) || "{}") || {}; } catch (e) { photoCache = {}; } }
    return photoCache;
  }
  const savePhotos = U.debounce((s) => {
    const keys = Object.keys(s);
    if (keys.length > 400) keys.sort((a, b) => s[a].t - s[b].t).slice(0, keys.length - 300).forEach((k) => delete s[k]);
    try { localStorage.setItem(PHOTO_KEY, JSON.stringify(s)); } catch (e) { /* storage full: memory only */ }
  }, 500);
  async function apiGet(path, timeout) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" }, signal: ctl.signal });
      if (r.status === 404) { liveOff = true; return null; }   // server without guide_providers
      if (!r.ok) throw Object.assign(new Error("live data " + r.status), { status: r.status });
      return await r.json();
    } catch (e) {
      if (e.name === "AbortError") throw Object.assign(new Error("timeout"), { timeout: true });
      throw e;
    } finally { clearTimeout(timer); }
  }

  // ───────────────────────────── Boot ─────────────────────────────
  // App.gate (optional, async) runs before loading data, e.g. to sign in against the server.
  // It may return { seed: false } to skip the built-in sample plan.
  App.start = async function () {
    let opts = {};
    try { if (App.gate) opts = (await App.gate()) || {}; } catch (e) { console.error("startup gate failed", e); }
    if (opts.halt) return;
    S.load(opts);
    App.emit("boot", S.active());
    App.shell?.start?.();
  };
  document.addEventListener("DOMContentLoaded", () => App.start());
})();
