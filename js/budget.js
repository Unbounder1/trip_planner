/* Tripboard budget view: trip cost summary, category breakdown, per-day spending chart, Chase Sapphire Reserve
 * credits, editable extras and a sortable line-item table with CSV export.
 *
 * Public API: App.budget.compute(plan, {estimate}) → { items, total, perPerson, byCat, byDay, lodging, credits, ... }
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;

  // ───────────── Categories ─────────────
  const CATS = [
    { id: "lodging", label: "Lodging", icon: "🏨", color: "#1a73e8" },
    { id: "transport", label: "Transport", icon: "🚆", color: "#00897b" },
    { id: "activities", label: "Activities", icon: "📍", color: "#9334e6" },
    { id: "meals", label: "Meals", icon: "🍜", color: "#e37400" },
    { id: "shopping", label: "Shopping", icon: "🛍️", color: "#c2185b" },
    { id: "nightlife", label: "Nightlife", icon: "🌃", color: "#3949ab" },
    { id: "extras", label: "Extras", icon: "➕", color: "#7cb342" },
  ];
  const CAT = Object.fromEntries(CATS.map((c) => [c.id, c]));
  const KIND_CAT = { travel: "transport", lodging: "lodging", meal: "meals", shopping: "shopping", nightlife: "nightlife", activity: "activities", free: "activities", note: "activities" };

  const pref = (k, d) => App.store.prefs()?.[k] ?? d;
  const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);
  const median = (arr) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  // ───────────── Pure computation ─────────────
  function hotelTotal(h, nights) {
    if (!h) return null;
    if (h.total != null && !isNaN(h.total)) return +h.total;
    if (h.totalUsd != null) return +h.totalUsd;
    const pn = h.pn ?? h.perNightUsd;
    return pn != null && nights ? pn * nights : null;
  }

  function lodgingFor(plan, stay, mode) {
    const nights = App.q.nights(stay);
    const base = { stay, nights, hotel: null, perRoom: null, total: null, status: "none" };
    if (stay.hotel) {
      const per = hotelTotal(stay.hotel, nights);
      return { ...base, hotel: stay.hotel, perRoom: per, total: per != null ? per * plan.rooms : null, status: per != null ? "picked" : "unpriced" };
    }
    const priced = App.data.hotelsFor(stay).filter((h) => h.totalUsd != null && h.totalUsd > 0);
    if (!priced.length) return base;
    let h;
    if (mode === "median") {
      const m = median(priced.map((x) => x.totalUsd));
      h = priced.reduce((a, b) => (Math.abs(b.totalUsd - m) < Math.abs(a.totalUsd - m) ? b : a));
      return { ...base, hotel: h, perRoom: m, total: m * plan.rooms, status: "estimate", count: priced.length };
    }
    h = priced.reduce((a, b) => (b.totalUsd < a.totalUsd ? b : a));
    return { ...base, hotel: h, perRoom: h.totalUsd, total: h.totalUsd * plan.rooms, status: "estimate", count: priced.length };
  }

  function compute(plan, { estimate = pref("budget.estimate", "median"), cards = pref("budget.cards", 1) } = {}) {
    const people = plan.people, days = App.q.days(plan);
    const items = [];
    // Lodging
    const lodging = plan.stays.map((s) => lodgingFor(plan, s, estimate));
    lodging.forEach((l) => {
      if (l.total == null) return;
      items.push({ key: "stay:" + l.stay.id, date: l.stay.checkin, endDate: l.stay.checkout, label: `${l.hotel?.name || "Hotel"} · ${l.stay.name}`, cat: "lodging", total: l.total, pp: l.total / people, estimate: l.status === "estimate", stayId: l.stay.id,
        note: `${l.nights} night${l.nights === 1 ? "" : "s"} × ${plan.rooms} room${plan.rooms === 1 ? "" : "s"}${l.status === "estimate" ? ` · ${estimate} estimate` : ""}` });
    });
    // Events (explicit prices, plus research ticket prices for sights that have none)
    const evc = eventCosts(plan);
    const optionalSkipped = evc.optionalSkipped;
    evc.lines.forEach(({ e, usd, perPerson, estimate, label }) => {
      const total = perPerson ? usd * people : usd;
      items.push({ key: "ev:" + e.id, date: e.date, label: e.title, cat: KIND_CAT[e.kind] || "activities", total, pp: total / people, eventId: e.id, estimate,
        note: estimate ? `≈ ${fmtUsd(usd)} pp · ticket price from research` : perPerson ? `${U.money(usd)} pp${label ? ` (${label})` : ""}` : `${U.money(usd)} for the group${label ? ` (${label})` : ""}` });
    });
    // Extras
    (plan.budgetExtras || []).forEach((x) => {
      const usd = +x.usd || 0;
      const total = x.perPerson ? usd * people : usd;
      items.push({ key: "x:" + x.id, date: null, label: x.label || "Extra", cat: "extras", total, pp: total / people, extraId: x.id, note: x.perPerson ? `${U.money(usd)} pp` : "group" });
    });

    const byCat = Object.fromEntries(CATS.map((c) => [c.id, { total: 0, count: 0 }]));
    items.forEach((i) => { byCat[i.cat].total += i.total; byCat[i.cat].count++; });
    const total = items.reduce((a, i) => a + i.total, 0);

    // Per day (lodging spread across its nights; extras + undated items are listed separately)
    const byDay = days.map((iso) => ({ iso, cats: {}, total: 0 }));
    const dayIdx = Object.fromEntries(days.map((d, i) => [d, i]));
    let undated = 0;
    const addDay = (iso, cat, v) => { const i = dayIdx[iso]; if (i == null) { undated += v; return; } byDay[i].cats[cat] = (byDay[i].cats[cat] || 0) + v; byDay[i].total += v; };
    items.forEach((it) => {
      if (it.cat === "lodging" && it.endDate && it.date && it.endDate > it.date) {
        const nights = U.daysBetween(it.date, it.endDate);
        U.dateRange(it.date, U.addDays(it.endDate, -1)).forEach((d) => addDay(d, "lodging", it.total / nights));
      } else if (it.date) addDay(it.date, it.cat, it.total);
      else undated += it.total;
    });

    const credits = chaseCredits(plan, lodging, Math.max(0, Math.min(10, +cards || 0)));
    const nights = days.length ? Math.max(0, days.length - 1) : 0;
    return { plan, people, rooms: plan.rooms, items, total, perPerson: total / people, byCat, byDay, undated, lodging, credits, nights, days,
      perDay: days.length ? total / days.length : 0, estimates: lodging.filter((l) => l.status === "estimate").length, missing: lodging.filter((l) => l.status === "none" || l.status === "unpriced"), optionalSkipped,
      afterCredits: total - credits.total };
  }

  /* Chase Sapphire Reserve hotel credits on the current picks.
     The Edit: up to $250 per booking, max $500/yr per card; select-hotels credit: $250/yr per card. Both need 2+ nights, prepaid via Chase Travel.
     With several cardholders, each can book some of the rooms as their own booking. */
  function chaseCredits(plan, lodging, cards) {
    const flagged = plan.stays.some((s) => s.hotel?.theEdit || s.hotel?.selectHotelCredit) || plan.stays.some((s) => App.data.hotelsFor(s).some((h) => h.theEdit || h.selectHotelCredit));
    const out = { show: flagged, cards, edit: 0, select: 0, total: 0, editBookings: [], selectBookings: [], eligibleStays: [], points: 0, boosts: [] };
    if (!flagged) return out;
    out.eligibleStays = plan.stays.filter((s) => App.q.nights(s) >= 2);
    const editB = [], selB = [];
    lodging.forEach((l) => {
      if (l.status !== "picked" || !l.total) return;
      out.points += Math.round(l.total * 8);
      if (l.hotel.pointsBoost) out.boosts.push({ stay: l.stay, hotel: l.hotel });
      if (l.nights < 2 || !cards) return;
      const nb = Math.max(1, Math.min(plan.rooms, cards)), each = l.total / nb;
      for (let i = 0; i < nb; i++) {
        if (l.hotel.theEdit) editB.push({ stay: l.stay, hotel: l.hotel, cost: each, credit: Math.min(250, each) });
        if (l.hotel.selectHotelCredit) selB.push({ stay: l.stay, hotel: l.hotel, cost: each, credit: Math.min(250, each) });
      }
    });
    editB.sort((a, b) => b.credit - a.credit);
    selB.sort((a, b) => b.credit - a.credit);
    out.editBookings = editB.slice(0, 2 * cards);
    out.selectBookings = selB.slice(0, cards);
    out.edit = Math.min(500 * cards, out.editBookings.reduce((a, b) => a + b.credit, 0));
    out.select = out.selectBookings.reduce((a, b) => a + b.credit, 0);
    out.total = out.edit + out.select;
    return out;
  }

  // ───────────── Event costs ─────────────
  const fmtUsd = (n) => U.money(n, { cents: n < 10 && n % 1 !== 0 });
  let actIdx = null;
  function activityPrice(aid) {
    if (!actIdx) { const list = App.data.activities?.activities || []; if (!list.length) return null; actIdx = Object.fromEntries(list.map((a) => [a.id, a])); }
    const v = +actIdx[aid]?.priceAdultUsd;
    return v > 0 ? v : null;
  }
  /** Costed events: explicit `cost`, or (if no cost was entered) the research ticket price for a known sight.
   *  A research ticket is counted once per sight (e.g. a multi-day park pass covers repeat visits). */
  function eventCosts(plan) {
    const lines = [], seen = new Set();
    let optionalSkipped = 0;
    [...plan.events].sort(App.q.cmpEvents).forEach((e) => {
      const usd = +e.cost?.usd;
      if (usd) { if (e.optional) { optionalSkipped++; return; } lines.push({ e, usd, perPerson: !!e.cost.perPerson, estimate: false, label: e.cost.label }); return; }
      if (e.cost || e.optional || e.status === "idea" || !e.date) return; // cost 0 = free on purpose
      const aid = e.ref?.aid, price = aid && activityPrice(aid);
      if (!price || seen.has(aid)) return;
      seen.add(aid);
      lines.push({ e, usd: price, perPerson: true, estimate: true });
    });
    return { lines, optionalSkipped };
  }

  // ───────────── Group: who pays what ─────────────
  const G = () => App.group;
  const members = (plan) => G()?.members(plan) || [];
  const rsvp = (e, id) => G()?.rsvpOf(e, id) || "going";

  /** Every cost line with each member's share. Lodging + shared extras split evenly; event costs only among people going ("maybe" counts). */
  function costLines(plan, { estimate = pref("budget.estimate", "median") } = {}) {
    const ids = members(plan).map((m) => m.id), n = ids.length || 1;
    const even = (total) => Object.fromEntries(ids.map((id) => [id, total / n]));
    const lines = [];
    plan.stays.forEach((s) => {
      const l = lodgingFor(plan, s, estimate);
      if (l.total == null) return;
      lines.push({ key: "stay:" + s.id, kind: "stay", refId: s.id, date: s.checkin, cat: "lodging", label: `${l.hotel?.name || "Hotel"} · ${s.name}`, total: l.total, shares: even(l.total), out: [], maybe: [], estimate: l.status === "estimate", paidBy: s.paidBy || null, how: "split evenly" });
    });
    eventCosts(plan).lines.forEach(({ e, usd, perPerson, estimate: est }) => {
      const going = ids.filter((id) => rsvp(e, id) !== "no");
      if (!going.length) return;
      const each = perPerson ? usd : usd / going.length;
      lines.push({ key: "ev:" + e.id, kind: "event", refId: e.id, date: e.date, cat: KIND_CAT[e.kind] || "activities", label: e.title, total: each * going.length,
        shares: Object.fromEntries(going.map((id) => [id, each])), out: ids.filter((id) => !going.includes(id)), maybe: going.filter((id) => rsvp(e, id) === "maybe"),
        wouldPay: perPerson ? usd : usd / (going.length + 1), estimate: est, paidBy: e.paidBy || null, how: perPerson ? `${fmtUsd(usd)} each` : `${U.money(usd)} shared by ${going.length}` });
    });
    (plan.budgetExtras || []).forEach((x) => {
      const usd = +x.usd || 0; if (!usd) return;
      const shares = x.perPerson ? Object.fromEntries(ids.map((id) => [id, usd])) : even(usd);
      lines.push({ key: "x:" + x.id, kind: "extra", refId: x.id, date: null, cat: "extras", label: x.label || "Extra", total: usd * (x.perPerson ? ids.length : 1), shares, out: [], maybe: [], estimate: false, paidBy: x.paidBy || null, how: x.perPerson ? `${U.money(usd)} each` : "split evenly" });
    });
    return lines;
  }

  /** Per-member totals: [{ memberId, member, total, byCat, items: [{label, usd, cat, date, maybe, estimate}], maybe: [], skipped: [{label, usd}] }] */
  function split(plan, opts = {}) {
    if (!plan) return [];
    const lines = opts.lines || costLines(plan, opts);
    return members(plan).map((m) => {
      const r = { memberId: m.id, member: m, total: 0, byCat: Object.fromEntries(CATS.map((c) => [c.id, 0])), items: [], maybe: [], skipped: [] };
      lines.forEach((l) => {
        const v = l.shares[m.id];
        if (v > 0) {
          const it = { key: l.key, kind: l.kind, refId: l.refId, label: l.label, usd: v, cat: l.cat, date: l.date, maybe: l.maybe.includes(m.id), estimate: l.estimate };
          r.total += v; r.byCat[l.cat] += v; r.items.push(it);
          if (it.maybe) r.maybe.push(it);
        } else if (l.out.includes(m.id)) r.skipped.push({ key: l.key, label: l.label, usd: l.wouldPay || 0, refId: l.refId });
      });
      return r;
    });
  }

  /** Apply one suggestion to a throwaway copy of the plan (for "what would it cost"). Returns null if it can't change costs. */
  function applyHypo(p, s) {
    const ev = (id) => p.events.find((e) => e.id === id), sy = (id) => p.stays.find((x) => x.id === id);
    switch (s.type) {
      case "add_event": p.events.push(App.model.normalizeEvent({ ...U.clone(s.data || {}), id: "sug:" + s.id })); return true;
      case "edit_event": { const e = ev(s.targetId); if (!e) return false; Object.assign(e, U.clone(s.data || {})); return true; }
      case "remove_event": { const n = p.events.length; p.events = p.events.filter((e) => e.id !== s.targetId); return n !== p.events.length; }
      case "hotel": { const x = sy(s.targetId); if (!x) return false; x.hotel = s.data ? U.pickHotelFields(s.data) : null; return true; }
      case "add_stop": p.stays.push(App.model.normalizeStay({ ...U.clone(s.data || {}), id: "sug:" + s.id }, p.stays.length)); return true;
      case "edit_stop": { const x = sy(s.targetId); if (!x) return false; Object.assign(x, U.clone(s.data || {})); return true; }
      case "remove_stop": { const n = p.stays.length; p.stays = p.stays.filter((x) => x.id !== s.targetId); return n !== p.stays.length; }
      default: return false;
    }
  }
  /** Cost effect of each open suggestion: [{ s, title, author, deltas: {memberId: usd} }] plus `all` (every suggestion accepted). */
  function suggestionEffects(plan, base = split(plan)) {
    const baseBy = Object.fromEntries(base.map((r) => [r.memberId, r.total]));
    const diff = (sp) => { const d = {}; sp.forEach((r) => { const v = r.total - (baseBy[r.memberId] || 0); if (Math.abs(v) >= 0.5) d[r.memberId] = v; }); return d; };
    const open = G()?.open(plan) || [];
    const list = [];
    const allPlan = U.clone(plan);
    open.forEach((s) => {
      const p = U.clone(plan);
      let ok = false;
      try { ok = applyHypo(p, s); applyHypo(allPlan, s); } catch (e) { ok = false; }
      if (!ok) return;
      const deltas = diff(split(p));
      if (Object.keys(deltas).length) list.push({ s, title: G().describe(plan, s).title, author: G().member(plan, s.authorId), deltas });
    });
    return { list, all: list.length ? diff(split(allPlan)) : {}, openCount: open.length };
  }

  /** Settle up: balances from recorded payers and the fewest transfers to even out. */
  function settle(plan) {
    const lines = costLines(plan), ms = members(plan);
    const bal = Object.fromEntries(ms.map((m) => [m.id, 0]));
    const paid = lines.filter((l) => l.paidBy && bal[l.paidBy] != null);
    paid.forEach((l) => { bal[l.paidBy] += l.total; Object.entries(l.shares).forEach(([id, v]) => { if (bal[id] != null) bal[id] -= v; }); });
    const cred = ms.filter((m) => bal[m.id] > 0.5).map((m) => ({ id: m.id, v: bal[m.id] })).sort((a, b) => b.v - a.v);
    const debt = ms.filter((m) => bal[m.id] < -0.5).map((m) => ({ id: m.id, v: -bal[m.id] })).sort((a, b) => b.v - a.v);
    const transfers = [];
    let i = 0, j = 0;
    while (i < debt.length && j < cred.length) {
      const amt = Math.min(debt[i].v, cred[j].v);
      if (amt >= 0.5) transfers.push({ from: debt[i].id, to: cred[j].id, usd: amt });
      debt[i].v -= amt; cred[j].v -= amt;
      if (debt[i].v < 0.5) i++;
      if (cred[j].v < 0.5) j++;
    }
    return { lines, paid, bal, transfers, paidTotal: paid.reduce((a, l) => a + l.total, 0), total: lines.reduce((a, l) => a + l.total, 0) };
  }

  // ───────────── View ─────────────
  const st = { el: null, plan: null, visible: false, dirty: true, sort: { key: "date", dir: 1 }, filter: "", catFilter: "", focusExtra: null, open: { lodging: true, extras: true } };

  App.views.register("budget", {
    title: "Budget", icon: "💰", order: 5, key: "b",
    mount(el, plan) {
      st.el = el; st.plan = plan;
      el.classList.add("bd-view");
      el.addEventListener("click", onClick);
      el.addEventListener("change", onChange);
      el.addEventListener("input", onInput);
      el.addEventListener("keydown", onKey);
      el.addEventListener("mouseover", onHover);
      el.addEventListener("mouseleave", hideTip);
      el.addEventListener("focusin", onHover);
      el.addEventListener("focusout", hideTip);
    },
    show(args, plan) { st.visible = true; st.plan = plan; render(); },
    hide() { st.visible = false; hideTip(); },
    refresh(plan) {
      st.plan = plan; st.dirty = true;
      if (!st.visible) return;
      // Edits from the extras editor: wait for focus to move (Tab) so it can be restored after re-rendering.
      if (st.deferRender) { st.deferRender = false; setTimeout(render, 0); } else render();
    },
  });

  let model = null;
  function render() {
    const el = st.el; if (!el) return;
    const plan = st.plan = App.store.active();
    if (!plan) {
      el.innerHTML = `<div class="tb-empty"><div class="big">💰</div><h3>No trip to budget yet</h3><p class="tb-muted">Create a plan and Tripboard will add up hotels, transport, tickets and extras for you.</p><button class="tb-btn primary" data-act="new-plan">＋ New plan</button></div>`;
      return;
    }
    const scroll = el.scrollTop;
    const fa = document.activeElement, fx = fa && el.contains(fa) && fa.closest("[data-extra]") ? { x: fa.closest("[data-extra]").dataset.extra, f: fa.dataset.f } : null;
    model = compute(plan);
    const m = model;
    const hasAny = m.items.length > 0 || plan.stays.length > 0;
    el.innerHTML = `<div class="bd-wrap">
      ${header(m)}
      ${summary(m)}
      ${groupSection(m)}
      ${!hasAny ? emptyBlock(plan) : `
      <div class="bd-grid">
        <section class="tb-card bd-card bd-charts" aria-labelledby="bd-ch-h">
          <div class="bd-card-head"><h2 id="bd-ch-h">Where the money goes</h2></div>
          ${m.total > 0 ? `<div class="bd-donut-row">${donut(m)}${legend(m)}</div>${dayChart(m)}` : `<p class="tb-muted bd-pad">No costs yet. Pick hotels on the map or add prices to events to see charts.</p>`}
        </section>
        ${m.credits.show ? csrPanel(m) : tipsPanel(m)}
      </div>`}
      ${breakdown(m)}
      ${hasAny ? lineItems(m) : ""}
    </div>`;
    el.scrollTop = scroll;
    if (fx?.f) { const inp = $(`[data-extra="${fx.x}"] [data-f="${fx.f}"]`, el); if (inp) { inp.focus(); inp.select?.(); } }
    if (st.focusExtra) { const inp = $(`[data-extra="${st.focusExtra}"] input[data-f="label"]`, el); st.focusExtra = null; if (inp) { inp.focus(); inp.select(); } }
    st.dirty = false;
  }

  function header(m) {
    const p = m.plan;
    return `<header class="bd-head">
      <div><h1>Budget</h1><p class="tb-muted">${esc(p.emoji || "🧳")} ${esc(p.name)} · ${esc(U.fmtRange(p.startDate, p.endDate))}</p></div>
      <div class="bd-head-actions">
        <button class="tb-btn sm" data-act="add-extra">＋ Add expense</button>
        <button class="tb-btn sm" data-act="csv" ${m.items.length ? "" : "disabled"}>⤓ Export CSV</button>
      </div></header>`;
  }

  function summary(m) {
    const p = m.plan, credits = m.credits.total;
    const card = (label, value, sub, cls = "") => `<div class="tb-card bd-stat ${cls}"><div class="lbl">${label}</div><div class="val">${value}</div><div class="sub">${sub}</div></div>`;
    return `<div class="bd-stats" role="group" aria-label="Trip cost summary">
      ${card("Total trip cost", U.money(m.total), credits ? `<span class="bd-green">${U.money(m.afterCredits)} after ${U.money(credits)} card credits</span>` : m.estimates ? `incl. ${m.estimates} hotel estimate${m.estimates > 1 ? "s" : ""}` : "for the whole group", "main")}
      ${card("Per person", U.money(m.perPerson), credits ? `<span class="bd-green">${U.money(m.afterCredits / m.people)} after credits</span>` : `split ${m.people} way${m.people > 1 ? "s" : ""}`)}
      ${card("Per day", U.money(m.perDay), m.days.length ? `${U.money(m.perDay / m.people)} per person · ${m.days.length} days` : "no dates yet")}
      ${card("Nights", String(m.nights), `${p.stays.length} stop${p.stays.length === 1 ? "" : "s"}`)}
      <div class="bd-group-note"><span>👥 ${p.people} ${p.people === 1 ? "person" : "people"}, ${p.rooms} room${p.rooms === 1 ? "" : "s"}</span> <button class="tb-btn ghost sm" data-act="edit-plan">Change</button></div>
    </div>`;
  }

  // ───────────── Who pays what (group) ─────────────
  const firstName = (m) => esc(m?.name || "Someone");
  const listNames = (arr, max = 2) => { const a = arr.slice(0, max).map((x) => esc(x)); const more = arr.length - a.length; return a.join(", ") + (more > 0 ? ` +${more} more` : ""); };
  const signed = (v) => (v > 0 ? "+" : "−") + U.money(Math.abs(v)).replace("−", "");

  function groupSection(m) {
    const p = m.plan, ms = members(p);
    if (!G() || !ms.length) return "";
    if (ms.length < 2) {
      return `<div class="tb-card bd-solo"><span class="bd-solo-ic" aria-hidden="true">👥</span><div><b>Travelling with friends?</b><span class="tb-muted">Add people to see who pays what, including who's skipping which activities.</span></div><button class="tb-btn sm" data-act="add-person">＋ Add a person</button></div>`;
    }
    return peopleCard(m) + settleCard(m);
  }

  const rsvpSel = (evId, memberId, cur, name) => `<select class="bd-rsvp ${cur}" data-rsvp="${esc(evId)}" data-m="${esc(memberId)}" aria-label="Is ${esc(name)} going?">${[["going", "Going"], ["maybe", "Maybe"], ["no", "Not going"]].map(([v, l]) => `<option value="${v}" ${v === cur ? "selected" : ""}>${l}</option>`).join("")}</select>`;
  function fxPhrase(s, title) {
    const d = s.data || {}, b = s.before || {};
    if (s.type === "add_event") return `if ${d.title || "it"} is accepted`;
    if (s.type === "remove_event") return `if ${b.title || "it"} is dropped`;
    if (s.type === "edit_event") return `if the ${b.title || "item"} change is accepted`;
    return `if “${title}” is accepted`;
  }

  function peopleCard(m) {
    const p = m.plan, Gx = G(), meId = Gx.meId(p), ms = members(p);
    const lines = costLines(p);
    const rows = split(p, { lines });
    const max = Math.max(1, ...rows.map((r) => r.total));
    const showFx = !!pref("budget.sugEffect", false);
    const openN = Gx.open(p).length;
    const fx = showFx && openN ? suggestionEffects(p, rows) : null;
    const fam = Gx.family(p).length;
    const sum = rows.reduce((a, r) => a + r.total, 0);
    const usedCats = CATS.filter((c) => rows.some((r) => r.byCat[c.id] > 0));
    // "Me" first, then by name order in the group
    const ordered = [...rows].sort((a, b) => (b.memberId === meId) - (a.memberId === meId));

    const personRow = (r) => {
      const mem = r.member, isMe = r.memberId === meId, open = !!st.openPeople?.[r.memberId];
      const diff = max - r.total;
      const why = [];
      if (diff >= 0.5) why.push(r.skipped.length ? `Pays ${U.money(diff)} less: skipping ${listNames(r.skipped.map((s) => s.label))}` : `Pays ${U.money(diff)} less`);
      if (r.maybe.length) why.push(`<span class="bd-maybe">Maybe for ${listNames(r.maybe.map((x) => x.label))} (${U.money(r.maybe.reduce((a, x) => a + x.usd, 0))} included)</span>`);
      if (!why.length) why.push(rows.every((x) => Math.abs(x.total - r.total) < 0.5) ? "Same share as everyone" : "Full share: going to everything");
      const bar = usedCats.filter((c) => r.byCat[c.id] > 0).map((c) => `<span style="width:${(r.byCat[c.id] / max) * 100}%;background:${c.color}" title="${esc(c.label)}: ${esc(U.money(r.byCat[c.id]))}"></span>`).join("");
      const mine = fx ? fx.list.filter((x) => !x.uniform && x.deltas[r.memberId]) : [];
      const allD = fx?.all[r.memberId] || 0;
      const fxHtml = fx && mine.length ? `<div class="bd-fx" aria-label="Open suggestions that change ${firstName(mem)}'s share">${mine.map((x) => `<button class="bd-fx-chip" data-sug="${esc(x.s.id)}" style="--c:${esc(x.author?.color || "#1a73e8")}" title="${esc((x.author?.name || "Someone") + " suggested: " + x.title)}">${Gx.avatar(x.author, 16)}<b>${signed(x.deltas[r.memberId])}</b> ${esc(fxPhrase(x.s, x.title))}</button>`).join("")}</div>` : "";
      // Item list (progressive disclosure)
      const byCat = CATS.map((c) => {
        const its = r.items.filter((i) => i.cat === c.id).sort((a, b) => (a.date || "~").localeCompare(b.date || "~"));
        if (!its.length) return "";
        return `<div class="bd-pi-cat"><div class="bd-pi-h"><span class="sw" style="background:${c.color}"></span>${c.icon} ${c.label}<span>${U.money(r.byCat[c.id])}</span></div>
          <ul>${its.map((i) => `<li><span class="d">${i.date ? esc(U.fmtDate(i.date)) : ""}</span><span class="n">${esc(i.label)}${i.estimate ? ` <span class="bd-est-tag">est.</span>` : ""}</span>${i.kind === "event" ? rsvpSel(i.refId, r.memberId, i.maybe ? "maybe" : "going", mem.name) : `<span></span>`}<span class="v">${fmtUsd(i.usd)}</span></li>`).join("")}</ul></div>`;
      }).join("");
      const skipped = r.skipped.length ? `<div class="bd-pi-cat bd-pi-skip"><div class="bd-pi-h">🚫 Skipping<span>−${U.money(r.skipped.reduce((a, s) => a + s.usd, 0))}</span></div><ul>${r.skipped.map((s) => `<li><span class="d"></span><span class="n">${esc(s.label)}</span>${rsvpSel(s.refId, r.memberId, "no", mem.name)}<span class="v">${fmtUsd(s.usd)}</span></li>`).join("")}</ul></div>` : "";
      return `<li class="bd-person ${isMe ? "me" : ""}" style="--c:${esc(mem.color)}">
        <details data-person="${esc(r.memberId)}" ${open ? "open" : ""}><summary>
          ${Gx.avatar(mem, 34)}
          <span class="who"><b>${esc(mem.name)}${isMe ? ` <span class="bd-you">You</span>` : ""}</b><small>${why.join(" · ")}</small></span>
          <span class="bd-pbar" role="img" aria-label="${esc(mem.name)}'s share by category">${bar}</span>
          <span class="amt"><b>${U.money(r.total)}</b>${fx && allD ? `<small class="${allD > 0 ? "up" : "down"}">${U.money(r.total + allD)} if all accepted</small>` : ""}</span>
          <span class="chev" aria-hidden="true">▸</span>
        </summary>
        <div class="bd-pi">${byCat || `<p class="tb-muted">Nothing to pay yet.</p>`}${skipped}</div></details>${fxHtml}</li>`;
    };

    if (fx) fx.list.forEach((x) => { const v = Object.values(x.deltas); x.uniform = v.length === rows.length && v.every((d) => Math.abs(d - v[0]) < 0.5); });
    const shared = fx ? fx.list.filter((x) => x.uniform) : [];
    const fxNote = fx ? (fx.list.length ? (shared.length ? `<div class="bd-fx bd-fx-all"><span class="lbl">Same for everyone:</span>${shared.map((x) => `<button class="bd-fx-chip" data-sug="${esc(x.s.id)}" style="--c:${esc(x.author?.color || "#1a73e8")}" title="${esc((x.author?.name || "Someone") + " suggested: " + x.title)}">${Gx.avatar(x.author, 16)}<b>${signed(Object.values(x.deltas)[0])} each</b> ${esc(fxPhrase(x.s, x.title))}</button>`).join("")}</div>` : "") : `<p class="bd-fx-none tb-muted">None of the ${openN} open suggestion${openN === 1 ? "" : "s"} change${openN === 1 ? "s" : ""} what anyone pays.</p>`) : "";
    const diffTotal = m.total - sum;
    return `<section class="tb-card bd-card bd-people" aria-labelledby="bd-pp-h">
      <div class="bd-card-head"><h2 id="bd-pp-h">Who pays what</h2>
        <div class="bd-pp-tools">
          ${fam > 1 ? `<a class="bd-vlink" href="#/group/compare">Compare costs across ${fam} versions →</a>` : ""}
          ${openN ? `<button class="bd-switch ${showFx ? "on" : ""}" data-act="sug-fx" role="switch" aria-checked="${showFx}"><span class="knob" aria-hidden="true"></span>Show suggestions' effect</button>` : ""}
        </div></div>
      <div class="bd-pp-legend tb-muted">${usedCats.map((c) => `<span><span class="sw" style="background:${c.color}"></span>${c.label}</span>`).join("")}</div>
      ${fxNote}
      <ul class="bd-people-list">${ordered.map(personRow).join("")}</ul>
      <p class="bd-pp-foot tb-muted">Hotels and shared extras are split evenly between ${ms.length}. Tickets and meals are paid by the people going (“maybe” counts as going). ${Math.abs(diffTotal) >= 1 ? `Shares add up to ${U.money(sum)}, ${U.money(Math.abs(diffTotal))} ${diffTotal > 0 ? "less" : "more"} than the trip total because ${diffTotal > 0 ? "some people are skipping things" : "the group has more members than the plan's head count"}.` : ""} Open a person to change what they're going to.</p>
    </section>`;
  }

  function settleCard(m) {
    const p = m.plan, Gx = G(), ms = members(p), meId = Gx.meId(p);
    const s = settle(p);
    const open = !!st.open.settle;
    const nm = (id) => Gx.member(p, id);
    const status = !s.paid.length ? "Track who paid and see who owes whom" : s.transfers.length ? `${s.transfers.length} payment${s.transfers.length === 1 ? "" : "s"} to even up · ${U.money(s.paidTotal)} of ${U.money(s.total)} paid` : `All square · ${U.money(s.paidTotal)} of ${U.money(s.total)} paid`;
    const transfers = !s.paid.length
      ? `<p class="tb-muted bd-settle-empty">Nothing recorded yet. Choose who paid for an item below and Tripboard works out the fewest payments to even everyone out.</p>`
      : s.transfers.length
        ? `<ul class="bd-owes">${s.transfers.map((t) => `<li class="${t.from === meId || t.to === meId ? "me" : ""}">${Gx.avatar(nm(t.from), 24)}<span><b>${firstName(nm(t.from))}</b>${t.from === meId ? " (you)" : ""} pays <b>${firstName(nm(t.to))}</b>${t.to === meId ? " (you)" : ""}</span>${Gx.avatar(nm(t.to), 24)}<b class="amt">${U.money(t.usd)}</b></li>`).join("")}</ul>`
        : `<p class="bd-settle-empty bd-green">✓ Everyone is even on what's been paid so far.</p>`;
    const bal = s.paid.length ? `<div class="bd-bal">${ms.map((mm) => { const v = s.bal[mm.id]; return `<span class="bd-bal-chip" style="--c:${esc(mm.color)}">${Gx.avatar(mm, 18)}${esc(mm.name)} <b class="${v > 0.5 ? "pos" : v < -0.5 ? "neg" : ""}">${Math.abs(v) < 0.5 ? "even" : v > 0 ? "gets " + U.money(v) : "owes " + U.money(-v)}</b></span>`; }).join("")}</div>` : "";
    const opts = (cur) => `<option value="">Not paid yet</option>${ms.map((mm) => `<option value="${esc(mm.id)}" ${cur === mm.id ? "selected" : ""}>${esc(mm.name)}${mm.id === meId ? " (you)" : ""}</option>`).join("")}`;
    const rows = [...s.lines].sort((a, b) => (a.date || "~").localeCompare(b.date || "~")).map((l) => {
      const payer = l.paidBy && nm(l.paidBy);
      return `<li class="${payer ? "paid" : ""}" style="${payer ? `--c:${esc(payer.color)}` : ""}"><span class="d">${l.date ? esc(U.fmtDate(l.date)) : "—"}</span>
        <span class="n">${esc(l.label)}<small>${esc(l.how)}${l.estimate ? " · estimate" : ""}</small></span><span class="v">${U.money(l.total)}</span>
        <span class="by">${payer ? Gx.avatar(payer, 20) : `<span class="bd-nopay" aria-hidden="true"></span>`}<select class="tb-select" data-paid="${esc(l.key)}" aria-label="Who paid for ${esc(l.label)}">${opts(l.paidBy)}</select></span></li>`;
    }).join("");
    const unpaid = s.lines.filter((l) => !l.paidBy).length;
    return `<details class="tb-card bd-card bd-settle" data-sec="settle" ${open ? "open" : ""}>
      <summary><span class="ic" aria-hidden="true">🤝</span><span class="t"><b>Settle up</b><small>${esc(status)}</small></span><span class="chev" aria-hidden="true">▸</span></summary>
      <div class="bd-settle-body">
        <h3>Who owes whom</h3>${transfers}${bal}
        <div class="bd-paid-head"><h3>Who paid for what</h3>${unpaid && meId ? `<button class="tb-btn sm ghost" data-act="paid-all-me">I paid for the ${unpaid} unpaid item${unpaid === 1 ? "" : "s"}</button>` : ""}</div>
        <ul class="bd-paid">${rows || `<li class="tb-muted">No costs yet.</li>`}</ul>
      </div></details>`;
  }

  function setPaidBy(keys, memberId) {
    const pid = planId(); if (!pid) return;
    App.store.update(pid, (p) => {
      keys.forEach((key) => {
        const [kind, ...rest] = key.split(":"), id = rest.join(":");
        const t = kind === "ev" ? p.events.find((e) => e.id === id) : kind === "stay" ? p.stays.find((x) => x.id === id) : kind === "x" ? p.budgetExtras.find((x) => x.id === id) : null;
        if (!t) return;
        if (memberId) t.paidBy = memberId; else delete t.paidBy;
      });
    }, "record who paid");
  }

  function emptyBlock(plan) {
    return `<div class="tb-card bd-emptycard"><div class="big">🧾</div><h3>No costs yet</h3>
      <p class="tb-muted">Add stops and pick hotels, give your events a price, or add extra expenses like visas, insurance or SIM cards.</p>
      <div class="bd-row-btns"><button class="tb-btn primary" data-act="add-stop">＋ Add a stop</button><button class="tb-btn" data-act="add-event">＋ Add an event</button><button class="tb-btn" data-act="add-extra">＋ Add an expense</button></div></div>`;
  }

  // Donut chart (SVG): circumference normalised to 100 so dash lengths are percentages.
  function donut(m) {
    let off = 0;
    const segs = CATS.filter((c) => m.byCat[c.id].total > 0).map((c) => {
      const v = (m.byCat[c.id].total / m.total) * 100;
      const s = `<circle class="seg" data-cat="${c.id}" r="15.915" cx="21" cy="21" fill="none" stroke="${c.color}" stroke-width="5.2" stroke-dasharray="${Math.max(0, v - 0.4).toFixed(3)} ${(100 - Math.max(0, v - 0.4)).toFixed(3)}" stroke-dashoffset="${(25 - off).toFixed(3)}"><title>${esc(c.label)}: ${U.money(m.byCat[c.id].total)} (${pct(m.byCat[c.id].total, m.total)}%)</title></circle>`;
      off += v; return s;
    }).join("");
    const label = CATS.filter((c) => m.byCat[c.id].total > 0).map((c) => `${c.label} ${pct(m.byCat[c.id].total, m.total)}%`).join(", ");
    return `<figure class="bd-donut"><svg viewBox="0 0 42 42" role="img" aria-label="Spending by category: ${esc(label)}">
      <circle r="15.915" cx="21" cy="21" fill="none" stroke="var(--bg-3)" stroke-width="5.2"/>${segs}
      <text x="21" y="20.5" class="t1">${esc(U.money(m.total))}</text><text x="21" y="25" class="t2">total</text></svg></figure>`;
  }
  function legend(m) {
    return `<ul class="bd-legend" aria-label="Category legend">${CATS.filter((c) => m.byCat[c.id].total > 0).map((c) => `<li data-cat="${c.id}"><span class="sw" style="background:${c.color}"></span><span class="nm">${c.icon} ${c.label}</span><span class="v">${U.money(m.byCat[c.id].total)}</span><span class="p">${pct(m.byCat[c.id].total, m.total)}%</span></li>`).join("")}</ul>`;
  }

  function dayChart(m) {
    if (!m.byDay.length) return "";
    const max = Math.max(1, ...m.byDay.map((d) => d.total));
    const today = U.today();
    let lastMonth = "";
    const cols = m.byDay.map((d) => {
      const mo = U.fmtDate(d.iso, { month: "short" });
      const showMo = mo !== lastMonth; lastMonth = mo;
      const segs = CATS.filter((c) => d.cats[c.id] > 0).map((c) => `<span class="sg" style="height:${(d.cats[c.id] / max) * 100}%;background:${c.color}"></span>`).join("");
      const stay = App.q.stayForDate(m.plan, d.iso);
      return `<button class="bd-col ${d.iso === today ? "today" : ""}" data-day="${d.iso}" aria-label="${esc(U.fmtDayLong(d.iso))}: ${esc(U.money(d.total))}${stay ? ", " + esc(stay.name) : ""}">
        <span class="bar">${segs}</span><span class="dn">${U.dt(d.iso).getDate()}</span><span class="mo">${showMo ? mo : "&nbsp;"}</span></button>`;
    }).join("");
    const rows = m.byDay.map((d) => `<tr><th scope="row">${esc(U.fmtDay(d.iso))}</th>${CATS.map((c) => `<td>${d.cats[c.id] ? U.money(d.cats[c.id]) : ""}</td>`).join("")}<td><b>${U.money(d.total)}</b></td></tr>`).join("");
    return `<div class="bd-days">
      <div class="bd-days-head"><h3>Spending per day</h3><span class="tb-muted tb-small">Hotels are spread across their nights${m.undated ? ` · ${U.money(m.undated)} not tied to a day` : ""}</span></div>
      <div class="bd-days-chart" role="img" aria-label="Daily spending bar chart, highest ${esc(U.money(max))}. A table version follows.">
        <div class="bd-yax"><span>${U.money(max)}</span><span>${U.money(max / 2)}</span><span>$0</span></div>
        <div class="bd-cols">${cols}</div>
      </div>
      <details class="bd-table-fallback"><summary>Show as table</summary><div class="bd-scroll"><table class="bd-table small"><thead><tr><th>Day</th>${CATS.map((c) => `<th>${c.label}</th>`).join("")}<th>Total</th></tr></thead><tbody>${rows}</tbody></table></div></details>
      <div class="bd-tip" role="tooltip" hidden></div>
    </div>`;
  }

  function csrPanel(m) {
    const c = m.credits, p = m.plan;
    const daysLeft = U.daysBetween(U.today(), "2026-12-31");
    const expiry = daysLeft >= 0 ? `Expires 12/31/2026 (${daysLeft === 0 ? "today" : daysLeft + " day" + (daysLeft === 1 ? "" : "s") + " left"}). Confirm whether booking before then counts for a January stay.` : "Expired 12/31/2026; check whether a new year's credit applies.";
    const bookingList = (arr) => arr.length ? `<ul class="bd-mini">${arr.map((b) => `<li><span>${esc(b.hotel.name)} · ${esc(b.stay.name)}</span><b class="bd-green">−${U.money(b.credit)}</b></li>`).join("")}</ul>` : "";
    return `<section class="tb-card bd-card bd-csr" aria-labelledby="bd-csr-h">
      <div class="bd-card-head"><h2 id="bd-csr-h">💳 Chase Sapphire Reserve</h2>
        <label class="bd-cards">Cardholders <select class="tb-select" data-act="cards" aria-label="Number of Sapphire Reserve cardholders">${[0, 1, 2, 3, 4, 5].map((n) => `<option ${n === c.cards ? "selected" : ""}>${n}</option>`).join("")}</select></label></div>
      <div class="bd-csr-total"><div><div class="lbl">Credits on your picks</div><div class="val bd-green">−${U.money(c.total)}</div></div>
        <div><div class="lbl">Total after credits</div><div class="val">${U.money(m.afterCredits)}</div><div class="sub">${U.money(m.afterCredits / m.people)} per person</div></div></div>
      <div class="bd-credit"><div class="ct"><span class="tb-chip amber">✦ The Edit</span><b>${U.money(c.edit)}</b><span class="tb-muted">of ${U.money(500 * Math.max(1, c.cards))}</span></div>
        <p>Up to $500 a year ($250 per booking) at The Edit hotels, prepaid through Chase Travel, 2+ nights. Perks: breakfast for 2, $100 property credit, upgrade when available.</p>${bookingList(c.editBookings)}</div>
      <div class="bd-credit"><div class="ct"><span class="tb-chip purple">Select hotels</span><b>${U.money(c.select)}</b><span class="tb-muted">of ${U.money(250 * Math.max(1, c.cards))}</span></div>
        <p>$250 at IHG, Pendry, Virgin, Minor, Pan Pacific, Montage and Omni; 2+ nights; can be combined with The Edit. ${esc(expiry)}</p>${bookingList(c.selectBookings)}</div>
      <div class="bd-credit"><div class="ct"><span class="tb-chip blue">⚡ Points</span><b>${c.points ? "≈ " + c.points.toLocaleString() + " pts" : "—"}</b></div>
        <p>Earn 8x points on hotels booked through Chase Travel${c.points ? " (estimate on picked hotels)" : ""}. Points Boost on select hotels gives up to 2x value when redeeming.${c.boosts.length ? ` Points Boost on: ${c.boosts.map((b) => esc(b.hotel.name)).join(", ")}.` : ""}</p></div>
      <div class="bd-eligible"><div class="lbl">Credit-eligible stops (2+ nights)</div>
        <div class="bd-chips">${c.eligibleStays.length ? c.eligibleStays.map((s) => `<button class="tb-chip" data-stay="${esc(s.id)}" style="--c:${esc(s.color)}"><span class="dot"></span>${esc(s.name)} · ${App.q.nights(s)} nts</button>`).join("") : `<span class="tb-muted">None: every stop is a single night.</span>`}</div>
        ${!c.total && p.stays.some((s) => !s.hotel) ? `<p class="tb-muted tb-small">Pick an Edit or credit-brand hotel for a 2+ night stop to use these credits.</p>` : ""}</div>
    </section>`;
  }

  function tipsPanel(m) {
    const miss = m.missing;
    return `<section class="tb-card bd-card bd-tips" aria-labelledby="bd-tips-h"><div class="bd-card-head"><h2 id="bd-tips-h">Checklist</h2></div>
      <ul class="bd-check">
        <li class="${miss.length ? "" : "ok"}">${miss.length ? `🏨 ${miss.length} stop${miss.length > 1 ? "s have" : " has"} no hotel price yet` : "✓ Every stop has a hotel price"}</li>
        <li class="${m.byCat.transport.total ? "ok" : ""}">${m.byCat.transport.total ? "✓ Transport is priced" : "🚆 Add prices to your travel legs"}</li>
        <li class="${m.byCat.meals.total ? "ok" : ""}">${m.byCat.meals.total ? "✓ Meals are budgeted" : "🍜 Add a food budget as an extra (e.g. $40 pp per day)"}</li>
        <li class="${m.byCat.extras.count ? "ok" : ""}">${m.byCat.extras.count ? "✓ Extras added" : "🛂 Don't forget visas, insurance, SIM cards"}</li>
      </ul>
      ${!m.byCat.meals.total && m.days.length ? `<button class="tb-btn sm" data-act="food-budget">＋ Add food budget ($40 pp/day)</button>` : ""}
    </section>`;
  }

  function breakdown(m) {
    const p = m.plan;
    const catItems = (id) => m.items.filter((i) => i.cat === id).sort((a, b) => (a.date || "~").localeCompare(b.date || "~"));
    const row = (i) => `<li class="bd-item" ${i.eventId ? `data-ev="${esc(i.eventId)}"` : ""} tabindex="0"><span class="d">${i.date ? esc(U.fmtDate(i.date)) : "—"}</span><span class="n">${esc(i.label)}<small>${esc(i.note || "")}</small></span><span class="t">${U.money(i.total)}</span><span class="pp">${U.money(i.pp)}</span></li>`;
    const sumRow = (c, body, extra = "") => {
      const v = m.byCat[c.id];
      const open = st.open[c.id] ?? false;
      return `<details class="bd-cat" data-cat="${c.id}" ${open ? "open" : ""}><summary>
        <span class="sw" style="background:${c.color}"></span><span class="nm">${c.icon} ${c.label}${extra}</span>
        <span class="cnt tb-muted">${v.count} item${v.count === 1 ? "" : "s"}</span><span class="t">${U.money(v.total)}</span><span class="pp">${U.money(v.total / m.people)}</span><span class="pc tb-muted">${pct(v.total, m.total)}%</span></summary>
        <div class="bd-cat-body">${body}</div></details>`;
    };
    // Lodging: one row per stop
    const est = pref("budget.estimate", "median");
    const lodgingRows = p.stays.length ? `<ul class="bd-list">${m.lodging.map((l) => {
      const s = l.stay;
      let mid, val = "";
      if (l.status === "picked") mid = `<b>${esc(l.hotel.name)}</b><small>${U.money(l.perRoom)} per room × ${p.rooms} · ${l.nights} night${l.nights === 1 ? "" : "s"}${l.hotel.theEdit ? ` · <span class="bd-edit">✦ The Edit</span>` : ""}${l.hotel.selectHotelCredit ? ` · <span class="bd-cred">credit brand</span>` : ""}</small>`;
      else if (l.status === "estimate") mid = `<b>${esc(l.hotel.name)}</b> <span class="tb-chip amber">estimate (${esc(est)})</span><small>${est === "median" ? "Median" : "Cheapest"} of ${l.count} hotels · ${U.money(l.perRoom)} per room × ${p.rooms} · ${l.nights} night${l.nights === 1 ? "" : "s"}</small>`;
      else if (l.status === "unpriced") mid = `<b>${esc(l.hotel.name)}</b><small>No price on this hotel</small>`;
      else mid = `<span class="tb-muted">No hotel yet</span><small>${l.nights} night${l.nights === 1 ? "" : "s"}</small>`;
      if (l.total != null) val = `<span class="t">${U.money(l.total)}</span><span class="pp">${U.money(l.total / m.people)}</span>`;
      else val = `<span class="t"><button class="tb-btn sm" data-stay="${esc(s.id)}">Pick a hotel</button></span><span class="pp"></span>`;
      return `<li class="bd-stay"><span class="dot" style="background:${esc(s.color)}"></span><span class="where"><button class="bd-link" data-stay="${esc(s.id)}">${esc(s.name)}</button><small>${esc(U.fmtRange(s.checkin, s.checkout))}</small></span><span class="n">${mid}</span>${val}</li>`;
    }).join("")}</ul>` : `<p class="tb-muted bd-pad">No stops yet. <button class="tb-btn sm" data-act="add-stop">＋ Add a stop</button></p>`;
    const hasEst = m.lodging.some((l) => l.status === "estimate") || (!p.stays.every((s) => s.hotel) && p.stays.some((s) => App.data.hotelsFor(s).length));
    const estToggle = hasEst ? `<div class="bd-est"><span class="tb-muted tb-small">Stops without a picked hotel use</span><div class="tb-seg" role="group" aria-label="Hotel estimate">${["cheapest", "median"].map((k) => `<button class="${est === k ? "on" : ""}" data-est="${k}" aria-pressed="${est === k}">${k === "cheapest" ? "Cheapest" : "Median"}</button>`).join("")}</div></div>` : "";
    const lodgingLoose = catItems("lodging").filter((i) => i.eventId);
    const lodgingBody = estToggle + lodgingRows + (lodgingLoose.length ? `<ul class="bd-list">${lodgingLoose.map(row).join("")}</ul>` : "");

    const extras = p.budgetExtras || [];
    const extrasBody = `<div class="bd-extras" role="table" aria-label="Extra expenses">
      ${extras.length ? `<div class="bd-x-head" role="row"><span role="columnheader">Expense</span><span role="columnheader">USD</span><span role="columnheader">Per person</span><span role="columnheader">Total</span><span></span></div>` : ""}
      ${extras.map((x) => { const tot = (+x.usd || 0) * (x.perPerson ? p.people : 1); return `<div class="bd-x" role="row" data-extra="${esc(x.id)}">
        <input class="tb-input" data-f="label" value="${esc(x.label)}" placeholder="e.g. Visas" aria-label="Expense name">
        <span class="bd-usd"><span>$</span><input class="tb-input" data-f="usd" type="number" min="0" step="1" inputmode="decimal" value="${+x.usd || 0}" aria-label="Amount in USD"></span>
        <label class="bd-pp"><input type="checkbox" data-f="perPerson" ${x.perPerson ? "checked" : ""}> <span>each</span></label>
        <span class="t">${U.money(tot)}<small>${U.money(tot / p.people)} pp</small></span>
        <button class="tb-icon-btn" data-act="del-extra" aria-label="Delete ${esc(x.label)}">✕</button></div>`; }).join("")}
      <div class="bd-x-add"><button class="tb-btn sm" data-act="add-extra">＋ Add expense</button>
        ${["Visas", "Travel insurance", "SIM / eSIM", "Food budget"].filter((s) => !extras.some((x) => x.label === s)).map((s) => `<button class="tb-chip bd-sugg" data-sugg="${esc(s)}">＋ ${s}</button>`).join("")}</div></div>`;

    const body = CATS.map((c) => {
      if (c.id === "lodging") return sumRow(c, lodgingBody);
      if (c.id === "extras") return sumRow(c, extrasBody);
      const its = catItems(c.id);
      if (!its.length) return "";
      return sumRow(c, `<ul class="bd-list">${its.map(row).join("")}</ul>`);
    }).join("");
    return `<section class="tb-card bd-card bd-breakdown" aria-labelledby="bd-bd-h">
      <div class="bd-card-head"><h2 id="bd-bd-h">Breakdown</h2><div class="bd-cols-h tb-muted"><span>Group</span><span>Per person</span><span></span></div></div>
      ${body}
      <div class="bd-total-row"><span>Total</span><span class="t">${U.money(m.total)}</span><span class="pp">${U.money(m.perPerson)}</span><span class="pc"></span></div>
      ${m.credits.total ? `<div class="bd-total-row bd-green"><span>After Chase credits</span><span class="t">${U.money(m.afterCredits)}</span><span class="pp">${U.money(m.afterCredits / m.people)}</span><span class="pc"></span></div>` : ""}
      ${m.optionalSkipped ? `<p class="tb-muted tb-small bd-pad">${m.optionalSkipped} optional event${m.optionalSkipped > 1 ? "s are" : " is"} not counted.</p>` : ""}
    </section>`;
  }

  function sortedItems(m) {
    const { key, dir } = st.sort, q = st.filter.trim().toLowerCase();
    let list = m.items.filter((i) => (!st.catFilter || i.cat === st.catFilter) && (!q || (i.label + " " + (i.note || "") + " " + CAT[i.cat].label).toLowerCase().includes(q)));
    const get = { date: (i) => i.date || "9999", label: (i) => i.label.toLowerCase(), cat: (i) => CAT[i.cat].label, pp: (i) => i.pp, total: (i) => i.total }[key];
    return list.sort((a, b) => { const x = get(a), y = get(b); return (x < y ? -1 : x > y ? 1 : 0) * dir || (a.date || "").localeCompare(b.date || ""); });
  }
  function lineItems(m) {
    const list = sortedItems(m);
    const th = (k, label, cls = "") => { const on = st.sort.key === k; return `<th class="${cls}" aria-sort="${on ? (st.sort.dir > 0 ? "ascending" : "descending") : "none"}"><button data-sort="${k}">${label}<span class="ar">${on ? (st.sort.dir > 0 ? "▲" : "▼") : ""}</span></button></th>`; };
    const sum = list.reduce((a, i) => a + i.total, 0);
    return `<section class="tb-card bd-card bd-lines" aria-labelledby="bd-li-h">
      <div class="bd-card-head"><h2 id="bd-li-h">All costs</h2>
        <div class="bd-filters"><input class="tb-input" type="search" data-act="filter" placeholder="Filter items" value="${esc(st.filter)}" aria-label="Filter cost items">
        <select class="tb-select" data-act="catfilter" aria-label="Category">${[`<option value="">All categories</option>`, ...CATS.map((c) => `<option value="${c.id}" ${st.catFilter === c.id ? "selected" : ""}>${c.label}</option>`)].join("")}</select>
        <button class="tb-btn sm" data-act="csv">⤓ CSV</button></div></div>
      <div class="bd-scroll"><table class="bd-table bd-li">
        <thead><tr>${th("date", "Date")}${th("label", "Item")}${th("cat", "Category")}${th("pp", "Per person", "num")}${th("total", "Total", "num")}</tr></thead>
        <tbody>${list.length ? list.map((i) => `<tr ${i.eventId ? `data-ev="${esc(i.eventId)}"` : i.stayId ? `data-stay="${esc(i.stayId)}"` : i.extraId ? `data-xfocus="${esc(i.extraId)}"` : ""} tabindex="0">
          <td class="d">${i.date ? esc(U.fmtDay(i.date)) : "—"}</td><td>${esc(i.label)}${i.estimate ? ` <span class="tb-chip amber">est.</span>` : ""}<small>${esc(i.note || "")}</small></td>
          <td><span class="sw" style="background:${CAT[i.cat].color}"></span>${CAT[i.cat].label}</td><td class="num">${U.money(i.pp)}</td><td class="num">${U.money(i.total)}</td></tr>`).join("") : `<tr><td colspan="5" class="tb-muted bd-center">No items match.</td></tr>`}</tbody>
        <tfoot><tr><td></td><td>${list.length} item${list.length === 1 ? "" : "s"}</td><td></td><td class="num">${U.money(sum / m.people)}</td><td class="num">${U.money(sum)}</td></tr></tfoot>
      </table></div></section>`;
  }

  // ───────────── Interactions ─────────────
  const planId = () => st.plan?.id;
  function addExtra(label = "New expense", usd = 0, perPerson = false) {
    const id = U.uid("x");
    st.open.extras = true; st.focusExtra = label === "New expense" ? id : null;
    App.store.update(planId(), (p) => { p.budgetExtras.push({ id, label, usd, perPerson }); }, "add expense");
  }
  function exportCsv() {
    const m = model; if (!m) return;
    const q = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = [["Date", "Item", "Category", "Per person (USD)", "Total (USD)", "Notes", "Estimate"]];
    sortedItems({ ...m }).forEach((i) => rows.push([i.date || "", i.label, CAT[i.cat].label, i.pp.toFixed(2), i.total.toFixed(2), i.note || "", i.estimate ? "yes" : ""]));
    rows.push([], ["", "Total", "", m.perPerson.toFixed(2), m.total.toFixed(2)]);
    if (m.credits.total) rows.push(["", "Total after Chase credits", "", (m.afterCredits / m.people).toFixed(2), m.afterCredits.toFixed(2)]);
    const name = (m.plan.name || "trip").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
    App.ui.download(`${name}-budget.csv`, rows.map((r) => r.map(q).join(",")).join("\n"), "text/csv");
    App.ui.toast("Budget exported as CSV");
  }
  function openEvent(id) {
    const ev = st.plan?.events.find((e) => e.id === id); if (!ev) return;
    App.emit("focus:event", { eventId: id });
    if (App.editor?.openEvent) App.editor.openEvent(st.plan.id, ev);
    else if (ev.date) App.router.go("calendar", "day", ev.date);
  }

  function onClick(e) {
    const t = e.target;
    const act = t.closest("[data-act]")?.dataset.act;
    if (act && t.closest("[data-act]").tagName === "BUTTON") {
      const id = planId();
      if (act === "new-plan") return App.editor?.newPlan?.();
      if (act === "edit-plan") return App.editor?.editPlan ? App.editor.editPlan(id) : App.ui.toast("Plan settings aren't available yet");
      if (act === "add-stop") return App.editor?.addStop ? App.editor.addStop(id) : App.router.go("map");
      if (act === "add-event") return App.editor?.openEvent ? App.editor.openEvent(id, { date: st.plan.startDate, start: "10:00", end: "11:00", kind: "activity" }) : App.router.go("calendar");
      if (act === "add-extra") return addExtra();
      if (act === "csv") return exportCsv();
      if (act === "sug-fx") { App.store.setPref("budget.sugEffect", !pref("budget.sugEffect", false)); return render(); }
      if (act === "add-person") return App.groupHub?.addPerson ? App.groupHub.addPerson(id) : App.ui.prompt("Name", { title: "Add a person" }).then((n) => { if (n) { const mm = G().addMember(id, { name: n }); App.ui.toast(`${mm.name} added`); } });
      if (act === "paid-all-me") {
        const me = G().me(st.plan); if (!me) return;
        const keys = costLines(st.plan).filter((l) => !l.paidBy).map((l) => l.key);
        setPaidBy(keys, me.id);
        App.ui.toast(`Marked ${keys.length} item${keys.length === 1 ? "" : "s"} as paid by ${me.name}`, { action: { label: "Undo", fn: () => App.store.undo() } });
        return;
      }
      if (act === "food-budget") return addExtra("Food budget", 40 * Math.max(1, model.days.length), true);
      if (act === "del-extra") {
        const xid = t.closest("[data-extra]").dataset.extra, x = st.plan.budgetExtras.find((y) => y.id === xid);
        App.store.update(id, (p) => { p.budgetExtras = p.budgetExtras.filter((y) => y.id !== xid); }, "delete expense");
        App.ui.toast(`Deleted “${x?.label || "expense"}”`, { action: { label: "Undo", fn: () => App.store.undo() } });
        return;
      }
    }
    const chip = t.closest("[data-sug]");
    if (chip) { const sid = chip.dataset.sug; return App.groupHub?.openSuggestion ? App.groupHub.openSuggestion(sid, { anchor: chip }) : App.router.go("group", "suggestions", sid); }
    const sugg = t.closest("[data-sugg]");
    if (sugg) { const s = sugg.dataset.sugg; const d = Math.max(1, model.days.length); return addExtra(s, { Visas: 0, "Travel insurance": 60, "SIM / eSIM": 15, "Food budget": 40 * d }[s] ?? 0, true); }
    const est = t.closest("[data-est]");
    if (est) { App.store.setPref("budget.estimate", est.dataset.est); return render(); }
    const sort = t.closest("[data-sort]");
    if (sort) { const k = sort.dataset.sort; st.sort = st.sort.key === k ? { key: k, dir: -st.sort.dir } : { key: k, dir: k === "total" || k === "pp" ? -1 : 1 }; return rerenderLines(); }
    const day = t.closest("[data-day]");
    if (day) return App.router.go("calendar", "day", day.dataset.day);
    if (t.closest("select")) return;
    if (t.closest("summary")) {
      const d = t.closest("details");
      if (d?.matches(".bd-cat")) setTimeout(() => (st.open[d.dataset.cat] = d.open));
      else if (d?.dataset.person) setTimeout(() => ((st.openPeople = st.openPeople || {})[d.dataset.person] = d.open));
      else if (d?.dataset.sec) setTimeout(() => (st.open[d.dataset.sec] = d.open));
      return;
    }
    if (t.closest("input, select, label, a")) return;
    const stay = t.closest("[data-stay]");
    if (stay) return App.router.go("map", "stay", stay.dataset.stay);
    const ev = t.closest("[data-ev]");
    if (ev) return openEvent(ev.dataset.ev);
    const xf = t.closest("[data-xfocus]");
    if (xf) { st.open.extras = true; const d = $(`details[data-cat="extras"]`, st.el); if (d) d.open = true; const inp = $(`[data-extra="${xf.dataset.xfocus}"] input[data-f="label"]`, st.el); inp?.scrollIntoView({ block: "center", behavior: "smooth" }); inp?.focus(); }
  }
  function onChange(e) {
    const t = e.target;
    if (t.dataset.act === "cards") { App.store.setPref("budget.cards", +t.value); return render(); }
    if (t.dataset.act === "catfilter") { st.catFilter = t.value; return rerenderLines(); }
    if (t.dataset.paid) {
      const who = t.value || null, mm = who && G().member(st.plan, who);
      const lbl = costLines(st.plan).find((l) => l.key === t.dataset.paid)?.label || "this";
      setPaidBy([t.dataset.paid], who);
      return App.ui.toast(mm ? `${mm.name} paid for ${lbl}` : `${lbl}: not paid yet`, { action: { label: "Undo", fn: () => App.store.undo() } });
    }
    if (t.dataset.rsvp) {
      const mm = G().member(st.plan, t.dataset.m);
      G().setRsvp(planId(), t.dataset.rsvp, t.dataset.m, t.value);
      return App.ui.toast(`${mm?.name || "They"}: ${t.value === "no" ? "not going" : t.value}`);
    }
    const row = t.closest("[data-extra]");
    if (row && t.dataset.f) {
      const xid = row.dataset.extra, f = t.dataset.f;
      const v = f === "perPerson" ? t.checked : f === "usd" ? Math.max(0, +t.value || 0) : t.value.trim() || "Untitled expense";
      const cur = st.plan.budgetExtras.find((x) => x.id === xid);
      if (!cur || cur[f] === v) return;
      st.deferRender = true;
      App.store.update(planId(), (p) => { const x = p.budgetExtras.find((y) => y.id === xid); if (x) x[f] = v; }, "edit expense");
    }
  }
  const onFilter = U.debounce(() => rerenderLines(true), 120);
  function onInput(e) { if (e.target.dataset.act === "filter") { st.filter = e.target.value; onFilter(); } }
  function onKey(e) {
    const t = e.target;
    if (e.key === "Enter" && t.matches("[data-extra] input.tb-input")) { e.preventDefault(); t.blur(); return; }
    if (e.key === "Enter" && t.matches("tr[tabindex], li.bd-item")) { e.preventDefault(); t.click(); }
  }
  function rerenderLines(keepFocus) {
    const old = $(".bd-lines", st.el); if (!old || !model) return;
    const had = keepFocus && document.activeElement?.dataset.act === "filter", pos = had ? document.activeElement.selectionStart : 0;
    old.replaceWith(U.h(lineItems(model)));
    if (had) { const i = $(".bd-lines [data-act=filter]", st.el); i.focus(); i.setSelectionRange(pos, pos); }
  }

  // Tooltip for the per-day chart and donut legend highlight
  let tipFor = null;
  function onHover(e) {
    const col = e.target.closest?.(".bd-col");
    const cat = e.target.closest?.("[data-cat]")?.dataset.cat;
    const donutEl = $(".bd-donut", st.el);
    if (donutEl && e.target.closest?.(".bd-donut-row")) { $$(".seg", donutEl).forEach((s) => s.classList.toggle("dim", !!cat && s.dataset.cat !== cat)); $$(".bd-legend li", st.el).forEach((l) => l.classList.toggle("on", l.dataset.cat === cat)); }
    if (!col) { if (!e.target.closest?.(".bd-days-chart")) hideTip(); return; }
    if (tipFor === col) return;
    tipFor = col;
    const d = model.byDay.find((x) => x.iso === col.dataset.day); if (!d) return;
    const tip = $(".bd-tip", st.el), wrap = $(".bd-days", st.el);
    const stay = App.q.stayForDate(model.plan, d.iso);
    tip.innerHTML = `<b>${esc(U.fmtDayLong(d.iso))}</b>${stay ? `<div class="tb-muted">${esc(stay.name)}</div>` : ""}
      ${CATS.filter((c) => d.cats[c.id] > 0).map((c) => `<div class="r"><span class="sw" style="background:${c.color}"></span>${c.label}<span>${U.money(d.cats[c.id])}</span></div>`).join("") || `<div class="tb-muted">No costs</div>`}
      <div class="r tot">Total<span>${U.money(d.total)}</span></div><div class="r tb-muted">Per person<span>${U.money(d.total / model.people)}</span></div>`;
    tip.hidden = false;
    const wr = wrap.getBoundingClientRect(), cr = col.getBoundingClientRect();
    const tw = tip.offsetWidth;
    let x = cr.left - wr.left + cr.width / 2 - tw / 2;
    x = U.clamp(x, 0, wr.width - tw);
    tip.style.left = x + "px";
    tip.style.top = Math.max(0, cr.top - wr.top - tip.offsetHeight + 20) + "px";
  }
  function hideTip() { tipFor = null; const t = st.el && $(".bd-tip", st.el); if (t) t.hidden = true; }

  App.budget = { compute, chaseCredits, CATS, split, costLines, suggestionEffects, settle, render: () => st.visible && render() };
  // Person switch: re-render to move the "You" highlight (setMe also emits plan:changed, this is a safety net).
  App.on("group:me", () => st.visible && render());
})();
