/* Tripboard editor: new-plan wizard, plan settings, stops editor, single-stop dialog and the event editor.
 *
 * Public API (App.editor):
 *   newPlan({first?})                          multi-step wizard; creates a plan and navigates to it
 *   editPlan(planId)                           plan settings (name, emoji, dates, people, rooms, origin, delete)
 *   editStops(planId)                          manage all stops (add, edit, reorder, shift, delete)
 *   addStop(planId, draft?) → Promise<Stay|null>
 *   openEvent(planId, eventOrDraft, {anchor?}) → Promise<Event|null>
 *
 * Every change goes through App.store so undo/redo and plan:changed work. Modals are built here (same tb-modal
 * classes as App.ui.modal) so that nested dialogs, focus trapping and Esc behave correctly.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;

  // ───────────────────────────── Constants ─────────────────────────────
  const EMOJI = ["🧳", "✈️", "🏖️", "🏔️", "🏙️", "🗼", "🏯", "⛩️", "🗽", "🏝️", "🌴", "🚗", "🚆", "🛳️", "⛷️", "🏕️", "🎒", "🍜", "🍷", "🎉", "🌸", "❄️", "🌋", "🗺️"];
  const NAME_IDEAS = ["Spring in Japan", "Weekend in Lisbon", "Road trip down the coast", "Ski week in the Alps", "Family visit", "Honeymoon in Italy", "Summer in Greece"];
  const MODES = [["flight", "Flight"], ["train", "Train"], ["car", "Car"], ["bus", "Bus"], ["ferry", "Ferry"], ["metro", "Metro"], ["walk", "Walk"]];
  const MODE_LABEL = Object.fromEntries(MODES);
  const STATUS = [["idea", "Idea"], ["planned", "Planned"], ["booked", "Booked"]];
  const CAT_ICON = { sight: "🏛️", nature: "🌲", museum: "🖼️", shopping: "🛍️", nightlife: "🌃", food: "🍜", transit: "🚉", experience: "✨" };
  // Offline-friendly suggestions for popular destinations (Photon adds the rest).
  const CITIES = [
    ["Tokyo", "Japan", 35.6812, 139.7671], ["Kyoto", "Japan", 35.0116, 135.7681], ["Osaka", "Japan", 34.6937, 135.5023], ["Seoul", "South Korea", 37.5665, 126.978],
    ["Bangkok", "Thailand", 13.7563, 100.5018], ["Singapore", "Singapore", 1.3521, 103.8198], ["Bali", "Indonesia", -8.4095, 115.1889], ["Hanoi", "Vietnam", 21.0278, 105.8342],
    ["Beijing", "China", 39.9042, 116.4074], ["Shanghai", "China", 31.2304, 121.4737], ["Hong Kong", "China", 22.3193, 114.1694], ["Sydney", "Australia", -33.8688, 151.2093],
    ["Paris", "France", 48.8566, 2.3522], ["London", "United Kingdom", 51.5072, -0.1276], ["Rome", "Italy", 41.9028, 12.4964], ["Florence", "Italy", 43.7696, 11.2558],
    ["Venice", "Italy", 45.4408, 12.3155], ["Barcelona", "Spain", 41.3874, 2.1686], ["Madrid", "Spain", 40.4168, -3.7038], ["Lisbon", "Portugal", 38.7223, -9.1393], ["Porto", "Portugal", 41.1579, -8.6291],
    ["Amsterdam", "Netherlands", 52.3676, 4.9041], ["Berlin", "Germany", 52.52, 13.405], ["Prague", "Czechia", 50.0755, 14.4378], ["Vienna", "Austria", 48.2082, 16.3738],
    ["Athens", "Greece", 37.9838, 23.7275], ["Istanbul", "Türkiye", 41.0082, 28.9784], ["Reykjavík", "Iceland", 64.1466, -21.9426], ["Dubai", "UAE", 25.2048, 55.2708],
    ["New York", "United States", 40.7128, -74.006], ["San Francisco", "United States", 37.7749, -122.4194], ["Los Angeles", "United States", 34.0522, -118.2437],
    ["Chicago", "United States", 41.8781, -87.6298], ["Honolulu", "United States", 21.3069, -157.8583], ["Mexico City", "Mexico", 19.4326, -99.1332],
    ["Vancouver", "Canada", 49.2827, -123.1207], ["Toronto", "Canada", 43.6532, -79.3832], ["Rio de Janeiro", "Brazil", -22.9068, -43.1729], ["Cape Town", "South Africa", -33.9249, 18.4241],
  ];

  const pad2 = (n) => String(n).padStart(2, "0");
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
  const lnglat = (o) => (o && o.lat != null && o.lng != null ? [+o.lng, +o.lat] : null);
  const guessMode = (a, b) => { const A = lnglat(a), B = lnglat(b); if (!A || !B) return "train"; const k = U.km(A, B); return k < 150 ? "car" : k < 1200 ? "train" : "flight"; };
  const travelTitle = (mode, to) => `${MODE_LABEL[mode] || "Travel"} to ${to?.name || "next stop"}`;
  const normUrl = (u) => { u = (u || "").trim(); if (!u) return ""; return /^[a-z][a-z0-9+.-]*:/i.test(u) ? u : "https://" + u; };
  const shortName = (s) => String(s || "").split(",")[0].trim();
  const nextFriday = (from) => { let d = from; while (U.dt(d).getDay() !== 5) d = U.addDays(d, 1); return d; };

  function cityLocal() {
    const seen = new Set(), out = [];
    const add = (name, label, lat, lng, icon = "🏙️") => { const k = name.toLowerCase(); if (seen.has(k) || lat == null) return; seen.add(k); out.push({ name, label, lat, lng, icon }); };
    (App.data.trip?.stays || []).forEach((s) => add(s.city, "From the sample trip", s.lat, s.lng, "⭐"));
    Object.values(App.data.guides || {}).forEach((g) => { const t = (App.data.trip?.stays || []).find((s) => s.id === g?.stayId); if (g?.city && t) add(g.city, "City guide available", t.lat, t.lng, "📘"); });
    CITIES.forEach(([n, c, lat, lng]) => add(n, c, lat, lng));
    return out;
  }

  /** Local city suggestions for an input, matched on the city name only (not the country label). */
  const citiesFor = (inp) => () => { const q = inp.value.trim().toLowerCase(); return q ? cityLocal().filter((c) => c.name.toLowerCase().includes(q)) : []; };

  // ───────────────────────────── Modal sheet ─────────────────────────────
  function isTopBackdrop(wrap) { const all = $$(".tb-modal-backdrop:not(.out)"); return all[all.length - 1] === wrap; }
  const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  /** Builds a modal using the shared tb-modal classes. Returns {el, dialog, body, foot, close, setTitle}. */
  function sheet({ title = "", width = 560, className = "", onClose, label } = {}) {
    const wrap = U.h(`<div class="tb-modal-backdrop ed-backdrop" role="presentation"><div class="tb-modal ed-modal ${className}" role="dialog" aria-modal="true" aria-label="${esc(label || title)}" style="max-width:${width}px">
      <div class="tb-modal-head"><h2 class="ed-title">${esc(title)}</h2><button type="button" class="tb-icon-btn" data-close aria-label="Close">✕</button></div>
      <div class="tb-modal-body ed-body"></div>
      <div class="tb-modal-foot ed-foot"></div></div></div>`);
    const prevFocus = document.activeElement;
    let closed = false;
    const api = {
      el: wrap, dialog: $(".tb-modal", wrap), body: $(".ed-body", wrap), foot: $(".ed-foot", wrap),
      setTitle(t) { $(".ed-title", wrap).textContent = t; api.dialog.setAttribute("aria-label", t); },
      close() {
        if (closed) return; closed = true;
        wrap.classList.add("out"); document.removeEventListener("keydown", onKey, true);
        setTimeout(() => wrap.remove(), 160);
        try { if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true }); } catch (_) {}
        onClose?.();
      },
      get closed() { return closed; },
    };
    const onKey = (e) => {
      if (!isTopBackdrop(wrap)) return;
      if (e.key === "Escape") {
        // Let an open typeahead or a select close first.
        const t = e.target;
        if (t?.parentElement?.querySelector?.(":scope > .tb-typeahead.open")) return;
        e.preventDefault(); e.stopPropagation(); api.close();
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        const p = $(".ed-foot .primary:not([disabled])", wrap) || $(".primary[data-primary]:not([disabled])", wrap);
        if (p) { e.preventDefault(); e.stopPropagation(); p.click(); }
      } else if (e.key === "Tab") {
        const f = $$(FOCUSABLE, api.dialog).filter((x) => x.offsetParent !== null);
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && (i <= 0)) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
        else if (i === -1) { e.preventDefault(); f[0].focus(); }
      }
    };
    document.addEventListener("keydown", onKey, true);
    wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) api.close(); });
    $("[data-close]", wrap).onclick = () => api.close();
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add("in"));
    return api;
  }
  const focusFirst = (root) => requestAnimationFrame(() => (root.querySelector("[autofocus]") || root.querySelector("input, select, textarea, button"))?.focus());

  /** Stack-safe confirm (App.ui.confirm would also close the editor underneath on Esc). */
  function ask(message, { title = "Are you sure?", ok = "OK", danger = false, cancel = "Cancel" } = {}) {
    return new Promise((resolve) => {
      let answered = false;
      const m = sheet({ title, width: 420, className: "ed-confirm", onClose: () => { if (!answered) resolve(false); } });
      m.body.innerHTML = `<p class="tb-muted" style="margin:0">${esc(message)}</p>`;
      m.foot.innerHTML = `<button type="button" class="tb-btn" data-a="no">${esc(cancel)}</button><button type="button" class="tb-btn ${danger ? "danger" : "primary"}" data-a="yes">${esc(ok)}</button>`;
      $('[data-a="no"]', m.foot).onclick = () => { answered = true; resolve(false); m.close(); };
      $('[data-a="yes"]', m.foot).onclick = () => { answered = true; resolve(true); m.close(); };
      requestAnimationFrame(() => $('[data-a="yes"]', m.foot).focus());
    });
  }

  // ───────────────────────────── Small widgets ─────────────────────────────
  const stepper = (name, val, min, max, label, unit = "") => `<div class="ed-stepper" data-stepper="${name}">
      <button type="button" class="ed-step-btn" data-d="-1" aria-label="Fewer ${esc(label)}">−</button>
      <input type="number" inputmode="numeric" class="ed-step-val" name="${name}" value="${val}" min="${min}" max="${max}" aria-label="${esc(label)}">
      <button type="button" class="ed-step-btn" data-d="1" aria-label="More ${esc(label)}">+</button>${unit ? `<span class="ed-step-unit">${esc(unit)}</span>` : ""}</div>`;
  // One delegated handler for every stepper.
  document.addEventListener("click", (e) => {
    const b = e.target.closest?.(".ed-stepper [data-d]"); if (!b) return;
    const inp = $(".ed-step-val", b.closest(".ed-stepper"));
    const v = U.clamp((parseInt(inp.value, 10) || 0) + +b.dataset.d, +inp.min, +inp.max);
    if (String(v) !== inp.value) { inp.value = v; inp.dispatchEvent(new Event("input", { bubbles: true })); }
  });
  const stepVal = (inp) => U.clamp(parseInt(inp.value, 10) || +inp.min, +inp.min, +inp.max);

  const seg = (name, opts, cur, cls = "") => `<div class="tb-seg ed-seg ${cls}" data-seg="${name}" role="radiogroup">${opts.map(([v, l]) => `<button type="button" role="radio" aria-checked="${v === cur}" data-v="${esc(v)}" class="${v === cur ? "on" : ""}">${l}</button>`).join("")}</div>`;
  function wireSegs(root, onChange) {
    root.addEventListener("click", (e) => {
      const b = e.target.closest(".ed-seg [data-v]"); if (!b || !root.contains(b)) return;
      const s = b.closest(".ed-seg");
      $$("[data-v]", s).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
      onChange?.(s.dataset.seg, b.dataset.v);
    });
    root.addEventListener("keydown", (e) => {
      const b = e.target.closest?.(".ed-seg [data-v]"); if (!b || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      const all = $$("[data-v]", b.closest(".ed-seg")), i = all.indexOf(b), n = all[(i + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length];
      e.preventDefault(); n.focus(); n.click();
    });
  }
  const segVal = (root, name) => $(`.ed-seg[data-seg="${name}"] .on`, root)?.dataset.v ?? null;

  const swatches = (cur, name = "color") => `<div class="ed-swatches" role="radiogroup" aria-label="Color" data-sw="${name}">${U.PALETTE.map((c) => `<button type="button" class="ed-sw ${c === cur ? "on" : ""}" role="radio" aria-checked="${c === cur}" data-c="${c}" style="--c:${c}" aria-label="Color ${c}"></button>`).join("")}</div>`;
  function wireSwatches(root, onPick) {
    root.addEventListener("click", (e) => {
      const b = e.target.closest(".ed-sw"); if (!b || !root.contains(b)) return;
      $$(".ed-sw", b.parentElement).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
      onPick?.(b.dataset.c, b);
    });
  }

  const emojiGrid = (cur) => `<div class="ed-emoji-grid" role="radiogroup" aria-label="Trip icon">${EMOJI.map((e) => `<button type="button" role="radio" aria-checked="${e === cur}" class="${e === cur ? "on" : ""}" data-emoji="${e}" aria-label="Icon ${e}">${e}</button>`).join("")}</div>`;
  function wireEmoji(root, onPick) {
    root.addEventListener("click", (e) => {
      const b = e.target.closest("[data-emoji]"); if (!b || !root.contains(b)) return;
      $$("[data-emoji]", b.parentElement).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
      onPick(b.dataset.emoji);
    });
  }

  /** Place input wrapped for App.ui.placeSearch. */
  const placeInput = (id, value, placeholder, extra = "") => `<div class="ed-ps"><span class="ed-ps-ic" aria-hidden="true">⌕</span><input class="tb-input ed-ps-input" id="${id}" value="${esc(value || "")}" placeholder="${esc(placeholder)}" ${extra}></div>`;
  function attachPlace(input, opts) { if (App.ui?.placeSearch) App.ui.placeSearch(input, opts); }

  async function reverseLabel(lat, lng) {
    try {
      const r = await fetch(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lng}&lang=en`);
      if (!r.ok) return null;
      const p = (await r.json()).features?.[0]?.properties; if (!p) return null;
      return p.city || p.name || p.county || p.state || null;
    } catch (_) { return null; }
  }

  // ───────────────────────────── Group helpers (suggestions) ─────────────────────────────
  const G = () => App.group || null;
  const isGroup = (plan) => !!G() && G().members(plan).length > 1;
  const suggestOn = (plan) => !!G()?.suggestMode(plan.id);
  const meOf = (plan) => G()?.me(plan) || null;
  const avatar = (m, size = 22) => G()?.avatar(m, size) || "";
  function openSug(id) { if (App.groupHub?.openSuggestion) App.groupHub.openSuggestion(id); else App.router.go("group", "suggestions", id); }
  const sentToast = (s, text) => App.ui.toast(text, { action: { label: "View", fn: () => openSug(s.id) } });
  const normV = (v) => (v === undefined || v === "" || (Array.isArray(v) && !v.length) ? null : v);
  /** Only the fields of `after` that differ from `before` (so suggestion diffs stay clean). */
  function patchOf(before, after) {
    const out = {};
    Object.keys(after).forEach((k) => { if (JSON.stringify(normV(before?.[k])) !== JSON.stringify(normV(after[k]))) out[k] = after[k]; });
    return out;
  }
  /** "Why? (optional)" bar shown above the footer while composing a suggestion. */
  function whyBar(m, plan, { value = "", onCancel = null, label } = {}) {
    const me = meOf(plan);
    const el = U.h(`<div class="ed-why" style="--c:${esc(me?.color || "#1a73e8")}">${avatar(me, 28)}
      <label class="ed-why-main"><span><b>${esc(label || `Suggesting as ${me?.name || "you"}`)}</b> · the group can vote on it before it changes the plan</span>
      <input class="ed-why-in" maxlength="280" placeholder="Why? (optional) e.g. “It's the best hotpot in town”" value="${esc(value)}"></label>
      ${onCancel ? `<button type="button" class="tb-icon-btn sm" data-a="why-x" aria-label="Edit directly instead" title="Edit directly instead">✕</button>` : ""}
      <div class="ed-why-msg" role="status"></div></div>`);
    m.foot.before(el);
    const inp = $(".ed-why-in", el);
    $('[data-a="why-x"]', el)?.addEventListener("click", () => onCancel());
    return { el, get value() { return inp.value.trim(); }, focus: () => inp.focus(), note(t) { $(".ed-why-msg", el).textContent = t || ""; el.classList.toggle("has-msg", !!t); }, remove: () => el.remove() };
  }
  const sugBtnHtml = (plan, label, a = "save") => `<button type="button" class="tb-btn primary ed-sugbtn" data-a="${a}" style="--c:${esc(meOf(plan)?.color || "#1a73e8")}">${avatar(meOf(plan), 20)}<span>${esc(label)}</span></button>`;

  function nightsText(a, b) { const n = U.daysBetween(a, b); return n < 0 ? "End is before start" : `${plural(n + 1, "day")}, ${plural(n, "night")}`; }

  // ───────────────────────────── New plan wizard ─────────────────────────────
  const TEMPLATES = [
    { id: "blank", icon: "✨", title: "Blank", sub: "Start from scratch", apply: (st) => { st.start = U.addDays(U.today(), 30); st.end = U.addDays(st.start, 5); st.defaultNights = 2; } },
    { id: "weekend", icon: "🏙️", title: "Weekend city break", sub: "Fri – Sun · 2 nights", apply: (st) => { st.start = nextFriday(U.addDays(U.today(), 7)); st.end = U.addDays(st.start, 2); st.defaultNights = 2; if (st.emoji === "🧳") st.emoji = "🏙️"; } },
    { id: "multi", icon: "🗺️", title: "Two-week multi-city", sub: "14 nights · 3–4 stops", apply: (st) => { st.start = U.addDays(U.today(), 45); st.end = U.addDays(st.start, 14); st.defaultNights = 4; if (st.emoji === "🧳") st.emoji = "🗺️"; } },
  ];

  function newPlan({ first = false } = {}) {
    const st = { step: first ? -1 : 0, tpl: "blank", name: "", emoji: "🧳", start: "", end: "", people: 2, rooms: 1, roomsTouched: false, origin: null, stops: [], defaultNights: 2,
      travel: true, gen: !!App.scheduler?.generate, openCal: true };
    TEMPLATES[0].apply(st);
    const idea = NAME_IDEAS[Math.floor(Math.random() * NAME_IDEAS.length)];
    const m = sheet({ title: first ? "Welcome to Tripboard" : "New plan", width: 660, className: "ed-wizard", label: "New plan" });
    let created = false;

    const tripNights = () => Math.max(0, U.daysBetween(st.start, st.end));
    const stopNights = () => st.stops.reduce((a, s) => a + s.nights, 0);
    const chain = () => { let d = st.start; return st.stops.map((s) => { const ci = d; d = U.addDays(d, s.nights); return { ci, co: d }; }); };
    const datesOk = () => validDate(st.start) && validDate(st.end) && st.end >= st.start;

    function render() {
      m.dialog.dataset.step = st.step;
      if (st.step === -1) return renderIntro();
      m.setTitle(first ? "Create your first trip" : "New plan");
      const steps = ["Trip basics", "Where to?", "Head start"];
      const prog = `<ol class="ed-progress" aria-label="Steps">${steps.map((s, i) => `<li class="${i < st.step ? "done" : i === st.step ? "on" : ""}" ${i === st.step ? 'aria-current="step"' : ""}><span class="n">${i < st.step ? "✓" : i + 1}</span><span class="t">${s}</span></li>`).join("")}</ol>`;
      m.body.innerHTML = prog + `<div class="ed-step"></div>`;
      const host = $(".ed-step", m.body);
      [step1, step2, step3][st.step](host);
      renderFoot();
    }
    function renderFoot() {
      const last = st.step === 2;
      m.foot.innerHTML = `<span class="ed-foot-note tb-muted tb-small">Step ${st.step + 1} of 3</span><span class="ed-foot-gap"></span>
        <button type="button" class="tb-btn" data-a="back">${st.step === 0 ? "Cancel" : "Back"}</button>
        ${st.step === 1 && !st.stops.length ? `<button type="button" class="tb-btn ghost" data-a="skip">Skip for now</button>` : ""}
        <button type="button" class="tb-btn primary" data-a="next">${last ? "Create trip" : "Next"}</button>`;
      $('[data-a="back"]', m.foot).onclick = () => { if (st.step === 0) m.close(); else { st.step--; render(); } };
      $('[data-a="skip"]', m.foot)?.addEventListener("click", () => { st.step = 2; render(); });
      $('[data-a="next"]', m.foot).onclick = () => { if (!validate()) return; if (last) create(); else { st.step++; render(); } };
      updateNext();
    }
    function updateNext() { const n = $('[data-a="next"]', m.foot); if (n) n.disabled = st.step === 0 && !datesOk(); }
    function validate() {
      if (st.step === 0 && !datesOk()) { $(".ed-date-err", m.body)?.classList.add("show"); return false; }
      return true;
    }

    function renderIntro() {
      m.setTitle("Welcome to Tripboard");
      m.foot.hidden = true;
      const sample = App.data.trip;
      m.body.innerHTML = `<div class="ed-intro">
        <div class="ed-intro-art" aria-hidden="true"><span>🗺️</span><span>📅</span><span>🏨</span></div>
        <h3>Plan your whole trip in one place</h3>
        <p class="tb-muted">Put your stops on a map, lay out each day on a calendar, compare hotels and keep an eye on the budget. Everything saves in this browser.</p>
        <ul class="ed-intro-list"><li><b>Stops</b> where you sleep, with dates</li><li><b>Calendar</b> with a day-by-day itinerary</li><li><b>Travel</b> between cities, guides and costs</li></ul>
        <div class="ed-intro-cta"><button type="button" class="tb-btn primary" data-a="start" autofocus>Create my first trip</button>
        ${sample ? `<button type="button" class="tb-btn ghost" data-a="sample">Explore the sample plan</button>` : ""}</div></div>`;
      $('[data-a="start"]', m.body).onclick = () => { st.step = 0; m.foot.hidden = false; render(); focusFirst(m.body); };
      $('[data-a="sample"]', m.body)?.addEventListener("click", () => { const ex = App.store.plans().find((x) => x.seed); if (ex) App.store.setActive(ex.id); else App.store.resetSeed(); m.close(); App.router.go("map"); App.ui.toast("Here's a sample trip to explore"); });
      focusFirst(m.body);
    }

    // Step 1: basics
    function step1(host) {
      host.innerHTML = `
        <div class="ed-templates" role="radiogroup" aria-label="Template">${TEMPLATES.map((t) => `<button type="button" role="radio" aria-checked="${st.tpl === t.id}" class="ed-tpl ${st.tpl === t.id ? "on" : ""}" data-tpl="${t.id}"><span class="ic">${t.icon}</span><b>${t.title}</b><small>${t.sub}</small></button>`).join("")}</div>
        <div class="ed-name-row">
          <div class="ed-emoji-pick"><span class="ed-label">Icon</span><button type="button" class="ed-emoji-btn" aria-label="Choose trip icon" aria-expanded="false">${st.emoji}</button></div>
          <label class="tb-field ed-grow"><span>Trip name</span><input class="tb-input ed-big-input" name="name" maxlength="80" placeholder="e.g. ${esc(idea)}" value="${esc(st.name)}" autofocus></label>
        </div>
        <div class="ed-emoji-pop" hidden>${emojiGrid(st.emoji)}</div>
        <div class="tb-row ed-dates">
          <label class="tb-field"><span>Start date</span><input type="date" class="tb-input" name="start" value="${st.start}"></label>
          <label class="tb-field"><span>End date</span><input type="date" class="tb-input" name="end" value="${st.end}" min="${st.start}"></label>
        </div>
        <div class="ed-dates-sum"><span class="ed-pill" data-sum></span><span class="ed-date-err" role="alert">End date must be on or after the start date.</span></div>
        <div class="tb-row ed-counts">
          <div class="tb-field"><span>Travelers</span>${stepper("people", st.people, 1, 50, "travelers")}</div>
          <div class="tb-field"><span>Hotel rooms</span>${stepper("rooms", st.rooms, 1, 50, "rooms")}</div>
        </div>`;
      const sum = () => {
        $("[data-sum]", host).textContent = datesOk() ? `${nightsText(st.start, st.end)} · ${U.fmtDay(st.start)} – ${U.fmtDay(st.end)}` : "Pick your dates";
        $(".ed-date-err", host).classList.toggle("show", validDate(st.start) && validDate(st.end) && st.end < st.start);
        updateNext();
      };
      sum();
      const nameI = $('[name="name"]', host), sI = $('[name="start"]', host), eI = $('[name="end"]', host);
      nameI.oninput = () => (st.name = nameI.value);
      nameI.onkeydown = (e) => { if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) { e.preventDefault(); $('[data-a="next"]', m.foot).click(); } };
      sI.oninput = () => { const len = datesOk() ? tripNights() : 3; st.start = sI.value; if (validDate(st.start)) { st.end = U.addDays(st.start, len); eI.value = st.end; eI.min = st.start; } sum(); };
      eI.oninput = () => { st.end = eI.value; sum(); };
      const pI = $('[name="people"]', host), rI = $('[name="rooms"]', host);
      pI.oninput = () => { st.people = stepVal(pI); if (!st.roomsTouched) { st.rooms = Math.ceil(st.people / 2); rI.value = st.rooms; } };
      rI.oninput = () => { st.rooms = stepVal(rI); st.roomsTouched = true; };
      pI.onchange = () => (pI.value = st.people); rI.onchange = () => (rI.value = st.rooms);
      $$(".ed-tpl", host).forEach((b) => (b.onclick = () => {
        st.tpl = b.dataset.tpl; TEMPLATES.find((t) => t.id === st.tpl).apply(st);
        if (st.tpl === "weekend") st.stops.forEach((s) => (s.nights = Math.max(1, Math.round(2 / st.stops.length))));
        render();
        $(`.ed-tpl[data-tpl="${st.tpl}"]`, m.body)?.focus();
      }));
      const eb = $(".ed-emoji-btn", host), pop = $(".ed-emoji-pop", host);
      eb.onclick = () => { pop.hidden = !pop.hidden; eb.setAttribute("aria-expanded", !pop.hidden); if (!pop.hidden) $("[data-emoji].on", pop)?.focus(); };
      wireEmoji(pop, (e) => { st.emoji = e; eb.textContent = e; pop.hidden = true; eb.setAttribute("aria-expanded", "false"); eb.focus(); });
      focusFirst(host);
    }

    // Step 2: stops
    function step2(host) {
      host.innerHTML = `
        <p class="ed-lead">Add the places you'll sleep, in order. Set how many nights you'll stay in each.</p>
        <div class="ed-origin">
          <span class="ed-label">Starting from <span class="tb-muted">(optional)</span></span>
          <div class="ed-origin-row">${st.origin ? `<span class="ed-origin-chip"><span aria-hidden="true">🏠</span>${esc(st.origin.name)}<button type="button" class="ed-x" data-a="clear-origin" aria-label="Remove starting point">✕</button></span>` : placeInput("ed-origin-in", "", "Home city or airport")}</div>
        </div>
        <div class="ed-stops" role="list"></div>
        <div class="ed-add-stop">${placeInput("ed-add-in", "", st.stops.length ? "Add another stop…" : "Search for a city or place…", "autofocus")}</div>
        <div class="ed-route"></div>
        <div class="ed-nights-warn" role="status"></div>`;
      const oi = $("#ed-origin-in", host);
      if (oi) {
        attachPlace(oi, { local: citiesFor(oi), onPick: (p) => { st.origin = { name: shortName(p.name), lat: p.lat, lng: p.lng }; step2(host); } });
        oi.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.defaultPrevented && oi.value.trim()) { e.preventDefault(); st.origin = { name: oi.value.trim(), lat: null, lng: null }; step2(host); } });
      }
      $('[data-a="clear-origin"]', host)?.addEventListener("click", () => { st.origin = null; step2(host); $("#ed-origin-in", host)?.focus(); });
      const ai = $("#ed-add-in", host);
      const addStop = (p) => {
        const left = tripNights() - stopNights();
        const nights = st.tpl === "weekend" && !st.stops.length ? tripNights() || 2 : left > 0 ? Math.min(st.defaultNights, left) : st.defaultNights;
        st.stops.push({ uid: U.uid("s"), name: shortName(p.name), label: p.label || "", lat: p.lat ?? null, lng: p.lng ?? null, nights: Math.max(1, nights) });
        ai.value = ""; renderStops(); ai.placeholder = "Add another stop…"; ai.focus(); renderFoot();
      };
      attachPlace(ai, { local: citiesFor(ai), near: () => lnglat(st.stops.at(-1)), onPick: addStop });
      ai.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.defaultPrevented && ai.value.trim()) { e.preventDefault(); addStop({ name: ai.value.trim() }); } });
      renderStops();
      focusFirst(host);
    }
    function renderStops(focusSel) {
      const list = $(".ed-stops", m.body); if (!list) return;
      const ch = chain();
      list.innerHTML = st.stops.length ? st.stops.map((s, i) => `<div class="ed-stop" role="listitem" draggable="true" data-i="${i}">
          <span class="ed-grip" title="Drag to reorder" aria-hidden="true">⠿</span>
          <span class="ed-num" style="background:${U.PALETTE[i % U.PALETTE.length]}">${i + 1}</span>
          <div class="ed-stop-main"><b>${esc(s.name)}</b><small data-dates>${esc(U.fmtDay(ch[i].ci))} → ${esc(U.fmtDay(ch[i].co))}${s.lat == null ? " · not on map" : ""}</small></div>
          ${stepper("n" + i, s.nights, 1, 90, `nights in ${s.name}`, "nights")}
          <div class="ed-stop-acts">
            <button type="button" class="tb-icon-btn sm" data-mv="-1" aria-label="Move ${esc(s.name)} earlier" ${i === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="tb-icon-btn sm" data-mv="1" aria-label="Move ${esc(s.name)} later" ${i === st.stops.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="tb-icon-btn sm" data-rm aria-label="Remove ${esc(s.name)}">✕</button>
          </div></div>`).join("")
        : `<div class="ed-stops-empty"><span aria-hidden="true">📍</span><div><b>No stops yet</b><small>Search below to add your first city. You can also skip this and add stops later.</small></div></div>`;
      $$(".ed-stop", list).forEach((row) => {
        const i = +row.dataset.i;
        const inp = $(".ed-step-val", row);
        inp.oninput = () => { st.stops[i].nights = stepVal(inp); updateChain(); };
        inp.onchange = () => (inp.value = st.stops[i].nights);
        $$("[data-mv]", row).forEach((b) => (b.onclick = () => move(i, i + +b.dataset.mv, `[data-i="${i + +b.dataset.mv}"] [data-mv="${b.dataset.mv}"]`)));
        $("[data-rm]", row).onclick = () => { st.stops.splice(i, 1); renderStops(); renderFoot(); $("#ed-add-in", m.body)?.focus(); };
        row.addEventListener("dragstart", (e) => { if (e.target.closest("input,button")) { e.preventDefault(); return; } e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", String(i)); row.classList.add("dragging"); });
        row.addEventListener("dragend", () => row.classList.remove("dragging"));
        row.addEventListener("dragover", (e) => { e.preventDefault(); const r = row.getBoundingClientRect(); row.classList.toggle("drop-before", e.clientY < r.top + r.height / 2); row.classList.toggle("drop-after", e.clientY >= r.top + r.height / 2); });
        row.addEventListener("dragleave", () => row.classList.remove("drop-before", "drop-after"));
        row.addEventListener("drop", (e) => {
          e.preventDefault(); const from = +e.dataTransfer.getData("text/plain"); const after = row.classList.contains("drop-after");
          row.classList.remove("drop-before", "drop-after");
          let to = i + (after ? 1 : 0); if (from < to) to--; if (from !== to && !isNaN(from)) move(from, to);
        });
      });
      updateChain();
      if (focusSel) $(focusSel, list)?.focus();
    }
    function move(a, b, focusSel) {
      if (b < 0 || b >= st.stops.length) return;
      const [s] = st.stops.splice(a, 1); st.stops.splice(b, 0, s);
      renderStops(focusSel && $(focusSel, m.body) && !$(focusSel, m.body).disabled ? focusSel : `[data-i="${b}"] [data-rm]`);
    }
    function updateChain() {
      const ch = chain();
      $$(".ed-stop", m.body).forEach((row, i) => { const s = st.stops[i]; $("[data-dates]", row).textContent = `${U.fmtDay(ch[i].ci)} → ${U.fmtDay(ch[i].co)}${s.lat == null ? " · not on map" : ""}`; });
      const route = $(".ed-route", m.body), warn = $(".ed-nights-warn", m.body);
      if (!route) return;
      route.innerHTML = st.stops.length ? `<span class="ed-label">Route</span><div class="ed-route-line">${st.origin ? `<span class="ed-route-stop origin">🏠 ${esc(st.origin.name)}</span><span class="arr">→</span>` : ""}${st.stops.map((s, i) => `<span class="ed-route-stop"><i style="background:${U.PALETTE[i % U.PALETTE.length]}"></i>${esc(s.name)} <small>${plural(s.nights, "night")}</small></span>`).join('<span class="arr">→</span>')}</div>` : "";
      const tn = tripNights(), sn = stopNights();
      if (!st.stops.length || tn === sn) { warn.innerHTML = st.stops.length ? `<span class="ok">✓ Your stops cover all ${plural(tn, "night")}.</span>` : ""; warn.className = "ed-nights-warn"; return; }
      warn.className = "ed-nights-warn warn";
      const canFit = st.stops.length <= tn;
      warn.innerHTML = `<span>⚠️ Your stops add up to <b>${plural(sn, "night")}</b>, but the trip is <b>${plural(tn, "night")}</b> (${esc(U.fmtRange(st.start, st.end))}).</span>
        <span class="acts">${canFit ? `<button type="button" class="tb-btn sm" data-a="fit">Fit stops to dates</button>` : ""}<button type="button" class="tb-btn sm ghost" data-a="extend">Change trip to ${plural(sn, "night")}</button></span>`;
      $('[data-a="fit"]', warn)?.addEventListener("click", () => { fitNights(); renderStops(); });
      $('[data-a="extend"]', warn).onclick = () => { st.end = U.addDays(st.start, sn); updateChain(); App.ui.toast(`Trip now ends ${U.fmtDay(st.end)}`); };
    }
    function fitNights() {
      const tn = tripNights(), sn = stopNights(); if (!st.stops.length || tn < st.stops.length) return;
      st.stops.forEach((s) => (s.nights = Math.max(1, Math.round((s.nights * tn) / sn))));
      let diff = tn - stopNights();
      for (let k = 0; diff !== 0 && k < 1000; k++) {
        const order = [...st.stops].sort((a, b) => (diff > 0 ? a.nights - b.nights : b.nights - a.nights));
        const s = order[0]; if (diff < 0 && s.nights <= 1) break;
        s.nights += diff > 0 ? 1 : -1; diff += diff > 0 ? -1 : 1;
      }
    }

    // Step 3: head start
    function step3(host) {
      const canTravel = st.stops.length >= 2 || (st.origin && st.stops.length >= 1);
      const hasGen = !!App.scheduler?.generate;
      const legs = travelLegs();
      host.innerHTML = `
        <div class="ed-preview">
          <span class="ed-preview-emoji">${st.emoji}</span>
          <div><b>${esc(st.name.trim() || defaultName())}</b><small>${esc(U.fmtRange(st.start, st.end))} · ${nightsText(st.start, st.end)} · ${plural(st.people, "traveler")} · ${plural(st.rooms, "room")}</small>
          <small>${st.stops.length ? esc(st.stops.map((s) => `${s.name} (${s.nights}n)`).join(" → ")) : "No stops yet: you can add them later"}</small></div>
        </div>
        <div class="ed-opts">
          <label class="ed-opt ${canTravel ? "" : "disabled"}"><input type="checkbox" name="travel" ${st.travel && canTravel ? "checked" : ""} ${canTravel ? "" : "disabled"}>
            <span><b>Add travel between stops</b><small>${canTravel ? esc(legs.map((l) => `${U.MODE_ICON[l.mode]} ${l.from.name} → ${l.to.name}`).join(" · ")) : "Needs at least two stops (or a starting point)."}<br>Placeholder times you can adjust later.</small></span></label>
          <label class="ed-opt ${hasGen ? "" : "disabled"}"><input type="checkbox" name="gen" ${st.gen && hasGen ? "checked" : ""} ${hasGen ? "" : "disabled"}>
            <span><b>Generate a starter itinerary</b><small>${hasGen ? "Fill each day with sights, meals and free time you can edit." : "The itinerary generator isn't available right now."}</small></span></label>
          <label class="ed-opt"><input type="checkbox" name="openCal" ${st.openCal ? "checked" : ""}>
            <span><b>Open the calendar when done</b><small>Otherwise you'll land on the map.</small></span></label>
        </div>`;
      $$("input[type=checkbox]", host).forEach((c) => (c.onchange = () => (st[c.name] = c.checked)));
    }
    const defaultName = () => (st.stops.length ? `Trip to ${st.stops[0].name}` : "My trip");
    function travelLegs() {
      const ch = chain(), legs = [];
      const pts = st.stops.map((s) => ({ name: s.name, lat: s.lat, lng: s.lng }));
      if (st.origin && pts.length) legs.push({ date: st.start, from: st.origin, to: pts[0], toIdx: 0, origin: true });
      for (let i = 1; i < pts.length; i++) legs.push({ date: ch[i].ci, from: pts[i - 1], to: pts[i], toIdx: i });
      legs.forEach((l) => (l.mode = guessMode(l.from, l.to)));
      return legs;
    }

    function create() {
      if (created) return; created = true;
      const btn = $('[data-a="next"]', m.foot); if (btn) { btn.disabled = true; btn.textContent = "Creating…"; }
      const ch = chain();
      const plan = App.store.create({ name: st.name.trim() || defaultName(), emoji: st.emoji, people: st.people, rooms: st.rooms, startDate: st.start, endDate: st.end, origin: st.origin ? { ...st.origin } : null });
      const stays = st.stops.map((s, i) => App.model.normalizeStay({ id: U.uid("stay"), name: s.name, lat: s.lat, lng: s.lng, checkin: ch[i].ci, checkout: ch[i].co, color: U.PALETTE[i % U.PALETTE.length], notes: "" }, i));
      const events = [];
      if (st.travel && (st.stops.length >= 2 || st.origin)) {
        travelLegs().forEach((l) => {
          const stay = stays[l.toIdx];
          events.push({ kind: "travel", mode: l.mode, intercity: true, title: travelTitle(l.mode, l.to), date: l.date, start: "10:00", end: "14:00", stayId: stay?.id || null,
            location: l.from.name, lat: l.from.lat ?? null, lng: l.from.lng ?? null, from: { ...l.from }, to: { ...l.to }, status: "idea",
            notes: "Placeholder time: update once you've booked." });
        });
      }
      if (stays.length || events.length) {
        App.store.update(plan.id, (p) => { p.stays.push(...stays); events.forEach((e) => p.events.push(App.model.normalizeEvent({ ...e, id: U.uid("ev") }))); }, "set up trip");
      }
      let genCount = 0;
      if (st.gen && App.scheduler?.generate && stays.length) {
        try {
          const evs = App.scheduler.generate(App.store.get(plan.id), {});
          if (Array.isArray(evs) && evs.length) {
            App.store.update(plan.id, (p) => evs.forEach((e) => { const ex = e.id && p.events.find((x) => x.id === e.id); if (ex) Object.assign(ex, e); else p.events.push(App.model.normalizeEvent({ ...e, id: e.id || U.uid("ev") })); }), "generate itinerary");
            genCount = evs.length;
          }
        } catch (e) { console.error("[editor] itinerary generation failed", e); App.ui.toast("Couldn't generate an itinerary. You can try again from the plan menu."); }
      }
      m.close();
      const bits = [stays.length && plural(stays.length, "stop"), genCount && plural(genCount, "event")].filter(Boolean);
      App.ui.toast(`Created “${plan.name}”${bits.length ? ` with ${bits.join(" and ")}` : ""}`);
      if (st.gen && App.scheduler?.generate && stays.length && !genCount) setTimeout(() => App.ui.toast("No suggestions for these stops yet. Add some ideas, then use “Generate itinerary” from the plan menu.", { ms: 6000 }), 600);
      if (st.openCal) App.router.go("calendar", "trip", st.start); else App.router.go("map");
    }

    render();
    return m;
  }

  // ───────────────────────────── Plan settings ─────────────────────────────
  function editPlan(planId) {
    const plan = App.store.get(planId); if (!plan) return App.ui.toast("That plan no longer exists");
    const st = { name: plan.name, emoji: plan.emoji || "🧳", start: plan.startDate, end: plan.endDate, people: plan.people, rooms: plan.rooms, origin: plan.origin ? { ...plan.origin } : null, moveAll: true };
    const m = sheet({ title: "Plan settings", width: 600, className: "ed-settings" });
    const stays = plan.stays, events = plan.events;
    m.body.innerHTML = `
      <div class="ed-name-row">
        <div class="ed-emoji-pick"><span class="ed-label">Icon</span><button type="button" class="ed-emoji-btn" aria-label="Choose trip icon" aria-expanded="false">${esc(st.emoji)}</button></div>
        <label class="tb-field ed-grow"><span>Trip name</span><input class="tb-input ed-big-input" name="name" maxlength="80" value="${esc(st.name)}" autofocus></label>
      </div>
      <div class="ed-emoji-pop" hidden>${emojiGrid(st.emoji)}</div>
      <div class="ed-err" data-err="name" role="alert">Give your trip a name.</div>
      <div class="tb-row ed-dates">
        <label class="tb-field"><span>Start date</span><input type="date" class="tb-input" name="start" value="${st.start}"></label>
        <label class="tb-field"><span>End date</span><input type="date" class="tb-input" name="end" value="${st.end}"></label>
      </div>
      <div class="ed-dates-sum"><span class="ed-pill" data-sum></span></div>
      <label class="ed-check" data-move hidden><input type="checkbox" name="moveAll" checked> <span>Move all stops and events with the new start date</span></label>
      <div class="ed-err warn" data-err="outside" role="status"></div>
      <div class="tb-row ed-counts">
        <div class="tb-field"><span>Travelers</span>${stepper("people", st.people, 1, 50, "travelers")}</div>
        <div class="tb-field"><span>Hotel rooms</span>${stepper("rooms", st.rooms, 1, 50, "rooms")}</div>
      </div>
      <div class="tb-field"><span>Starting from</span><div class="ed-origin-row" data-origin></div></div>
      <label class="tb-field"><span>Currency</span><select class="tb-select" name="currency" disabled><option>USD · US dollar</option></select><small class="tb-muted">All prices are shown in US dollars.</small></label>
      <div class="ed-stats">${[[stays.length, "stop"], [events.length, "event"], [events.filter((e) => e.status === "booked").length, "booked"]].map(([n, l]) => `<div><b>${n}</b><small>${l === "booked" ? "booked" : n === 1 ? l : l + "s"}</small></div>`).join("")}
        <button type="button" class="tb-btn sm" data-a="stops">Edit stops…</button></div>
      <section class="ed-danger"><h3>Danger zone</h3>
        <div class="ed-danger-row"><div><b>Duplicate this plan</b><small>Make a copy to try a different version.</small></div><button type="button" class="tb-btn sm" data-a="dup">Duplicate</button></div>
        <div class="ed-danger-row"><div><b>Delete this plan</b><small>Removes it from this browser. You can undo right after.</small></div><button type="button" class="tb-btn sm danger-outline" data-a="del">Delete plan</button></div>
      </section>`;
    m.foot.innerHTML = `<button type="button" class="tb-btn" data-a="cancel">Cancel</button><button type="button" class="tb-btn primary" data-a="save">Save</button>`;
    const B = m.body;
    const nameI = $('[name="name"]', B), sI = $('[name="start"]', B), eI = $('[name="end"]', B), pI = $('[name="people"]', B), rI = $('[name="rooms"]', B);
    const delta = () => (validDate(st.start) && validDate(plan.startDate) ? U.daysBetween(plan.startDate, st.start) : 0);
    function check() {
      const ok = validDate(st.start) && validDate(st.end) && st.end >= st.start;
      $("[data-sum]", B).textContent = ok ? nightsText(st.start, st.end) : "End date must be on or after the start date";
      $("[data-sum]", B).classList.toggle("bad", !ok);
      const d = delta(), canMove = !!(d && (stays.length || events.length));
      $("[data-move]", B).hidden = !canMove;
      if (canMove) $("[data-move] span", B).textContent = `Move all stops and events ${d > 0 ? "later" : "earlier"} by ${plural(Math.abs(d), "day")}`;
      const shift = canMove && st.moveAll ? d : 0;
      const outside = stays.filter((s) => U.addDays(s.checkin, shift) < st.start || U.addDays(s.checkout, shift) > st.end);
      const w = $('[data-err="outside"]', B);
      w.classList.toggle("show", ok && outside.length > 0);
      if (outside.length) {
        const first = stays.reduce((a, s) => (U.addDays(s.checkin, shift) < a ? U.addDays(s.checkin, shift) : a), st.start), last = stays.reduce((a, s) => (U.addDays(s.checkout, shift) > a ? U.addDays(s.checkout, shift) : a), st.end);
        w.innerHTML = `⚠️ ${esc(outside.map((s) => s.name).join(", "))} ${outside.length === 1 ? "falls" : "fall"} outside these dates, so the trip will stay <b>${esc(U.fmtRange(first, last))}</b>. <button type="button" class="ed-link" data-a="stops2">Edit stops</button>`;
        $('[data-a="stops2"]', w).onclick = openStops;
      }
      $('[data-a="save"]', m.foot).disabled = !ok;
    }
    function renderOrigin() {
      const host = $("[data-origin]", B);
      host.innerHTML = st.origin ? `<span class="ed-origin-chip"><span aria-hidden="true">🏠</span>${esc(st.origin.name)}<button type="button" class="ed-x" aria-label="Remove starting point">✕</button></span>` : placeInput("ed-set-origin", "", "Home city or airport (optional)");
      $(".ed-x", host)?.addEventListener("click", () => { st.origin = null; renderOrigin(); $("#ed-set-origin", B)?.focus(); });
      const i = $("#ed-set-origin", host);
      if (i) {
        attachPlace(i, { local: citiesFor(i), onPick: (p) => { st.origin = { name: shortName(p.name), lat: p.lat, lng: p.lng }; renderOrigin(); } });
        i.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.defaultPrevented && i.value.trim()) { e.preventDefault(); st.origin = { name: i.value.trim(), lat: null, lng: null }; renderOrigin(); } });
      }
    }
    renderOrigin();
    nameI.oninput = () => { st.name = nameI.value; $('[data-err="name"]', B).classList.remove("show"); };
    sI.oninput = () => { const len = validDate(st.start) && validDate(st.end) ? U.daysBetween(st.start, st.end) : 0; st.start = sI.value; if (validDate(st.start) && len >= 0) { st.end = U.addDays(st.start, len); eI.value = st.end; } check(); };
    eI.oninput = () => { st.end = eI.value; check(); };
    pI.oninput = () => (st.people = stepVal(pI)); rI.oninput = () => (st.rooms = stepVal(rI));
    $('[name="moveAll"]', B).onchange = (e) => { st.moveAll = e.target.checked; check(); };
    const eb = $(".ed-emoji-btn", B), pop = $(".ed-emoji-pop", B);
    eb.onclick = () => { pop.hidden = !pop.hidden; eb.setAttribute("aria-expanded", !pop.hidden); };
    wireEmoji(pop, (e) => { st.emoji = e; eb.textContent = e; pop.hidden = true; eb.focus(); });
    function openStops() { m.close(); editStops(planId); }
    $('[data-a="stops"]', B).onclick = openStops;
    $('[data-a="dup"]', B).onclick = () => { m.close(); const c = App.store.duplicate(planId); if (c) App.ui.toast(`Created “${c.name}”`); };
    $('[data-a="del"]', B).onclick = async () => {
      if (!(await ask(`Delete “${plan.name}”? Its ${plural(stays.length, "stop")} and ${plural(events.length, "event")} will be removed from this browser.`, { title: "Delete plan", ok: "Delete plan", danger: true }))) return;
      m.close();
      const r = App.store.remove(planId);
      App.ui.toast(`Deleted “${plan.name}”`, { action: { label: "Undo", fn: () => r?.restore() } });
      if (!App.store.plans().length) setTimeout(() => newPlan({ first: true }), 300);
    };
    $('[data-a="cancel"]', m.foot).onclick = () => m.close();
    $('[data-a="save"]', m.foot).onclick = () => {
      if (!st.name.trim()) { $('[data-err="name"]', B).classList.add("show"); nameI.focus(); return; }
      const d = delta(), shift = st.moveAll && d ? d : 0;
      App.store.update(planId, (p) => {
        if (shift) {
          p.stays.forEach((s) => { if (s.checkin) s.checkin = U.addDays(s.checkin, shift); if (s.checkout) s.checkout = U.addDays(s.checkout, shift); });
          p.events.forEach((e) => { if (e.date) e.date = U.addDays(e.date, shift); if (e.endDate) e.endDate = U.addDays(e.endDate, shift); });
        }
        Object.assign(p, { name: st.name.trim(), emoji: st.emoji, startDate: st.start, endDate: st.end, people: st.people, rooms: st.rooms, origin: st.origin, currency: "USD" });
      }, "plan settings");
      m.close();
      App.ui.toast("Plan settings saved", { action: { label: "Undo", fn: () => App.store.undo() } });
    };
    check();
    focusFirst(B);
    return m;
  }

  // ───────────────────────────── Stops editor ─────────────────────────────
  function editStops(planId) {
    const plan = App.store.get(planId); if (!plan) return App.ui.toast("That plan no longer exists");
    const orig = U.clone(plan.stays);
    let draft = U.clone(plan.stays);
    const synced = plan.stays.length > 0 && plan.startDate === plan.stays[0].checkin && plan.endDate === plan.stays.at(-1).checkout;
    const opts = { moveEvents: true, syncDates: synced || !plan.stays.length };
    let dirty = false;
    const group = isGroup(plan);
    let compose = suggestOn(plan), why = null;
    const m = sheet({ title: compose ? "Suggest changes to stops" : "Edit stops", width: 720, className: "ed-stops-modal", onClose: () => {} });
    m.body.innerHTML = `<p class="ed-lead">Each stop is a place you sleep. Changing a check-in date keeps the stop's length.</p>
      <p class="ed-lead ed-sug-lead" hidden>💡 Nothing changes yet: each stop you add, change or remove becomes its own suggestion for the group to vote on.</p>
      <div class="ed-sx-list"></div>
      <div class="ed-add-stop">${placeInput("ed-sx-add", "", "Add a stop: search for a city or place…")}</div>
      <details class="ed-shift"><summary>Shift stops by a few days…</summary>
        <div class="ed-shift-row"><span>Shift</span><select class="tb-select" name="shiftFrom"></select><span>and every later stop by</span>${stepper("shiftN", 1, -60, 60, "days to shift")}<span>days</span><button type="button" class="tb-btn sm" data-a="shift">Apply</button></div>
      </details>
      <div class="ed-sx-opts">
        <label class="ed-check"><input type="checkbox" name="moveEvents" ${opts.moveEvents ? "checked" : ""}> <span>Move each stop's events when its dates change</span></label>
        <label class="ed-check"><input type="checkbox" name="syncDates" ${opts.syncDates ? "checked" : ""}> <span>Keep the trip dates matched to the stops</span></label>
      </div>`;
    function renderFoot() {
      const sum = $("[data-sum]", m.foot)?.textContent || "";
      m.foot.innerHTML = `<span class="ed-foot-note tb-small" data-sum>${esc(sum)}</span><span class="ed-foot-gap"></span><button type="button" class="tb-btn" data-a="cancel">Cancel</button>${compose ? sugBtnHtml(plan, "Suggest changes") : `${group ? `<button type="button" class="tb-btn ed-sug-instead" data-a="suggest-instead">💡 Suggest instead</button>` : ""}<button type="button" class="tb-btn primary" data-a="save">Save stops</button>`}`;
    }
    function setCompose(on) {
      compose = on; m.setTitle(on ? "Suggest changes to stops" : "Edit stops");
      $(".ed-sug-lead", m.body).hidden = !on;
      $(".ed-sx-opts", m.body).hidden = on;
      if (on && !why) why = whyBar(m, plan, { onCancel: suggestOn(plan) ? null : () => setCompose(false) });
      if (!on && why) { why.remove(); why = null; }
      renderFoot(); if (draft) validate();
    }
    renderFoot();
    const list = $(".ed-sx-list", m.body);
    const evCount = (id) => plan.events.filter((e) => e.stayId === id).length;

    function render(focusSel) {
      list.innerHTML = draft.length ? draft.map((s, i) => `<div class="ed-sx" data-id="${s.id}" style="--c:${s.color}">
        <div class="ed-sx-head">
          <span class="ed-num" style="background:${s.color}">${i + 1}</span>
          <div class="ed-sx-name">${placeInput("ed-sx-n-" + s.id, s.name, "Stop name", `aria-label="Stop ${i + 1} name"`)}<small class="ed-sx-geo ${s.lat == null ? "warn" : ""}">${s.lat == null ? "Not on the map: pick a search result to place it" : "📍 On the map"}</small></div>
          <div class="ed-stop-acts">
            <button type="button" class="tb-icon-btn sm" data-mv="-1" aria-label="Move ${esc(s.name)} earlier" ${i === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="tb-icon-btn sm" data-mv="1" aria-label="Move ${esc(s.name)} later" ${i === draft.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="tb-icon-btn sm" data-a="more" aria-label="More options for ${esc(s.name)}" aria-expanded="false">⋯</button>
            <button type="button" class="tb-icon-btn sm" data-rm aria-label="Delete ${esc(s.name)}">🗑</button>
          </div>
        </div>
        <div class="ed-sx-dates">
          <label class="tb-field"><span>Check-in</span><input type="date" class="tb-input" name="ci" value="${s.checkin || ""}"></label>
          <label class="tb-field"><span>Check-out</span><input type="date" class="tb-input" name="co" value="${s.checkout || ""}"></label>
          <div class="ed-sx-nights"><b data-n>${App.q.nights(s)}</b><small>nights</small></div>
        </div>
        <div class="ed-sx-more" hidden>
          <div class="tb-field"><span>Color</span>${swatches(s.color)}</div>
          <label class="tb-field"><span>Notes</span><textarea class="tb-textarea" name="notes" rows="2" placeholder="Neighborhood, booking reference, reminders…">${esc(s.notes || "")}</textarea></label>
        </div>
        <div class="ed-sx-warn" role="status"></div>
      </div>`).join("")
        : `<div class="ed-stops-empty"><span aria-hidden="true">📍</span><div><b>No stops yet</b><small>Search below to add the first place you'll stay.</small></div></div>`;
      $$(".ed-sx", list).forEach((row) => wireRow(row));
      const sel = $('[name="shiftFrom"]', m.body);
      sel.innerHTML = draft.map((s, i) => `<option value="${s.id}">${i + 1}. ${esc(s.name)}</option>`).join("");
      $(".ed-shift", m.body).hidden = !draft.length;
      validate();
      if (focusSel) $(focusSel, list)?.focus();
    }
    function wireRow(row) {
      const s = draft.find((x) => x.id === row.dataset.id), i = draft.indexOf(s);
      const ni = $(".ed-ps-input", row);
      ni.oninput = () => { s.name = ni.value; dirty = true; };
      attachPlace(ni, { local: citiesFor(ni), near: lnglat(s), onPick: (p) => { s.name = shortName(p.name); s.lat = p.lat; s.lng = p.lng; ni.value = s.name; dirty = true; const g = $(".ed-sx-geo", row); g.textContent = "📍 On the map"; g.classList.remove("warn"); } });
      const ci = $('[name="ci"]', row), co = $('[name="co"]', row);
      ci.oninput = () => { if (!validDate(ci.value)) return; const n = App.q.nights(s); s.checkin = ci.value; if (n > 0) { s.checkout = U.addDays(s.checkin, n); co.value = s.checkout; } dirty = true; validate(); };
      co.oninput = () => { if (!validDate(co.value)) return; s.checkout = co.value; dirty = true; validate(); };
      $('[name="notes"]', row).oninput = (e) => { s.notes = e.target.value; dirty = true; };
      wireSwatches(row, (c) => { s.color = c; row.style.setProperty("--c", c); $(".ed-num", row).style.background = c; dirty = true; });
      $('[data-a="more"]', row).onclick = (e) => { const more = $(".ed-sx-more", row); more.hidden = !more.hidden; e.currentTarget.setAttribute("aria-expanded", !more.hidden); row.classList.toggle("open", !more.hidden); };
      $$("[data-mv]", row).forEach((b) => (b.onclick = () => reorder(i, i + +b.dataset.mv)));
      $("[data-rm]", row).onclick = async () => {
        const n = evCount(s.id);
        const ok = compose ? true : await ask(`Delete ${s.name || "this stop"}?${n ? ` Its ${plural(n, "event")} will stay on the calendar but won't belong to a stop.` : ""}`, { title: "Delete stop", ok: "Delete", danger: true });
        if (!ok) return;
        draft = draft.filter((x) => x !== s); dirty = true; render();
        $("#ed-sx-add", m.body)?.focus();
      };
    }
    function reorder(a, b) {
      if (b < 0 || b >= draft.length) return;
      const start = draft.reduce((min, s) => (s.checkin && (!min || s.checkin < min) ? s.checkin : min), null) || plan.startDate;
      const [x] = draft.splice(a, 1); draft.splice(b, 0, x);
      let d = start;
      draft.forEach((s) => { const n = Math.max(1, App.q.nights(s) || 1); s.checkin = d; s.checkout = U.addDays(d, n); d = s.checkout; });
      dirty = true;
      render(`[data-id="${x.id}"] [data-mv="${b > a ? 1 : -1}"]:not([disabled])`);
      if (!$(`[data-id="${x.id}"] [data-mv]:focus`, list)) $(`[data-id="${x.id}"] [data-a="more"]`, list)?.focus();
    }
    function validate() {
      let errors = 0;
      draft.forEach((s, i) => {
        const row = $(`.ed-sx[data-id="${s.id}"]`, list); if (!row) return;
        const msgs = [];
        const n = App.q.nights(s);
        $("[data-n]", row).textContent = n > 0 ? n : "–";
        if (!validDate(s.checkin) || !validDate(s.checkout)) { msgs.push(["err", "Pick both dates."]); }
        else if (s.checkout <= s.checkin) msgs.push(["err", "Check-out must be after check-in."]);
        const prev = draft[i - 1];
        if (prev && validDate(prev.checkout) && validDate(s.checkin)) {
          const gap = U.daysBetween(prev.checkout, s.checkin);
          if (gap < 0) msgs.push(["err", `Overlaps ${prev.name} by ${plural(-gap, "night")}.`]);
          else if (gap > 0) msgs.push(["warn", `${plural(gap, "night")} with no stop after ${prev.name} (${U.fmtDate(prev.checkout)} – ${U.fmtDate(s.checkin)}).`]);
        }
        if (prev && validDate(prev.checkin) && validDate(s.checkin) && s.checkin < prev.checkin) msgs.push(["warn", "Out of order: stops are sorted by check-in date when you save."]);
        errors += msgs.filter((x) => x[0] === "err").length;
        const w = $(".ed-sx-warn", row);
        w.innerHTML = msgs.map(([k, t]) => `<div class="${k}">${k === "err" ? "⛔" : "⚠️"} ${esc(t)}</div>`).join("");
        row.classList.toggle("has-err", msgs.some((x) => x[0] === "err"));
      });
      const total = draft.reduce((a, s) => a + Math.max(0, App.q.nights(s)), 0);
      const first = draft.map((s) => s.checkin).filter(validDate).sort()[0], last = draft.map((s) => s.checkout).filter(validDate).sort().at(-1);
      $("[data-sum]", m.foot).textContent = draft.length ? `${plural(draft.length, "stop")} · ${plural(total, "night")}${first ? ` · ${U.fmtRange(first, last)}` : ""}` : "";
      $('[data-a="save"]', m.foot).disabled = errors > 0;
      return errors === 0;
    }
    const ai = $("#ed-sx-add", m.body);
    const addDraft = (p) => {
      const last = [...draft].reverse().find((s) => validDate(s.checkout));
      const ci = last?.checkout || plan.startDate;
      draft.push(App.model.normalizeStay({ id: U.uid("stay"), name: shortName(p.name), lat: p.lat ?? null, lng: p.lng ?? null, checkin: ci, checkout: U.addDays(ci, 2), color: U.PALETTE[draft.length % U.PALETTE.length] }, draft.length));
      ai.value = ""; dirty = true; render(); ai.focus();
      list.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    attachPlace(ai, { local: citiesFor(ai), near: () => lnglat(draft.at(-1)), onPick: addDraft });
    ai.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.defaultPrevented && ai.value.trim()) { e.preventDefault(); addDraft({ name: ai.value.trim() }); } });
    $('[data-a="shift"]', m.body).onclick = () => {
      const id = $('[name="shiftFrom"]', m.body).value, n = parseInt($('[name="shiftN"]', m.body).value, 10) || 0;
      const idx = draft.findIndex((s) => s.id === id); if (idx < 0 || !n) return;
      draft.slice(idx).forEach((s) => { if (s.checkin) s.checkin = U.addDays(s.checkin, n); if (s.checkout) s.checkout = U.addDays(s.checkout, n); });
      dirty = true; render();
      App.ui.toast(`Shifted ${plural(draft.length - idx, "stop")} ${n > 0 ? "later" : "earlier"} by ${plural(Math.abs(n), "day")}`);
    };
    $('[name="moveEvents"]', m.body).onchange = (e) => (opts.moveEvents = e.target.checked);
    $('[name="syncDates"]', m.body).onchange = (e) => (opts.syncDates = e.target.checked);
    const cancel = async () => { if (dirty && !(await ask("Discard your changes to the stops?", { title: "Discard changes", ok: "Discard", danger: true, cancel: "Keep editing" }))) return; m.close(); };
    function suggestStops() {
      if (!validate()) return;
      const KEYS = ["name", "lat", "lng", "checkin", "checkout", "color", "notes"];
      const pick = (x) => Object.fromEntries(KEYS.map((k) => [k, x[k] ?? null]));
      const out = [];
      orig.forEach((o) => {
        const n = draft.find((x) => x.id === o.id);
        if (!n) return out.push({ type: "remove_stop", targetId: o.id });
        const patch = patchOf(o, pick({ ...n, name: (n.name || "").trim() || o.name }));
        if (Object.keys(patch).length) out.push({ type: "edit_stop", targetId: o.id, data: patch });
      });
      draft.filter((d) => !orig.some((o) => o.id === d.id)).forEach((d) => { const { id: _id, ...data } = d; out.push({ type: "add_stop", data: { ...data, name: (d.name || "").trim() || "Untitled stop" } }); });
      if (!out.length) { why?.note("Nothing changed yet. Add, change or remove a stop above, then suggest it."); return; }
      const message = why?.value || "";
      const made = out.map((x) => G().suggest(planId, { ...x, message }));
      m.close();
      sentToast(made[0], made.length === 1 ? "Suggestion sent to the group" : `Sent ${made.length} suggestions to the group`);
    }
    m.foot.addEventListener("click", (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (a === "cancel") cancel();
      else if (a === "suggest-instead") { setCompose(true); why.focus(); }
      else if (a === "save") compose ? suggestStops() : saveStops();
    });
    const saveStops = () => {
      if (!validate()) return;
      draft.forEach((s) => (s.name = (s.name || "").trim() || "Untitled stop"));
      App.store.update(planId, (p) => {
        const ids = new Set(draft.map((s) => s.id));
        if (opts.moveEvents) {
          orig.forEach((o) => {
            const n = draft.find((s) => s.id === o.id); if (!n || !o.checkin || !n.checkin) return;
            const d = U.daysBetween(o.checkin, n.checkin); if (!d) return;
            p.events.forEach((e) => { if (e.stayId === o.id && e.date && e.date >= o.checkin && e.date <= o.checkout) { e.date = U.addDays(e.date, d); if (e.endDate) e.endDate = U.addDays(e.endDate, d); } });
          });
        }
        p.events.forEach((e) => { if (e.stayId && !ids.has(e.stayId)) e.stayId = null; });
        p.stays = U.clone(draft);
        if (opts.syncDates && draft.length) {
          p.startDate = draft.map((s) => s.checkin).sort()[0];
          p.endDate = draft.map((s) => s.checkout).sort().at(-1);
        }
      }, "edit stops");
      m.close();
      App.ui.toast("Stops saved", { action: { label: "Undo", fn: () => App.store.undo() } });
    };
    if (compose) setCompose(true);
    render();
    focusFirst(m.body);
    return m;
  }

  // ───────────────────────────── Single stop ─────────────────────────────
  function addStop(planId, draft = {}) {
    return new Promise((resolve) => {
      const plan = App.store.get(planId); if (!plan) { App.ui.toast("That plan no longer exists"); return resolve(null); }
      const last = plan.stays.at(-1);
      const st = { name: draft.name || "", lat: draft.lat ?? null, lng: draft.lng ?? null, checkin: draft.checkin || last?.checkout || plan.startDate || U.today(),
        nights: draft.checkout && draft.checkin ? Math.max(1, U.daysBetween(draft.checkin, draft.checkout)) : draft.nights || 2, color: draft.color || U.PALETTE[plan.stays.length % U.PALETTE.length], notes: draft.notes || "", travel: true };
      let done = false;
      const group = isGroup(plan);
      let compose = suggestOn(plan), why = null;
      const m = sheet({ title: compose ? "Suggest a stop" : "Add a stop", width: 520, className: "ed-addstop", onClose: () => { if (!done) resolve(null); } });
      m.body.innerHTML = `
        <div class="tb-field"><span>Where are you staying?</span>${placeInput("ed-as-name", st.name, "Search for a city or place", "autofocus")}<small class="ed-sx-geo ${st.lat == null ? "warn" : ""}" data-geo></small></div>
        <div class="ed-err" data-err="name" role="alert">Enter a place name.</div>
        <div class="tb-row ed-dates">
          <label class="tb-field"><span>Check-in</span><input type="date" class="tb-input" name="ci" value="${st.checkin}"></label>
          <div class="tb-field"><span>Nights</span>${stepper("nights", st.nights, 1, 90, "nights")}</div>
        </div>
        <div class="ed-dates-sum"><span class="ed-pill" data-sum></span></div>
        <div class="ed-err warn" data-err="overlap" role="status"></div>
        <div class="tb-field"><span>Color</span>${swatches(st.color)}</div>
        <label class="ed-check" data-travel hidden><input type="checkbox" name="travel" checked> <span data-travel-txt></span></label>`;
      const B = m.body, ni = $("#ed-as-name", B), ci = $('[name="ci"]', B), nI = $('[name="nights"]', B);
      function renderFoot() {
        m.foot.innerHTML = compose ? `<span class="ed-foot-gap"></span><button type="button" class="tb-btn" data-a="cancel">Cancel</button>${sugBtnHtml(plan, "Suggest stop")}`
          : `<span class="ed-foot-gap"></span><button type="button" class="tb-btn" data-a="cancel">Cancel</button>${group ? `<button type="button" class="tb-btn ed-sug-instead" data-a="suggest-instead">💡 Suggest instead</button>` : ""}<button type="button" class="tb-btn primary" data-a="save">Add stop</button>`;
      }
      function setCompose(on) {
        compose = on; m.setTitle(on ? "Suggest a stop" : "Add a stop");
        if (on && !why) why = whyBar(m, plan, { onCancel: suggestOn(plan) ? null : () => setCompose(false) });
        if (!on && why) { why.remove(); why = null; }
        renderFoot(); sync();
      }
      const prevStay = () => [...plan.stays].reverse().find((s) => s.checkout && s.checkout <= st.checkin) || null;
      function sync() {
        const co = U.addDays(st.checkin, st.nights);
        $("[data-sum]", B).textContent = validDate(st.checkin) ? `${U.fmtDay(st.checkin)} → ${U.fmtDay(co)} · ${plural(st.nights, "night")}` : "Pick a check-in date";
        $("[data-geo]", B).textContent = st.lat == null ? (st.name ? "Not on the map yet: pick a search result to place it" : "") : "📍 On the map";
        $("[data-geo]", B).classList.toggle("warn", st.lat == null);
        const clash = plan.stays.filter((s) => validDate(st.checkin) && s.checkin < co && st.checkin < s.checkout);
        const w = $('[data-err="overlap"]', B);
        w.classList.toggle("show", clash.length > 0);
        w.textContent = clash.length ? `⚠️ Overlaps ${clash.map((s) => `${s.name} (${U.fmtRange(s.checkin, s.checkout)})`).join(", ")}.` : "";
        const p = prevStay(), tr = $("[data-travel]", B);
        const show = !compose && !!(p && p.checkout === st.checkin && st.name.trim());
        tr.hidden = !show;
        if (show) { const mode = guessMode(p, st); $("[data-travel-txt]", B).textContent = `Add ${MODE_LABEL[mode].toLowerCase()} from ${p.name} on ${U.fmtDay(st.checkin)}`; }
      }
      attachPlace(ni, { local: citiesFor(ni), near: lnglat(draft) || lnglat(last), onPick: (p) => { st.name = shortName(p.name); st.lat = p.lat; st.lng = p.lng; ni.value = st.name; $('[data-err="name"]', B).classList.remove("show"); sync(); } });
      ni.oninput = () => { st.name = ni.value; st.lat = draft.lat != null && ni.value === draft.name ? draft.lat : null; st.lng = st.lat != null ? draft.lng : null; $('[data-err="name"]', B).classList.remove("show"); sync(); };
      ci.oninput = () => { if (validDate(ci.value)) { st.checkin = ci.value; sync(); } };
      nI.oninput = () => { st.nights = stepVal(nI); sync(); };
      $('[name="travel"]', B).onchange = (e) => (st.travel = e.target.checked);
      wireSwatches(B, (c) => (st.color = c));
      if (!st.name && st.lat != null) {
        ni.placeholder = "Looking up this place…";
        reverseLabel(st.lat, st.lng).then((n) => { if (n && !ni.value) { ni.value = st.name = n; sync(); } ni.placeholder = "Search for a city or place"; });
      }
      m.foot.addEventListener("click", (e) => {
        const a = e.target.closest("[data-a]")?.dataset.a;
        if (a === "cancel") m.close(); else if (a === "suggest-instead") { setCompose(true); why.focus(); } else if (a === "save") save();
      });
      const save = () => {
        if (!st.name.trim()) { $('[data-err="name"]', B).classList.add("show"); ni.focus(); return; }
        if (!validDate(st.checkin)) { ci.focus(); return; }
        const stay = App.model.normalizeStay({ id: U.uid("stay"), name: st.name.trim(), lat: st.lat, lng: st.lng, checkin: st.checkin, checkout: U.addDays(st.checkin, st.nights), color: st.color, notes: st.notes }, plan.stays.length);
        if (compose) {
          const { id: _id, ...data } = stay;
          const s = G().suggest(planId, { type: "add_stop", data, message: why?.value || "" });
          done = true; m.close();
          sentToast(s, `Suggested a new stop: ${stay.name}`);
          return resolve({ ...stay, id: "sug:" + s.id, _sug: s });
        }
        const p = prevStay(), withTravel = st.travel && p && p.checkout === st.checkin;
        App.store.update(planId, (pl) => {
          pl.stays.push(stay);
          if (withTravel) {
            const mode = guessMode(p, stay);
            pl.events.push(App.model.normalizeEvent({ id: U.uid("ev"), kind: "travel", mode, intercity: true, title: travelTitle(mode, stay), date: stay.checkin, start: "10:00", end: "14:00", stayId: stay.id,
              location: p.name, lat: p.lat, lng: p.lng, from: { name: p.name, lat: p.lat, lng: p.lng }, to: { name: stay.name, lat: stay.lat, lng: stay.lng }, status: "idea", notes: "Placeholder time: update once you've booked." }));
          }
        }, "add stop");
        done = true; m.close();
        App.ui.toast(`Added ${stay.name}`, { action: { label: "Undo", fn: () => App.store.undo() } });
        resolve(App.store.get(planId)?.stays.find((s) => s.id === stay.id) || stay);
      };
      if (compose) setCompose(true); else renderFoot();
      sync();
      focusFirst(B);
    });
  }

  // ───────────────────────────── Event editor ─────────────────────────────
  function openEvent(planId, eventOrDraft = {}, { anchor } = {}) {
    const plan = App.store.get(planId);
    if (!plan) { App.ui.toast("That plan no longer exists"); return Promise.resolve(null); }
    // Ghost events ("sug:<id>") edit the suggestion itself.
    const rawId = typeof eventOrDraft === "string" ? eventOrDraft : eventOrDraft?.id;
    if (String(rawId || "").startsWith("sug:")) {
      const s = (plan.suggestions || []).find((x) => x.id === rawId.slice(4));
      if (!s || s.status !== "open") { App.ui.toast("That suggestion isn't open anymore"); return Promise.resolve(null); }
      if (s.type !== "add_event" && s.type !== "edit_event") { openSug(s.id); return Promise.resolve(null); }
      const cur = s.targetId && plan.events.find((e) => e.id === s.targetId);
      const gev = { ...U.clone(s.type === "add_event" ? {} : cur || s.before || {}), ...U.clone(s.data || {}), id: rawId };
      return new Promise((resolve) => fullEditor(plan, gev, false, resolve, { sug: s }));
    }
    let src = typeof eventOrDraft === "string" ? plan.events.find((e) => e.id === eventOrDraft) : eventOrDraft || {};
    if (src?.id) src = plan.events.find((e) => e.id === src.id) || src;
    const existing = !!(src?.id && plan.events.some((e) => e.id === src.id));
    return new Promise((resolve) => {
      if (anchor && !existing) quickCreate(plan, src, anchor, resolve);
      else fullEditor(plan, src, existing, resolve);
    });
  }

  function draftDefaults(plan, src) {
    const ev = { ...src };
    if (!("date" in ev)) ev.date = (U.today() >= plan.startDate && U.today() <= plan.endDate) ? U.today() : plan.startDate || U.today();
    if (!("start" in ev)) { ev.start = "09:00"; ev.end = "10:00"; }
    if (ev.start && !ev.end) ev.end = U.toHHMM(U.toMin(ev.start) + 60);
    ev.kind = ev.kind || "activity";
    if (ev.kind === "travel" && !ev.mode) ev.mode = "train";
    if (!("stayId" in ev) || ev.stayId === undefined) ev.stayId = ev.date ? App.q.stayForDate(plan, ev.date)?.id || null : null;
    return ev;
  }

  function quickCreate(plan, src, anchor, resolve) {
    const ev = draftDefaults(plan, src);
    let settled = false;
    const quickKinds = ["activity", "meal", "travel", "free", "note"];
    const el = U.h(`<form class="ed-quick" aria-label="New event">
      <input class="ed-quick-title" name="title" placeholder="Add title" value="${esc(ev.title || "")}" aria-label="Event title" maxlength="140">
      <div class="ed-quick-kinds" role="radiogroup" aria-label="Type">${quickKinds.map((k) => `<button type="button" role="radio" aria-checked="${k === ev.kind}" data-k="${k}" class="${k === ev.kind ? "on" : ""}">${U.KIND[k].icon} ${U.KIND[k].label}</button>`).join("")}</div>
      <div class="ed-quick-when"><span aria-hidden="true">🕒</span><span>${esc(ev.date ? U.fmtDayLong(ev.date) : "No date")}${ev.start ? ` · ${esc(U.fmtTimeRange(ev.start, ev.end))}` : " · All day"}</span></div>
      ${ev.location ? `<div class="ed-quick-when"><span aria-hidden="true">📍</span><span>${esc(ev.location)}</span></div>` : ""}
      ${ev.stayId ? `<div class="ed-quick-when"><span aria-hidden="true">🛏️</span><span>${esc(App.q.stay(plan, ev.stayId)?.name || "")}</span></div>` : ""}
      <div class="ed-quick-foot"><button type="button" class="tb-btn ghost" data-a="more">More options</button>${suggestOn(plan) ? `<button type="submit" class="tb-btn primary ed-sugbtn" style="--c:${esc(meOf(plan)?.color || "#1a73e8")}">${avatar(meOf(plan), 18)}<span>Suggest</span></button>` : `<button type="submit" class="tb-btn primary">Save</button>`}</div>
    </form>`);
    const pop = App.ui.popover(anchor, el, { placement: "auto", className: "ed-quick-pop", onClose: () => { if (!settled) { settled = true; resolve(null); } } });
    const ti = $(".ed-quick-title", el);
    $$("[data-k]", el).forEach((b) => (b.onclick = () => { ev.kind = b.dataset.k; if (ev.kind === "travel" && !ev.mode) ev.mode = "train"; $$("[data-k]", el).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); }); ti.focus(); }));
    $('[data-a="more"]', el).onclick = () => { settled = true; ev.title = ti.value; pop.close(); fullEditor(App.store.get(plan.id), ev, false, resolve); };
    el.onsubmit = (e) => {
      e.preventDefault();
      const t = ti.value.trim();
      if (!t) { ti.classList.add("bad"); ti.placeholder = "Add a title to save"; ti.focus(); return; }
      settled = true;
      if (suggestOn(plan)) {
        const s = G().suggest(plan.id, { type: "add_event", data: { ...ev, title: t, status: ev.status || "planned" } });
        pop.close();
        sentToast(s, `Suggested “${t}” to the group`);
        return resolve({ ...App.model.normalizeEvent({ ...s.data }), id: "sug:" + s.id, _sug: s, _ghost: "add" });
      }
      const created = App.store.addEvent(plan.id, { ...ev, title: t, status: ev.status || "planned" }, "add event");
      pop.close();
      App.ui.toast(`Added “${t}”`, { action: { label: "Undo", fn: () => App.store.undo() } });
      resolve(created);
    };
    ti.oninput = () => ti.classList.remove("bad");
    requestAnimationFrame(() => ti.focus());
  }

  function fullEditor(plan, src, existing, resolve, ctx = {}) {
    const sug = ctx.sug || null;
    const ev = existing || sug ? U.clone(src) : draftDefaults(plan, src);
    const orig = U.clone(ev);
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const group = isGroup(plan), me = meOf(plan);
    const sugAuthor = sug ? G().member(plan, sug.authorId) : null;
    const canEditSug = !!sug && sug.authorId === me?.id;
    const readOnly = !!sug && !canEditSug;
    let compose = !sug && suggestOn(plan); // composing a suggestion instead of editing directly
    const titleFor = () => sug ? (canEditSug ? "Your suggestion" : `${sugAuthor?.name || "Someone"}'s suggestion`) : compose ? (existing ? "Suggest a change" : "Suggest something") : existing ? "Edit event" : "New event";
    const m = sheet({ title: titleFor(), width: 680, className: `ed-event ${readOnly ? "ed-readonly" : ""}`, onClose: () => finish(null) });
    const loc = { name: ev.location || "", lat: ev.lat ?? null, lng: ev.lng ?? null };
    let fromV = ev.from ? { ...ev.from } : null, toV = ev.to ? { ...ev.to } : null;
    const lastTimes = { start: ev.start || "09:00", end: ev.end || "10:00" };
    let stayTouched = existing || "stayId" in src;
    const cost = ev.cost || null;
    const links = (ev.links || []).map((l) => ({ ...l }));
    const statusOpts = STATUS.map(([v, l]) => [v, l]);

    const notes = (() => {
      if (sug) {
        const t = G().tally(plan, sug), d = G().describe(plan, sug);
        return `<div class="ed-sugnote ghost" style="--c:${esc(sugAuthor?.color || "#1a73e8")}">${avatar(sugAuthor, 28)}<div class="grow"><b>${esc(canEditSug ? "You" : sugAuthor?.name || "Someone")}</b> ${canEditSug ? "suggested" : "suggests"} ${sug.type === "add_event" ? "adding this" : "changing this"} · <span class="tb-muted">not in the plan yet · 👍 ${t.up}${t.down ? ` · 👎 ${t.down}` : ""}</span>
          ${sug.type === "edit_event" && d.diff.length ? `<div class="ed-sugnote-sub">${d.diff.map((x) => `${esc(x.label)}: <s>${esc(x.from)}</s> → <b>${esc(x.to)}</b>`).join(" · ")}</div>` : ""}
          ${sug.message && !canEditSug ? `<div class="ed-sugnote-why">“${esc(sug.message)}”</div>` : ""}</div><button type="button" class="tb-btn sm ghost" data-view="${esc(sug.id)}">${canEditSug ? "View" : "💬 Discuss"}</button></div>`;
      }
      if (!existing || !G()) return "";
      return G().forTarget(plan, ev.id).map((x) => {
        const a = G().member(plan, x.authorId), d = G().describe(plan, x);
        const what = x.type === "remove_event" ? "removing this" : d.diff.length ? d.diff.map((y) => `${y.label} → ${y.to}`).join(", ") : d.title;
        return `<div class="ed-sugnote" style="--c:${esc(a?.color || "#1a73e8")}">${avatar(a, 24)}<div class="grow"><b>${esc(x.authorId === me?.id ? "You" : a?.name || "Someone")}</b> ${x.authorId === me?.id ? "suggested" : "suggests"} ${esc(what)}</div><button type="button" class="tb-btn sm ghost" data-view="${esc(x.id)}">View</button></div>`;
      }).join("");
    })();
    m.body.innerHTML = `${notes ? `<div class="ed-sugnotes">${notes}</div>` : ""}
      <div class="ed-ev-title-row"><span class="ed-ev-dot" style="background:${esc(App.q.colorOf(plan, ev))}"></span>
        <input class="ed-ev-title" name="title" placeholder="Add title" value="${esc(ev.title || "")}" maxlength="140" aria-label="Title" autofocus></div>
      <div class="ed-err" data-err="title" role="alert">Add a title.</div>
      <div class="ed-kinds" role="radiogroup" aria-label="Type">${Object.entries(U.KIND).map(([k, d]) => `<button type="button" role="radio" aria-checked="${k === ev.kind}" class="${k === ev.kind ? "on" : ""}" data-k="${k}"><span aria-hidden="true">${d.icon}</span>${esc(d.label)}</button>`).join("")}</div>

      <div class="ed-ev-sec"><span class="ed-ev-ic" aria-hidden="true">🕒</span><div class="ed-ev-main">
        <div class="ed-when">
          <label class="ed-mini"><span>Date</span><input type="date" class="tb-input" name="date" value="${ev.date || ""}"></label>
          <label class="ed-mini" data-timed><span>Start</span><input type="time" class="tb-input" name="start" step="300" value="${ev.start || ""}"></label>
          <span class="ed-when-dash" data-timed>–</span>
          <label class="ed-mini" data-timed><span>End</span><input type="time" class="tb-input" name="end" step="300" value="${ev.end || ""}"></label>
        </div>
        <div class="ed-when-sub">
          <label class="ed-switch"><input type="checkbox" name="allday" ${ev.start ? "" : "checked"}><span class="tr" aria-hidden="true"></span><span>All day</span></label>
          <div class="ed-chips" data-timed aria-label="Duration">${[[30, "30m"], [60, "1h"], [120, "2h"], [180, "3h"]].map(([v, l]) => `<button type="button" class="ed-chip" data-dur="${v}">${l}</button>`).join("")}</div>
          <span class="tb-muted tb-small" data-dur-txt></span>
        </div>
        <div class="ed-err" data-err="time" role="alert">End time must be after the start time.</div>
        <div class="ed-hint tb-small tb-muted" data-nodate hidden>No date: this stays in your unscheduled ideas.</div>
      </div></div>

      <div class="ed-ev-sec"><span class="ed-ev-ic" aria-hidden="true">🛏️</span><div class="ed-ev-main">
        <label class="ed-mini"><span>Stop</span><select class="tb-select" name="stay"><option value="">No stop</option>${plan.stays.map((s) => `<option value="${s.id}" ${s.id === ev.stayId ? "selected" : ""}>${esc(s.name)} · ${esc(U.fmtRange(s.checkin, s.checkout))}</option>`).join("")}</select></label>
      </div></div>
      ${existing && group ? `<div class="ed-ev-sec ed-rsvp-sec"><span class="ed-ev-ic" aria-hidden="true">👥</span><div class="ed-ev-main">
        <div class="ed-rsvp-head"><span class="ed-label">Who's going</span><span class="tb-small tb-muted">Tap a person to change · saves right away</span></div>
        <div class="ed-rsvp" role="group" aria-label="Who's going"></div>
        <div class="ed-rsvp-sum tb-small" role="status" aria-live="polite"></div></div></div>` : ""}

      <div class="ed-ev-sec" data-travel><span class="ed-ev-ic" aria-hidden="true">🧭</span><div class="ed-ev-main">
        <span class="ed-label">How</span>
        ${seg("mode", MODES.map(([v, l]) => [v, `${U.MODE_ICON[v]} <span class="lb">${l}</span>`]), ev.mode || "train", "ed-mode-seg")}
        <div class="ed-fromto">
          <div class="ed-mini"><span>From</span>${placeInput("ed-ev-from", fromV?.name || "", "Departure station, airport or city")}<small class="ed-geo" data-geo="from"></small></div>
          <button type="button" class="tb-icon-btn ed-swap" data-a="swap" aria-label="Swap from and to" title="Swap">⇄</button>
          <div class="ed-mini"><span>To</span>${placeInput("ed-ev-to", toV?.name || "", "Arrival station, airport or city")}<small class="ed-geo" data-geo="to"></small></div>
        </div>
        <label class="ed-check"><input type="checkbox" name="intercity" ${ev.intercity ? "checked" : ""}> <span>Travel between stops (shown as a route on the map)</span></label>
      </div></div>

      <div class="ed-ev-sec" data-loc><span class="ed-ev-ic" aria-hidden="true">📍</span><div class="ed-ev-main">
        <div class="ed-mini"><span>Location</span>${placeInput("ed-ev-loc", loc.name, "Add location")}<small class="ed-geo" data-geo="loc"></small></div>
      </div></div>

      <div class="ed-ev-sec"><span class="ed-ev-ic" aria-hidden="true">💵</span><div class="ed-ev-main">
        <div class="ed-cost-row">
          <label class="ed-mini ed-cost"><span>Cost (USD)</span><span class="ed-money"><i>$</i><input type="number" class="tb-input" name="cost" min="0" step="0.01" inputmode="decimal" placeholder="0" value="${cost?.usd ?? ""}"></span></label>
          ${seg("per", [["pp", "Per person"], ["total", "Total"]], cost && !cost.perPerson ? "total" : "pp")}
        </div>
        <small class="tb-muted" data-cost-txt></small>
      </div></div>

      <div class="ed-ev-sec"><span class="ed-ev-ic" aria-hidden="true">✅</span><div class="ed-ev-main ed-status-row">
        ${seg("status", statusOpts, ev.status || "planned", "ed-status-seg")}
        <label class="ed-check"><input type="checkbox" name="optional" ${ev.optional ? "checked" : ""}> <span>Optional</span></label>
      </div></div>

      <div class="ed-ev-sec"><span class="ed-ev-ic" aria-hidden="true">📝</span><div class="ed-ev-main">
        <textarea class="tb-textarea" name="notes" rows="3" placeholder="Add notes: confirmation numbers, tips, what to bring…" aria-label="Notes">${esc(ev.notes || "")}</textarea>
      </div></div>

      <div class="ed-ev-sec"><span class="ed-ev-ic" aria-hidden="true">🔗</span><div class="ed-ev-main">
        <div class="ed-links"></div>
        <button type="button" class="tb-btn sm ghost ed-add-link" data-a="addlink">＋ Add link</button>
      </div></div>`;

    const B = m.body, f = (n) => $(`[name="${n}"]`, B);
    let why = null;
    const creator = ev.createdBy && G()?.member(plan, ev.createdBy);
    const byline = sug ? "" : creator && group ? `<span class="ed-by" title="Added by ${esc(creator.name)}">${avatar(creator, 18)}<span>Added by <b style="color:${esc(creator.color)}">${esc(creator.id === me?.id ? "you" : creator.name)}</b></span></span>` : "";
    function renderFoot() {
      const kbd = `<span class="ed-foot-note tb-muted tb-small ed-kbd-hint"><kbd>${navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}</kbd> <kbd>Enter</kbd></span>`;
      if (readOnly) {
        const live = (App.store.get(plan.id)?.suggestions || []).find((x) => x.id === sug.id) || sug, t = G().tally(plan, live), mine = live.votes?.[me?.id] || 0;
        m.foot.innerHTML = `<button type="button" class="tb-btn ed-vote ${mine > 0 ? "on" : ""}" data-a="vote-up" aria-pressed="${mine > 0}">👍 <b>${t.up}</b></button><button type="button" class="tb-btn ed-vote down ${mine < 0 ? "on" : ""}" data-a="vote-down" aria-pressed="${mine < 0}">👎 <b>${t.down}</b></button>
          <span class="ed-foot-gap"></span><button type="button" class="tb-btn" data-a="cancel">Close</button><button type="button" class="tb-btn ed-accept" data-a="accept">✓ Accept</button>`;
        return;
      }
      if (sug) {
        m.foot.innerHTML = `<button type="button" class="tb-btn ghost ed-del" data-a="withdraw">Withdraw</button><span class="ed-foot-gap"></span>${kbd}<button type="button" class="tb-btn" data-a="cancel">Cancel</button>${sugBtnHtml(plan, "Update suggestion")}`;
        return;
      }
      if (compose) {
        m.foot.innerHTML = `${existing ? `<button type="button" class="tb-btn ghost ed-del" data-a="delete">Suggest removing</button>` : ""}${byline}<span class="ed-foot-gap"></span>${kbd}
          <button type="button" class="tb-btn" data-a="cancel">Cancel</button>${sugBtnHtml(plan, "Suggest")}`;
        return;
      }
      m.foot.innerHTML = `${existing ? `<button type="button" class="tb-btn ghost ed-del" data-a="delete">Delete</button><button type="button" class="tb-btn ghost" data-a="dup">Duplicate</button>` : ""}${byline}
        <span class="ed-foot-gap"></span>${byline ? "" : kbd.replace("</kbd></span>", "</kbd> to save</span>")}
        <button type="button" class="tb-btn" data-a="cancel">Cancel</button>${group ? `<button type="button" class="tb-btn ed-sug-instead" data-a="suggest-instead" title="Send this to the group as a suggestion instead of changing the plan">💡 Suggest instead</button>` : ""}<button type="button" class="tb-btn primary" data-a="save">Save</button>`;
    }
    function setCompose(on) {
      compose = on;
      m.setTitle(titleFor());
      if (on && !why) why = whyBar(m, plan, { value: sug?.message || "", onCancel: sug || suggestOn(plan) ? null : () => setCompose(false) });
      if (!on && why) { why.remove(); why = null; }
      m.dialog.classList.toggle("ed-composing", on);
      renderFoot();
      if (on && !sug && !suggestOn(plan)) why.focus();
    }
    setCompose(compose || canEditSug);
    if (readOnly) renderFoot();
    $$("[data-view]", B).forEach((b) => (b.onclick = () => { m.close(); openSug(b.dataset.view); }));

    // RSVP: one chip per person, cycles going → maybe → can't go; saves immediately (works in suggest mode too).
    const RSVP_NEXT = { going: "maybe", maybe: "no", no: "going" };
    const RSVP_LABEL = { going: "Going", maybe: "Maybe", no: "Can't go" };
    let rsvpNote = "";
    function renderRsvp() {
      const host = $(".ed-rsvp", B); if (!host) return;
      const live = App.store.get(plan.id)?.events.find((e) => e.id === ev.id) || ev;
      const ms = G().members(plan), st = (x) => G().rsvpOf(live, x.id);
      host.innerHTML = ms.map((x) => `<button type="button" class="ed-rsvp-chip ${st(x)}" data-m="${esc(x.id)}" style="--c:${esc(x.color)}" aria-label="${esc(`${x.name}: ${RSVP_LABEL[st(x)]}. Click to change.`)}" title="${esc(RSVP_LABEL[st(x)])} · click to change">${avatar(x, 22)}<span>${esc(x.id === me?.id ? "You" : x.name)}</span><i aria-hidden="true">${{ going: "✓", maybe: "?", no: "✕" }[st(x)]}</i></button>`).join("");
      const n = (k) => ms.filter((x) => st(x) === k);
      const out = n("no"), maybe = n("maybe");
      const sum = n("going").length === ms.length ? "Everyone's going" : [`${n("going").length} going`, maybe.length ? `${maybe.length} maybe` : "", out.length ? `${out.map((x) => (x.id === me?.id ? "you" : x.name)).join(", ")} can't go` : ""].filter(Boolean).join(" · ");
      $(".ed-rsvp-sum", B).innerHTML = `<span>${esc(sum)}</span>${rsvpNote ? ` <span class="ed-rsvp-note">${esc(rsvpNote)}</span>` : ""}`;
    }
    $(".ed-rsvp", B)?.addEventListener("click", (e) => {
      const b = e.target.closest("[data-m]"); if (!b) return;
      const live = App.store.get(plan.id)?.events.find((x) => x.id === ev.id); if (!live) return;
      const who = G().member(plan, b.dataset.m), next = RSVP_NEXT[G().rsvpOf(live, who.id)];
      G().setRsvp(plan.id, ev.id, who.id, next);
      rsvpNote = who.id === me?.id ? "" : `Setting for ${who.name}: ${RSVP_LABEL[next].toLowerCase()}`;
      renderRsvp();
      $(`.ed-rsvp [data-m="${CSS.escape(who.id)}"]`, B)?.focus();
    });
    if (existing && group) renderRsvp();
    let kind = ev.kind;

    // Kind picker
    const kinds = $(".ed-kinds", B);
    kinds.addEventListener("click", (e) => { const b = e.target.closest("[data-k]"); if (b) setKind(b.dataset.k); });
    kinds.addEventListener("keydown", (e) => {
      const b = e.target.closest("[data-k]"); if (!b || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      const all = $$("[data-k]", kinds), n = all[(all.indexOf(b) + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length];
      e.preventDefault(); n.focus(); setKind(n.dataset.k);
    });
    function setKind(k) {
      kind = k;
      $$("[data-k]", kinds).forEach((x) => { x.classList.toggle("on", x.dataset.k === k); x.setAttribute("aria-checked", x.dataset.k === k); });
      $("[data-travel]", B).hidden = k !== "travel";
      $("[data-loc]", B).hidden = k === "travel";
      $(".ed-ev-dot", B).style.background = App.q.colorOf(plan, { kind: k, stayId: f("stay").value || null, color: ev.color });
      updateTitlePh();
    }
    function updateTitlePh() { f("title").placeholder = kind === "travel" && toV?.name ? travelTitle(segVal(B, "mode"), toV) : "Add title"; }

    // Time
    function timedUI() {
      const allday = f("allday").checked;
      $$("[data-timed]", B).forEach((x) => (x.hidden = allday));
      $("[data-nodate]", B).hidden = !!f("date").value;
      const s = f("start").value, e = f("end").value;
      let chip = false;
      $$("[data-dur]", B).forEach((b) => { const on = !!(!allday && s && e && U.toMin(e) - U.toMin(s) === +b.dataset.dur); b.classList.toggle("on", on); chip = chip || on; });
      $("[data-dur-txt]", B).textContent = !chip && !allday && s && e && U.toMin(e) > U.toMin(s) ? U.duration(s, e) : "";
      $('[data-err="time"]', B).classList.remove("show");
    }
    f("allday").onchange = () => {
      if (f("allday").checked) { lastTimes.start = f("start").value || lastTimes.start; lastTimes.end = f("end").value || lastTimes.end; }
      else { f("start").value = f("start").value || lastTimes.start; f("end").value = f("end").value || lastTimes.end; prevStart = f("start").value; }
      timedUI();
    };
    let prevStart = f("start").value;
    f("start").oninput = () => {
      const s = f("start").value, e = f("end").value;
      if (s && prevStart && e) { const d = U.toMin(e) - U.toMin(prevStart); if (d > 0) f("end").value = U.toHHMM(Math.min(U.toMin(s) + d, 23 * 60 + 59)); }
      else if (s && !e) f("end").value = U.toHHMM(U.toMin(s) + 60);
      prevStart = s; timedUI();
    };
    f("end").oninput = timedUI;
    $$("[data-dur]", B).forEach((b) => (b.onclick = () => { const s = f("start").value || "09:00"; f("start").value = s; prevStart = s; f("end").value = U.toHHMM(Math.min(U.toMin(s) + +b.dataset.dur, 23 * 60 + 59)); timedUI(); }));
    f("date").oninput = () => {
      if (!stayTouched && f("date").value) { const s = App.q.stayForDate(plan, f("date").value); f("stay").value = s?.id || ""; }
      timedUI();
    };
    f("stay").onchange = () => { stayTouched = true; setKind(kind); };

    // Location + travel places
    const curStay = () => App.q.stay(plan, f("stay").value);
    const near = () => lnglat(loc) || lnglat(curStay()) || lnglat(fromV) || null;
    function localPlaces() {
      const s = curStay(), out = [], seen = new Set();
      const add = (p) => { const k = (p.name || "").toLowerCase(); if (!k || seen.has(k) || p.lat == null || p.lng == null) return; seen.add(k); out.push(p); };
      if (s && s.lat != null) add({ name: s.hotel?.name || s.name, label: s.hotel ? `Your hotel in ${s.name}` : `Stop · ${s.name}`, lat: s.hotel?.lat ?? s.lat, lng: s.hotel?.lng ?? s.lng, icon: "🏨" });
      const g = App.data.guideFor(s);
      (g?.places || []).forEach((p) => add({ name: p.name, label: [p.category, s.name].filter(Boolean).join(" · "), lat: p.lat, lng: p.lng, icon: CAT_ICON[p.category] || "📍" }));
      (g?.food || []).forEach((p) => add({ name: p.name, label: [p.cuisine, p.area || s.name].filter(Boolean).join(" · "), lat: p.lat, lng: p.lng, icon: "🍜" }));
      (g?.neighborhoods || []).forEach((p) => add({ name: p.name, label: `Neighborhood · ${s.name}`, lat: p.lat, lng: p.lng, icon: "🏘️" }));
      plan.events.forEach((e) => { if (e.location && e.lat != null && e.kind !== "travel") add({ name: e.location, label: `In your plan · ${e.title}`, lat: e.lat, lng: e.lng, icon: U.eventIcon(e) }); });
      plan.stays.forEach((x) => add({ name: x.name, label: `Stop · ${U.fmtRange(x.checkin, x.checkout)}`, lat: x.lat, lng: x.lng, icon: "🛏️" }));
      return out;
    }
    function geoLine(key, o) {
      const g = $(`[data-geo="${key}"]`, B); if (!g) return;
      g.textContent = o?.name ? (o.lat != null ? "📍 On the map" : "Not on the map: pick a suggestion to pin it") : "";
      g.classList.toggle("warn", !!o?.name && o.lat == null);
    }
    function bindPlace(id, obj, key, setObj) {
      const input = $("#" + id, B);
      attachPlace(input, { near, local: () => { const q = input.value.trim().toLowerCase(); return localPlaces().filter((x) => x.name.toLowerCase().includes(q)); }, onPick: (p) => { setObj({ name: p.name, lat: p.lat, lng: p.lng }); geoLine(key, { name: p.name, lat: p.lat }); updateTitlePh(); } });
      input.addEventListener("input", () => { const cur = getObj(key); setObj({ name: input.value, lat: cur && cur.name === input.value ? cur.lat : null, lng: cur && cur.name === input.value ? cur.lng : null }); geoLine(key, getObj(key)); updateTitlePh(); });
      geoLine(key, obj);
    }
    const getObj = (k) => (k === "loc" ? loc : k === "from" ? fromV : toV);
    bindPlace("ed-ev-loc", loc, "loc", (o) => Object.assign(loc, o));
    bindPlace("ed-ev-from", fromV, "from", (o) => (fromV = o));
    bindPlace("ed-ev-to", toV, "to", (o) => { toV = o; });
    $('[data-a="swap"]', B).onclick = () => { [fromV, toV] = [toV, fromV]; $("#ed-ev-from", B).value = fromV?.name || ""; $("#ed-ev-to", B).value = toV?.name || ""; geoLine("from", fromV); geoLine("to", toV); updateTitlePh(); };

    // Cost
    function costTxt() {
      const v = parseFloat(f("cost").value), per = segVal(B, "per") === "pp", n = plan.people;
      $("[data-cost-txt]", B).textContent = v > 0 && n > 1 ? (per ? `${U.money(v * n)} total for ${plural(n, "person", "people")}` : `≈ ${U.money(v / n, { cents: true })} per person`) : "";
    }
    f("cost").oninput = costTxt;
    wireSegs(B, (name) => { if (name === "per") costTxt(); if (name === "mode") updateTitlePh(); });

    // Links
    function renderLinks(focusLast) {
      const host = $(".ed-links", B);
      host.innerHTML = links.map((l, i) => `<div class="ed-link-row" data-i="${i}"><input class="tb-input" name="ll" placeholder="Label" value="${esc(l.label || "")}" aria-label="Link label"><input class="tb-input" name="lu" type="url" placeholder="https://…" value="${esc(l.url || "")}" aria-label="Link URL">
        ${l.url ? `<a class="tb-icon-btn" href="${esc(normUrl(l.url))}" target="_blank" rel="noopener" aria-label="Open link">↗</a>` : ""}<button type="button" class="tb-icon-btn" data-rm aria-label="Remove link">✕</button></div>`).join("");
      $$(".ed-link-row", host).forEach((r) => {
        const i = +r.dataset.i;
        $('[name="ll"]', r).oninput = (e) => (links[i].label = e.target.value);
        $('[name="lu"]', r).oninput = (e) => (links[i].url = e.target.value);
        $("[data-rm]", r).onclick = () => { links.splice(i, 1); renderLinks(); $('[data-a="addlink"]', B).focus(); };
      });
      if (focusLast) $(".ed-link-row:last-child [name=ll]", host)?.focus();
    }
    $('[data-a="addlink"]', B).onclick = () => { links.push({ label: "", url: "" }); renderLinks(true); };
    renderLinks();

    f("title").oninput = () => $('[data-err="title"]', B).classList.remove("show");
    setKind(kind); timedUI(); costTxt();

    // Read the form
    function collect() {
      const title = f("title").value.trim() || (kind === "travel" && toV?.name ? travelTitle(segVal(B, "mode"), toV) : "");
      const allday = f("allday").checked;
      const start = allday ? null : f("start").value || null, end = allday ? null : f("end").value || null;
      const usd = parseFloat(f("cost").value);
      const travel = kind === "travel";
      const fr = travel && fromV?.name?.trim() ? { name: fromV.name.trim(), lat: fromV.lat ?? null, lng: fromV.lng ?? null } : null;
      const tt = travel && toV?.name?.trim() ? { name: toV.name.trim(), lat: toV.lat ?? null, lng: toV.lng ?? null } : null;
      const out = {
        kind, title, date: f("date").value || null, start, end: start ? end || U.toHHMM(U.toMin(start) + 60) : null,
        stayId: f("stay").value || null,
        mode: travel ? segVal(B, "mode") : null, from: fr, to: tt, intercity: travel ? f("intercity").checked : false,
        location: travel ? fr?.name || "" : loc.name.trim(), lat: travel ? fr?.lat ?? null : loc.name.trim() ? loc.lat : null, lng: travel ? fr?.lng ?? null : loc.name.trim() ? loc.lng : null,
        cost: usd > 0 ? { usd: Math.round(usd * 100) / 100, perPerson: segVal(B, "per") === "pp", ...(cost?.label && cost.usd === usd ? { label: cost.label } : {}) } : null,
        status: segVal(B, "status") || "planned", optional: f("optional").checked, notes: f("notes").value,
        links: links.filter((l) => l.url.trim()).map((l) => ({ label: l.label.trim() || (() => { try { return new URL(normUrl(l.url)).hostname.replace(/^www\./, ""); } catch (_) { return "Link"; } })(), url: normUrl(l.url) })),
      };
      return out;
    }
    function check(data) {
      let ok = true;
      if (!data.title) { $('[data-err="title"]', B).classList.add("show"); f("title").focus(); ok = false; }
      if (data.start && f("end").value && U.toMin(f("end").value) <= U.toMin(data.start)) { $('[data-err="time"]', B).classList.add("show"); if (ok) f("end").focus(); ok = false; }
      return ok;
    }
    const ghostOf = (sg) => ({ ...App.model.normalizeEvent({ ...U.clone(sg.data || {}) }), id: "sug:" + sg.id, _sug: sg, _ghost: sg.type === "add_event" ? "add" : "move" });
    function saveDirect() {
      const data = collect(); if (!check(data)) return;
      let saved;
      if (existing) { App.store.updateEvent(plan.id, ev.id, data, "edit event"); saved = App.store.get(plan.id)?.events.find((e) => e.id === ev.id); App.ui.toast("Event saved", { action: { label: "Undo", fn: () => App.store.undo() } }); }
      else { saved = App.store.addEvent(plan.id, { ...ev, ...data, id: undefined }, "add event"); App.ui.toast(`Added “${data.title}”`, { action: { label: "Undo", fn: () => App.store.undo() } }); }
      finish(saved || null); m.close();
    }
    function saveSuggestion() {
      const data = collect(); if (!check(data)) return;
      const message = why?.value || "";
      if (sug) { // the author edits their own open suggestion
        const live = (App.store.get(plan.id)?.suggestions || []).find((x) => x.id === sug.id) || sug;
        let patchData;
        if (sug.type === "add_event") patchData = { ...live.data, ...data };
        else {
          const base = App.store.get(plan.id)?.events.find((e) => e.id === sug.targetId) || sug.before || {};
          patchData = patchOf(base, data);
          if (!Object.keys(patchData).length) { why?.note("That's the same as the current plan. Change something, or withdraw the suggestion."); return; }
        }
        G().editSuggestion(plan.id, sug.id, { data: patchData, message });
        App.ui.toast("Suggestion updated");
        finish(ghostOf({ ...live, data: patchData })); m.close(); return;
      }
      let s;
      if (existing) {
        const patch = patchOf(orig, data);
        if (!Object.keys(patch).length) { why?.note("Nothing changed yet. Edit a field above, then suggest it."); f("title").focus(); return; }
        s = G().suggest(plan.id, { type: "edit_event", targetId: ev.id, data: patch, message });
        sentToast(s, `Suggested a change to “${orig.title}”`);
      } else {
        const { id: _id, _sug, _ghost, ...rest } = ev;
        s = G().suggest(plan.id, { type: "add_event", data: { ...rest, ...data }, message });
        sentToast(s, `Suggested “${data.title}” to the group`);
      }
      finish(ghostOf(s)); m.close();
    }
    async function onDelete() {
      if (compose) {
        const s = G().suggest(plan.id, { type: "remove_event", targetId: ev.id, message: why?.value || "" });
        finish(null); m.close();
        return sentToast(s, `Suggested removing “${orig.title}”`);
      }
      if (!(await ask(`Delete “${ev.title}”?`, { title: "Delete event", ok: "Delete", danger: true }))) return;
      App.store.deleteEvent(plan.id, ev.id);
      finish(null); m.close();
      App.ui.toast("Event deleted", { action: { label: "Undo", fn: () => App.store.undo() } });
    }
    m.foot.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a; if (!a) return;
      if (a === "cancel") return m.close();
      if (a === "save") return compose || sug ? saveSuggestion() : saveDirect();
      if (a === "suggest-instead") return setCompose(true);
      if (a === "delete") return onDelete();
      if (a === "dup") {
        const data = collect(); if (!check(data)) return;
        const copy = App.store.addEvent(plan.id, { ...ev, ...data, id: undefined, title: data.title + " (copy)" }, "duplicate event");
        finish(copy); m.close();
        return App.ui.toast("Event duplicated", { action: { label: "Open", fn: () => openEvent(plan.id, copy) } });
      }
      if (a === "withdraw") { G().withdraw(plan.id, sug.id); finish(null); m.close(); return App.ui.toast("Suggestion withdrawn", { action: { label: "Undo", fn: () => App.store.undo() } }); }
      if (a === "vote-up" || a === "vote-down") { G().vote(plan.id, sug.id, a === "vote-up" ? 1 : -1); return renderFoot(); }
      if (a === "accept") {
        const ok = G().accept(plan.id, sug.id); finish(null); m.close();
        return ok ? App.ui.toast(`Accepted ${sugAuthor?.name || "their"}'s suggestion`, { action: { label: "Undo", fn: () => App.store.undo() } }) : App.ui.toast("Couldn't apply that suggestion: the item changed");
      }
    });
    if (readOnly) {
      $$("input, select, textarea, button", B).forEach((x) => { if (!x.closest(".ed-sugnotes")) x.disabled = true; });
      $(".ed-add-link", B)?.setAttribute("hidden", "");
    }
    if (!readOnly) focusFirst(B); else requestAnimationFrame(() => $('[data-a="cancel"]', m.foot)?.focus());
    if (existing) requestAnimationFrame(() => { const t = f("title"); t.setSelectionRange(t.value.length, t.value.length); });
  }

  // ───────────────────────────── Shortcuts ─────────────────────────────
  App.on("boot", () => {
    // "e" opens plan settings unless another module already uses "e" in the current view.
    setTimeout(() => {
      if (!App.ui?.shortcut) return;
      const mine = (e) => {
        const other = App.ui.shortcuts().find((s) => s.key === "e" && s.fn !== mine && (!s.view || s.view === App.shell?.current));
        if (other) return other.fn(e);
        const p = App.store.active(); if (p) editPlan(p.id);
      };
      if (!App.ui.shortcuts().some((s) => s.key === "e" && !s.view)) App.ui.shortcut("e", mine, "Plan settings");
    }, 0);
  });

  App.editor = { newPlan, editPlan, editStops, addStop, openEvent, confirm: ask };
})();
