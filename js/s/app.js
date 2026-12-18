/* Tripboard (simple) app frame: routes, header, trip layout, sheet manager, trip menu registry.
 *
 * Routes:   #/                 Home (your trips)
 *           #/trip/<id>        Trip (plan list + map)
 *           #/trip/<id>/day/<iso>   Trip scrolled to a day
 *           #/join/<token>     Invite landing (online mode, handled by js/sync.js)
 *
 * Module contracts (each module attaches to App and only registers at load time):
 *   App.home   = { render(el) }                              js/s/home.js
 *   App.plan   = { mount(el), render(plan, {day}) , scrollTo(iso|itemId) }   js/s/plan.js
 *   App.tripmap= { mount(el), render(plan), focus({day, itemId, stayId, lng, lat}) }  js/s/tripmap.js
 *   App.sheets.register(id, { title: string|fn(args,plan), width?: 440, render(el, args, plan), onClose?(),
 *                             modal?: true, side?: "right"|"left" })
 *     modal: false = no backdrop, the map stays usable. With side "left" it sits over the plan pane on desktop (the map
 *     stays visible on the right); on phones the map takes the top of the screen and the sheet the rest.
 *   App.sheets.open(id, args) / close() / current()  (one sheet at a time; re-rendered on plan:changed while open)
 *   App.tripMenu.add({ id, icon, label, order, when?(plan), onClick(plan) })
 *   App.costs.perPerson(plan) → number|null (js/s/costs.js) used by the header pill
 *   App.decide.count(plan) → number (js/s/decide.js) used by the header pill
 *   App.readOnly(plan) → bool: online viewer ("Can view" link): no add boxes, votes or edits
 * Online mode (js/sync.js): the header gets presence, a save status and the account avatar via App.sync.renderBar.
 * Bus: "select:day" {iso}, "select:item" {id}, "hover:item" {id|null}, "select:stay" {id}.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, G = App.group, { $, $$, esc } = U;

  // ───────────── Sheets ─────────────
  const sheetDefs = {};
  // ───────────── Resizable layout (sizes saved in this browser) ─────────────
  const LAYOUT_KEY = "tb.layout.v1";
  const layoutPrefs = (() => { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {}; } catch (e) { return {}; } })();
  const saveLayout = () => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layoutPrefs)); } catch (e) { /* storage full/blocked */ } };
  const isPhone = () => matchMedia("(max-width: 900px)").matches;
  App.layout = {
    get: (k) => layoutPrefs[k],
    set(k, v) { if (v == null) delete layoutPrefs[k]; else layoutPrefs[k] = v; saveLayout(); },
    reset() { Object.keys(layoutPrefs).forEach((k) => delete layoutPrefs[k]); saveLayout(); applyPlanWidth(); },
  };
  /** A drag handle (also keyboard: ←/→ or ↑/↓ by 24 px, double-click resets). get() → current size; set(px, done). */
  function resizer({ axis = "x", label, get, set, reset, invert = false }) {
    const h = U.h(`<div class="s-resizer ${axis === "x" ? "rx" : "ry"}" role="separator" tabindex="0" aria-orientation="${axis === "x" ? "vertical" : "horizontal"}" aria-label="${esc(label)}" title="${esc(label)} · drag to resize, double-click to reset" data-testid="resizer"></div>`);
    let start = null, raf = 0;
    const pos = (e) => (axis === "x" ? e.clientX : e.clientY);
    h.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      start = { p: pos(e), v: get() }; h.setPointerCapture(e.pointerId); document.body.classList.add("s-resizing");
    });
    h.addEventListener("pointermove", (e) => {
      if (!start) return;
      const d = (pos(e) - start.p) * (invert ? -1 : 1), v = start.v + d;
      cancelAnimationFrame(raf); raf = requestAnimationFrame(() => set(v, false));
    });
    const end = (e) => { if (!start) return; const d = (pos(e) - start.p) * (invert ? -1 : 1); set(start.v + d, true); start = null; document.body.classList.remove("s-resizing"); };
    h.addEventListener("pointerup", end); h.addEventListener("pointercancel", end);
    h.addEventListener("dblclick", (e) => { e.stopPropagation(); reset(); });
    h.addEventListener("keydown", (e) => {
      const k = { ArrowLeft: -24, ArrowRight: 24, ArrowUp: -24, ArrowDown: 24 }[e.key];
      if (k == null) return; e.preventDefault(); e.stopPropagation(); set(get() + k * (invert ? -1 : 1), true);
    });
    return h;
  }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // Plan | map split (desktop)
  function applyPlanWidth() {
    const body = $(".s-body"); if (!body) return;
    const w = layoutPrefs.plan;
    if (w && !isPhone()) { const px = clamp(w, 340, innerWidth - 320); body.style.gridTemplateColumns = `${px}px 1fr`; }
    else body.style.gridTemplateColumns = "";
    const h = $(".s-body > .s-resizer"); if (h) h.style.left = ($("#s-plan")?.offsetWidth || 0) - 4 + "px";
    App.tripmap?.resize?.();
  }
  function mountPlanResizer() {
    const body = $(".s-body"); if (!body || $(".s-body > .s-resizer")) return;
    const h = resizer({
      label: "Resize the plan and map",
      get: () => $("#s-plan").offsetWidth,
      set: (v, done) => { layoutPrefs.plan = Math.round(clamp(v, 340, innerWidth - 320)); applyPlanWidth(); if (done) saveLayout(); },
      reset: () => { delete layoutPrefs.plan; saveLayout(); applyPlanWidth(); },
    });
    body.appendChild(h);
    applyPlanWidth();
  }
  addEventListener("resize", () => applyPlanWidth());

  // Sheets: width per sheet (desktop), height (phone)
  function sheetKey(id, def) { return def.side === "left" ? "sheet:left" : "sheet:" + id; }
  function applySheetSize(wrap, id, def) {
    const aside = $(".s-sheet", wrap);
    if (isPhone()) {
      const vh = layoutPrefs["sheet:h"];
      aside.style.height = vh ? `${clamp(vh, 30, 92)}vh` : "";
      aside.style.maxHeight = vh ? "none" : "";
    } else {
      const w = layoutPrefs[sheetKey(id, def)];
      const px = w ? clamp(w, 320, innerWidth - 120) : def.side === "left" ? ($("#s-plan")?.offsetWidth || null) : null;
      aside.style.setProperty(def.side === "left" ? "--lw" : "--w", px ? px + "px" : `${def.width || 440}px`);
      if (def.side === "left" && !px) aside.style.removeProperty("--lw");
      aside.style.height = ""; aside.style.maxHeight = "";
    }
    if (def.modal === false) App.tripmap?.resize?.();
  }
  function mountSheetResizer(wrap, id, def) {
    const aside = $(".s-sheet", wrap), left = def.side === "left";
    const hx = resizer({
      label: "Resize this panel", invert: !left,
      get: () => aside.offsetWidth,
      set: (v, done) => { layoutPrefs[sheetKey(id, def)] = Math.round(clamp(v, 320, innerWidth - 120)); applySheetSize(wrap, id, def); if (done) saveLayout(); },
      reset: () => { delete layoutPrefs[sheetKey(id, def)]; saveLayout(); applySheetSize(wrap, id, def); },
    });
    hx.classList.add(left ? "edge-r" : "edge-l");
    const hy = resizer({
      axis: "y", label: "Resize this panel", invert: true,
      get: () => aside.offsetHeight,
      set: (v, done) => { layoutPrefs["sheet:h"] = Math.round(clamp((v / innerHeight) * 100, 30, 92)); applySheetSize(wrap, id, def); if (done) saveLayout(); },
      reset: () => { delete layoutPrefs["sheet:h"]; saveLayout(); applySheetSize(wrap, id, def); },
    });
    hy.classList.add("edge-t");
    aside.append(hx, hy);
    applySheetSize(wrap, id, def);
  }

  let cur = null; // { id, args, el }
  App.sheets = {
    register(id, def) { sheetDefs[id] = def; },
    current: () => cur,
    open(id, args = {}) {
      const def = sheetDefs[id]; if (!def) { console.warn("no sheet", id); return; }
      if (cur) closeSheet(true);
      const plan = App.store.active(), modal = def.modal !== false, side = def.side === "left" ? "left" : "right";
      const wrap = U.h(`<div class="s-sheet-wrap ${modal ? "" : "nonmodal"} side-${side}" data-testid="sheet-wrap">${modal ? `<div class="s-sheet-backdrop"></div>` : ""}
        <aside class="s-sheet" role="dialog" aria-modal="${modal}" data-testid="sheet" data-sheet="${esc(id)}" style="--w:${def.width || 440}px">
          <header class="s-sheet-head"><h2></h2><button class="s-icon" data-testid="sheet-close" aria-label="Close">✕</button></header>
          <div class="s-sheet-body"></div></aside></div>`);
      document.body.appendChild(wrap);
      mountSheetResizer(wrap, id, def);
      cur = { id, args, el: wrap, def };
      const bd = $(".s-sheet-backdrop", wrap); if (bd) bd.onclick = () => closeSheet();
      if (!modal) { document.body.classList.add("s-sheet-nonmodal"); requestAnimationFrame(() => App.tripmap?.resize?.()); }
      $("[data-testid=sheet-close]", wrap).onclick = () => closeSheet();
      renderSheet();
      requestAnimationFrame(() => wrap.classList.add("in"));
      const f = $(".s-sheet-body [autofocus]", wrap); if (f) setTimeout(() => f.focus(), 60);
    },
    close: () => closeSheet(),
    refresh: () => cur && renderSheet(true),
  };
  function renderSheet(keepScroll) {
    if (!cur) return;
    const plan = App.store.active(), body = $(".s-sheet-body", cur.el), st = body.scrollTop;
    const t = typeof cur.def.title === "function" ? cur.def.title(cur.args, plan) : cur.def.title || "";
    $(".s-sheet-head h2", cur.el).textContent = t;
    // Keep keyboard focus on the same control (e.g. an RSVP avatar) across the re-render.
    const a = document.activeElement, fk = a && body.contains(a) && a.dataset?.testid ? { t: a.dataset.testid, m: a.dataset.mid } : null;
    try { cur.def.render(body, cur.args, plan); } catch (e) { console.error(e); body.innerHTML = `<p class="s-muted">Something went wrong: ${esc(e.message)}</p>`; }
    if (keepScroll) body.scrollTop = st;
    if (fk && !body.contains(document.activeElement)) {
      const sel = `[data-testid="${CSS.escape(fk.t)}"]${fk.m ? `[data-mid="${CSS.escape(fk.m)}"]` : ""}`;
      body.querySelector(sel)?.focus({ preventScroll: true });
    }
  }
  function closeSheet(immediate) {
    if (!cur) return;
    // Commit a field that's still being edited (its change/blur save) before the sheet goes away.
    const ae = document.activeElement;
    if (ae && cur.el.contains(ae) && typeof ae.blur === "function") ae.blur();
    const c = cur; cur = null;
    if (c.def.modal === false) document.body.classList.remove("s-sheet-nonmodal");
    try { c.def.onClose?.(c.args); } catch (e) { console.error(e); }
    c.el.classList.remove("in");
    setTimeout(() => c.el.remove(), immediate ? 0 : 180);
  }
  // Re-render an open sheet when the plan changes, but never under the user's hands: while a field in the sheet has
  // focus, or while a pointer press that started in the sheet is still in progress (a blur-triggered save happens
  // between mousedown and click), defer until it's safe.
  // Only a field the user is typing into (or a select they're choosing in) counts: a focused *button* doesn't. Treating a
  // focused button as busy was why tapping "Who's going" didn't update the open sheet until focus moved away.
  let pressing = false;
  const editing = (a) => !!a && a.matches?.("textarea, select, [contenteditable=''], [contenteditable=true], input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=range])");
  const busy = () => pressing || (cur && cur.el.contains(document.activeElement) && editing(document.activeElement));
  const flush = () => setTimeout(() => { if (cur?.dirty && !busy()) { cur.dirty = false; renderSheet(true); } }, 0);
  App.on("plan:changed", () => { if (!cur || cur.def.live === false) return; if (busy()) cur.dirty = true; else renderSheet(true); });
  document.addEventListener("pointerdown", (e) => { pressing = !!(cur && cur.el.contains(e.target)); }, true);
  document.addEventListener("pointerup", () => { if (pressing) { pressing = false; setTimeout(flush, 0); } }, true);
  document.addEventListener("pointercancel", () => { pressing = false; flush(); }, true);
  document.addEventListener("focusout", flush);

  // ───────────── Trip menu ─────────────
  const menuItems = [];
  App.tripMenu = { add: (it) => { menuItems.push(it); menuItems.sort((a, b) => (a.order ?? 50) - (b.order ?? 50)); }, items: () => menuItems };

  // ───────────── Shell ─────────────
  const shell = (App.shell = { current: null });
  let layout = null;

  shell.start = function () {
    document.body.innerHTML = `<div id="s-app"></div>`;
    App.on("route", route);
    App.on("plan:switched", () => { if (shell.current === "trip") route(App.router.parse()); });
    App.on("plan:changed", ({ plan, reason }) => { if (shell.current === "trip") { if (plan && plan.id !== App.store.active()?.id) return; renderHeader(); App.plan?.render?.(plan); App.tripmap?.render?.(plan); notifyResolved(plan || App.store.active()); } else if (shell.current === "home") App.home?.render?.($("#s-app")); });
    // Returning visitor with a bare URL lands back on the trip they had open
    if (!location.hash || location.hash === "#") {
      const last = App.store.prefs().lastTrip;
      if (last && App.store.get(last)) App.router.replace("trip", last); else App.router.replace("");
    }
    route(App.router.parse());
  };

  function route({ view, args }) {
    if (cur && !(view === "trip" && cur.args?.keepOnRoute)) closeSheet(true);
    if (view === "trip" && args[0]) {
      const plan = App.store.get(args[0]);
      if (!plan) { App.ui.toast("That trip isn't available"); App.router.go(""); return; }
      if (App.store.active()?.id !== plan.id) App.store.setActive(plan.id);
      showTrip(plan, args[1] === "day" ? args[2] : null);
      return;
    }
    if (view === "join") return; // sync.js renders the invite landing
    showHome();
  }

  function showHome() {
    shell.current = "home";
    layout = null;
    document.title = "Tripboard";
    const root = $("#s-app");
    root.className = "s-home-root";
    root.innerHTML = "";
    App.home?.render?.(root);
  }

  function showTrip(plan, day) {
    const root = $("#s-app");
    if (shell.current !== "trip" || !layout || !root.contains(layout)) {
      root.className = "s-trip-root";
      root.innerHTML = `<div class="s-trip" data-testid="trip">
        <header class="s-head" data-testid="trip-head"></header>
        <div class="s-verbar" data-testid="version-banner" hidden></div>
        <div class="s-body">
          <main class="s-plan-pane" id="s-plan" data-testid="plan"></main>
          <section class="s-map-pane" id="s-map" data-testid="map" aria-label="Map"></section>
        </div>
        <button class="s-map-toggle" data-testid="map-toggle" aria-label="Map"><span aria-hidden="true">🗺</span> Map</button>
      </div>`;
      layout = $(".s-trip", root);
      $("[data-testid=map-toggle]", root).onclick = () => {
        const on = layout.classList.toggle("map-open");
        // The accessible name is the visible word ("Map" / "List"); the icon is decoration.
        const t = $("[data-testid=map-toggle]", root);
        t.innerHTML = on ? `<span aria-hidden="true">☰</span> List` : `<span aria-hidden="true">🗺</span> Map`;
        t.setAttribute("aria-label", on ? "List" : "Map");
        if (on) setTimeout(() => App.tripmap?.resize?.(), 50);
      };
      App.plan?.mount?.($("#s-plan"));
      mountPlanResizer();
      App.tripmap?.mount?.($("#s-map"));
    }
    shell.current = "trip";
    if (App.store.prefs().lastTrip !== plan.id) App.store.setPref("lastTrip", plan.id);
    document.title = `${plan.name} · Tripboard`;
    renderHeader();
    App.plan?.render?.(plan, { day });
    App.tripmap?.render?.(plan);
    if (day) { App.plan?.scrollTo?.(day); App.emit("select:day", { iso: day }); }
    notifyResolved(plan);
  }

  App.readOnly = (plan) => !!(plan && App.sync?.readOnly?.(plan.id));

  /** Header cost pill: what *I* pay ("$430 your share"; phone: "You: $430"). Solo trips and viewers (who pay nothing)
   *  see the group figure, labelled as such ("$X average per person"): one definition everywhere, never a bare
   *  "per person" that could be mistaken for someone's share. The Costs sheet has the full breakdown. */
  function costPill(plan, ro) {
    const fmt = (n) => (App.costs?.money ? App.costs.money(n, {}, plan) : U.money(n));
    const m = App.costs?.model?.(plan);
    if (!m || !(m.total > 0)) return { html: "Costs" };
    const me = G.meId(plan), people = G.members(plan);
    const mine = !ro && people.length > 1 && m.people?.find((r) => r.member.id === me);
    if (mine) {
      const v = fmt(Math.round(mine.total));
      return { mine: true, html: phoneMQ.matches ? `<small class="s-pill-you">You:</small> ${v}` : `${v} <small>your share</small>`, aria: `Your share: ${v}. Open costs` };
    }
    const planned = +plan.expectedPeople || 0;
    if (!ro && people.length < planned) {            // friends haven't joined yet: split by the group you planned for
      const v = fmt(Math.round(m.total / planned));
      return { html: `${v} <small class="s-pill-pp">per person · ${planned} planned</small>`, aria: `${v} per person for ${planned} planned travelers. Open costs` };
    }
    if (!ro && people.length <= 1) {                  // just you: the whole trip is your cost
      const t = fmt(Math.round(m.total));
      return { html: `${t} <small class="s-pill-pp">total</small>`, aria: `Trip total: ${t}. Open costs` };
    }
    const v = fmt(Math.round(m.average));
    return { html: `${v} <small class="s-pill-pp">average per person</small>`, aria: `${v} average per person. Open costs` };
  }
  shell.costPill = costPill;
  const phoneMQ = matchMedia("(max-width: 900px)");
  phoneMQ.addEventListener?.("change", () => { if (shell.current === "trip") renderHeader(); });

  // ───────────── "Maya declined your suggestion: …" ─────────────
  // When someone else accepts or declines a suggestion I made (here or live from another device), say so once.
  // Seen decisions are kept per trip + member (App.group.seenDecisions), so each one is announced once, across reloads.
  function notifyResolved(plan) {
    if (!plan || App.readOnly(plan)) return;
    const me = G.meId(plan); if (!me) return;
    const fresh = G.unseenDecisions(plan, me);
    if (!fresh.length) return;
    G.markDecisionsSeen(plan, fresh.map((s) => s.id), me);
    // "Add Fado night", "Stay at Memmo Alfama"; changes say what: "Changing Lisbon's dates to Apr 2–5 (3 nights)"
    const what = (s) => {
      if (!/^edit_/.test(s.type)) return G.describe(plan, s).title;
      const t = App.plan?.util?.sentence?.(plan, s) || "", who = G.member(plan, s.authorId)?.name || "";
      const r = t.startsWith(who + " suggests ") ? t.slice(who.length + 10) : G.describe(plan, s).title;
      return r.charAt(0).toUpperCase() + r.slice(1);
    };
    const by = (s) => G.member(plan, s.resolvedBy)?.name || "The organizer";
    const verb = (s) => (s.status === "accepted" ? "accepted" : "declined");
    const s0 = fresh[fresh.length - 1];
    const msg = fresh.length === 1 ? `${by(s0)} ${verb(s0)} your suggestion: ${what(s0)}`
      : `${fresh.filter((s) => s.status === "accepted").length} of your suggestions accepted, ${fresh.filter((s) => s.status === "declined").length} declined`;
    setTimeout(() => App.ui.toast(msg, { ms: 6000 }), 0);
  }
  shell.notifyResolved = notifyResolved;

  // View only: nothing may change the trip, so a stray control (a guide "Add", a hotel pick) can't create a local
  // suggestion and claim "Sent to … for approval". The UI doesn't draw these controls for viewers; this is the backstop.
  (function guardViewer() {
    const S = App.store, blocked = () => App.ui?.toast?.("You can only view this trip");
    [["addEvent", null], ["addStay", null], ["updateEvent", "plan"], ["deleteEvent", "plan"], ["setHotel", "plan"], ["updateStay", "plan"], ["deleteStay", "plan"]].forEach(([k, ret]) => {
      const orig = S[k]; if (typeof orig !== "function") return;
      S[k] = function (planId, ...rest) { const p = S.get(planId); if (p && App.readOnly(p)) { blocked(); return ret === "plan" ? p : null; } return orig.call(this, planId, ...rest); };
    });
    const sug = G.suggest;
    if (typeof sug === "function") G.suggest = function (planId, ...rest) { const p = App.store.get(planId); if (p && App.readOnly(p)) { blocked(); return null; } return sug.call(this, planId, ...rest); };
  })();

  function renderHeader() {
    const plan = App.store.active(), head = $("[data-testid=trip-head]");
    if (!plan || !head) return;
    const ro = App.readOnly(plan), online = !!App.sync?.online;
    layout?.classList.toggle("s-ro", ro);
    // A live update must not steal the trip name from under the user's cursor.
    const prev = $("[data-testid=trip-name]", head), typing = prev && document.activeElement === prev ? { v: prev.value, a: prev.selectionStart, b: prev.selectionEnd } : null;
    const decide = App.decide?.count?.(plan) || 0;
    // Nothing to decide, but my own suggestions are still waiting: one pill to see where they stand. Decided ones are
    // announced once by a toast (notifyResolved) and don't keep the pill alive (UX audit 8: a stale "Your suggestions 1").
    const yours = decide || ro ? 0 : (App.decide?.mine?.(plan) || []).filter((s) => s.status === "open").length;
    const pill = costPill(plan, ro);
    const people = G.members(plan);
    const html = `
      <a class="s-back" href="#/" data-testid="back-home" aria-label="All trips">‹ <span>Trips</span></a>
      <div class="s-title">
        <input class="s-name" data-testid="trip-name" value="${esc(plan.name)}" aria-label="Trip name" maxlength="80" ${ro ? "readonly" : ""}>
        <div class="s-dates">${plan.startDate ? esc(U.fmtRange(plan.startDate, plan.endDate)) : "Dates not set"} · ${(+plan.expectedPeople || 0) > people.length ? `${+plan.expectedPeople} travelers · ${people.length} joined` : `${people.length} ${people.length === 1 ? "traveler" : "travelers"}`}</div>
      </div>
      <div class="s-head-actions">
        ${online ? `<span class="s-sync" data-testid="sync"></span>` : ""}
        ${decide ? `<button class="s-pill decide" data-testid="decide-pill">${G.canDecide(plan) && !ro ? "To decide" : "To vote"} <b>${decide}</b></button>` : ""}
        ${yours ? `<button class="s-pill yours" data-testid="yours-pill" aria-label="Your suggestions (${yours})"><span class="s-pill-lg">Your suggestions</span><span class="s-pill-sm">Suggestions</span> <b>${yours}</b></button>` : ""}
        <button class="s-pill cost ${pill.mine ? "mine" : ""}" data-testid="cost-pill" title="Costs" ${pill.aria ? `aria-label="${esc(pill.aria)}"` : ""}>${pill.html}</button>
        <button class="s-people ${people.length > 1 ? "many" : ""}" data-testid="invite-btn" title="${online ? "People & invite" : "Who's coming"}" aria-label="${online ? "People & invite" : "People"} (${people.length})">${G.avatarStack(plan, people.map((m) => m.id), 28, 4)}<span class="s-people-l">${online ? (people.length > 1 ? "Invite" : "Invite friends") : "People"}</span></button>
        <button class="s-icon" data-testid="trip-menu" aria-label="Trip menu">⋯</button>
      </div>`;
    // Only rebuild the header when it changes: a live update or save status re-rendering it between a tap's
    // pointerdown and click swallowed the tap (the "dead" avatars / back arrow in UX audit 6).
    const fresh = head._html !== html || head._online !== online || !head.firstElementChild;
    if (fresh) {
      head.innerHTML = html; head._html = html; head._online = online;
      if (online) {
        App.sync.renderBar?.($(".s-sync", head), plan, { account: false });
        const acct = App.sync.accountButton?.({ compact: true }); if (acct) $(".s-head-actions", head).appendChild(acct);
      }
    }
    const name = $("[data-testid=trip-name]", head);
    if (fresh && typing) { name.value = typing.v; name.focus(); try { name.setSelectionRange(typing.a, typing.b); } catch (e) { /* */ } }
    const save = () => { if (ro) return; const v = name.value.trim(); if (v && v !== plan.name) App.store.update(plan.id, (p) => { p.name = v; }, "rename trip"); else name.value = plan.name; };
    name.onchange = save; name.onkeydown = (e) => { if (e.key === "Enter") name.blur(); if (e.key === "Escape") { name.value = plan.name; name.blur(); } };
    const dp = $("[data-testid=decide-pill]", head), yp = $("[data-testid=yours-pill]", head), cp = $("[data-testid=cost-pill]", head);
    if (dp) dp.onclick = () => openDecide(plan);
    if (yp) yp.onclick = () => App.sheets.open("decide");
    if (cp) cp.onclick = () => App.sheets.open("costs");
    $("[data-testid=invite-btn]", head).onclick = () => App.sheets.open("people");
    $("[data-testid=trip-menu]", head).onclick = (e) => {
      const items = menuItems.filter((it) => !it.when || it.when(plan)).map((it) => ({ icon: it.icon, label: it.label, danger: it.danger, onClick: () => it.onClick(plan) }));
      App.ui.menu(e.currentTarget, items);
    };
    renderVersionBar(plan);
  }
  shell.renderHeader = renderHeader;

  /** "To decide": with exactly one item that has a card in the plan, go to that card (it has the same Accept / vote
   *  buttons) instead of opening a second copy in a sheet; otherwise open the sheet. */
  function openDecide(plan) {
    const list = App.decide?.pending?.(plan) || [];
    const card = list.length === 1 && document.querySelector(`[data-testid=plan] [data-testid=proposal][data-sug="${CSS.escape(list[0].id)}"]`);
    if (!card || !card.getClientRects().length) return App.sheets.open("decide");      // none, or in a folded day
    if (App.sheets.current?.()) closeSheet();
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("s-flash"); void card.offsetWidth; card.classList.add("s-flash");
    setTimeout(() => card.classList.remove("s-flash"), 2200);
    (card.querySelector("[data-testid=accept], [data-testid=vote-up]"))?.focus({ preventScroll: true });
  }
  shell.openDecide = openDecide;

  /** A version ("Sam's version") gets a slim banner under the header: whose version, "Suggest these changes to Maya"
   *  (its creator, when they don't organize the main trip), Compare, Back to main trip. */
  function renderVersionBar(plan) {
    const bar = $("[data-testid=version-banner]");
    if (!bar) return;
    const root = plan?.variantOf ? (App.versions?.root?.(plan) || G.rootOf(plan)) : null;
    if (!root) { bar.hidden = true; bar.innerHTML = ""; return; }
    const author = G.member(plan, plan.variantAuthor), mine = plan.variantAuthor && plan.variantAuthor === G.meId(plan);
    const whose = mine ? "your version" : author ? `${author.name}'s version` : "another version";
    const hasRoot = root.id !== plan.id;
    // Phone: one compact line ("your version · Suggest to Maya · Compare · Main trip"); the long words hide via CSS.
    const org = esc(App.decide?.organizerLabel?.(root) || "the organizer");
    const html = `<span class="s-verbar-ic" aria-hidden="true">🔀</span><span class="s-verbar-t"><span class="s-verbar-lg">You're looking at </span><b>${esc(whose)}</b>${hasRoot ? `<span class="s-verbar-sub"> of ${esc(root.name)}</span>` : ""}</span>
      ${App.versions?.canSuggest?.(plan) ? (App.versions.sent?.(plan) ? `<button class="s-btn sm sent" data-testid="version-suggest" disabled>Sent to ${org} ✓</button>` : `<button class="s-btn sm primary" data-testid="version-suggest">Suggest<span class="s-verbar-lg"> these changes</span> to ${org}</button>`) : ""}
      <button class="sp-link" data-testid="version-compare">Compare</button>
      ${hasRoot ? `<button class="sp-link" data-testid="version-back"><span class="s-verbar-lg">Back to </span>main trip</button>` : ""}`;
    if (bar._html !== html) { bar.innerHTML = html; bar._html = html; }
    bar.hidden = false;
    $("[data-testid=version-compare]", bar).onclick = () => App.sheets.open("compare");
    const sug = $("[data-testid=version-suggest]", bar);
    if (sug) sug.onclick = () => App.versions.suggestChanges(plan.id);
    const back = $("[data-testid=version-back]", bar);
    if (back) back.onclick = () => App.router.go("trip", root.id);
  }

  // Only the essentials as shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && cur && !document.querySelector(".tb-modal-backdrop, .tb-popover")) { e.preventDefault(); closeSheet(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.target.closest("input, textarea, [contenteditable]")) {
      e.preventDefault();
      const r = e.shiftKey ? App.store.redo() : App.store.undo();
      if (r) App.ui.toast(`${e.shiftKey ? "Redid" : "Undid"}: ${r}`);
    }
  });

  /** Toast with an Undo button for the last store change. */
  App.undoToast = (msg) => App.ui.toast(msg, { action: { label: "Undo", fn: () => App.store.undo() } });
})();
