/* Tripboard calendar view: Google Calendar-style day / week / trip / month / agenda views for the active plan,
 * with drag-to-create, drag-to-move, resize, quick-create and event cards, plus RFC 5545 .ics export.
 *
 * Routes: #/calendar/<mode>/<YYYY-MM-DD>   mode: day | week | trip | month | agenda
 * Public API: App.calendar.exportIcs(plan) → true (downloads <plan>.ics)
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U, Q = App.q;

  const MODES = ["day", "week", "trip", "month", "agenda"];
  const MODE_LABEL = { day: "Day", week: "Week", trip: "Trip", month: "Month", agenda: "Agenda" };
  const MODE_KEY = { day: "d", week: "w", trip: "r", month: "o", agenda: "a" };
  const SNAP = 15, DAY_MIN = 24 * 60;
  const isISO = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
  const mq = matchMedia("(max-width: 760px)");
  const isMobile = () => mq.matches;

  const st = {
    root: null, main: null, side: null, bar: null,
    mode: null, date: null, visible: false, selectedId: null, sideOpen: false, miniMonth: null,
    drag: null, dirty: false, pendingFocus: null, flashId: null, popWasOpen: false, lastKey: "", planId: null, selfEmit: false,
  };

  // ───────────────────────── helpers ─────────────────────────
  const plan = () => App.store.active();
  const pref = (k, d) => (App.store.prefs()?.[k] ?? d);
  const hourH = () => (pref("cal.dense", false) ? 36 : isMobile() ? 44 : 48);
  const hiddenStays = () => new Set(pref("cal.hiddenStays", []));
  const hiddenKinds = () => new Set(pref("cal.hiddenKinds", []));
  const HHMM = (m) => (m >= DAY_MIN ? "23:59" : U.toHHMM(m));
  const snap = (m) => Math.round(m / SNAP) * SNAP;
  const isMulti = (e) => !!(e.endDate && e.date && e.endDate > e.date);
  const isAllDay = (e) => !!e.date && (!e.start || isMulti(e));
  const findEv = (id) => plan()?.events.find((e) => e.id === id) || null;
  const stayKey = (p, e) => (e.stayId && Q.stay(p, e.stayId) ? e.stayId : "_none");
  const visibleEv = (p, e, hs = hiddenStays(), hk = hiddenKinds()) => !hk.has(e.kind) && !hs.has(stayKey(p, e));
  const fmtLong = (d) => U.fmtDate(d, { weekday: "long", month: "long", day: "numeric" });
  const addMonths = (iso, n) => { const d = U.dt(iso.slice(0, 7) + "-01"); d.setMonth(d.getMonth() + n); return U.iso(d); };
  const costTotal = (p, e) => (e.cost?.usd ? (e.cost.perPerson ? e.cost.usd * (p.people || 1) : e.cost.usd) : 0);
  /** The stay you sleep at on night `d` (exact: no fallback outside the stays). */
  const nightStay = (p, d) => p?.stays.find((s) => s.checkin && s.checkout && d >= s.checkin && d < s.checkout) || null;
  const stayOnDay = (p, d) => nightStay(p, d) || p?.stays.find((s) => s.checkout === d) || null;
  const inTrip = (p, d) => !!(p?.startDate && p?.endDate && d >= p.startDate && d <= p.endDate);
  const dayNum = (p, d) => (inTrip(p, d) ? U.daysBetween(p.startDate, d) + 1 : null);
  const hourLabel = (h) => (h === 0 ? "" : `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`);
  const minFromY = (col, y) => ((y - col.getBoundingClientRect().top) / hourH()) * 60;
  const closePop = () => App.ui.closePopover?.();

  // ───────────────────────── group helpers (suggestions, people, RSVP) ─────────────────────────
  const G = () => App.group || null;
  const members = (p) => G()?.members?.(p) || [];
  const meId = (p) => G()?.meId?.(p) || null;
  const memberOf = (p, id) => G()?.member?.(p, id) || null;
  const suggesting = (p) => !!(p && G()?.suggestMode?.(p.id));
  const showSugs = () => pref("cal.showSugs", true);
  const hiddenPeople = () => new Set(pref("cal.hiddenPeople", []));
  const av = (m, size = 18) => G()?.avatar?.(m, size) || "";
  const authorColor = (p, s) => memberOf(p, s.authorId)?.color || "#1a73e8";
  const firstName = (p, id, cap = true) => (id && id === meId(p) ? (cap ? "You" : "you") : memberOf(p, id)?.name || "Someone");
  const timeChanged = (v) => { const b = v._sug?.before || {}; return ["date", "start", "end", "endDate"].some((k) => (v[k] ?? null) !== (b[k] ?? null)); };
  /** Open suggestions visible on the calendar (honors the People filters). Computed once per render. */
  function sugCtx(p) {
    const g = G(), out = { ghosts: [], byTarget: {}, ghostById: {}, movedIds: new Set() };
    if (!g || !p || !showSugs()) return out;
    const hp = hiddenPeople(), ok = (s) => !hp.has(s.authorId);
    out.ghosts = (g.virtualEvents?.(p) || []).filter((v) => ok(v._sug) && (v._ghost === "add" || timeChanged(v)));
    out.ghosts.forEach((v) => { out.ghostById[v.id] = v; if (v._origId) out.movedIds.add(v._origId); });
    Object.entries(g.targetsIndex?.(p) || {}).forEach(([k, list]) => { const l = list.filter(ok); if (l.length) out.byTarget[k] = l; });
    return out;
  }
  st.sx = { ghosts: [], byTarget: {}, ghostById: {}, movedIds: new Set() };
  const isGhost = (e) => !!e?._sug;
  const findAny = (id) => findEv(id) || st.sx.ghostById[id] || null;
  /** Class names + badge HTML marking a real event that has open suggestions on it. */
  function sugDeco(p, e) {
    const list = st.sx.byTarget[e.id]; if (!list) return { cls: "", badge: "" };
    const rem = list.filter((s) => s.type === "remove_event"), edits = list.filter((s) => s.type === "edit_event");
    const cls = [rem.length && "gp-removing", st.sx.movedIds.has(e.id) && "cal-moving"].filter(Boolean).join(" ");
    const tip = list.map((s) => `${firstName(p, s.authorId)} ${s.type === "remove_event" ? "suggest" + (s.authorId === meId(p) ? "" : "s") + " removing this" : "suggest" + (s.authorId === meId(p) ? "" : "s") + " a change"}`).join(" · ");
    const badge = `<button class="cal-sugb" data-sugopen="${esc(e.id)}" title="${esc(tip)}. Click to review." aria-label="${esc(tip)}">${rem.map((s) => av(memberOf(p, s.authorId), 16)).join("")}${edits.length ? `<span class="gp-sugdot">${edits.length}</span>` : ""}</button>`;
    return { cls, badge };
  }
  /** Ghost (open suggestion) metadata for rendering. */
  function ghostInfo(p, v) {
    const s = v._sug, m = memberOf(p, s.authorId), mine = s.authorId === meId(p);
    const who = mine ? "You" : m?.name || "Someone";
    const verb = v._ghost === "add" ? "adding" : "moving";
    const ups = Object.values(s.votes || {}).filter((x) => x > 0).length;
    const tip = `${who} ${mine ? "suggest" : "suggests"} ${verb} “${v.title}”${v.start ? ` · ${U.fmtTimeRange(v.start, v.end)}` : ""} · 👍 ${ups}\n${mine ? "Your suggestion: drag to adjust, click to review." : `Only ${who} can move this suggestion. Click to review or vote.`}`;
    return { s, m, mine, color: m?.color || "#1a73e8", tip, canDrag: mine && (v._ghost === "add" || v._ghost === "move"), label: v._ghost === "add" ? "Suggested" : "Suggested time" };
  }
  const openSug = (sugId, anchor) => (App.groupHub?.openSuggestion ? App.groupHub.openSuggestion(sugId, { anchor }) : suggestionPopover(sugId, anchor));
  /** Open the suggestion(s) on a real event: one → card, several → menu. */
  function openTargetSugs(p, evId, anchor) {
    const list = st.sx.byTarget[evId] || G()?.forTarget?.(p, evId) || [];
    if (list.length === 1) return openSug(list[0].id, anchor);
    App.ui.menu(anchor, [{ header: "Suggestions on this" }, ...list.map((s) => ({ icon: av(memberOf(p, s.authorId), 20), label: G().describe(p, s).title, sub: `${firstName(p, s.authorId)} · ${G().describe(p, s).detail}`.slice(0, 80), onClick: () => openSug(s.id, anchor) }))]);
  }

  function defaultDate(p) {
    const t = U.today();
    if (p?.startDate && p?.endDate) return t >= p.startDate && t <= p.endDate ? t : p.startDate;
    return t;
  }
  function defaultMode(p) {
    if (isMobile()) return pref("cal.mobileMode", "day");
    if (p?.startDate && p?.endDate) return "trip";
    return "week";
  }
  function visibleDays(p = plan()) {
    const d = st.date;
    if (st.mode === "day") return [d];
    if (st.mode === "week") { const s = U.weekStart(d); return U.dateRange(s, U.addDays(s, 6)); }
    if (st.mode === "trip") { const days = Q.days(p); return days.length ? days : [d]; }
    if (st.mode === "month") { const f = U.weekStart(d.slice(0, 7) + "-01"); const last = U.addDays(addMonths(d, 1), -1); return U.dateRange(f, U.addDays(U.weekStart(last), 6)); }
    return Q.days(p);
  }
  const go = (mode, date) => App.router.go("calendar", mode, date);

  // ───────────────────────── view registration ─────────────────────────
  App.views.register("calendar", {
    title: "Calendar", icon: "📅", order: 2, key: "c",
    mount(el) {
      st.root = el;
      el.classList.add("cal-view");
      el.innerHTML = `<div class="cal">
        <header class="cal-toolbar" role="toolbar" aria-label="Calendar controls">
          <button class="tb-icon-btn cal-side-toggle" data-act="side" aria-label="Toggle sidebar" title="Toggle sidebar (s)">☰</button>
          <button class="tb-btn cal-today" data-act="today"></button>
          <div class="cal-nav"><button class="tb-icon-btn" data-act="prev" aria-label="Previous" title="Previous (←)">‹</button><button class="tb-icon-btn" data-act="next" aria-label="Next" title="Next (→)">›</button></div>
          <h2 class="cal-title" aria-live="polite"></h2>
          <div class="cal-bar-right">
            <div class="tb-seg cal-modes" role="tablist" aria-label="Calendar view">${MODES.map((m) => `<button role="tab" data-mode="${m}" title="${MODE_LABEL[m]} (${MODE_KEY[m]})">${MODE_LABEL[m]}</button>`).join("")}</div>
            <button class="tb-btn cal-mode-dd" data-act="modes" aria-haspopup="menu"></button>
            <div class="cal-create-wrap"><button class="tb-btn primary cal-create" data-act="create" title="Create event (c)"><span class="plus">＋</span><span class="lb">Create</span></button><button class="tb-btn primary cal-create-more" data-act="create-menu" aria-label="More create options" aria-haspopup="menu">▾</button></div>
            <button class="tb-icon-btn" data-act="more" aria-label="More calendar options" aria-haspopup="menu" title="More">⋮</button>
          </div>
        </header>
        <div class="cal-body">
          <aside class="cal-side" aria-label="Calendar sidebar"></aside>
          <div class="cal-scrim" data-act="side"></div>
          <div class="cal-main"></div>
        </div>
      </div>`;
      st.bar = $(".cal-toolbar", el); st.side = $(".cal-side", el); st.main = $(".cal-main", el);
      st.bar.addEventListener("click", onBarClick);
      st.side.addEventListener("click", onSideClick);
      st.side.addEventListener("change", onSideChange);
      st.side.addEventListener("pointerdown", onSideDown);
      st.main.addEventListener("pointerdown", onMainDown);
      st.main.addEventListener("click", onMainClick);
      st.main.addEventListener("dblclick", (e) => { const ev = e.target.closest("[data-id]"); if (ev) editEvent(ev.dataset.id, ev); });
      document.addEventListener("pointerdown", () => { st.popWasOpen = !!$(".tb-popover"); }, true);
      new ResizeObserver(U.debounce(() => { if (st.visible && st.mode === "month") fitMonth(); }, 60)).observe(st.main);
      mq.addEventListener("change", () => { if (st.visible) render(); });
      setInterval(updateNowLine, 60000);
      App.on("group:mode", () => { if (st.visible && !st.drag) render(); else st.dirty = true; });
    },
    show(args, p) {
      st.visible = true;
      let [mode, date] = args || [];
      if (p && st.planId && st.planId !== p.id) st.date = null;
      st.planId = p?.id || null;
      if (!MODES.includes(mode)) mode = st.mode || defaultMode(p);
      if (!isISO(date)) date = st.date || defaultDate(p);
      if (mode === "trip" && !Q.days(p).length) mode = "week";
      const changed = mode !== st.mode || date !== st.date;
      st.mode = mode; st.date = date;
      if (changed) st.miniMonth = date.slice(0, 7);
      if (p && (args?.[0] !== mode || args?.[1] !== date)) App.router.replace("calendar", mode, date);
      if (changed || st.dirty || !st.main.firstChild) render({ fresh: changed });
      else renderBar();
      if (st.pendingFocus) applyFocus();
    },
    hide() { st.visible = false; closePop(); st.drag?.cancel?.(); },
    refresh(p) {
      if (p?.id !== st.planId) { st.planId = p?.id || null; st.date = defaultDate(p); if (st.mode === "trip" && !Q.days(p).length) st.mode = "week"; if (st.visible && p) App.router.replace("calendar", st.mode, st.date); }
      if (!st.visible || st.drag) { st.dirty = true; return; }
      render();
    },
  });

  // ───────────────────────── render ─────────────────────────
  function render({ fresh = false } = {}) {
    if (!st.main) return;
    st.dirty = false;
    const p = plan();
    st.sx = sugCtx(p);
    st.root.classList.toggle("cal-suggesting", suggesting(p));
    st.root.classList.toggle("cal-side-open", st.sideOpen);
    st.root.classList.toggle("cal-side-hidden", !isMobile() && pref("cal.sideHidden", false));
    renderBar(); renderSide();
    if (!p) return void (st.main.innerHTML = emptyState("📅", "No trip yet", "Create a plan and it will show up here as a calendar, day by day.", `<button class="tb-btn primary" data-act="new-plan">＋ New plan</button>`));
    if (!p.startDate || !p.endDate) return void (st.main.innerHTML = emptyState("🗓️", "Add your trip dates", "Set when you're travelling to lay the plan out on a calendar.", `<button class="tb-btn primary" data-act="edit-plan">Set dates</button>`));
    const sc = $(".cal-scroll", st.main), key = st.mode + ":" + (st.mode === "trip" ? "" : visibleDays(p)[0]);
    const keep = !fresh && sc && key === st.lastKey ? { top: sc.scrollTop, left: sc.scrollLeft } : null;
    st.lastKey = key;
    if (st.mode === "month") renderMonth(p);
    else if (st.mode === "agenda") renderAgenda(p, keep);
    else renderTimeGrid(p, visibleDays(p), keep);
    if (st.flashId) flash(st.flashId);
  }
  const emptyState = (big, h, msg, cta) => `<div class="tb-empty"><div class="big">${big}</div><h3>${esc(h)}</h3><p class="tb-muted">${esc(msg)}</p>${cta}</div>`;

  function renderBar() {
    const p = plan(), d = st.date || U.today();
    const t = U.today(), todayIn = inTrip(p, t) || !p?.startDate;
    const btn = $(".cal-today", st.bar);
    btn.textContent = todayIn ? "Today" : "Trip start";
    btn.title = (todayIn ? "Jump to today" : "Jump to the first day of the trip") + " (t)";
    let title = "";
    const mob = isMobile(), short = (x) => U.fmtDate(x, { month: "short", day: "numeric" });
    if (st.mode === "day") title = mob ? U.fmtDate(d, { weekday: "short", month: "short", day: "numeric" }) : U.fmtDate(d, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    else if (mob && st.mode !== "month") { const days = st.mode === "week" ? visibleDays(p) : [p?.startDate, p?.endDate]; title = days[0] ? `${short(days[0])} – ${short(days.at(-1))}` : ""; }
    else if (st.mode === "week") { const days = visibleDays(p); title = U.fmtRange(days[0], days[6]); }
    else if (st.mode === "month") title = U.fmtDate(d, { month: "long", year: "numeric" });
    else title = p?.startDate ? U.fmtRange(p.startDate, p.endDate) : "";
    const n = dayNum(p, d), stay = st.mode === "day" && stayOnDay(p, d);
    $(".cal-title", st.bar).innerHTML = `${esc(title)}${st.mode === "day" && n ? `<small>Day ${n}${stay ? ` · ${esc(stay.name)}` : ""}</small>` : ""}${st.mode === "trip" || st.mode === "agenda" ? `<small>${p ? esc(p.name) : ""}</small>` : ""}`;
    $$(".cal-modes button", st.bar).forEach((b) => { b.classList.toggle("on", b.dataset.mode === st.mode); b.setAttribute("aria-selected", b.dataset.mode === st.mode); });
    $(".cal-mode-dd", st.bar).innerHTML = `${MODE_LABEL[st.mode] || "View"} <span class="caret">▾</span>`;
    $$("button", st.bar).forEach((b) => { if (b.dataset.act !== "side") b.disabled = !p; });
    const sg = suggesting(p), cb = $(".cal-create", st.bar);
    $(".plus", cb).textContent = sg ? "💡" : "＋"; $(".lb", cb).textContent = sg ? "Suggest" : "Create";
    cb.title = sg ? "Suggest an event: the group can vote on it (c)" : "Create event (c)";
  }

  // ───────────────────────── sidebar ─────────────────────────
  function renderSide() {
    const p = plan();
    if (!p) { st.side.innerHTML = `<div class="cal-side-empty tb-muted">No plan selected.</div>`; return; }
    const hs = hiddenStays(), hk = hiddenKinds();
    const ideas = Q.unscheduled(p);
    const kindsUsed = Object.keys(U.KIND);
    const hasNone = p.events.some((e) => e.date && stayKey(p, e) === "_none");
    st.side.innerHTML = `
      ${miniMonthHTML(p)}
      ${peopleHTML(p)}
      <section class="cal-sec">
        <div class="cal-sec-h"><h3>Stops</h3>${App.editor?.editStops ? `<button class="tb-icon-btn sm" data-act="edit-stops" aria-label="Edit stops" title="Edit stops">✎</button>` : ""}</div>
        ${p.stays.length ? "" : `<p class="tb-muted tb-small cal-pad">No stops yet. Add the places you'll sleep to color your calendar.</p><button class="tb-btn sm cal-pad-btn" data-act="add-stop">＋ Add a stop</button>`}
        <ul class="cal-stays">${p.stays.map((s) => `<li>
          <label class="cal-check" style="--c:${esc(s.color)}"><input type="checkbox" data-stay="${esc(s.id)}" ${hs.has(s.id) ? "" : "checked"}><span class="box" aria-hidden="true"></span>
            <span class="lb"><b>${esc(s.name)}</b><small>${s.checkin ? `${esc(U.fmtRange(s.checkin, s.checkout))} · ${Q.nights(s)} night${Q.nights(s) === 1 ? "" : "s"}` : "No dates"}${s.hotel?.name ? ` · ${esc(s.hotel.name)}` : ""}</small></span></label>
          ${s.checkin ? `<button class="tb-icon-btn sm" data-jump="${esc(s.checkin)}" aria-label="Go to ${esc(s.name)}" title="Go to ${esc(s.name)}">›</button>` : ""}</li>`).join("")}
          ${hasNone ? `<li><label class="cal-check" style="--c:#80868b"><input type="checkbox" data-stay="_none" ${hs.has("_none") ? "" : "checked"}><span class="box"></span><span class="lb"><b>Other</b><small>Not tied to a stop</small></span></label></li>` : ""}
        </ul>
      </section>
      <section class="cal-sec">
        <div class="cal-sec-h"><h3>Show</h3></div>
        <div class="cal-kinds">${kindsUsed.map((k) => `<label class="cal-kind ${hk.has(k) ? "" : "on"}"><input type="checkbox" data-kind="${k}" ${hk.has(k) ? "" : "checked"}><span>${U.KIND[k].icon}</span>${esc(U.KIND[k].label)}</label>`).join("")}</div>
      </section>
      <section class="cal-sec">
        <div class="cal-sec-h"><h3>Unscheduled ideas <span class="tb-muted">${ideas.length || ""}</span></h3><button class="tb-icon-btn sm" data-act="add-idea" aria-label="Add idea" title="Add an idea">＋</button></div>
        ${ideas.length ? `<p class="tb-muted tb-small cal-pad">Drag onto the calendar to schedule.</p>` : `<p class="tb-muted tb-small cal-pad">Ideas without a date live here. Drag them onto a day when you're ready.</p>`}
        <ul class="cal-ideas">${ideas.map((e) => `<li class="cal-idea ${e.id === st.selectedId ? "sel" : ""}" data-idea="${esc(e.id)}" style="--c:${esc(Q.colorOf(p, e))}" tabindex="0" title="Drag onto the calendar"><span class="ic">${U.eventIcon(e)}</span><span class="lb">${esc(e.title)}${e.location ? `<small>${esc(e.location)}</small>` : ""}</span><span class="grip" aria-hidden="true">⠿</span></li>`).join("")}</ul>
      </section>
      ${App.scheduler?.open ? `<section class="cal-sec"><button class="tb-btn cal-gen" data-act="generate">✨ Generate itinerary</button></section>` : ""}`;
  }

  function peopleHTML(p) {
    const ms = members(p); if (!G() || !ms.length) return "";
    const on = showSugs(), hp = hiddenPeople(), me = meId(p);
    const open = G().open(p), byAuthor = {};
    open.forEach((s) => (byAuthor[s.authorId] = (byAuthor[s.authorId] || 0) + 1));
    const solo = ms.length < 2;
    return `<section class="cal-sec cal-people ${on ? "" : "off"}">
      <div class="cal-sec-h"><h3>People</h3>
        <label class="cal-switch" title="${on ? "Hide" : "Show"} everyone's suggestions on the calendar"><span>Suggestions</span><input type="checkbox" data-showsugs ${on ? "checked" : ""} role="switch" aria-label="Show suggestions"><i aria-hidden="true"></i></label></div>
      <div class="cal-me">${av(memberOf(p, me), 22)}<span>You are <b>${esc(memberOf(p, me)?.name || "Me")}</b></span><button class="cal-linkbtn" data-act="switch-me" aria-haspopup="menu" title="Plan as someone else">Switch</button></div>
      ${solo ? `<p class="tb-muted tb-small cal-pad">Planning with friends? Add people to suggest and vote on plans together.</p><button class="tb-btn sm cal-pad-btn" data-act="add-person">＋ Add a person</button>` : `
      <ul class="cal-people-list">${ms.map((m) => { const n = byAuthor[m.id] || 0; return `<li>
        <label class="cal-check" style="--c:${esc(m.color)}" title="Show ${esc(m.name)}'s suggestions"><input type="checkbox" data-person="${esc(m.id)}" ${hp.has(m.id) ? "" : "checked"} ${on ? "" : "disabled"}><span class="box" aria-hidden="true"></span>
          ${av(m, 22)}<span class="lb"><b>${esc(m.name)}${m.id === me ? ` <em>(you)</em>` : ""}</b><small>${n ? `${n} open suggestion${n === 1 ? "" : "s"}` : "No open suggestions"}</small></span></label></li>`; }).join("")}</ul>
      ${open.length ? `<button class="cal-linkbtn cal-review" data-act="review-sugs">Review all ${open.length} suggestion${open.length === 1 ? "" : "s"} →</button>` : ""}`}
    </section>`;
  }

  function miniMonthHTML(p) {
    const m = st.miniMonth || (st.date || U.today()).slice(0, 7);
    st.miniMonth = m;
    const first = m + "-01", start = U.weekStart(first), today = U.today();
    const vis = new Set(st.mode === "month" || st.mode === "agenda" ? [] : visibleDays(p));
    const cells = U.dateRange(start, U.addDays(start, 41)).map((d) => {
      const s = inTrip(p, d) ? stayOnDay(p, d) : null;
      const cls = ["d", d.slice(0, 7) !== m && "out", inTrip(p, d) && "trip", d === today && "today", d === st.date && "cur", vis.has(d) && "vis"].filter(Boolean).join(" ");
      return `<button class="${cls}" data-jump="${d}" style="${s ? `--c:${esc(s.color)}` : ""}" aria-label="${esc(fmtLong(d))}${s ? `, ${esc(s.name)}` : ""}">${+d.slice(8)}</button>`;
    }).join("");
    return `<div class="cal-mini">
      <div class="cal-mini-h"><b>${esc(U.fmtDate(first, { month: "long", year: "numeric" }))}</b><span><button class="tb-icon-btn sm" data-mini="-1" aria-label="Previous month">‹</button><button class="tb-icon-btn sm" data-mini="1" aria-label="Next month">›</button></span></div>
      <div class="cal-mini-g">${["S", "M", "T", "W", "T", "F", "S"].map((x) => `<span class="dow">${x}</span>`).join("")}${cells}</div></div>`;
  }

  function onSideClick(e) {
    const p = plan(); if (!p) return;
    const t = e.target;
    const mini = t.closest("[data-mini]");
    if (mini) { st.miniMonth = addMonths(st.miniMonth + "-01", +mini.dataset.mini).slice(0, 7); renderSide(); return; }
    const jump = t.closest("[data-jump]");
    if (jump) { jumpTo(jump.dataset.jump); if (isMobile()) toggleSide(false); return; }
    const act = t.closest("[data-act]")?.dataset.act;
    if (act === "add-stop") App.editor?.addStop ? App.editor.addStop(p.id) : App.editor?.editStops?.(p.id) ?? App.ui.toast("Stops editor isn't available yet");
    if (act === "edit-stops") App.editor?.editStops?.(p.id);
    if (act === "add-idea") addIdea(t.closest("button"));
    if (act === "generate") App.scheduler?.open?.(p.id, { date: st.date });
    if (act === "switch-me") personMenu(p, t.closest("button"));
    if (act === "review-sugs") App.router.go("group", "suggestions");
    if (act === "add-person") addPerson(p);
  }
  function personMenu(p, anchor) {
    const me = meId(p);
    App.ui.menu(anchor, [{ header: "Plan as…" }, ...members(p).map((m) => ({ icon: av(m, 22), label: m.name, sub: m.role === "organizer" ? "Organizer" : "", active: m.id === me, onClick: () => { if (m.id !== me) { G().setMe(p.id, m.id); App.ui.toast(`You're now planning as ${m.name}`); } } }))]);
  }
  async function addPerson(p) {
    if (App.groupHub?.addPerson) return App.groupHub.addPerson(p.id);
    const name = await App.ui.prompt("Their name", { title: "Add a person", placeholder: "e.g. Sam" });
    if (name) { const m = G().addMember(p.id, { name }); App.ui.toast(`${m.name} joined the trip`); }
  }
  function onSideChange(e) {
    const t = e.target;
    if (t.hasAttribute("data-showsugs")) { App.store.setPref("cal.showSugs", t.checked); App.ui.toast(t.checked ? "Showing suggestions" : "Suggestions hidden: you're seeing the agreed plan"); render(); return; }
    if (t.dataset.person) {
      const s = hiddenPeople(); t.checked ? s.delete(t.dataset.person) : s.add(t.dataset.person);
      App.store.setPref("cal.hiddenPeople", [...s]); render(); return;
    }
    if (t.dataset.stay) {
      const s = hiddenStays(); t.checked ? s.delete(t.dataset.stay) : s.add(t.dataset.stay);
      App.store.setPref("cal.hiddenStays", [...s]); render();
    } else if (t.dataset.kind) {
      const s = hiddenKinds(); t.checked ? s.delete(t.dataset.kind) : s.add(t.dataset.kind);
      App.store.setPref("cal.hiddenKinds", [...s]); render();
    }
  }
  function onSideDown(ev) {
    const li = ev.target.closest("[data-idea]");
    if (!li || (ev.pointerType === "mouse" && ev.button !== 0)) return;
    const e = findEv(li.dataset.idea); if (!e) return;
    
    startDrag(ev, e, li, { onClick: () => openEventCard(e.id, li) });
  }
  document.addEventListener("keydown", (ev) => {
    const li = ev.target.closest?.(".cal-idea");
    if (li && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); openEventCard(li.dataset.idea, li); }
  });

  function jumpTo(d) {
    const p = plan();
    st.miniMonth = d.slice(0, 7);
    if (st.mode === "trip" && !Q.days(p).includes(d)) go("week", d);
    else go(st.mode, d);
  }
  function toggleSide(force) {
    if (isMobile()) { st.sideOpen = force ?? !st.sideOpen; st.root.classList.toggle("cal-side-open", st.sideOpen); }
    else { App.store.setPref("cal.sideHidden", !(force ?? pref("cal.sideHidden", false))); st.root.classList.toggle("cal-side-hidden", pref("cal.sideHidden", false)); if (st.mode === "month") requestAnimationFrame(fitMonth); }
  }

  // ───────────────────────── toolbar ─────────────────────────
  function onBarClick(e) {
    const mode = e.target.closest("[data-mode]")?.dataset.mode;
    if (mode) return setMode(mode);
    const btn = e.target.closest("[data-act]"); if (!btn) return;
    const act = btn.dataset.act;
    if (act === "side") toggleSide();
    if (act === "today") goToday();
    if (act === "prev") nav(-1);
    if (act === "next") nav(1);
    if (act === "create") createAt(btn);
    if (act === "create-menu") createMenu(btn);
    if (act === "more") moreMenu(btn);
    if (act === "modes") App.ui.menu(btn, MODES.map((m) => ({ label: MODE_LABEL[m], hint: MODE_KEY[m].toUpperCase(), active: m === st.mode, onClick: () => setMode(m) })));
  }
  function setMode(m) {
    const p = plan(); if (!p) return;
    if (m === "trip" && !Q.days(p).length) return App.ui.toast("Add trip dates to see the whole trip");
    let d = st.date;
    if (m === "trip" && !inTrip(p, d)) d = p.startDate;
    if (isMobile() && (m === "day" || m === "agenda")) App.store.setPref("cal.mobileMode", m);
    go(m, d);
  }
  function goToday() {
    const p = plan(); if (!p) return;
    const d = defaultDate(p);
    st.miniMonth = d.slice(0, 7);
    if (st.mode === "trip") { scrollTripTo(d, true); return; }
    if (st.mode === "agenda") { scrollAgendaTo(d, true); return; }
    go(st.mode, d);
  }
  function nav(dir) {
    const p = plan(); if (!p) return;
    const d = st.date;
    if (st.mode === "day") go("day", U.addDays(d, dir));
    else if (st.mode === "week") go("week", U.addDays(d, 7 * dir));
    else if (st.mode === "month") { const n = addMonths(d, dir); st.miniMonth = n.slice(0, 7); go("month", n); }
    else if (st.mode === "trip") {
      const sc = $(".cal-scroll", st.main), col = $(".cal-col", st.main); if (!sc || !col) return;
      const per = Math.max(1, Math.floor((sc.clientWidth - 56) / col.offsetWidth));
      sc.scrollBy({ left: dir * per * col.offsetWidth, behavior: "smooth" });
    } else if (st.mode === "agenda") {
      const days = $$(".cal-ag-day", st.main).map((x) => x.dataset.agday), i = days.indexOf(st.date);
      const n = days[U.clamp((i < 0 ? 0 : i) + dir, 0, days.length - 1)]; if (n) scrollAgendaTo(n, true);
    }
  }
  function moreMenu(anchor) {
    const p = plan(); if (!p) return;
    App.ui.menu(anchor, [
      { icon: "📤", label: "Export .ics", sub: "Google Calendar, Apple, Outlook", onClick: () => App.calendar.exportIcs(p) },
      { icon: "✨", label: "Generate itinerary…", disabled: !App.scheduler?.open, onClick: () => App.scheduler.open(p.id, { date: st.date }) },
      { icon: "🧾", label: "Open itinerary", sub: "Printable day-by-day document", onClick: () => App.router.go("itinerary", st.date) },
      { divider: true },
      { icon: pref("cal.dense", false) ? "☐" : "☑", label: pref("cal.dense", false) ? "Comfortable spacing" : "Compact spacing", onClick: () => { App.store.setPref("cal.dense", !pref("cal.dense", false)); render({ fresh: true }); } },
      { icon: "👁", label: "Show everything", sub: "Reset stop and kind filters", disabled: !hiddenKinds().size && !hiddenStays().size, onClick: () => { App.store.setPref("cal.hiddenKinds", []); App.store.setPref("cal.hiddenStays", []); render(); } },
      { icon: "⌨", label: "Keyboard shortcuts", hint: "?", onClick: () => $("#tb-help")?.click() },
    ]);
  }
  function createMenu(anchor) {
    const p = plan(); if (!p) return;
    App.ui.menu(anchor, [
      { icon: "📅", label: "Event", hint: "C", onClick: () => createAt($(".cal-create", st.bar)) },
      { icon: "💡", label: "Unscheduled idea", onClick: () => addIdea($(".cal-create", st.bar)) },
      { icon: "✨", label: "Generate itinerary…", disabled: !App.scheduler?.open, onClick: () => App.scheduler.open(p.id, { date: st.date }) },
      { icon: "📍", label: "Add a stop…", disabled: !App.editor?.addStop && !App.editor?.editStops, onClick: () => (App.editor.addStop ? App.editor.addStop(p.id) : App.editor.editStops(p.id)) },
    ]);
  }
  function createAt(anchor) {
    const p = plan(); if (!p) return;
    const d = st.mode === "trip" || st.mode === "month" || st.mode === "agenda" ? (inTrip(p, st.date) ? st.date : p.startDate || st.date) : st.mode === "week" ? (visibleDays(p).includes(U.today()) ? U.today() : visibleDays(p)[0]) : st.date;
    const draft = { date: d, start: "09:00", end: "10:00", kind: "activity", stayId: stayOnDay(p, d)?.id || null };
    if (App.editor?.openEvent) App.editor.openEvent(p.id, draft, { anchor });
    else quickForm(anchor, draft);
  }
  function addIdea(anchor) {
    const p = plan(); if (!p) return;
    const draft = { date: null, start: null, end: null, kind: "activity", status: "idea", stayId: stayOnDay(p, st.date)?.id || null };
    if (App.editor?.openEvent) App.editor.openEvent(p.id, draft, { anchor });
    else quickForm(anchor, draft);
  }

  // ───────────────────────── time grid (day / week / trip) ─────────────────────────
  function renderTimeGrid(p, days, keep) {
    const H = hourH(), N = days.length, mob = isMobile();
    const colmin = st.mode === "trip" ? (mob ? 104 : N > 7 ? 132 : 0) : st.mode === "week" && mob ? 68 : 0;
    const hs = hiddenStays(), hk = hiddenKinds(), today = U.today();
    const first = days[0], last = days[N - 1];
    const evs = [...p.events, ...st.sx.ghosts].filter((e) => e.date && visibleEv(p, e, hs, hk));

    // All-day lanes: stays (check-in → check-out) + all-day / multi-day events
    const items = [];
    p.stays.forEach((s) => {
      if (!s.checkin || !s.checkout || hs.has(s.id) || s.checkout < first || s.checkin > last) return;
      items.push({ stay: s, a: s.checkin, b: s.checkout });
    });
    evs.filter(isAllDay).forEach((e) => { const b = e.endDate && e.endDate > e.date ? e.endDate : e.date; if (b >= first && e.date <= last) items.push({ e, a: e.date, b }); });
    const lanes = packLanes(items, days);
    const nl = Math.max(1, lanes);

    const bars = items.map((it) => {
      const s = Math.max(0, days.indexOf(it.a) < 0 ? (it.a < first ? 0 : -1) : days.indexOf(it.a));
      const eIdx = it.b > last ? N - 1 : days.indexOf(it.b);
      if (eIdx < 0) return "";
      const clipL = it.a < first, clipR = it.b > last;
      const pos = `grid-column:${s + 2}/${eIdx + 3};grid-row:${it.lane + 1}`;
      if (it.stay) {
        const s2 = it.stay;
        return `<div class="cal-bar stay ${clipL ? "clip-l" : ""} ${clipR ? "clip-r" : ""}" style="${pos};--c:${esc(s2.color)}" data-stay-id="${esc(s2.id)}" title="${esc(s2.name)}: ${esc(U.fmtRange(s2.checkin, s2.checkout))}"><span>🏨 ${esc(s2.hotel?.name || s2.name)}${s2.hotel?.name ? ` <i>${esc(s2.name)}</i>` : ""}</span></div>`;
      }
      const e = it.e;
      if (isGhost(e)) { const g = ghostInfo(p, e); return `<div class="cal-bar ev gp-ghost cal-sug ${g.canDrag ? "mine" : ""} ${e.id === st.selectedId ? "sel" : ""} ${clipL ? "clip-l" : ""} ${clipR ? "clip-r" : ""}" style="${pos};--c:${esc(g.color)}" data-id="${esc(e.id)}" data-sug="${esc(g.s.id)}" tabindex="0" title="${esc(g.tip)}"><span>${av(g.m, 16)} ${esc(e.title)}</span></div>`; }
      const dc = sugDeco(p, e);
      return `<div class="cal-bar ev kind-${esc(e.kind)} ${dc.cls} ${e.id === st.selectedId ? "sel" : ""} ${e.status === "idea" ? "idea" : ""} ${clipL ? "clip-l" : ""} ${clipR ? "clip-r" : ""}" style="${pos};--c:${esc(Q.colorOf(p, e))}" data-id="${esc(e.id)}" tabindex="0" title="${esc(e.title)}"><span>${U.eventIcon(e)} ${e.start ? `${esc(U.fmtTime(e.start))} ` : ""}${esc(e.title)}</span>${dc.badge}</div>`;
    }).join("");

    const heads = days.map((d) => {
      const s = stayOnDay(p, d), n = dayNum(p, d), night = nightStay(p, d);
      const showMonth = d === first || d.endsWith("-01");
      return `<div class="cal-dh ${d === today ? "today" : ""} ${inTrip(p, d) ? "" : "out"}" style="${s ? `--c:${esc(s.color)}` : ""}">
        <span class="dow">${esc(U.fmtDate(d, { weekday: "short" }))}</span>
        <button class="num" data-goday="${d}" aria-label="${esc(fmtLong(d))}" title="Open day">${+d.slice(8)}</button>${showMonth && N > 1 ? `<span class="mon">${esc(U.fmtDate(d, { month: "short" }))}</span>` : ""}
        <span class="stay">${n ? `<b>Day ${n}</b>` : ""}${s ? ` ${esc(night ? night.name : "→ " + s.name)}` : ""}</span>
      </div>`;
    }).join("");

    const hours = Array.from({ length: 24 }, (_, h) => `<div class="hl" style="top:${h * H}px"><span>${hourLabel(h)}</span></div>`).join("");
    const cols = days.map((d) => {
      const dayEvs = evs.filter((e) => e.date === d && !isAllDay(e));
      const lay = layoutDay(dayEvs);
      const s = stayOnDay(p, d);
      const marks = p.stays.filter((x) => !hs.has(x.id) && (x.checkin === d || x.checkout === d)).map((x) => {
        const isIn = x.checkin === d, m = isIn ? 15 * 60 : 11 * 60;
        return `<div class="cal-mark ${isIn ? "in" : "out"}" style="top:${(m / 60) * H}px;--c:${esc(x.color)}" title="${isIn ? "Check-in" : "Check-out"}: ${esc(x.hotel?.name || x.name)}"><span>${isIn ? "🛎 Check-in" : "🧳 Check-out"} · ${esc(x.name)}</span></div>`;
      }).join("");
      const now = d === today ? `<div class="cal-now" style="top:${(nowMin() / 60) * H}px"></div>` : "";
      return `<div class="cal-col ${d === today ? "today" : ""} ${inTrip(p, d) ? "" : "out"} ${U.dt(d).getDay() % 6 === 0 ? "wknd" : ""}" data-date="${d}" style="${s ? `--c:${esc(s.color)}` : ""}">${marks}${lay.map((l) => evHTML(p, l, H)).join("")}${now}</div>`;
    }).join("");

    const banner = !p.events.some((e) => e.date) ? `<div class="cal-banner">Nothing scheduled yet. Drag on the grid to add an event${App.scheduler?.open ? `, or <button class="tb-btn sm" data-act="generate">✨ Generate an itinerary</button>` : "."}</div>` : "";
    st.main.innerHTML = `${banner}<div class="cal-scroll" data-mode="${st.mode}">
      <div class="cal-tg" style="--n:${N};--colmin:${colmin}px;--hh:${H}px;min-width:${56 + N * colmin}px">
        <div class="cal-tg-head">
          <div class="cal-row cal-dayhead"><div class="cal-corner"></div>${heads}</div>
          <div class="cal-row cal-allday" style="grid-template-rows:repeat(${nl},24px)">
            <div class="cal-corner cal-ad-label" style="grid-row:1/-1">all-day</div>
            ${days.map((d, i) => `<div class="cal-ad-cell" data-date="${d}" style="grid-column:${i + 2};grid-row:1/-1"></div>`).join("")}
            ${bars}
          </div>
        </div>
        <div class="cal-row cal-tg-body" style="height:${24 * H}px"><div class="cal-gutter">${hours}</div>${cols}</div>
      </div></div>`;
    const sc = $(".cal-scroll", st.main);
    if (keep) { sc.scrollTop = keep.top; sc.scrollLeft = keep.left; }
    else {
      const earliest = Math.min(7 * 60, ...evs.filter((e) => days.includes(e.date) && e.start && !isAllDay(e)).map((e) => U.toMin(e.start) - 30));
      sc.scrollTop = Math.max(0, (Math.max(earliest, 6 * 60) / 60) * H - 4);
      if (st.mode === "trip") scrollTripTo(st.date, false);
    }
    if (st.mode === "trip") sc.addEventListener("scroll", onTripScroll, { passive: true });
  }

  function evHTML(p, l, H) {
    const e = l.e, s = l.s, en = l.en0;
    const top = (s / 60) * H, h = Math.max(((en - s) / 60) * H - 2, 18);
    const compact = h < 40, tiny = h < 26;
    const w = 100 / l.cols, left = l.col * w, width = l.span * w;
    if (isGhost(e)) {
      const g = ghostInfo(p, e);
      return `<div class="cal-ev gp-ghost cal-sug ${g.canDrag ? "mine" : ""} ${compact ? "compact" : ""} ${tiny ? "tiny" : ""} ${e.id === st.selectedId ? "sel" : ""}"
        data-id="${esc(e.id)}" data-sug="${esc(g.s.id)}" tabindex="0" role="button" title="${esc(g.tip)}" aria-label="${esc(g.tip)}"
        style="top:${top}px;height:${h}px;left:calc(${left}% + 1px);width:calc(${width}% - ${l.col + l.span < l.cols ? 4 : 6}px);--c:${esc(g.color)};z-index:${3 + l.col}">
        ${compact ? `<div class="t">${av(g.m, 15)}${esc(e.title)}<span class="m">, ${esc(U.fmtTime(e.start))}</span></div>`
          : `<div class="t">${av(g.m, 16)}${esc(e.title)}</div><div class="m tm">${esc(U.fmtTimeRange(e.start, e.end))}</div>${h > 56 ? `<div class="m gp-ghost-tag">${g.mine ? "Your suggestion" : `${esc(g.m?.name || "Someone")} suggests`}</div>` : ""}`}
        ${g.canDrag ? `<div class="rs" aria-hidden="true"></div>` : ""}</div>`;
    }
    const dc = sugDeco(p, e);
    const special = e.kind === "travel" && (e.mode === "flight" || e.mode === "train") ? `mode-${e.mode}` : "";
    const route = e.kind === "travel" && e.from?.name && e.to?.name ? `${esc(e.from.name)} → ${esc(e.to.name)}` : esc(e.location || "");
    return `<div class="cal-ev kind-${esc(e.kind)} ${special} ${dc.cls} ${compact ? "compact" : ""} ${tiny ? "tiny" : ""} ${e.status === "idea" ? "idea" : ""} ${e.status === "booked" ? "booked" : ""} ${e.optional ? "opt" : ""} ${e.id === st.selectedId ? "sel" : ""}"
      data-id="${esc(e.id)}" tabindex="0" role="button" aria-label="${esc(e.title)}, ${esc(U.fmtTimeRange(e.start, e.end))}"
      style="top:${top}px;height:${h}px;left:calc(${left}% + 1px);width:calc(${width}% - ${l.col + l.span < l.cols ? 4 : 6}px);--c:${esc(Q.colorOf(p, e))};z-index:${2 + l.col}">
      ${compact ? `<div class="t"><span class="ic">${U.eventIcon(e)}</span>${esc(e.title)}<span class="m">, ${esc(U.fmtTime(e.start))}</span></div>`
        : `<div class="t"><span class="ic">${U.eventIcon(e)}</span>${esc(e.title)}</div><div class="m tm">${esc(U.fmtTimeRange(e.start, e.end))}${e.status === "booked" ? " · ✓ booked" : ""}</div>${route && h > 56 ? `<div class="m loc">${route}</div>` : ""}`}
      ${dc.badge}<div class="rs" aria-hidden="true"></div></div>`;
  }

  /** Google-style column packing: clusters of transitively overlapping events share columns; events expand right when free. */
  function layoutDay(evs) {
    const items = evs.map((e) => { const s = U.toMin(e.start); const en0 = Math.max(U.toMin(e.end) ?? s + 60, s + SNAP); return { e, s, en0, en: Math.max(en0, s + 25) }; })
      .sort((a, b) => a.s - b.s || b.en - a.en);
    const out = [];
    let cluster = [], cEnd = -1;
    const flush = () => {
      const cols = [];
      cluster.forEach((it) => { let c = cols.findIndex((end) => end <= it.s); if (c < 0) { c = cols.length; cols.push(0); } cols[c] = it.en; it.col = c; });
      cluster.forEach((it) => {
        it.cols = cols.length; it.span = 1;
        for (let c = it.col + 1; c < cols.length; c++) { if (cluster.some((o) => o.col === c && o.s < it.en && it.s < o.en)) break; it.span++; }
      });
      out.push(...cluster); cluster = [];
    };
    items.forEach((it) => { if (cluster.length && it.s >= cEnd) flush(); cluster.push(it); cEnd = Math.max(cEnd, it.en); });
    flush();
    return out;
  }
  /** Assign lanes to multi-day items over `days`; returns lane count. */
  function packLanes(items, days) {
    const first = days[0];
    items.sort((x, y) => (x.stay ? 0 : 1) - (y.stay ? 0 : 1) || x.a.localeCompare(y.a) || y.b.localeCompare(x.b));
    const laneEnd = [];
    items.forEach((it) => {
      const a = it.a < first ? first : it.a;
      let l = laneEnd.findIndex((b) => b < a);
      if (l < 0) { l = laneEnd.length; laneEnd.push(""); }
      laneEnd[l] = it.b; it.lane = l;
    });
    return laneEnd.length;
  }

  const nowMin = () => { const n = new Date(); return n.getHours() * 60 + n.getMinutes(); };
  function updateNowLine() {
    const el = $(".cal-now", st.main);
    if (el && el.closest(".cal-col")?.dataset.date !== U.today()) { if (st.visible) render(); return; }
    if (el) el.style.top = (nowMin() / 60) * hourH() + "px";
  }
  function scrollTripTo(d, smooth) {
    const sc = $(".cal-scroll", st.main), col = $(`.cal-col[data-date="${d}"]`, st.main);
    if (!sc || !col) return;
    sc.scrollTo({ left: Math.max(0, col.offsetLeft - 56), behavior: smooth ? "smooth" : "auto" });
  }
  const onTripScroll = U.debounce(() => {
    const sc = $(".cal-scroll", st.main); if (!sc || st.mode !== "trip") return;
    const col = $$(".cal-col", sc).find((c) => c.offsetLeft - 56 >= sc.scrollLeft - c.offsetWidth / 2);
    if (col && col.dataset.date !== st.date) { st.date = col.dataset.date; App.router.replace("calendar", "trip", st.date); }
  }, 150);

  // ───────────────────────── month ─────────────────────────
  function renderMonth(p) {
    const d = st.date, m = d.slice(0, 7), days = visibleDays(p), today = U.today();
    const hs = hiddenStays(), hk = hiddenKinds();
    const evs = [...p.events, ...st.sx.ghosts].filter((e) => e.date && visibleEv(p, e, hs, hk));
    const weeks = [];
    for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7));
    const html = weeks.map((wk) => {
      const first = wk[0], last = wk[6];
      const items = [];
      p.stays.forEach((s) => { if (s.checkin && s.checkout && !hs.has(s.id) && s.checkout >= first && s.checkin <= last) items.push({ stay: s, a: s.checkin, b: s.checkout }); });
      evs.filter(isAllDay).forEach((e) => { const b = isMulti(e) ? e.endDate : e.date; if (b >= first && e.date <= last) items.push({ e, a: e.date, b }); });
      const nl = packLanes(items, wk);
      const bars = items.map((it) => {
        const s = it.a < first ? 0 : wk.indexOf(it.a), en = it.b > last ? 6 : wk.indexOf(it.b);
        const pos = `grid-column:${s + 1}/${en + 2};grid-row:${it.lane + 2}`;
        if (it.stay) return `<div class="cal-bar stay ${it.a < first ? "clip-l" : ""} ${it.b > last ? "clip-r" : ""}" style="${pos};--c:${esc(it.stay.color)}" title="${esc(it.stay.name)}"><span>🏨 ${esc(it.stay.name)}</span></div>`;
        const e = it.e;
        if (isGhost(e)) { const g = ghostInfo(p, e); return `<div class="cal-bar ev gp-ghost cal-sug ${g.canDrag ? "mine" : ""}" style="${pos};--c:${esc(g.color)}" data-id="${esc(e.id)}" data-sug="${esc(g.s.id)}" tabindex="0" title="${esc(g.tip)}"><span>${av(g.m, 14)} ${esc(e.title)}</span></div>`; }
        return `<div class="cal-bar ev ${sugDeco(p, e).cls} ${e.id === st.selectedId ? "sel" : ""}" style="${pos};--c:${esc(Q.colorOf(p, e))}" data-id="${esc(e.id)}" tabindex="0"><span>${U.eventIcon(e)} ${esc(e.title)}</span></div>`;
      }).join("");
      const cells = wk.map((x, i) => {
        const dayEvs = evs.filter((e) => e.date === x && !isAllDay(e)).sort(Q.cmpEvents);
        return `<div class="cal-mcell ${x.slice(0, 7) !== m ? "om" : ""} ${inTrip(p, x) ? "trip" : ""} ${x === today ? "today" : ""}" data-date="${x}" style="grid-column:${i + 1};grid-row:1/-1"></div>
          <div class="cal-mnum" style="grid-column:${i + 1};grid-row:1"><button class="num ${x === today ? "today" : ""}" data-goday="${x}" aria-label="${esc(fmtLong(x))}">${x.endsWith("-01") ? esc(U.fmtDate(x, { month: "short", day: "numeric" })) : +x.slice(8)}</button>${dayNum(p, x) ? `<span class="dn">Day ${dayNum(p, x)}</span>` : ""}${(() => { const ids = new Set([...st.sx.ghosts.filter((v) => v.date === x).map((v) => v._sug.id), ...evs.filter((e) => e.date === x && st.sx.byTarget[e.id]).flatMap((e) => st.sx.byTarget[e.id].map((q) => q.id))]), n = ids.size; return n ? `<span class="cal-msug" title="${n} suggested change${n === 1 ? "" : "s"} on this day">💡${n}</span>` : ""; })()}</div>
          <div class="cal-mlist" data-date="${x}" style="grid-column:${i + 1};grid-row:${nl + 2}">${dayEvs.map((e) => mchipHTML(p, e)).join("")}</div>`;
      }).join("");
      return `<div class="cal-mweek" style="grid-template-rows:28px ${nl ? `repeat(${nl},20px) ` : ""}minmax(0,1fr)">${cells}${bars}</div>`;
    }).join("");
    st.main.innerHTML = `<div class="cal-month"><div class="cal-mhead">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((x) => `<span>${x}</span>`).join("")}</div><div class="cal-mweeks" style="grid-template-rows:repeat(${weeks.length},minmax(110px,1fr))">${html}</div></div>`;
    requestAnimationFrame(fitMonth);
  }
  function mchipHTML(p, e, { allDayLabel = false } = {}) {
    const tm = allDayLabel && isAllDay(e) ? "All day" : U.fmtTime(e.start);
    if (isGhost(e)) { const g = ghostInfo(p, e); return `<div class="cal-mchip gp-ghost cal-sug ${g.canDrag ? "mine" : ""} ${e.id === st.selectedId ? "sel" : ""}" data-id="${esc(e.id)}" data-sug="${esc(g.s.id)}" style="--c:${esc(g.color)}" tabindex="0" title="${esc(g.tip)}">${av(g.m, 14)}<span class="tm">${esc(tm)}</span><span class="tt">${esc(e.title)}</span></div>`; }
    const dc = sugDeco(p, e);
    return `<div class="cal-mchip kind-${esc(e.kind)} ${allDayLabel && isAllDay(e) ? "ad" : ""} ${dc.cls} ${e.kind === "travel" && (e.mode === "flight" || e.mode === "train") ? "travel-hl" : ""} ${e.id === st.selectedId ? "sel" : ""}" data-id="${esc(e.id)}" style="--c:${esc(Q.colorOf(p, e))}" tabindex="0" title="${esc(e.title)}"><span class="dot"></span><span class="tm">${esc(tm)}</span><span class="tt">${e.kind === "travel" || allDayLabel ? U.eventIcon(e) + " " : ""}${esc(e.title)}</span>${dc.cls.includes("gp-removing") ? av(memberOf(p, st.sx.byTarget[e.id].find((s) => s.type === "remove_event").authorId), 14) : ""}</div>`;
  }
  function fitMonth() {
    $$(".cal-mlist", st.main).forEach((list) => {
      $$(".cal-more", list).forEach((x) => x.remove());
      const chips = $$(".cal-mchip", list); chips.forEach((c) => (c.hidden = false));
      const fit = Math.max(1, Math.floor((list.clientHeight - 2) / 22));
      if (chips.length > fit) {
        chips.slice(fit - 1).forEach((c) => (c.hidden = true));
        list.appendChild(U.h(`<button class="cal-more" data-more="${list.dataset.date}">+${chips.length - fit + 1} more</button>`));
      }
    });
  }
  function morePopover(d, anchor) {
    const p = plan(), evs = [...Q.eventsOn(p, d), ...st.sx.ghosts.filter((v) => v.date === d)].sort(Q.cmpEvents).filter((e) => visibleEv(p, e));
    const el = U.h(`<div class="cal-dayp"><div class="cal-dayp-h"><span class="dow">${esc(U.fmtDate(d, { weekday: "short" }))}</span><button class="num" data-goday="${d}">${+d.slice(8)}</button><button class="tb-icon-btn sm" data-x aria-label="Close">✕</button></div>
      ${evs.map((e) => mchipHTML(p, e, { allDayLabel: true })).join("")}</div>`);
    const pop = App.ui.popover(anchor, el, { placement: "bottom", className: "cal-pop cal-pop-day" });
    el.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-x]")) return pop.close();
      const g = ev.target.closest("[data-goday]"); if (g) { pop.close(); return go("day", g.dataset.goday); }
      const c = ev.target.closest("[data-id]"); if (c) openAny(c.dataset.id, anchor);
    });
  }

  // ───────────────────────── agenda ─────────────────────────
  function renderAgenda(p, keep) {
    const hs = hiddenStays(), hk = hiddenKinds(), today = U.today();
    const evs = [...p.events, ...st.sx.ghosts].filter((e) => e.date && visibleEv(p, e, hs, hk));
    const dates = [...new Set([...Q.days(p), ...evs.map((e) => e.date)])].sort();
    const html = dates.map((d) => {
      const list = evs.filter((e) => e.date === d || (isMulti(e) && e.date < d && d <= e.endDate)).sort(Q.cmpEvents);
      const s = stayOnDay(p, d), night = nightStay(p, d), n = dayNum(p, d);
      const total = list.filter((e) => e.date === d && !isGhost(e)).reduce((a, e) => a + costTotal(p, e), 0);
      const marks = p.stays.filter((x) => !hs.has(x.id) && (x.checkin === d || x.checkout === d)).map((x) => ({ mark: true, stay: x, in: x.checkin === d, t: x.checkin === d ? "15:00" : "11:00" }));
      const rows = [...list.map((e) => ({ e, t: isAllDay(e) ? "" : e.start })), ...marks].sort((a, b) => (a.t || "").localeCompare(b.t || ""));
      return `<section class="cal-ag-day ${d === today ? "today" : ""}" data-agday="${d}">
        <header class="cal-ag-h" style="${s ? `--c:${esc(s.color)}` : ""}">
          <button class="cal-ag-date" data-goday="${d}" aria-label="Open ${esc(fmtLong(d))}"><b>${+d.slice(8)}</b><span>${esc(U.fmtDate(d, { month: "short", weekday: "short" }))}</span></button>
          <div class="cal-ag-meta">${n ? `<span class="dn">Day ${n}</span>` : `<span class="dn tb-muted">Outside trip</span>`}${s ? `<span class="tb-chip" style="background:color-mix(in srgb, ${esc(s.color)} 14%, white);color:${esc(s.color)}">${night ? "🛏 " + esc(night.name) : "→ " + esc(s.name)}</span>` : ""}</div>
          <div class="cal-ag-total">${total ? `${U.money(total)}<small> total</small>` : ""}</div>
        </header>
        ${rows.length ? rows.map((r) => r.mark ? `<div class="cal-ag-row mark" style="--c:${esc(r.stay.color)}"><span class="time">${esc(U.fmtTime(r.t))}</span><span class="dot"></span><span class="ic">${r.in ? "🛎" : "🧳"}</span><div class="txt"><b>${r.in ? "Check in" : "Check out"} · ${esc(r.stay.name)}</b>${r.stay.hotel?.name ? `<small>${esc(r.stay.hotel.name)}</small>` : ""}</div><span></span></div>` : agRow(p, r.e)).join("")
          : `<div class="cal-ag-empty">Nothing planned. <button class="tb-btn sm ghost" data-add="${d}">＋ Add event</button>${App.scheduler?.open ? `<button class="tb-btn sm ghost" data-gen="${d}">✨ Suggest a plan</button>` : ""}</div>`}
      </section>`;
    }).join("");
    st.main.innerHTML = `<div class="cal-scroll cal-agenda">${html || `<div class="tb-empty"><h3>Nothing to show</h3><p class="tb-muted">Try turning filters back on.</p></div>`}</div>`;
    const sc = $(".cal-scroll", st.main);
    if (keep) sc.scrollTop = keep.top; else scrollAgendaTo(st.date, false);
    sc.addEventListener("scroll", U.debounce(() => {
      if (st.mode !== "agenda") return;
      const top = sc.getBoundingClientRect().top;
      const sec = $$(".cal-ag-day", sc).find((x) => x.getBoundingClientRect().bottom > top + 40);
      if (sec && sec.dataset.agday !== st.date) { st.date = sec.dataset.agday; App.router.replace("calendar", "agenda", st.date); }
    }, 150), { passive: true });
  }
  function agRow(p, e) {
    if (isGhost(e)) {
      const g = ghostInfo(p, e), ups = Object.values(g.s.votes || {}).filter((x) => x > 0).length;
      return `<div class="cal-ag-row gp-ghost cal-sug ${e.id === st.selectedId ? "sel" : ""}" data-id="${esc(e.id)}" data-sug="${esc(g.s.id)}" tabindex="0" role="button" style="--c:${esc(g.color)}" title="${esc(g.tip)}">
        <span class="time">${isAllDay(e) ? "All day" : esc(U.fmtTimeRange(e.start, e.end))}</span><span class="dot av">${av(g.m, 18)}</span><span class="ic">${U.eventIcon(e)}</span>
        <div class="txt"><b>${esc(e.title)}</b><small><span class="gp-ghost-tag">${g.mine ? "You suggest" : `${esc(g.m?.name || "Someone")} suggests`} ${e._ghost === "add" ? "adding this" : "this new time"}</span>${e.location ? ` · ${esc(e.location)}` : ""}</small></div>
        <span class="cost"><span class="cal-votes" title="${ups} 👍">👍 ${ups}</span></span></div>`;
    }
    const dc = sugDeco(p, e);
    const travel = e.kind === "travel";
    const route = travel && e.from?.name && e.to?.name ? `${e.from.name} → ${e.to.name}` : e.location;
    const c = costTotal(p, e);
    return `<div class="cal-ag-row kind-${esc(e.kind)} ${dc.cls} ${travel ? "travel" : ""} ${travel && (e.mode === "flight" || e.mode === "train") ? `mode-${e.mode}` : ""} ${e.id === st.selectedId ? "sel" : ""}" data-id="${esc(e.id)}" tabindex="0" role="button" style="--c:${esc(Q.colorOf(p, e))}">
      <span class="time">${isAllDay(e) ? "All day" : esc(U.fmtTimeRange(e.start, e.end))}</span><span class="dot"></span><span class="ic">${U.eventIcon(e)}</span>
      <div class="txt"><b>${esc(e.title)}</b>${route ? `<small>${esc(route)}${travel && e.start && e.end ? ` · ${esc(U.duration(e.start, e.end))}` : ""}</small>` : ""}</div>
      <span class="cost">${dc.badge}${c ? U.money(c) : ""}${e.status === "booked" ? `<span class="tb-chip green">Booked</span>` : e.status === "idea" ? `<span class="tb-chip">Idea</span>` : ""}</span></div>`;
  }
  function scrollAgendaTo(d, smooth) {
    const sc = $(".cal-scroll", st.main); if (!sc) return;
    const secs = $$(".cal-ag-day", sc);
    const sec = secs.find((x) => x.dataset.agday >= d) || secs.at(-1);
    if (sec) sc.scrollTo({ top: sec.offsetTop - sc.offsetTop, behavior: smooth ? "smooth" : "auto" });
    if (sec) { st.date = sec.dataset.agday; App.router.replace("calendar", "agenda", st.date); }
  }

  // ───────────────────────── main-area interactions ─────────────────────────
  function onMainDown(ev) {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    const t = ev.target;
    if (t.closest("button, a, input, .cal-banner")) return;
    const p = plan(); if (!p) return;
    const evEl = t.closest(".cal-ev, .cal-bar.ev, .cal-mchip");
    if (evEl && !evEl.closest(".tb-popover")) {
      if (evEl.dataset.sug) {
        const v = st.sx.ghostById[evEl.dataset.id]; if (!v) return;
        const g = ghostInfo(p, v);
        if (!g.canDrag) return; // others' suggestions: click opens the card (onMainClick), no dragging
        const resize = !!t.closest(".rs") && evEl.classList.contains("cal-ev");
        startDrag(ev, v, evEl, { resize, fromGrid: evEl.classList.contains("cal-ev"), onClick: () => openSug(g.s.id, evEl) });
        return;
      }
      const e = findEv(evEl.dataset.id); if (!e) return;
      const resize = !!t.closest(".rs") && evEl.classList.contains("cal-ev");
      startDrag(ev, e, evEl, { resize, fromGrid: evEl.classList.contains("cal-ev"), onClick: () => openEventCard(e.id, evEl) });
      return;
    }
    const col = t.closest(".cal-col");
    if (col && !st.popWasOpen) { startCreate(ev, col); return; }
    if (!t.closest(".cal-ev, .cal-bar, .cal-mchip, .cal-ag-row")) select(null);
  }
  function onMainClick(ev) {
    const t = ev.target, p = plan();
    const act = t.closest("[data-act]")?.dataset.act;
    if (act === "new-plan") return App.editor?.newPlan ? App.editor.newPlan() : App.ui.toast("Plan editor isn't available yet");
    if (act === "edit-plan") return App.editor?.editPlan ? App.editor.editPlan(p.id) : App.editor?.newPlan?.();
    if (act === "generate") return App.scheduler?.open?.(p.id, { date: st.date });
    if (!p) return;
    const g = t.closest("[data-goday]"); if (g) return go("day", g.dataset.goday);
    const more = t.closest("[data-more]"); if (more) return morePopover(more.dataset.more, more);
    const add = t.closest("[data-add]"); if (add) { const draft = { date: add.dataset.add, start: "10:00", end: "11:00", kind: "activity", stayId: stayOnDay(p, add.dataset.add)?.id || null }; return App.editor?.openEvent ? App.editor.openEvent(p.id, draft, { anchor: add }) : quickForm(add, draft); }
    const gen = t.closest("[data-gen]"); if (gen) return App.scheduler?.open?.(p.id, { date: gen.dataset.gen, stayId: stayOnDay(p, gen.dataset.gen)?.id });
    const sb = t.closest("[data-sugopen]"); if (sb) return openTargetSugs(p, sb.dataset.sugopen, sb);
    const gh = t.closest("[data-sug]:not(.mine)"); if (gh && !gh.closest(".tb-popover")) { select(gh.dataset.id); return openSug(gh.dataset.sug, gh); }
    const row = t.closest(".cal-ag-row[data-id]"); if (row) return openAny(row.dataset.id, row);
    const stayBar = t.closest(".cal-bar.stay[data-stay-id]"); if (stayBar) return stayCard(stayBar.dataset.stayId, stayBar);
    if (st.popWasOpen) return;
    // Click on empty all-day cell / month cell → quick-create an all-day event
    const cell = t.closest(".cal-ad-cell, .cal-mcell, .cal-mlist");
    if (cell && !t.closest(".cal-mchip")) quickCreateAllDay(cell.dataset.date, cell);
  }
  function openAny(id, anchor) {
    const v = st.sx.ghostById[id];
    if (v) { select(id); return openSug(v._sug.id, anchor); }
    openEventCard(id, anchor);
  }
  function quickCreateAllDay(d, anchor) {
    const p = plan();
    const draft = { date: d, start: null, end: null, kind: "activity", stayId: stayOnDay(p, d)?.id || null };
    quickForm(anchor, draft);
  }

  /** Pointer press → drag helper. Mouse: drag after 4px. Touch: long-press (450ms) to drag; moving earlier = scroll. */
  function pressDrag(ev, { onStart, onMove, onEnd, onClick, onCancel }) {
    const touch = ev.pointerType !== "mouse";
    const x0 = ev.clientX, y0 = ev.clientY;
    let active = false, done = false, timer = null, last = ev;
    const begin = () => { active = true; document.body.classList.add("cal-dragging"); st.drag = { cancel }; onStart(last); };
    if (touch) timer = setTimeout(() => { begin(); navigator.vibrate?.(12); }, 450);
    const move = (e) => {
      last = e;
      if (!active) {
        const dist = Math.hypot(e.clientX - x0, e.clientY - y0);
        if (touch) { if (dist > 8) finish(); return; }
        if (dist < 4) return;
        begin();
      }
      if (touch) e.preventDefault();
      onMove(e);
    };
    const up = (e) => { const was = active; finish(); if (was) onEnd(e); else if (e.type === "pointerup") onClick?.(e); };
    const pc = () => { const was = active; finish(); if (was) onCancel?.(); };
    const key = (e) => { if (e.key === "Escape" && active) { e.preventDefault(); e.stopPropagation(); pc(); } };
    const tm = (e) => { if (active) e.preventDefault(); };
    const ctx = (e) => { if (touch) e.preventDefault(); };
    function cancel() { pc(); }
    function finish() {
      if (done) return; done = true;
      clearTimeout(timer);
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", pc);
      document.removeEventListener("keydown", key, true); document.removeEventListener("touchmove", tm); document.removeEventListener("contextmenu", ctx, true);
      document.body.classList.remove("cal-dragging");
      st.drag = null;
      if (st.dirty) setTimeout(() => { if (!st.drag && st.dirty && st.visible) render(); });
    }
    addEventListener("pointermove", move, { passive: false }); addEventListener("pointerup", up); addEventListener("pointercancel", pc);
    document.addEventListener("keydown", key, true); document.addEventListener("touchmove", tm, { passive: false }); document.addEventListener("contextmenu", ctx, true);
  }

  function autoScroll(pt) {
    const sc = $(".cal-scroll", st.main); if (!sc) return;
    const r = sc.getBoundingClientRect(), edge = 36;
    if (pt.clientY < r.top + edge + 60 && pt.clientY > r.top) sc.scrollTop -= 14;
    else if (pt.clientY > r.bottom - edge) sc.scrollTop += 14;
    if (pt.clientX > r.right - edge) sc.scrollLeft += 16;
    else if (pt.clientX < r.left + 56 + edge && pt.clientX > r.left) sc.scrollLeft -= 16;
  }

  /** Where would a drop land? {type:"time", date, col} | {type:"allday", date, cell} | {type:"day", date, cell} | null */
  function hitTest(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || !st.main.contains(el)) return null;
    const col = el.closest(".cal-col"); if (col) return { type: "time", date: col.dataset.date, col };
    const byX = (cells) => cells.find((c) => { const r = c.getBoundingClientRect(); return x >= r.left && x < r.right; });
    if (el.closest(".cal-tg-head")) { const cell = byX($$(".cal-ad-cell", st.main)); return cell ? { type: "allday", date: cell.dataset.date, cell } : null; }
    const wk = el.closest(".cal-mweek"); if (wk) { const cell = byX($$(".cal-mcell", wk)); return cell ? { type: "day", date: cell.dataset.date, cell } : null; }
    return null;
  }

  function startDrag(ev, e, srcEl, { resize = false, fromGrid = false, onClick } = {}) {
    const p = plan();
    const timed = !!e.start && !isMulti(e);
    const s0 = timed ? U.toMin(e.start) : 9 * 60;
    const en0 = timed ? Math.max(U.toMin(e.end) ?? s0 + 60, s0 + SNAP) : s0 + 60;
    const dur = en0 - s0, H = hourH();
    const col0 = srcEl.closest(".cal-col");
    const grab = fromGrid && col0 ? snap(minFromY(col0, ev.clientY) - s0) : 0;
    const asSug = isGhost(e) || suggesting(p);      // result will be (or stay) a suggestion → preview it as one
    const color = isGhost(e) ? authorColor(p, e._sug) : asSug ? memberOf(p, meId(p))?.color || "#1a73e8" : Q.colorOf(p, e);
    let ghost, chip, target = null, dropCell = null;
    const label = (a, b) => U.fmtTimeRange(HHMM(a), HHMM(b));
    pressDrag(ev, {
      onStart(pt) {
        closePop(); select(e.id);
        srcEl.classList.add("cal-dragsrc");
        ghost = U.h(`<div class="cal-ev cal-ghost kind-${esc(e.kind)} ${asSug ? "gp-ghost" : ""}" style="--c:${esc(color)}"><div class="t">${asSug ? av(memberOf(p, isGhost(e) ? e._sug.authorId : meId(p)), 16) : `<span class="ic">${U.eventIcon(e)}</span>`}${esc(e.title)}</div><div class="m tm"></div>${asSug && !isGhost(e) ? `<div class="m gp-ghost-tag">💡 Suggest this time</div>` : ""}</div>`);
        chip = U.h(`<div class="cal-dragchip" style="--c:${esc(color)}">${U.eventIcon(e)} ${esc(e.title)}</div>`);
        document.body.appendChild(chip);
        move(pt);
      },
      onMove: move,
      onEnd() { cleanup(); commit(); },
      onCancel() { cleanup(); srcEl.classList.remove("cal-dragsrc"); },
      onClick,
    });
    function place(col, a, b) {
      if (ghost.parentElement !== col) col.appendChild(ghost);
      ghost.style.top = (a / 60) * H + "px"; ghost.style.height = Math.max(((b - a) / 60) * H - 2, 18) + "px";
      $(".tm", ghost).textContent = label(a, b);
      chip.hidden = true;
    }
    function move(pt) {
      dropCell?.classList.remove("cal-drop"); dropCell = null;
      if (resize) {
        const end = U.clamp(snap(minFromY(col0, pt.clientY)), s0 + SNAP, DAY_MIN);
        target = { type: "time", date: e.date, start: s0, end };
        place(col0, s0, end); autoScroll(pt); return;
      }
      const hit = hitTest(pt.clientX, pt.clientY);
      if (hit?.type === "time") {
        const a = U.clamp(snap(minFromY(hit.col, pt.clientY) - grab), 0, DAY_MIN - dur);
        target = { type: "time", date: hit.date, start: a, end: a + dur };
        place(hit.col, a, a + dur);
      } else {
        ghost.remove(); chip.hidden = false;
        chip.style.transform = `translate(${pt.clientX + 12}px, ${pt.clientY + 8}px)`;
        target = hit ? { type: hit.type, date: hit.date } : null;
        if (hit?.cell) { dropCell = hit.cell; dropCell.classList.add("cal-drop"); }
        chip.classList.toggle("nodrop", !hit);
      }
      autoScroll(pt);
    }
    function cleanup() { ghost?.remove(); chip?.remove(); dropCell?.classList.remove("cal-drop"); }
    function commit() {
      if (!target) { srcEl.classList.remove("cal-dragsrc"); return; }
      const patch = {};
      const shiftEnd = (nd) => (isMulti(e) && e.date ? U.addDays(e.endDate, U.daysBetween(e.date, nd)) : null);
      if (target.type === "time") Object.assign(patch, { date: target.date, start: HHMM(target.start), end: HHMM(target.end), endDate: null });
      else if (target.type === "allday") Object.assign(patch, { date: target.date, start: null, end: null, endDate: shiftEnd(target.date) });
      else Object.assign(patch, { date: target.date, endDate: shiftEnd(target.date) });
      if (!e.date && e.status === "idea") patch.status = "planned";
      // Re-home the event to the new night's stop if it followed the old one
      if (patch.date !== e.date && !e.intercity && (!e.stayId || e.stayId === stayOnDay(p, e.date)?.id)) { const ns = stayOnDay(p, patch.date); if (ns) patch.stayId = ns.id; }
      const changed = Object.keys(patch).some((k) => (patch[k] ?? null) !== (e[k] ?? null));
      srcEl.classList.remove("cal-dragsrc");
      if (!changed) return;
      const wasDated = !!e.date;
      const when = patch.start ? `${U.fmtDay(patch.date)}, ${U.fmtTime(patch.start)}` : U.fmtDay(patch.date);
      const undo = { action: { label: "Undo", fn: () => App.store.undo() } };
      if (isGhost(e)) {            // adjusting your own suggestion: stays a suggestion, just at the new time
        const s = e._sug;
        st.flashId = e.id;
        if (e._ghost === "add") App.store.updateEvent(p.id, e.id, patch, "edit suggestion");
        else G().editSuggestion(p.id, s.id, { data: { ...s.data, ...patch } });
        App.ui.toast(resize ? `Your suggestion now ends at ${U.fmtTime(patch.end)}` : `Your suggestion moved to ${when}`, undo);
        return;
      }
      if (suggesting(p)) {         // suggest mode: the original stays put; a ghost shows the proposed time
        const sug = G().suggest(p.id, { type: "edit_event", targetId: e.id, data: patch });
        flash("sug:" + sug.id);
        App.ui.toast(resize ? `You suggested ending “${e.title}” at ${U.fmtTime(patch.end)}` : `You suggested moving “${e.title}” to ${when}`, undo);
        return;
      }
      App.store.updateEvent(p.id, e.id, patch, resize ? "resize event" : wasDated ? "move event" : "schedule idea");
      App.ui.toast(resize ? `Ends at ${U.fmtTime(patch.end)}` : `${wasDated ? "Moved" : "Scheduled"} to ${when}`, { action: { label: "Undo", fn: () => App.store.undo() } });
    }
  }

  function startCreate(ev, col) {
    const p = plan(), H = hourH();
    select(null);
    const a0 = Math.floor(minFromY(col, ev.clientY) / SNAP) * SNAP;
    let ghost = null, range = null;
    const draw = (a, b) => {
      if (!ghost) { ghost = U.h(`<div class="cal-ev cal-ghost cal-new" style="--c:var(--blue)"><div class="t">(No title)</div><div class="m tm"></div></div>`); col.appendChild(ghost); }
      ghost.style.top = (a / 60) * H + "px"; ghost.style.height = Math.max(((b - a) / 60) * H - 2, 18) + "px";
      $(".tm", ghost).textContent = U.fmtTimeRange(HHMM(a), HHMM(b));
      range = [a, b];
    };
    const open = () => {
      const d = col.dataset.date;
      const draft = { date: d, start: HHMM(range[0]), end: HHMM(range[1]), kind: "activity", stayId: stayOnDay(p, d)?.id || null };
      if (App.editor?.openEvent && pref("cal.fullEditor", false)) { ghost.remove(); App.editor.openEvent(p.id, draft, { anchor: col }); return; }
      quickForm(ghost, draft, { ghost });
    };
    const onMove = (pt) => {
      const m = U.clamp(snap(minFromY(col, pt.clientY)), 0, DAY_MIN);
      if (m <= a0) draw(Math.max(0, Math.min(m, a0 - SNAP)), a0 + SNAP); else draw(a0, Math.max(a0 + SNAP, m));
      autoScroll(pt);
    };
    pressDrag(ev, {
      onStart(pt) { draw(a0, a0 + 2 * SNAP); onMove(pt); },
      onMove,
      onEnd: open,
      onCancel() { ghost?.remove(); },
      onClick() { if (ev.pointerType !== "mouse") return; const a = Math.floor(a0 / 30) * 30; draw(a, Math.min(a + 60, DAY_MIN)); open(); },
    });
  }

  function select(id) {
    st.selectedId = id;
    $$(".sel", st.root).forEach((x) => { if (x.dataset.id !== id && x.dataset.idea !== id) x.classList.remove("sel"); });
    if (id) $$(`[data-id="${CSS.escape(id)}"], [data-idea="${CSS.escape(id)}"]`, st.root).forEach((x) => x.classList.add("sel"));
  }

  // ───────────────────────── quick create / edit popover ─────────────────────────
  function quickForm(anchor, draft, { ghost, existing } = {}) {
    const p = plan(); if (!p) return;
    let saved = false, picked = null;
    const kinds = ["activity", "meal", "travel", "lodging", "free", "shopping", "nightlife", "note"];
    const allDay = !draft.start;
    const el = U.h(`<form class="cal-qc" autocomplete="off">
      <div class="cal-qc-top"><button type="button" class="tb-icon-btn sm" data-x aria-label="Close">✕</button></div>
      <input class="cal-qc-title" name="title" placeholder="Add title" aria-label="Title" value="${esc(existing?.title || draft.title || "")}">
      <div class="cal-qc-kinds" role="radiogroup" aria-label="Kind">${kinds.map((k) => `<button type="button" role="radio" data-kind="${k}" class="${(draft.kind || "activity") === k ? "on" : ""}" aria-checked="${(draft.kind || "activity") === k}" title="${esc(U.KIND[k].label)}">${U.KIND[k].icon}<span>${esc(U.KIND[k].label)}</span></button>`).join("")}</div>
      <div class="cal-qc-row"><span class="ic">🕒</span>
        ${draft.date === null && !existing ? `<span class="tb-muted">Unscheduled idea</span>` : `<input type="date" class="tb-input" name="date" value="${esc(draft.date || "")}" aria-label="Date">
        <label class="cal-qc-ad"><input type="checkbox" name="allday" ${allDay ? "checked" : ""}> All day</label>`}
      </div>
      ${draft.date === null && !existing ? "" : `<div class="cal-qc-row cal-qc-times" ${allDay ? "hidden" : ""}><span class="ic"></span><input type="time" class="tb-input" name="start" step="900" value="${esc(draft.start || "09:00")}" aria-label="Start time"><span>–</span><input type="time" class="tb-input" name="end" step="900" value="${esc(draft.end || "10:00")}" aria-label="End time"></div>`}
      <div class="cal-qc-row"><span class="ic">📍</span><div class="cal-qc-loc"><input class="tb-input" name="location" placeholder="Add location" aria-label="Location" value="${esc(draft.location || "")}"></div></div>
      <div class="cal-qc-foot">${App.editor?.openEvent ? `<button type="button" class="tb-btn ghost" data-more>More options</button>` : ""}<button type="submit" class="tb-btn primary" ${suggesting(p) ? `title="Your idea goes to the group for a vote"` : ""}>${suggesting(p) ? "💡 Suggest" : "Save"}</button></div>
    </form>`);
    let kind = draft.kind || "activity";
    const pop = App.ui.popover(anchor, el, { placement: "auto", className: "cal-pop cal-pop-qc", onClose: () => { if (!saved) ghost?.remove(); } });
    const f = el.elements;
    setTimeout(() => f.title.focus(), 30);
    const stay = stayOnDay(p, draft.date) || p.stays[0];
    App.ui.placeSearch(f.location, {
      onPick: (pl) => (picked = pl),
      near: stay?.lng != null ? [stay.lng, stay.lat] : undefined,
      local: () => [...p.stays.filter((s) => s.lat != null).map((s) => ({ name: s.name, label: "Stop", lat: s.lat, lng: s.lng, icon: "🏨" })),
        ...p.events.filter((e) => e.lat != null && e.location).map((e) => ({ name: e.location, label: e.title, lat: e.lat, lng: e.lng, icon: U.eventIcon(e) }))],
    });
    el.addEventListener("click", (e) => {
      const k = e.target.closest("[data-kind]");
      if (k) { kind = k.dataset.kind; $$("[data-kind]", el).forEach((b) => { b.classList.toggle("on", b === k); b.setAttribute("aria-checked", b === k); }); if (ghost) ghost.style.setProperty("--c", U.KIND[kind].color || stay?.color || "var(--blue)"); }
      if (e.target.closest("[data-x]")) pop.close();
      if (e.target.closest("[data-more]")) { const d = collect(); saved = true; pop.close(); ghost?.remove(); App.editor.openEvent(p.id, existing ? { ...existing, ...d } : d, { anchor }); }
    });
    f.allday?.addEventListener("change", () => { $(".cal-qc-times", el).hidden = f.allday.checked; });
    f.title.addEventListener("input", () => { if (ghost) $(".t", ghost).textContent = f.title.value || "(No title)"; });
    function collect() {
      const d = { ...draft, title: f.title.value.trim() || (existing?.title ?? "New event"), kind, location: f.location.value.trim() };
      if (f.date) {
        d.date = f.date.value || draft.date;
        if (f.allday.checked) { d.start = null; d.end = null; }
        else { d.start = f.start.value || "09:00"; d.end = f.end.value && f.end.value > d.start ? f.end.value : HHMM(U.toMin(d.start) + 60); }
      }
      if (picked) { d.lat = picked.lat; d.lng = picked.lng; d.location = picked.name; }
      if (!existing && d.date) d.stayId = stayOnDay(p, d.date)?.id || d.stayId || null;
      return d;
    }
    el.addEventListener("submit", (e) => {
      e.preventDefault();
      const d = collect(); saved = true; pop.close(); ghost?.remove();
      const sg = suggesting(p);   // in suggest mode the store turns these into suggestions (and shows its own toast)
      if (existing) { App.store.updateEvent(p.id, existing.id, d, "edit event"); if (!sg) App.ui.toast("Event saved"); return; }
      const created = App.store.addEvent(p.id, d, d.date ? "add event" : "add idea");
      st.selectedId = created.id;
      if (sg) { select(created.id); flash(created.id); return; }
      App.ui.toast(d.date ? `Added “${created.title}”` : `Idea “${created.title}” added`, { action: { label: "Undo", fn: () => App.store.deleteEvent(p.id, created.id) } });
    });
  }

  // ───────────────────────── event card popover ─────────────────────────
  function openEventCard(id, anchor) {
    const p = plan(), e = findEv(id); if (!p || !e) return;
    select(id);
    const color = Q.colorOf(p, e), stay = Q.stay(p, e.stayId);
    const n = e.date ? dayNum(p, e.date) : null;
    const when = !e.date ? "Unscheduled idea" : isMulti(e) ? `${U.fmtDay(e.date)} – ${U.fmtDay(e.endDate)}` : `${fmtLong(e.date)} · ${U.fmtTimeRange(e.start, e.end)}`;
    const sub = [e.start && e.end && U.duration(e.start, e.end), n && `Day ${n}`, stay?.name].filter(Boolean).join(" · ");
    const c = costTotal(p, e);
    const mapQ = e.lat != null ? `${e.lat},${e.lng}` : e.location;
    const hasPin = e.lat != null && e.lng != null || (e.kind === "travel" && (e.from?.lat != null || e.to?.lat != null));
    const el = U.h(`<div class="cal-card" style="--c:${esc(color)}">
      <div class="cal-card-tools">
        <button class="tb-icon-btn sm" data-a="edit" aria-label="Edit" title="Edit (e)">✎</button>
        <button class="tb-icon-btn sm" data-a="dup" aria-label="Duplicate" title="Duplicate">⧉</button>
        ${hasPin ? `<button class="tb-icon-btn sm" data-a="map" aria-label="Show on map" title="Show on map">🗺</button>` : ""}
        <button class="tb-icon-btn sm" data-a="del" aria-label="${suggesting(p) ? "Suggest removing" : "Delete"}" title="${suggesting(p) ? "Suggest removing this (Del)" : "Delete (Del)"}">🗑</button>
        <button class="tb-icon-btn sm" data-a="close" aria-label="Close">✕</button>
      </div>
      <div class="cal-card-main"><span class="sw ${e.kind === "travel" && (e.mode === "flight" || e.mode === "train") ? "striped" : ""}"></span>
        <div><h3>${esc(e.title)}</h3><div class="when">${esc(when)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div></div>
      <div class="cal-card-rows">
        <div class="row"><span class="ic">${U.eventIcon(e)}</span><div class="chips"><span class="tb-chip">${esc(U.KIND[e.kind]?.label || e.kind)}${e.mode ? ` · ${esc(e.mode)}` : ""}</span>${e.status === "booked" ? `<span class="tb-chip green">✓ Booked</span>` : e.status === "idea" ? `<span class="tb-chip amber">Idea</span>` : `<span class="tb-chip blue">Planned</span>`}${e.optional ? `<span class="tb-chip">Optional</span>` : ""}</div></div>
        ${e.kind === "travel" && (e.from?.name || e.to?.name) ? `<div class="row"><span class="ic">🧭</span><div>${esc(e.from?.name || "?")} → ${esc(e.to?.name || "?")}</div></div>` : ""}
        ${e.location ? `<div class="row"><span class="ic">📍</span><div>${esc(e.location)}${mapQ ? ` <a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQ)}" target="_blank" rel="noopener" class="tb-small">Google Maps ↗</a>` : ""}</div></div>` : ""}
        ${c ? `<div class="row"><span class="ic">💵</span><div>${U.money(c)}${e.cost.perPerson && p.people > 1 ? ` <span class="tb-muted">(${U.money(e.cost.usd)} × ${p.people} people)</span>` : ""}${e.cost.label ? ` <span class="tb-muted">· ${esc(e.cost.label)}</span>` : ""}</div></div>` : ""}
        ${e.notes ? `<div class="row"><span class="ic">📝</span><div class="notes">${esc(e.notes)}</div></div>` : ""}
        ${(e.links || []).length ? `<div class="row"><span class="ic">🔗</span><div class="links">${e.links.map((l) => `<a href="${esc(/^https?:/i.test(l.url) ? l.url : "#")}" target="_blank" rel="noopener">${esc(l.label || l.url)} ↗</a>`).join("")}</div></div>` : ""}
        ${e.createdBy && memberOf(p, e.createdBy) && members(p).length > 1 ? `<div class="row cal-by"><span class="ic">${av(memberOf(p, e.createdBy), 20)}</span><div>Added by <b>${esc(firstName(p, e.createdBy, false))}</b></div></div>` : ""}
        <div class="cal-rsvp-slot">${rsvpRowHTML(p, e)}</div>
        ${cardSugsHTML(p, e)}
      </div>
      <div class="cal-card-foot">${hasPin ? `<button class="tb-btn sm" data-a="map">🗺 Show on map</button>` : ""}<button class="tb-btn sm primary" data-a="edit">Edit</button></div>
    </div>`);
    const pop = App.ui.popover(anchor, el, { placement: "auto", className: "cal-pop" });
    el.addEventListener("click", (ev) => {
      const r = ev.target.closest("[data-rsvp]");
      if (r) {
        const cur = G().rsvpOf(findEv(id), r.dataset.rsvp), next = { going: "maybe", maybe: "no", no: "going" }[cur] || "going";
        G().setRsvp(p.id, id, r.dataset.rsvp, next);
        const fresh = findEv(id); if (fresh) $(".cal-rsvp-slot", el).innerHTML = rsvpRowHTML(plan(), fresh);
        $(`[data-rsvp="${CSS.escape(r.dataset.rsvp)}"]`, el)?.focus();
        return;
      }
      const so = ev.target.closest("[data-opensug]");
      if (so) { const at = ptBelow(anchor); pop.close(); openSug(so.dataset.opensug, at); return; }
      const a = ev.target.closest("[data-a]")?.dataset.a; if (!a) return;
      if (a === "close") pop.close();
      if (a === "edit") { pop.close(); editEvent(id, anchor); }
      if (a === "dup") { pop.close(); duplicateEvent(id); }
      if (a === "del") { pop.close(); deleteEvent(id); }
      if (a === "map") { pop.close(); showOnMap(id); }
    });
    $("[data-a=edit].primary", el)?.focus();
  }
  /** "Who's going" row: avatars (yours is a button that cycles going → maybe → can't), plus a plain summary. */
  function rsvpRowHTML(p, e) {
    const ms = members(p); if (!G() || ms.length < 2) return "";
    const me = meId(p), stOf = (m) => G().rsvpOf(e, m.id);
    const going = ms.filter((m) => stOf(m) === "going"), maybe = ms.filter((m) => stOf(m) === "maybe"), no = ms.filter((m) => stOf(m) === "no");
    const nm = (list) => list.map((m) => (m.id === me ? "you" : m.name)).join(", ");
    const sum = going.length === ms.length ? "Everyone's going" : [going.length ? `${going.length} going` : "", maybe.length ? `${nm(maybe)} maybe` : "", no.length ? `${nm(no)} can't make it` : ""].filter(Boolean).join(" · ");
    const label = { going: "going", maybe: "maybe", no: "can't make it" };
    const ordered = [...ms.filter((m) => m.id === me), ...ms.filter((m) => m.id !== me)];
    const avs = ordered.map((m) => {
      const s2 = stOf(m), mine = m.id === me;
      const a = av(m, 26).replace('class="gp-av ', `class="gp-av ${s2} `);
      return mine ? `<button class="cal-rsvp-av me st-${s2}" data-rsvp="${esc(m.id)}" title="You: ${label[s2]}. Click to change." aria-label="Your RSVP: ${label[s2]}. Click to change.">${a}</button>`
        : `<span class="cal-rsvp-av st-${s2}" title="${esc(m.name)}: ${label[s2]}">${a}</span>`;
    }).join("");
    return `<div class="row cal-rsvp"><span class="ic" aria-hidden="true">👥</span><div><div class="cal-rsvp-h"><b>Who's going</b><span>${esc(sum)}</span></div><div class="gp-rsvp">${avs}</div><small class="tb-muted">Tap your avatar to change your answer</small></div></div>`;
  }
  function cardSugsHTML(p, e) {
    const list = G()?.forTarget?.(p, e.id) || []; if (!list.length) return "";
    return `<div class="row cal-card-sugs"><span class="ic" aria-hidden="true">💡</span><div><b>Open suggestions</b>${list.map((s) => {
      const d = G().describe(p, s), ups = Object.values(s.votes || {}).filter((x) => x > 0).length;
      return `<button class="cal-card-sug" data-opensug="${esc(s.id)}" style="--c:${esc(authorColor(p, s))}">${av(memberOf(p, s.authorId), 20)}<span><b>${esc(firstName(p, s.authorId))}</b> ${s.authorId === meId(p) ? "suggest" : "suggests"} ${s.type === "remove_event" ? "removing this" : d.diff.length ? `changing ${esc(d.diff.map((x) => `${x.label.toLowerCase()} → ${x.to}`).join(", "))}` : "a change"}</span><em>👍 ${ups}</em><i aria-hidden="true">›</i></button>`;
    }).join("")}</div></div>`;
  }
  const ptBelow = (el) => { if (!el?.isConnected) return { x: innerWidth / 2 - 180, y: 120 }; const r = el.getBoundingClientRect(); return { x: r.left, y: r.bottom }; };

  // ───────────────────────── suggestion card (fallback until the Group hub provides one) ─────────────────────────
  const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 60000); if (!(m >= 0)) return ""; if (m < 1) return "just now"; if (m < 60) return `${m} min ago`; const h = Math.round(m / 60); if (h < 24) return `${h}h ago`; const d = Math.round(h / 24); return d < 30 ? `${d} day${d === 1 ? "" : "s"} ago` : U.fmtDate(iso.slice(0, 10)); };
  function suggestionPopover(sugId, anchor) {
    const p0 = plan(); if (!p0 || !G()) return;
    const find = () => (plan()?.suggestions || []).find((x) => x.id === sugId);
    if (!find()) return App.ui.toast("That suggestion is gone");
    const el = U.h(`<div class="cal-sp" role="dialog" aria-label="Suggestion"></div>`);
    const fill = () => {
      const p = plan(), s = find(); if (!s) return pop.close();
      const m = memberOf(p, s.authorId), d = G().describe(p, s), t = G().tally(p, s), me = meId(p), mine = s.authorId === me, myVote = s.votes?.[me] || 0;
      const upIds = Object.keys(s.votes || {}).filter((k) => s.votes[k] > 0), downIds = Object.keys(s.votes || {}).filter((k) => s.votes[k] < 0);
      const verb = { add_event: "adding", edit_event: "changing", remove_event: "removing" }[s.type];
      const status = s.status !== "open" ? `<div class="cal-sp-status">${s.status === "accepted" ? "✅ Accepted" : s.status === "declined" ? "Declined" : "Withdrawn"}${s.resolvedBy ? ` by ${esc(firstName(p, s.resolvedBy, false))}` : ""}</div>` : "";
      el.style.setProperty("--c", m?.color || "#1a73e8");
      el.innerHTML = `
        <div class="cal-sp-h">${av(m, 32)}<div class="who"><b>${esc(mine ? "You" : m?.name || "Someone")}</b> ${mine ? "suggest" : "suggests"} ${esc(verb || "")}<small>${esc(ago(s.createdAt))}</small></div><button class="tb-icon-btn sm" data-x aria-label="Close">✕</button></div>
        <div class="cal-sp-what gp-ghost" style="--c:${esc(m?.color || "#1a73e8")}"><span class="ic">${esc(d.icon)}</span><div><b>${esc(d.title.replace(/^(Add|Change|Remove) /, ""))}</b><small>${esc(s.type === "edit_event" ? (d.date ? U.fmtDay(d.date) : "") : d.detail)}</small></div></div>
        ${d.diff?.length ? `<ul class="cal-sp-diff">${d.diff.map((x) => `<li><span>${esc(x.label)}</span><s>${esc(x.from)}</s><i>→</i><b>${esc(x.to)}</b></li>`).join("")}</ul>` : ""}
        ${s.message ? `<blockquote class="cal-sp-msg">“${esc(s.message)}”</blockquote>` : ""}
        ${status}
        <div class="cal-sp-votes">
          <button class="cal-sp-vote ${myVote > 0 ? "on" : ""}" data-vote="1" aria-pressed="${myVote > 0}" title="${myVote > 0 ? "Remove your 👍" : "I like this"}">👍 <b>${t.up}</b></button>
          <button class="cal-sp-vote down ${myVote < 0 ? "on" : ""}" data-vote="-1" aria-pressed="${myVote < 0}" title="${myVote < 0 ? "Remove your 👎" : "Not for me"}">👎 <b>${t.down}</b></button>
          <span class="cal-sp-voters" title="${esc(upIds.map((k) => memberOf(p, k)?.name).filter(Boolean).join(", "))}">${upIds.length ? G().avatarStack(p, upIds, 20, 5) : ""}</span>
          <span class="cal-sp-tally">${t.majority ? "Most of the group agrees" : t.against ? "Most of the group disagrees" : `${t.up} of ${t.members} agree`}${downIds.length ? "" : ""}</span>
        </div>
        <div class="cal-sp-comments">${s.comments.slice(-3).map((c) => `<div class="cal-sp-c">${av(memberOf(p, c.authorId), 20)}<div><b>${esc(firstName(p, c.authorId))}</b> ${esc(c.text)}</div></div>`).join("")}
          ${s.comments.length > 3 ? `<button class="cal-linkbtn" data-a="discuss">See all ${s.comments.length} comments</button>` : ""}
          ${s.status === "open" ? `<form class="cal-sp-add">${av(memberOf(p, me), 20)}<input class="tb-input" name="c" placeholder="Reply as ${esc(memberOf(p, me)?.name || "you")}…" aria-label="Add a comment" autocomplete="off"></form>` : ""}</div>
        ${s.status === "open" ? `<div class="cal-sp-foot">
          ${d.date && App.shell?.current !== "calendar" ? `<button class="tb-btn sm ghost" data-a="show">📅 Show</button>` : ""}
          <span class="sp"></span>
          ${mine ? `<button class="tb-btn sm" data-a="withdraw" title="Take back your suggestion">Withdraw</button>` : `<button class="tb-btn sm" data-a="decline" title="Decline for now: you can reopen it later">Not now</button>`}
          <button class="tb-btn sm primary" data-a="accept" title="Apply this change to the plan">Accept</button></div>` : ""}`;
    };
    let pop = { close() {} };
    fill();
    pop = App.ui.popover(anchor?.isConnected === false ? ptBelow(anchor) : anchor, el, { placement: "auto", className: "cal-pop cal-pop-sp" });
    const unsub = App.on("plan:changed", () => { if (el.isConnected) { const f = document.activeElement?.name === "c" && el.contains(document.activeElement); fill(); if (f) $("input[name=c]", el)?.focus(); } else unsub(); });
    el.addEventListener("submit", (ev) => { ev.preventDefault(); const v = $("input[name=c]", el).value.trim(); if (v) { G().comment(plan().id, sugId, v); $("input[name=c]", el)?.focus(); } });
    el.addEventListener("click", (ev) => {
      const p = plan(), s = find(); if (!s) return;
      if (ev.target.closest("[data-x]")) return pop.close();
      const v = ev.target.closest("[data-vote]"); if (v) return G().vote(p.id, sugId, +v.dataset.vote);
      const a = ev.target.closest("[data-a]")?.dataset.a; if (!a) return;
      const title = G().describe(p, s).title, undo = { action: { label: "Undo", fn: () => App.store.undo() } };
      if (a === "accept") { pop.close(); if (G().accept(p.id, sugId)) App.ui.toast(`Accepted: ${title}`, undo); else App.ui.toast("Couldn't apply this: the item may have been removed"); }
      if (a === "decline") { pop.close(); G().decline(p.id, sugId); App.ui.toast(`Not now: ${title}`, undo); }
      if (a === "withdraw") { pop.close(); G().withdraw(p.id, sugId); App.ui.toast("Suggestion withdrawn", undo); }
      if (a === "discuss") { pop.close(); App.router.go("group", "suggestions", sugId); }
      if (a === "show") { const d = G().describe(p, s).date; pop.close(); go("day", d); }
    });
    return pop;
  }

  function stayCard(stayId, anchor) {
    const p = plan(), s = Q.stay(p, stayId); if (!s) return;
    const el = U.h(`<div class="cal-card" style="--c:${esc(s.color)}">
      <div class="cal-card-tools"><button class="tb-icon-btn sm" data-a="close" aria-label="Close">✕</button></div>
      <div class="cal-card-main"><span class="sw"></span><div><h3>🏨 ${esc(s.name)}</h3><div class="when">${esc(U.fmtRange(s.checkin, s.checkout))} · ${Q.nights(s)} night${Q.nights(s) === 1 ? "" : "s"}</div>${s.hotel?.name ? `<div class="sub">${esc(s.hotel.name)}${s.hotel.pn ? ` · ${U.money(s.hotel.pn)}/night` : ""}</div>` : `<div class="sub">No hotel picked yet</div>`}</div></div>
      ${s.notes ? `<div class="cal-card-rows"><div class="row"><span class="ic">📝</span><div class="notes">${esc(s.notes)}</div></div></div>` : ""}
      <div class="cal-card-foot"><button class="tb-btn sm" data-a="guide">📖 Guide</button><button class="tb-btn sm" data-a="map">🗺 Map</button><button class="tb-btn sm primary" data-a="day">Open first day</button></div></div>`);
    const pop = App.ui.popover(anchor, el, { placement: "bottom", className: "cal-pop" });
    el.addEventListener("click", (ev) => {
      const a = ev.target.closest("[data-a]")?.dataset.a; if (!a) return;
      pop.close();
      if (a === "guide") App.router.go("guides", s.dataKey || s.id);
      if (a === "map") { App.emit("focus:stay", { stayId: s.id }); App.router.go("map", "stay", s.id); }
      if (a === "day") go("day", s.checkin);
    });
  }
  function editEvent(id, anchor) {
    const p = plan(), e = findEv(id); if (!e) return;
    closePop();
    if (App.editor?.openEvent) App.editor.openEvent(p.id, e, { anchor });
    else quickForm(anchor || $(`[data-id="${CSS.escape(id)}"]`, st.main) || st.main, { ...e }, { existing: e });
  }
  function duplicateEvent(id) {
    const p = plan(), e = findEv(id); if (!e) return;
    const copy = U.clone(e); delete copy.id;
    if (copy.start && copy.end) {          // place the copy right after the original when it fits that day
      const d = U.toMin(e.end) - U.toMin(e.start);
      if (U.toMin(e.end) + d <= DAY_MIN) { copy.start = e.end; copy.end = HHMM(U.toMin(e.end) + d); }
    }
    copy.title = e.title + " (copy)";
    const c = App.store.addEvent(p.id, copy, "duplicate event");
    if (suggesting(p)) { select(c.id); flash(c.id); return; }
    st.selectedId = c.id; st.flashId = c.id;
    App.ui.toast("Event duplicated", { action: { label: "Undo", fn: () => App.store.deleteEvent(p.id, c.id) } });
  }
  function deleteEvent(id) {
    const p = plan(), e = findEv(id); if (!e) return;
    if (suggesting(p)) {
      if ((st.sx.byTarget[id] || []).some((s) => s.type === "remove_event" && s.authorId === meId(p))) return App.ui.toast("You've already suggested removing this");
      G().suggest(p.id, { type: "remove_event", targetId: id });
      return App.ui.toast(`You suggested removing “${e.title}”`, { action: { label: "Undo", fn: () => App.store.undo() } });
    }
    const copy = U.clone(e);
    App.store.deleteEvent(p.id, id);
    if (st.selectedId === id) st.selectedId = null;
    App.ui.toast(`Deleted “${e.title}”`, { action: { label: "Undo", fn: () => App.store.addEvent(p.id, copy, "restore event") } });
  }
  function showOnMap(id) {
    st.selfEmit = true;
    App.emit("focus:event", { eventId: id });
    st.selfEmit = false;
    App.router.go("map");
  }

  // ───────────────────────── focus:event ─────────────────────────
  App.on("focus:event", (d) => {
    if (st.selfEmit || !d?.eventId) return;
    st.pendingFocus = d.eventId;
    if (st.visible && App.shell?.current === "calendar") applyFocus();
  });
  function applyFocus() {
    const id = st.pendingFocus; st.pendingFocus = null;
    const p = plan(), e = findEv(id); if (!p || !e) return;
    st.selectedId = id; st.flashId = id;
    // Make sure filters don't hide it
    const hk = hiddenKinds(), hs = hiddenStays();
    if (hk.delete(e.kind)) App.store.setPref("cal.hiddenKinds", [...hk]);
    if (hs.delete(stayKey(p, e))) App.store.setPref("cal.hiddenStays", [...hs]);
    if (!e.date) {
      if (isMobile()) toggleSide(true);
      else if (pref("cal.sideHidden", false)) toggleSide(false);
      render(); return;
    }
    const vis = st.mode === "month" ? e.date.slice(0, 7) === st.date.slice(0, 7) : st.mode === "agenda" ? true : visibleDays(p).includes(e.date);
    if (!vis || st.mode === "agenda") { st.date = e.date; st.miniMonth = e.date.slice(0, 7); App.router.replace("calendar", st.mode, e.date); render({ fresh: true }); }
    else render();
  }
  function flash(id) {
    st.flashId = null;
    requestAnimationFrame(() => {
      const el = $(`[data-id="${CSS.escape(id)}"]`, st.main) || $(`[data-idea="${CSS.escape(id)}"]`, st.side);
      if (!el) return;
      const sc = el.closest(".cal-scroll");
      if (sc && el.classList.contains("cal-ev")) {
        sc.scrollTo({ top: Math.max(0, el.offsetTop - sc.clientHeight / 3), behavior: "smooth" });
        const col = el.closest(".cal-col"); if (col && st.mode === "trip") { const l = col.offsetLeft - 56; if (l < sc.scrollLeft || l + col.offsetWidth > sc.scrollLeft + sc.clientWidth - 56) sc.scrollTo({ left: l - col.offsetWidth, behavior: "smooth" }); }
      } else el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.remove("cal-flash"); void el.offsetWidth; el.classList.add("cal-flash");
    });
  }

  // ───────────────────────── keyboard ─────────────────────────
  const sc = (key, fn, desc) => App.ui.shortcut(key, fn, desc, { view: "calendar" });
  sc("t", goToday, "Calendar: jump to today / trip start");
  sc("arrowleft", () => nav(-1), "Calendar: previous");
  sc("arrowright", () => nav(1), "Calendar: next");
  sc("k", () => nav(-1), null); sc("j", () => nav(1), null);
  MODES.forEach((m, i) => { sc(MODE_KEY[m], () => setMode(m), `Calendar: ${MODE_LABEL[m].toLowerCase()} view`); sc(String(i + 1), () => setMode(m), null); });
  sc("c", () => createAt($(".cal-create", st.bar)), "Calendar: create event");
  sc("s", () => toggleSide(), "Calendar: toggle sidebar");
  sc("e", () => st.selectedId && editEvent(st.selectedId), "Calendar: edit selected event");
  sc("delete", () => st.selectedId && findEv(st.selectedId) && (closePop(), deleteEvent(st.selectedId)), "Calendar: delete selected event");
  sc("backspace", () => st.selectedId && findEv(st.selectedId) && (closePop(), deleteEvent(st.selectedId)), null);
  sc("enter", (ev) => {
    const el = document.activeElement?.closest?.("[data-id]");
    if (el && st.main.contains(el)) openAny(el.dataset.id, el);
  }, null);
  sc("escape", () => { if (!$(".tb-popover")) select(null); }, null);

  // ───────────────────────── .ics export ─────────────────────────
  const icsEsc = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
  const enc = new TextEncoder();
  function fold(line) {
    if (enc.encode(line).length <= 75) return line;
    const out = []; let cur = "", bytes = 0;
    for (const ch of line) {
      const b = enc.encode(ch).length;
      if (bytes + b > 75) { out.push(cur); cur = " "; bytes = 1; }
      cur += ch; bytes += b;
    }
    out.push(cur);
    return out.join("\r\n");
  }
  const icsDate = (d) => d.replace(/-/g, "");
  const icsDT = (d, t) => `${icsDate(d)}T${t.replace(":", "")}00`;
  const uidSafe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, "-");
  function buildIcs(p) {
    const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Tripboard//Trip Planner//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", `X-WR-CALNAME:${icsEsc(p.name)}`];
    let count = 0;
    p.stays.forEach((s) => {
      if (!s.checkin || !s.checkout) return;
      count++;
      L.push("BEGIN:VEVENT", `UID:stay-${uidSafe(s.id)}@${uidSafe(p.id)}.tripboard`, `DTSTAMP:${now}`,
        `DTSTART;VALUE=DATE:${icsDate(s.checkin)}`, `DTEND;VALUE=DATE:${icsDate(U.addDays(s.checkout, 1))}`,
        `SUMMARY:${icsEsc(`🏨 ${s.name}${s.hotel?.name ? ` · ${s.hotel.name}` : ""}`)}`,
        `LOCATION:${icsEsc(s.hotel?.name ? `${s.hotel.name}, ${s.name}` : s.name)}`,
        `DESCRIPTION:${icsEsc([`Stay in ${s.name}: ${Q.nights(s)} night(s), check in ${s.checkin}, check out ${s.checkout}.`, s.hotel?.url && `Hotel: ${s.hotel.url}`, s.notes].filter(Boolean).join("\n"))}`);
      const lat = s.hotel?.lat ?? s.lat, lng = s.hotel?.lng ?? s.lng;
      if (lat != null && lng != null) L.push(`GEO:${(+lat).toFixed(6)};${(+lng).toFixed(6)}`);
      L.push("TRANSP:TRANSPARENT", "CATEGORIES:Lodging", "END:VEVENT");
    });
    p.events.filter((e) => e.date).sort(Q.cmpEvents).forEach((e) => {
      count++;
      L.push("BEGIN:VEVENT", `UID:${uidSafe(e.id)}@${uidSafe(p.id)}.tripboard`, `DTSTAMP:${now}`);
      if (!e.start) {
        L.push(`DTSTART;VALUE=DATE:${icsDate(e.date)}`, `DTEND;VALUE=DATE:${icsDate(U.addDays(isMulti(e) ? e.endDate : e.date, 1))}`, "TRANSP:TRANSPARENT");
      } else {
        const endT = e.end || HHMM(U.toMin(e.start) + 60);
        const endD = isMulti(e) ? e.endDate : e.date;
        L.push(`DTSTART:${icsDT(e.date, e.start)}`, `DTEND:${icsDT(endD, endT)}`);
      }
      L.push(`SUMMARY:${icsEsc(`${U.eventIcon(e)} ${e.title}`)}`);
      const loc = e.kind === "travel" && e.from?.name && e.to?.name ? `${e.from.name} → ${e.to.name}` : e.location;
      if (loc) L.push(`LOCATION:${icsEsc(loc)}`);
      const c = costTotal(p, e);
      const desc = [e.notes, c && `Cost: ${U.money(c)}${e.cost.perPerson ? ` (${U.money(e.cost.usd)} per person)` : ""}`, ...(e.links || []).map((l) => `${l.label || "Link"}: ${l.url}`), `Status: ${e.status}`].filter(Boolean).join("\n");
      if (desc) L.push(`DESCRIPTION:${icsEsc(desc)}`);
      if (e.lat != null && e.lng != null) L.push(`GEO:${(+e.lat).toFixed(6)};${(+e.lng).toFixed(6)}`);
      if (e.links?.[0]?.url && /^https?:/i.test(e.links[0].url)) L.push(`URL:${e.links[0].url}`);
      L.push(`STATUS:${e.status === "idea" ? "TENTATIVE" : "CONFIRMED"}`, `CATEGORIES:${icsEsc(U.KIND[e.kind]?.label || e.kind)}`, "END:VEVENT");
    });
    L.push("END:VCALENDAR");
    return { text: L.map(fold).join("\r\n") + "\r\n", count };
  }

  App.calendar = {
    exportIcs(p = plan()) {
      if (!p) { App.ui.toast("No plan to export"); return true; }
      const { text, count } = buildIcs(p);
      const name = (p.name || "trip").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
      App.ui.download(`${name}.ics`, text, "text/calendar;charset=utf-8");
      App.ui.toast(`Exported ${count} calendar entr${count === 1 ? "y" : "ies"}. Open the file to add them to your calendar.`);
      return true;
    },
    buildIcs: (p) => buildIcs(p).text,
    /** Fallback suggestion card (used until/unless App.groupHub.openSuggestion exists). */
    openSuggestion: (sugId, { anchor } = {}) => suggestionPopover(sugId, anchor || { x: innerWidth / 2 - 180, y: 120 }),
    go: (mode, date) => go(mode, date),
  };
})();
