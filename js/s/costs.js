/* Tripboard (simple): Costs sheet + the header's per-person number.
 *
 *   App.costs = { perPerson(plan) → number|null, model(plan), rooms(plan), hotelStay(hotel, stay, plan), money(n, opts, plan),
 *                 CURRENCIES }
 *   Trip currency (plan.currency, default USD) is display only: amounts are entered and shown in it, never converted.
 *   U.money follows the active trip's currency, so every amount on screen uses the same symbol.
 *   With no price at all yet the header still shows a "Costs" pill, and the sheet explains where estimates come from.
 *   Sheet "costs": big total, the average per person (only when shares differ), per-person shares (with a one-line
 *   reason for differences), categories (only with 2+),
 *   estimates labelled "est.", and a "Who paid? · Settle up" button that opens who paid for what and the transfers.
 *
 * One definition everywhere: travelers = trip members. Each cost line is split between the members it applies to
 * (hotels + extras: everyone; activities: everyone not "out"). A person's share = sum of their parts.
 * Each traveler sees "your share" in the header; group figures (viewers, solo, Compare, this sheet) say "average per person".
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { $, esc } = U;
  const G = () => App.group;

  const CATS = [
    { id: "hotels", label: "Hotels", icon: "🏨", color: "#1a73e8" },
    { id: "transport", label: "Getting around", icon: "🚆", color: "#00897b" },
    { id: "activities", label: "Activities", icon: "🎟️", color: "#9334e6" },
    { id: "food", label: "Food", icon: "🍜", color: "#e37400" },
    { id: "other", label: "Other", icon: "➕", color: "#7cb342" },
  ];
  const KIND_CAT = { travel: "transport", lodging: "hotels", meal: "food", shopping: "activities", nightlife: "activities", activity: "activities", free: "activities", note: "activities" };
  const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const plural = (n, w, pl) => `${n} ${n === 1 ? w : pl || w + "s"}`;
  const firstName = (m) => (m?.name || "Someone").split(" ")[0];

  // ───────────── Currency (display only) ─────────────
  const CURRENCIES = [["USD", "US dollar"], ["EUR", "Euro"], ["GBP", "British pound"], ["JPY", "Japanese yen"], ["CNY", "Chinese yuan"],
    ["KRW", "South Korean won"], ["CAD", "Canadian dollar"], ["AUD", "Australian dollar"], ["NZD", "New Zealand dollar"], ["CHF", "Swiss franc"],
    ["HKD", "Hong Kong dollar"], ["SGD", "Singapore dollar"], ["THB", "Thai baht"], ["MXN", "Mexican peso"], ["INR", "Indian rupee"]];
  const baseMoney = U.money;
  const nfCache = {};
  function money(n, opts = {}, plan = S.active()) {
    const cur = plan?.currency || "USD";
    if (cur === "USD" || n == null || isNaN(n)) return baseMoney(n, opts);
    const k = cur + (opts.cents ? ":c" : "");
    let nf = nfCache[k];
    if (!nf) {
      try { nf = nfCache[k] = new Intl.NumberFormat("en-US", { style: "currency", currency: cur, currencyDisplay: "symbol", minimumFractionDigits: 0, maximumFractionDigits: opts.cents ? 2 : 0 }); }
      catch (e) { return baseMoney(n, opts); }
    }
    return (n < 0 ? "−" : "") + nf.format(Math.abs(n));
  }
  U.money = (n, opts) => money(n, opts);
  const symbol = (plan = S.active()) => money(0, {}, plan).replace(/[\d.,\s−-]/g, "") || "$";

  /** Rooms the group books: shared with the hotel sheet (one per two travelers until someone sets it). */
  const rooms = (plan) => (App.roomsFor ? App.roomsFor(plan) : Math.max(1, +plan?.rooms || Math.ceil((G().members(plan).length || plan?.people || 2) / 2)));
  /** One hotel's numbers for a stop: per room per night, nights, rooms and the total for all rooms (same as the Costs sheet). */
  function hotelStay(h, stay, plan) {
    const nights = App.q.nights(stay) || Math.max(1, +stay?.nights || 1), r = rooms(plan);
    const per = hotelTotal(h, nights);
    const pn = h?.pn ?? h?.perNightUsd ?? (per != null ? per / nights : null);
    return { pn: pn != null ? +pn : null, nights, rooms: r, perRoom: per, total: per != null ? per * r : null };
  }

  let actIdx = null;
  function activityPrice(aid) {
    if (!actIdx) { const list = App.data.activities?.activities || []; if (!list.length) return null; actIdx = Object.fromEntries(list.map((a) => [a.id, a])); }
    const v = +actIdx[aid]?.priceAdultUsd;
    return v > 0 ? v : null;
  }
  /** Per room for the whole stay. The nightly price wins (it stays right when nights change); else the listed total. */
  function hotelTotal(h, nights) {
    if (!h) return null;
    const pn = h.pn ?? h.perNightUsd;
    if (pn != null && !isNaN(pn) && +pn > 0 && nights) return +pn * nights;
    if (h.total != null && !isNaN(h.total) && +h.total > 0) return +h.total;
    if (h.totalUsd != null) return +h.totalUsd;
    return null;
  }

  /** Every cost line with each member's share. */
  function lines(plan) {
    const ids = G().members(plan).map((m) => m.id), n = ids.length || 1;
    const even = (t) => Object.fromEntries(ids.map((id) => [id, t / n]));
    const nRooms = rooms(plan);
    const out = [], missingHotels = [];
    plan.stays.forEach((s) => {
      const nights = App.q.nights(s); if (!nights) return;
      let total = null, est = false, label = s.hotel?.name || "Hotel", how;
      if (s.hotel) { const per = hotelTotal(s.hotel, nights); if (per != null) { total = per * nRooms; how = `${plural(nights, "night")} × ${plural(nRooms, "room")}`; } }
      if (total == null) {
        const prices = App.data.hotelsFor(s).map((h) => +h.totalUsd).filter((v) => v > 0);
        const m = median(prices);
        if (m != null) { total = m * nRooms; est = true; label = "Hotel (not chosen yet)"; how = `typical price here × ${plural(nRooms, "room")}`; }
      }
      if (total == null) { missingHotels.push(s); return; }
      out.push({ key: "stay:" + s.id, kind: "stay", refId: s.id, date: s.checkin, cat: "hotels", label: `${label} · ${s.name}`, total, shares: even(total), out: [], est, paidBy: s.paidBy || null, how });
    });
    const seen = new Set();
    [...plan.events].sort(App.q.cmpEvents).forEach((e) => {
      let usd = +e.cost?.usd, perPerson = !!e.cost?.perPerson, est = false;
      if (!usd) {
        if (e.cost || e.optional || e.status === "idea" || !e.date) return;
        const aid = e.ref?.aid, price = aid && activityPrice(aid);
        if (!price || seen.has(aid)) return;
        seen.add(aid); usd = price; perPerson = true; est = true;
      } else if (e.optional) return;
      const going = ids.filter((id) => G().rsvpOf(e, id) !== "no");
      if (!going.length) return;
      const each = perPerson ? usd : usd / going.length;
      out.push({ key: "ev:" + e.id, kind: "event", refId: e.id, date: e.date, cat: KIND_CAT[e.kind] || "activities", label: e.title, total: each * going.length,
        shares: Object.fromEntries(going.map((id) => [id, each])), out: ids.filter((id) => !going.includes(id)), wouldPay: perPerson ? usd : usd / (going.length + 1), est,
        paidBy: e.paidBy || null, how: perPerson ? `${U.money(usd)} each` : `${U.money(usd)} shared by ${going.length}` });
    });
    (plan.budgetExtras || []).forEach((x) => {
      const usd = +x.usd || 0; if (!usd) return;
      const total = x.perPerson ? usd * n : usd;
      out.push({ key: "x:" + x.id, kind: "extra", refId: x.id, date: null, cat: "other", label: x.label || "Extra", total, shares: even(total), out: [], est: false, paidBy: x.paidBy || null, how: x.perPerson ? `${U.money(usd)} each` : "split evenly" });
    });
    return { lines: out, missingHotels };
  }

  /** Full cost model (cheap: a single pass over stops and activities). */
  function model(plan) {
    const { lines: ls, missingHotels } = lines(plan);
    const ms = G().members(plan), n = Math.max(1, ms.length);
    const total = ls.reduce((a, l) => a + l.total, 0), estTotal = ls.filter((l) => l.est).reduce((a, l) => a + l.total, 0);
    const byCat = Object.fromEntries(CATS.map((c) => [c.id, { total: 0, est: 0 }]));
    ls.forEach((l) => { byCat[l.cat].total += l.total; if (l.est) byCat[l.cat].est += l.total; });
    const people = ms.map((m) => {
      const r = { member: m, total: 0, skipped: [] };
      ls.forEach((l) => { const v = l.shares[m.id]; if (v > 0) r.total += v; else if (l.out.includes(m.id)) r.skipped.push({ label: l.label, usd: l.wouldPay || 0 }); });
      return r;
    });
    return { lines: ls, total, estTotal, byCat, people, travelers: n, average: total / n, missingHotels };
  }
  function perPerson(plan) {
    if (!plan) return null;
    const m = model(plan);
    return m.total > 0 ? Math.round(m.average) : null;
  }

  function settle(plan, m) {
    const ms = G().members(plan), bal = Object.fromEntries(ms.map((x) => [x.id, 0]));
    const paid = m.lines.filter((l) => l.paidBy && bal[l.paidBy] != null);
    paid.forEach((l) => { bal[l.paidBy] += l.total; Object.entries(l.shares).forEach(([id, v]) => { if (bal[id] != null) bal[id] -= v; }); });
    const cred = ms.filter((x) => bal[x.id] > 0.5).map((x) => ({ id: x.id, v: bal[x.id] })).sort((a, b) => b.v - a.v);
    const debt = ms.filter((x) => bal[x.id] < -0.5).map((x) => ({ id: x.id, v: -bal[x.id] })).sort((a, b) => b.v - a.v);
    const transfers = [];
    let i = 0, j = 0;
    while (i < debt.length && j < cred.length) {
      const amt = Math.min(debt[i].v, cred[j].v);
      if (amt >= 0.5) transfers.push({ from: debt[i].id, to: cred[j].id, usd: amt });
      debt[i].v -= amt; cred[j].v -= amt;
      if (debt[i].v < 0.5) i++;
      if (cred[j].v < 0.5) j++;
    }
    return { paid, transfers, paidTotal: paid.reduce((a, l) => a + l.total, 0) };
  }

  // ───────────── Sheet ─────────────
  const ui = { paidOpen: false };
  const reasonFor = (r) => {
    if (!r.skipped.length) return "";
    const saved = r.skipped.reduce((a, s) => a + s.usd, 0);
    const what = r.skipped.slice(0, 2).map((s) => s.label).join(", ") + (r.skipped.length > 2 ? ` +${r.skipped.length - 2} more` : "");
    return saved >= 1 ? `Pays ${U.money(saved)} less: skipping ${what}` : `Skipping ${what}`;
  };

  function render(el, args, plan) {
    const m = model(plan), G_ = G(), me = G_.meId(plan), solo = m.travelers <= 1;
    if (!m.total) {
      const first = plan.stays[0];
      el.innerHTML = `<div class="co-empty" data-testid="costs-empty"><div class="sg-done-emoji">💵</div><h3>No prices yet</h3>
        <p>Costs fill in by themselves as you plan:</p>
        <ul class="co-how">
          <li><span aria-hidden="true">🏨</span><span><b>Hotels</b>: choose one for each stop (or add the one you booked with its price per night).</span></li>
          <li><span aria-hidden="true">🎟️</span><span><b>Activities</b>: open one and fill in <b>Cost</b> (per person or total).</span></li>
          <li><span aria-hidden="true">≈</span><span>For cities we know, hotels you haven't chosen yet are estimated at a typical price.</span></li>
        </ul>
        <p class="s-muted">Then you'll see the trip total and what each person pays. Amounts are in ${esc(plan.currency || "USD")}.</p>
        ${first ? `<button class="s-btn primary" data-act="hotel" data-testid="costs-choose-hotel">Choose a hotel in ${esc(first.name)}</button>` : ""}
      </div>`;
      $("[data-act=hotel]", el)?.addEventListener("click", () => App.sheets.open("hotel", { stayId: first.id }));
      return;
    }
    const maxCat = Math.max(...CATS.map((c) => m.byCat[c.id].total));
    const cats = CATS.filter((c) => m.byCat[c.id].total > 0).map((c) => {
      const v = m.byCat[c.id], est = v.est > 0;
      return `<li class="co-cat"><span class="co-cat-l"><span aria-hidden="true">${c.icon}</span> ${esc(c.label)}</span><span class="co-bar"><i style="width:${Math.max(2, (v.total / maxCat) * 100)}%;background:${c.color}"></i></span><b>${U.money(v.total)}${est ? ` <span class="co-est" title="Includes estimates">est.</span>` : ""}</b></li>`;
    }).join("");
    const avg = Math.round(m.average);
    // No repeated numbers (UX audit 10): the average only when shares differ (an even split shows the same amount on
    // every row, and a solo trip's share is the total); the category breakdown only with 2+ categories.
    // Online, before everyone planned has joined (UX audit 12): the header pill splits by the planned group, so the
    // sheet shows that same figure ("€260 each · split across 3 planned (2 haven't joined yet)") instead of shares.
    const wait = App.readOnly(plan) ? null : G_.waiting(plan);
    const even = wait || solo || m.people.every((r) => Math.abs(r.total - m.people[0].total) < 0.5);
    const nCats = CATS.filter((c) => m.byCat[c.id].total > 0).length;
    const people = m.people.slice().sort((a, b) => (a.member.id === me ? -1 : b.member.id === me ? 1 : b.total - a.total)).map((r) => {
      const reason = reasonFor(r);
      return `<li class="co-person" data-testid="costs-person" data-member="${esc(r.member.id)}">${G_.avatar(r.member, 32)}<span class="co-pn"><b>${esc(G_.displayName(r.member))}${r.member.id === me && !solo && G_.youTag(r.member) ? ` <small class="s-muted">(you)</small>` : ""}</b>${reason ? `<small>${esc(reason)}</small>` : ""}</span><b class="co-amt">${U.money(r.total)}</b></li>`;
    }).join("");
    const st = settle(plan, m);
    const nm = (id) => (id === me ? "You" : esc(firstName(G_.member(plan, id))));
    const opts = (cur) => `<option value="">Not paid yet</option>${G_.members(plan).map((x) => `<option value="${esc(x.id)}" ${cur === x.id ? "selected" : ""}>${esc(x.name)}${x.id === me ? G_.youTag(x) : ""}</option>`).join("")}`;
    const paidRows = m.lines.filter((l) => !l.est).map((l) => `<li class="co-paid-row"><span class="co-pl">${esc(l.label)}<small>${l.date ? esc(U.fmtDate(l.date)) + " · " : ""}${U.money(l.total)}</small></span><select data-paid="${esc(l.key)}" aria-label="Who paid for ${esc(l.label)}">${opts(l.paidBy)}</select></li>`).join("");

    el.innerHTML = `<div class="co">
      <div class="co-hero">
        <div><div class="co-total" data-testid="costs-total">${U.money(m.total)}</div><div class="s-muted">Trip total${m.estTotal > 0 ? ` · includes ${U.money(m.estTotal)} <span class="co-est">est.</span>` : ""}</div></div>
        ${wait ? `<div class="co-pp" data-testid="costs-planned"><div class="co-ppn" data-testid="costs-each">${U.money(Math.round(m.total / wait.want))}</div><div class="s-muted">each · split across ${wait.want} travelers (${wait.text} yet)</div></div>` : ""}
        ${even ? "" : `<div class="co-pp"><div class="co-ppn" data-testid="costs-average">${U.money(avg)}</div><div class="s-muted">average per person · ${m.travelers} travelers</div></div>`}
      </div>
      ${m.estTotal > 0 ? `<p class="co-note"><span class="co-est">est.</span> = an estimate: hotels not chosen yet use a typical price for that city; sights without a price use the usual ticket price.</p>` : ""}
      ${m.missingHotels.length ? `<p class="co-note">No hotel price yet for ${esc(m.missingHotels.map((s) => s.name).join(", "))}.</p>` : ""}
      ${solo || wait ? "" : `<h3 class="sg-h">Each person</h3><ul class="co-people">${people}</ul>`}
      ${nCats > 1 ? `<h3 class="sg-h">Where it goes</h3><ul class="co-cats" data-testid="costs-cats">${cats}</ul>` : ""}
      ${solo ? "" : `<section class="co-paid ${ui.paidOpen ? "open" : ""}">
        <button type="button" class="s-btn co-paid-btn" data-testid="settle-toggle" aria-expanded="${!!ui.paidOpen}" aria-controls="co-paid-body"><span>Who paid? · Settle up</span>${st.transfers.length ? ` <span class="sg-n">${st.transfers.length}</span>` : ""}<span class="co-chev" aria-hidden="true">▾</span></button>
        <div id="co-paid-body" ${ui.paidOpen ? "" : "hidden"}><div class="co-settle">${st.paid.length ? (st.transfers.length ? `<h4>To settle up</h4><ul>${st.transfers.map((t) => `<li data-testid="settle-transfer">${G_.avatar(G_.member(plan, t.from), 22)} <b>${nm(t.from)}</b> ${t.from === me ? "pay" : "pays"} <b>${nm(t.to)}</b> <b class="co-amt">${U.money(t.usd)}</b></li>`).join("")}</ul>` : `<p class="co-even">Everyone is even ✓</p>`) : `<p class="s-muted">Pick who paid for each thing below. We'll work out the fewest payments to even up.</p>`}</div>
        <ul class="co-paid-list">${paidRows}</ul></div></section>`}
    </div>`;
    // A real button (UX audit 9: the old <details> summary looked like a heading).
    $("[data-testid=settle-toggle]", el)?.addEventListener("click", (e) => {
      ui.paidOpen = !ui.paidOpen;
      const btn = e.currentTarget, box = $(".co-paid", el);
      btn.setAttribute("aria-expanded", String(ui.paidOpen)); box.classList.toggle("open", ui.paidOpen);
      $("#co-paid-body", el).hidden = !ui.paidOpen;
    });
    el.querySelectorAll("select[data-paid]").forEach((sel) => sel.addEventListener("change", () => {
      const [kind, id] = sel.dataset.paid.split(/:(.*)/s), v = sel.value || null;
      S.update(plan.id, (p) => {
        const t = kind === "stay" ? p.stays.find((x) => x.id === id) : kind === "ev" ? p.events.find((x) => x.id === id) : (p.budgetExtras || []).find((x) => x.id === id);
        if (t) { if (v) t.paidBy = v; else delete t.paidBy; }
      }, "who paid");
      sel.blur();
      App.sheets.refresh();
    }));
  }

  App.sheets.register("costs", { title: "Costs", width: 520, render });
  App.costs = { perPerson, model, rooms, hotelStay, money, symbol, CURRENCIES };

  // The header always shows a cost pill ("$N your share" / "$N average per person", or "Costs" before any price): js/s/app.js.
})();
