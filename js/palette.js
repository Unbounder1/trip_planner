/* Tripboard ⌘K command palette: fuzzy search over commands, days, events, stops, guide places, hotels,
 * and (as a fallback) places worldwide. Public API: App.palette.open(query?), App.palette.close(). */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const MOD = isMac ? "⌘" : "Ctrl+";
  const CAP = { Recent: 6, Commands: 7, Suggestions: 5, Days: 5, Events: 8, Stops: 5, "Guide places": 6, Hotels: 6, "Places worldwide": 6 };
  const GROUP_ORDER = ["Recent", "Commands", "Suggestions", "Stops", "Days", "Events", "Guide places", "Hotels", "Places worldwide"];
  const RECENT_KEY = "palette.recent";

  // ───────────── Fuzzy matching ─────────────
  /** Returns {score, idx[]} or null. Contiguous substring matches beat scattered subsequences; word starts get a bonus. */
  function fuzzy(q, text) {
    if (!q) return { score: 0, idx: [] };
    const sub = text.indexOf(q);
    if (sub >= 0) {
      const ws = sub === 0 || /[\s\-·,(/]/.test(text[sub - 1]);
      return { score: 100 + q.length * 4 + (sub === 0 ? 40 : ws ? 22 : 0) - text.length * 0.08, idx: Array.from({ length: q.length }, (_, i) => sub + i) };
    }
    const qc = q.replace(/\s+/g, "");
    if (!qc) return null;
    let ti = 0, score = 0, prev = -2;
    const idx = [];
    for (let i = 0; i < qc.length; i++) {
      const c = qc[i];
      // prefer a word-start occurrence if one is reachable soon
      let at = text.indexOf(c, ti);
      if (at < 0) return null;
      if (at !== prev + 1) {
        let w = at;
        while (w >= 0 && w < text.length) {
          if (w === 0 || /[\s\-·,(/]/.test(text[w - 1])) break;
          w = text.indexOf(c, w + 1);
        }
        if (w >= 0 && w - at < 24) at = w;
      }
      const wordStart = at === 0 || /[\s\-·,(/]/.test(text[at - 1]);
      score += 1 + (at === prev + 1 ? 5 : 0) + (wordStart ? 6 : 0) - Math.min(4, (at - ti) * 0.15);
      idx.push(at); prev = at; ti = at + 1;
    }
    if (score < qc.length * 1.6) return null;  // too scattered to be useful
    return { score: score - text.length * 0.05, idx };
  }
  function highlight(text, idx) {
    if (!idx?.length) return esc(text);
    const set = new Set(idx);
    let out = "", open = false;
    for (let i = 0; i < text.length; i++) {
      const on = set.has(i);
      if (on && !open) { out += "<mark>"; open = true; }
      if (!on && open) { out += "</mark>"; open = false; }
      out += esc(text[i]);
    }
    return out + (open ? "</mark>" : "");
  }

  // ───────────── Index ─────────────
  let cache = { stamp: null, items: [], byKey: new Map() };
  const later = (fn) => setTimeout(fn, 30);
  const need = (fn, what) => (fn ? fn() : App.ui.toast(`${what} isn't available yet`));

  function commands(plan) {
    const out = [];
    const cmd = (key, icon, title, run, { sub = "", hint = "", kw = "", when = true, iconHtml = false } = {}) => when && out.push({ key: "cmd:" + key, group: "Commands", icon, iconHtml, title, sub, hint, kw, run });
    const pid = plan?.id;
    cmd("new-plan", "＋", "New plan…", () => need(App.editor?.newPlan && (() => App.editor.newPlan()), "The plan wizard"), { hint: "N", kw: "create trip" });
    App.store.plans().filter((p) => p.id !== pid).forEach((p) => cmd("switch:" + p.id, p.emoji || "🧳", `Switch to ${p.name}`, () => { App.store.setActive(p.id); App.ui.toast(`Switched to “${p.name}”`); }, { sub: U.fmtRange(p.startDate, p.endDate), kw: "plan open" }));
    App.views.all().filter((v) => !v.hidden).forEach((v) => cmd("go:" + v.id, v.icon || "→", `Go to ${v.title}`, () => App.router.go(v.id), { hint: v.key ? v.key.toUpperCase() : "", kw: "view open show" }));
    if (plan) {
      const firstDay = U.today() >= plan.startDate && U.today() <= plan.endDate ? U.today() : plan.startDate;
      cmd("add-event", "🗓", "Add event…", () => need(App.editor?.openEvent && (() => App.editor.openEvent(pid, { date: firstDay, start: "10:00", end: "11:00", kind: "activity" })), "The event editor"), { kw: "new activity create calendar" });
      cmd("add-stop", "📍", "Add stop…", () => need(App.editor?.addStop && (() => App.editor.addStop(pid)), "Adding stops"), { kw: "new city destination stay" });
      cmd("generate", "✨", "Generate itinerary…", () => need(App.scheduler?.open && (() => App.scheduler.open(pid)), "The itinerary generator"), { kw: "auto plan schedule ai" });
      cmd("ics", "📅", "Export to calendar (.ics)", () => need(App.calendar?.exportIcs && (() => App.calendar.exportIcs(plan)), "Calendar export"), { sub: "Google Calendar, Apple, Outlook", kw: "ical download" });
      cmd("print", "🖨", "Print itinerary", () => { App.router.go("itinerary"); setTimeout(() => window.print(), 400); }, { hint: `${MOD}P`, kw: "pdf" });
      cmd("settings", "⚙︎", "Plan settings…", () => need(App.editor?.editPlan && (() => App.editor.editPlan(pid)), "Plan settings"), { kw: "people rooms dates rename" });
      cmd("stops", "🧭", "Edit stops…", () => need(App.editor?.editStops && (() => App.editor.editStops(pid)), "The stops editor"), { kw: "reorder cities" });
      cmd("json", "⤒", "Export plan file (.json)", () => App.ui.download(`${(plan.name || "trip").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.tripboard.json`, App.store.export(pid)), { kw: "backup download share" });
      cmd("copy", "📋", "Copy itinerary as text", () => { const t = App.itinerary?.asText?.(plan); if (t) navigator.clipboard.writeText(t).then(() => App.ui.toast("Itinerary copied")); else App.ui.toast("Not available yet"); }, { kw: "share clipboard" });
      cmd("csv", "💰", "Export budget (.csv)", () => { App.router.go("budget"); later(() => $(".bd-view [data-act=csv]")?.click()); }, { kw: "money cost spreadsheet" });
      groupCommands(plan, cmd);
      cmd("dup", "⧉", "Duplicate plan", () => { App.store.duplicate(pid); App.ui.toast("Plan duplicated"); }, { kw: "copy" });
    }
    cmd("undo", "↶", "Undo", () => { const r = App.store.undo(); App.ui.toast(r ? `Undid: ${r}` : "Nothing to undo"); }, { hint: `${MOD}Z`, when: App.store.canUndo() });
    cmd("redo", "↷", "Redo", () => { const r = App.store.redo(); App.ui.toast(r ? `Redid: ${r}` : "Nothing to redo"); }, { hint: isMac ? "⌘⇧Z" : "Ctrl+Y", when: App.store.canRedo() });
    cmd("keys", "⌨", "Keyboard shortcuts", () => $("#tb-help")?.click(), { hint: "?", kw: "help keys" });
    return out;
  }

  /** Group commands: who am I, suggest mode, suggestions, people and versions. */
  function groupCommands(plan, cmd) {
    const G = App.group; if (!G) return;
    const pid = plan.id, me = G.me(plan), on = G.suggestMode(pid), n = G.open(plan).length;
    G.members(plan).filter((m) => m.id !== me?.id).forEach((m) => {
      const mine = G.open(plan).filter((s) => s.authorId === m.id).length;
      cmd("me:" + m.id, G.avatar(m, 24), `Switch person to ${m.name}`, () => { G.setMe(pid, m.id); App.ui.toast(`You're now planning as ${m.name}`); },
        { iconHtml: true, sub: [m.role === "organizer" ? "Organizer" : "", mine ? `${mine} open suggestion${mine > 1 ? "s" : ""}` : "", `Currently planning as ${me?.name || "someone"}`].filter(Boolean).join(" · "), kw: "person user who am i act as become identity people" });
    });
    cmd("suggest", on ? "✏️" : "💡", on ? "Stop suggesting" : "Start suggesting", () => {
      G.setSuggestMode(pid, !on);
      App.ui.toast(on ? "Editing directly" : `Suggesting as ${me?.name || "you"}: your changes go to the group for a vote`);
    }, { hint: "⇧S", sub: on ? "Edit the plan directly again" : "Your changes become suggestions the group votes on", kw: "mode suggesting editing propose review" });
    cmd("review", "🗳", n ? `Review suggestions (${n})` : "Review suggestions", () => App.router.go("group", "suggestions"), { sub: n ? `${n} open suggestion${n > 1 ? "s" : ""} waiting for the group` : "No open suggestions", kw: "suggestions vote accept decline inbox group" });
    cmd("add-person", "👋", "Add a person…", async () => {
      if (App.groupHub?.addPerson) return App.groupHub.addPerson(pid);
      const name = await App.ui.prompt("Name", { title: "Add a person" });
      if (name) { const m = G.addMember(pid, { name }); App.ui.toast(`${m.name} added`); }
    }, { kw: "invite member friend people group join" });
    cmd("variant", "🔀", "Make my own version…", () => (App.compare?.createVersion ? App.compare.createVersion(pid) : App.router.go("group", "compare")), { sub: "Try a different plan and compare", kw: "variant alternative fork copy branch" });
    cmd("compare", "⚖️", "Compare versions", () => App.router.go("group", "compare"), { sub: `${G.family(plan).length} version${G.family(plan).length === 1 ? "" : "s"} of this trip`, kw: "variants alternatives diff side by side" });
  }

  function buildIndex(plan) {
    const stamp = plan ? `${plan.id}:${plan.updatedAt}:${App.store.plans().length}` : "none:" + App.store.plans().length;
    if (cache.stamp === stamp) return cache;
    const items = [];
    if (plan) {
      plan.stays.forEach((s, i) => items.push({ key: "stay:" + s.id, group: "Stops", icon: `<span class="pal-dot" style="color:${esc(s.color)}">●</span>`, iconHtml: true, title: s.name, sub: `Stop ${i + 1} · ${U.fmtRange(s.checkin, s.checkout)} · ${App.q.nights(s)} nights${s.hotel ? " · " + s.hotel.name : ""}`, kw: "stop city stay",
        run: () => { App.router.go("map", "stay", s.id); later(() => App.emit("focus:stay", { stayId: s.id })); } }));
      App.q.days(plan).forEach((d, i) => {
        const stay = App.q.stayForDate(plan, d), n = App.q.eventsOn(plan, d).length;
        items.push({ key: "day:" + d, group: "Days", icon: "🗓", title: U.fmtDayLong(d), sub: `Day ${i + 1}${stay ? " · " + stay.name : ""} · ${n} event${n === 1 ? "" : "s"}`, kw: `day ${i + 1} ${d} ${U.fmtDay(d)}`,
          run: () => App.router.go("calendar", "day", d) });
      });
      plan.events.forEach((e) => items.push({ key: "ev:" + e.id, group: "Events", icon: U.eventIcon(e), title: e.title, sub: [e.date ? U.fmtDay(e.date) : "Unscheduled", e.date ? U.fmtTimeRange(e.start, e.end) : "", e.location].filter(Boolean).join(" · "), kw: (e.location || "") + " " + (U.KIND[e.kind]?.label || ""), alt: true,
        run: (alt) => {
          if (alt) { App.router.go("map"); later(() => { App.emit("focus:event", { eventId: e.id }); }); return; }
          App.emit("focus:event", { eventId: e.id });
          if (App.editor?.openEvent) App.editor.openEvent(plan.id, e); else if (e.date) App.router.go("calendar", "day", e.date);
        } }));
      const G = App.group;
      (G?.open(plan) || []).forEach((sg) => {
        const d = G.describe(plan, sg), a = G.member(plan, sg.authorId), votes = G.tally(plan, sg);
        items.push({ key: "sug:" + sg.id, group: "Suggestions", icon: G.avatar(a, 26), iconHtml: true, title: d.title,
          sub: [`${a?.name || "Someone"} suggests`, d.detail, votes.up ? `${votes.up} 👍` : ""].filter(Boolean).join(" · "),
          kw: `suggestion ${a?.name || ""} ${sg.message || ""} ${d.verb}`, author: (a?.name || "").toLowerCase(),
          run: () => (App.groupHub?.openSuggestion ? App.groupHub.openSuggestion(sg.id) : App.router.go("group", "suggestions", sg.id)) });
      });
      const seenGuide = new Set();
      plan.stays.forEach((s) => {
        const g = App.data.guideFor(s); if (!g || seenGuide.has(s.dataKey)) return; seenGuide.add(s.dataKey);
        const key = s.dataKey;
        items.push({ key: "guide:" + key, group: "Guide places", icon: "📖", title: `${g.city || s.name} guide`, sub: g.tagline || "City guide", kw: "guide city overview", run: () => App.router.go("guides", key) });
        (g.places || []).forEach((p) => items.push({ key: `gp:${key}:${p.name}`, group: "Guide places", icon: "📍", title: p.name, sub: `${g.city || s.name}${p.category ? " · " + p.category : ""}${p.summary ? " · " + p.summary : ""}`, kw: "sight place", alt: p.lat != null,
          run: (alt) => { if (alt && p.lat != null) { App.router.go("map"); later(() => App.emit("focus:place", { lng: p.lng, lat: p.lat, name: p.name, zoom: 15 })); } else App.router.go("guides", key); } }));
        (g.food || []).forEach((f) => items.push({ key: `gf:${key}:${f.name}`, group: "Guide places", icon: "🍜", title: f.name, sub: `${g.city || s.name} · ${[f.cuisine, f.price, f.area].filter(Boolean).join(" · ")}`, kw: `food restaurant eat ${f.localName || ""}`, alt: f.lat != null,
          run: (alt) => { if (alt && f.lat != null) { App.router.go("map"); later(() => App.emit("focus:place", { lng: f.lng, lat: f.lat, name: f.name, zoom: 16 })); } else App.router.go("guides", key); } }));
      });
      plan.stays.forEach((s) => {
        App.data.hotelsFor(s).forEach((h) => {
          const price = h.perNightUsd != null ? `${U.money(h.perNightUsd)}/night` : h.points ? `${Math.round(h.points / 1000)}k pts` : "";
          const picked = s.hotel?.name === h.name;
          items.push({ key: `hotel:${s.id}:${h.name}`, group: "Hotels", icon: picked ? "★" : "🏨", title: h.name, sub: [s.name, price, h.stars ? `${h.stars}★` : "", h.theEdit ? "✦ The Edit" : "", h.selectHotelCredit ? "credit brand" : "", picked ? "your pick" : ""].filter(Boolean).join(" · "), kw: "",
            run: () => { App.router.go("map", "stay", s.id); later(() => App.emit("focus:hotel", { stayId: s.id, name: h.name })); } });
        });
      });
    }
    items.forEach((it) => { it.lt = it.title.toLowerCase(); it.ls = ((it.sub || "") + " " + (it.kw || "")).toLowerCase(); });
    cache = { stamp, items, byKey: new Map(items.map((i) => [i.key, i])) };
    return cache;
  }

  // ───────────── Search ─────────────
  function search(q) {
    const plan = App.store.active();
    const idx = buildIndex(plan);
    const cmds = commands(plan);
    cmds.forEach((c) => { c.lt = c.title.toLowerCase(); c.ls = ((c.sub || "") + " " + (c.kw || "")).toLowerCase(); });
    const all = [...cmds, ...idx.items];
    q = q.trim().toLowerCase();
    const groups = {};
    if (!q) {
      const recent = (App.store.prefs()[RECENT_KEY] || []).map((k) => all.find((x) => x.key === k)).filter(Boolean).slice(0, CAP.Recent);
      if (recent.length) groups.Recent = recent.map((it) => ({ it, idx: [] }));
      groups.Commands = cmds.filter((c) => !recent.includes(c)).slice(0, 8).map((it) => ({ it, idx: [] }));
      const sugs = idx.items.filter((i) => i.group === "Suggestions" && !recent.includes(i)).slice(0, 3);
      if (sugs.length) groups.Suggestions = sugs.map((it) => ({ it, idx: [] }));
      if (plan) {
        const days = App.q.days(plan), t = U.today();
        const start = days.indexOf(t) >= 0 ? days.indexOf(t) : 0;
        groups.Days = days.slice(start, start + 3).map((d) => ({ it: idx.byKey.get("day:" + d), idx: [] })).filter((x) => x.it);
        groups.Stops = idx.items.filter((i) => i.group === "Stops").slice(0, CAP.Stops).map((it) => ({ it, idx: [] }));
      }
      return { groups, order: GROUP_ORDER };
    }
    const scored = {};
    for (const it of all) {
      let m = fuzzy(q, it.lt), score;
      if (m) { score = m.score; if (m.score < 70 && it.ls.includes(q)) score = 70 - it.lt.length * 0.05; }
      else {
        // fall back to the secondary text (city, date, location, keywords): every word must appear
        const words = q.split(/\s+/);
        if (!words.every((w) => it.ls.includes(w) || it.lt.includes(w))) continue;
        m = { idx: words.flatMap((w) => { const a = it.lt.indexOf(w); return a >= 0 ? Array.from({ length: w.length }, (_, i) => a + i) : []; }) };
        score = 40 - it.lt.length * 0.05 + (it.ls.includes(q) ? 30 : 0);
      }
      if (it.group === "Commands") score += 6;
      if (it.group === "Hotels") score -= 8;
      if (it.group === "Stops") score += 20;
      if (it.author && it.author.startsWith(q)) score = Math.max(score, 150); // "bea" → Bea's suggestions
      if (it.group === "Days") score += 15;
      (scored[it.group] = scored[it.group] || []).push({ it, idx: m.idx, score });
    }
    const best = {};
    Object.entries(scored).forEach(([g, list]) => { list.sort((a, b) => b.score - a.score); groups[g] = list.slice(0, CAP[g] || 6); best[g] = list[0].score; });
    const order = Object.keys(groups).sort((a, b) => best[b] - best[a]);
    return { groups, order };
  }

  // ───────────── UI ─────────────
  let el = null, input, list, flat = [], active = 0, geoSeq = 0, geoResults = null, lastQ = "", prevFocus = null;

  /** Footer badge: who you are and whether you're editing or suggesting. */
  function whoami() {
    const p = App.store.active(), G = App.group;
    const me = p && G?.me(p); if (!me) return "";
    const on = G.suggestMode(p.id);
    return `<span class="pal-me ${on ? "sug" : ""}" style="--c:${esc(me.color)}">${G.avatar(me, 18)}<b>${esc(me.name)}</b><span class="pal-mode">${on ? "💡 Suggesting" : "✏️ Editing"}</span></span>`;
  }

  function open(initial = "") {
    if (el) { input.focus(); input.select(); return; }
    App.ui.closePopover?.();
    prevFocus = document.activeElement;
    el = U.h(`<div class="pal-backdrop" role="presentation"><div class="pal" role="dialog" aria-modal="true" aria-label="Search everything">
      <div class="pal-search"><span class="ic" aria-hidden="true">⌕</span><input type="search" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-autocomplete="list" placeholder="Search commands, days, events, hotels, places…" spellcheck="false" autocomplete="off"><span class="spin" hidden></span><kbd>esc</kbd></div>
      <div class="pal-list" id="pal-list" role="listbox" aria-label="Results"></div>
      <div class="pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> navigate</span><span><kbd>↵</kbd> open</span><span><kbd>${isMac ? "⌥" : "Alt"}</kbd><kbd>↵</kbd> show on map</span><span><kbd>esc</kbd> close</span>${whoami()}</div>
    </div></div>`);
    input = $("input", el); list = $(".pal-list", el);
    document.body.appendChild(el);
    requestAnimationFrame(() => el?.classList.add("in"));
    input.value = initial;
    input.addEventListener("input", () => update());
    input.addEventListener("keydown", onKey);
    el.addEventListener("mousedown", (e) => { if (e.target === el) close(); });
    list.addEventListener("mousemove", (e) => { const o = e.target.closest(".pal-opt"); if (o && +o.dataset.i !== active) setActive(+o.dataset.i, false); });
    list.addEventListener("click", (e) => { const o = e.target.closest(".pal-opt"); if (o) choose(+o.dataset.i, e.altKey); });
    document.addEventListener("keydown", trap, true);
    update();
    input.focus();
  }
  function close() {
    if (!el) return;
    const node = el; el = null; geoSeq++;
    document.removeEventListener("keydown", trap, true);
    node.classList.remove("in"); setTimeout(() => node.remove(), 130);
    if (prevFocus?.isConnected && prevFocus !== document.body) prevFocus.focus?.();
  }
  // Keep Escape / Tab inside the palette (capture so other handlers don't react first).
  function trap(e) {
    if (!el) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (input.value) { input.value = ""; update(); } else close(); }
    else if (e.key === "Tab") { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopPropagation(); close(); }
  }

  const geoLookup = U.debounce(async (q, seq) => {
    try {
      const plan = App.store.active();
      const near = plan?.stays?.find((s) => s.lat != null);
      const res = await App.geo.search(q, { limit: 6, near: near ? [near.lng, near.lat] : undefined });
      if (seq !== geoSeq || !el) return;
      geoResults = res.map((p, i) => ({ key: `geo:${p.lat},${p.lng}`, group: "Places worldwide", icon: "🌍", title: p.name, sub: p.label, alt: false,
        run: () => { App.router.go("map"); later(() => App.emit("focus:place", { lng: p.lng, lat: p.lat, name: p.name, zoom: 13 })); }, transient: true }));
    } catch (e) {
      if (seq !== geoSeq || !el) return;
      geoResults = [{ key: "geo:offline", group: "Places worldwide", icon: "⚠️", title: "Place search is offline", sub: "Check your connection and try again", run: () => {}, transient: true, disabled: true }];
    }
    $(".spin", el).hidden = true;
    render(lastRes, lastQ);
  }, 280);

  let lastRes = null;
  function update() {
    const q = input.value;
    lastQ = q;
    const res = search(q);
    lastRes = res;
    // Worldwide places only when nothing local matches well
    const localCount = Object.entries(res.groups).filter(([g]) => g !== "Commands").reduce((a, [, l]) => a + l.length, 0);
    geoResults = null; geoSeq++;
    const wantGeo = q.trim().length >= 3 && localCount < 2;
    $(".spin", el).hidden = !wantGeo;
    if (wantGeo) geoLookup(q.trim(), geoSeq);
    render(res, q);
  }

  function render(res, q) {
    if (!el) return;
    const groups = { ...res.groups };
    const order = [...res.order];
    if (geoResults?.length) { groups["Places worldwide"] = geoResults.map((it) => ({ it, idx: [] })); order.push("Places worldwide"); }
    flat = [];
    let html = "";
    order.forEach((g) => {
      const l = groups[g]; if (!l?.length) return;
      html += `<div class="pal-group" role="presentation">${esc(g)}</div>`;
      l.forEach(({ it, idx }) => {
        const i = flat.length; flat.push(it);
        html += `<div class="pal-opt" id="pal-o${i}" role="option" data-i="${i}" aria-selected="false"${it.disabled ? ' aria-disabled="true"' : ""}>
          <span class="pi" aria-hidden="true">${it.iconHtml ? it.icon : esc(it.icon || "•")}</span>
          <span class="pt"><b>${highlight(it.title, idx)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ""}</span>
          <span class="ph">${it.hint ? `<kbd>${esc(it.hint)}</kbd>` : ""}${it.alt ? `<span class="go" title="${isMac ? "⌥" : "Alt"}+Enter: show on map">🗺</span>` : ""}<span class="go">↵</span></span></div>`;
      });
    });
    if (!flat.length) html = q.trim() && !$(".spin", el).hidden ? `<div class="pal-empty">Searching places…</div>` : `<div class="pal-empty">No results for “${esc(q.trim())}”.<br><span class="tb-small">Try a city, a day like “Jan 8”, a hotel or a command.</span></div>`;
    list.innerHTML = html;
    setActive(0, true);
  }
  function setActive(i, scroll = true) {
    if (!flat.length) { input.removeAttribute("aria-activedescendant"); return; }
    active = U.clamp(i, 0, flat.length - 1);
    $$(".pal-opt.on", list).forEach((o) => { o.classList.remove("on"); o.setAttribute("aria-selected", "false"); });
    const o = $(`#pal-o${active}`, list);
    if (o) { o.classList.add("on"); o.setAttribute("aria-selected", "true"); input.setAttribute("aria-activedescendant", o.id); if (scroll) o.scrollIntoView({ block: "nearest" }); }
  }
  function move(d) { if (flat.length) setActive((active + d + flat.length) % flat.length); }
  function onKey(e) {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "PageDown") { e.preventDefault(); setActive(active + 5); }
    else if (e.key === "PageUp") { e.preventDefault(); setActive(active - 5); }
    else if (e.key === "Enter") { e.preventDefault(); choose(active, e.altKey); }
  }
  function choose(i, alt) {
    const it = flat[i]; if (!it || it.disabled) return;
    if (!it.transient) {
      const rec = (App.store.prefs()[RECENT_KEY] || []).filter((k) => k !== it.key && !k.startsWith("cmd:undo") && !k.startsWith("cmd:redo"));
      if (!/^cmd:(undo|redo)$/.test(it.key)) rec.unshift(it.key);
      App.store.setPref(RECENT_KEY, rec.slice(0, 8));
    }
    prevFocus = null;
    close();
    try { it.run(alt && it.alt); } catch (err) { console.error(err); App.ui.toast("Something went wrong"); }
  }

  App.palette = { open, close, isOpen: () => !!el, fuzzy, search };
  App.ui.shortcut("mod+k", () => open(), "Search everything");
  App.ui.shortcut("/", () => open(), "Search everything");
  document.getElementById("tb-search")?.addEventListener("click", () => open());
  // ⌘K also works while typing in a field (the shell's shortcut handler ignores inputs).
  document.addEventListener("keydown", (e) => {
    if (el || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k" || e.shiftKey || e.altKey) return;
    if (!e.target.closest?.("input, textarea, select, [contenteditable]") || $(".tb-modal-backdrop")) return;
    e.preventDefault(); open();
  });
})();
