/* Tripboard (simple): the Plan list, i.e. the trip's itinerary. Also the "stop" sheet (add/edit a stop).
 *
 *   App.plan = { mount(el), render(plan, {day}), scrollTo(iso | itemId | stayId), util }
 *
 * Layout, top to bottom: route strip → Today card (during the trip) → for each stop: travel connector card,
 * stop header (photo, hotel row, guide link), its days (items + inline "Add to <day>…" box), its Ideas.
 *
 * Rendering is keyed per block (route strip, today card, connector, stop header, day header, day items, day add box,
 * ideas). A block's DOM is only replaced when its HTML changed, so scroll position and the focused add box survive
 * re-renders (the add box's HTML never changes, so it's never replaced while typing).
 * All interaction is delegated from the root (no inline handlers: the server's CSP forbids them, except
 * onerror="this.remove()" on images).
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, G = App.group, { $, $$, esc } = U;

  let host = null, root = null, lastPlanId = null, io = null, userScrolled = false, lastDayEmitted = null;
  const closedIdeas = new Set(); // Ideas lists are open unless the user folds them
  const pastOpen = new Set(); // trips whose "Earlier days" the user unfolded (during the trip, past days are folded)
  const wikiImg = {}; // stop/place key → image url | "" (live photo for stops/items without bundled photos)
  // Photos arrive asynchronously (App.geo.photo: server /api/photos when signed in, else Wikipedia); repaint once per burst.
  const repaintSoon = U.debounce(() => { const p = App.store.active(); if (p && root) render(p); }, 250);
  let photoJobs = 0; const photoQueue = [];
  function lookupPhoto(key, q, near) {
    if (wikiImg[key] !== undefined || !App.geo?.photo) return;
    const cached = App.geo.photoCached?.(q, near);
    if (cached !== undefined) { wikiImg[key] = cached?.url || ""; return; }
    wikiImg[key] = "";
    photoQueue.push([key, q, near]); pumpPhotos();
  }
  function pumpPhotos() {
    while (photoJobs < 3 && photoQueue.length) {
      const [key, q, near] = photoQueue.shift(); photoJobs++;
      App.geo.photo(q, near).then((v) => { if (v?.url) { wikiImg[key] = v.url; repaintSoon(); } }).catch(() => {})
        .finally(() => { photoJobs--; pumpPhotos(); });
    }
  }

  // ───────────── Helpers ─────────────
  const today = () => (App.today?.() || U.today());
  const isISO = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const weekday = (iso) => U.fmtDate(iso, { weekday: "short" });
  const nightsText = (n) => `${n} ${n === 1 ? "night" : "nights"}`;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  /** Nights of a stop: from its dates, or the plain `nights` number on undated trips. */
  const nightsOf = (s) => Q.nights(s) || +s?.nights || 0;

  function guideIndex(stay) {
    const g = App.data.guideFor(stay), out = [];
    if (!g) return out;
    (g.places || []).forEach((p) => out.push({ ...p, _food: false }));
    (g.food || []).forEach((f) => out.push({ ...f, _food: true }));
    return out;
  }
  const norm = (s) => String(s || "").toLowerCase().replace(/\s*\(alt\)$/, "").trim();
  function stayImage(stay) {
    if (!stay) return null;
    const bundled = App.data.placeImage(stay.dataKey) || App.data.placeImage(stay.name) || App.data.guideFor(stay)?.places?.find((p) => p.image)?.image;
    if (bundled) return bundled;
    const live = App.geo?.guideCached?.(stay)?.image;
    if (live) return live;
    if (stay.name) lookupPhoto(stay.name, stay.name, { lat: stay.lat, lng: stay.lng });
    return wikiImg[stay.name] || null;
  }
  function eventImage(plan, e) {
    if (!e || e.kind === "travel" || e.kind === "note") return null;
    const direct = App.data.placeImage(e.title) || App.data.placeImage(e.location) || (e.ref?.aid && App.data.placeImage(e.ref.aid));
    if (direct) return direct;
    const st = Q.stay(plan, e.stayId);
    if (!st) return null;
    const t = norm(e.title), l = norm(e.location);
    const hit = guideIndex(st).find((g) => g.image && (norm(g.name) === t || norm(g.name) === l));
    if (hit?.image) return hit.image;
    const lv = (App.geo?.guideCached?.(st)?.places || []).find((g) => g.image && (norm(g.name) === t || norm(g.name) === l));
    if (lv) return lv.image;
    // Signed in to a server: look up a photo for real places (with coordinates); never in local mode (no per-item Wikipedia calls).
    if (App.geo?.live?.() && e.lat != null && e.lng != null && e.kind !== "lodging" && (e.location || e.title)) {
      const q = e.location || e.title, key = `ev:${q}@${(+e.lat).toFixed(3)},${(+e.lng).toFixed(3)}`;
      lookupPhoto(key, q, { lat: e.lat, lng: e.lng, wiki: false });
      return wikiImg[key] || null;
    }
    return null;
  }
  /** The place line under an item's title, without repeating the title ("Jerónimos Monastery, Lisbon, Portugal" under
   *  "Jerónimos Monastery" → "Lisbon, Portugal"); empty when it would only repeat it. */
  function placeLine(e) {
    const loc = (e.location || "").trim(), t = (e.title || "").trim();
    if (!loc || norm(loc) === norm(t)) return "";
    if (t && norm(loc).startsWith(norm(t))) return loc.slice(t.length).replace(/^[\s,·–-]+/, "");
    return loc;
  }
  function costText(c, short) {
    if (!c || c.usd == null || isNaN(c.usd)) return "";
    if (c.label && !short) return c.label;
    return `${U.money(c.usd)}${c.perPerson ? " per person" : ""}`;
  }
  /** Directions to a thing on the map. Without coordinates only a typed place/address is searched; a bare title
   *  ("Fado dinner") is not a place, so this returns null and callers offer "Add place" instead of guessing. */
  function directionsUrl(e, stay) {
    const lat = e?.lat ?? e?.from?.lat, lng = e?.lng ?? e?.from?.lng;
    if (lat != null && lng != null) return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
    const where = String(e?.location || "").trim();
    const q = where ? [where, stay?.name && !where.toLowerCase().includes(String(stay.name).toLowerCase()) ? stay.name : ""].filter(Boolean).join(", ") : "";
    return q ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(q)}` : null;
  }
  /** A labelled map search for a title with no place (only where the place can't be added, e.g. view only). */
  function mapSearchUrl(e, stay) {
    const q = [e?.title || e?.name, stay?.name].filter(Boolean).join(", ");
    return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : null;
  }
  /** The one Directions button style on the Today card (next thing, the next thing with a place, tonight's hotel). */
  const dirButton = (url, testid, what) => `<a class="s-btn primary sm sp-dir" data-act="link" href="${esc(url)}" target="_blank" rel="noopener" data-testid="${testid}"${what ? ` title="Directions to ${esc(what)}"` : ""}>➤ Directions</a>`;
  /** The next thing's one button: Directions, or "Add place" when it has no place yet. */
  function nextActHTML(plan, e, stay) {
    const url = directionsUrl(e, stay);
    if (url) return dirButton(url, "today-directions", e.title || e.location);
    return App.readOnly?.(plan) ? "" : `<button class="s-btn sm sp-dir" data-act="add-place" data-id="${esc(e.id)}" data-testid="add-place">📍 Add place</button>`;
  }
  /** Where to book a chosen hotel: its own page, else a Booking.com search for the stop's dates and group. */
  function hotelBookUrl(h, stay, plan) {
    if (h?.url && /^https?:\/\//i.test(h.url)) return h.url;
    const links = App.hotelSheet?.links?.(h, stay, plan) || [];
    const bk = links.find((l) => /booking\.com/i.test(l[1] || ""));
    if (bk) return bk[1];
    const n = Math.max(1, G.members(plan).length || plan.people || 2);
    return `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(`${h.name} ${stay.name}`)}${stay.checkin ? `&checkin=${stay.checkin}&checkout=${stay.checkout}` : ""}&group_adults=${n}&no_rooms=${Math.ceil(n / 2)}&group_children=0`;
  }
  /** "Any time" first (like all-day items in a calendar), in their original order; then timed ones by start. */
  function sortRows(rows) {
    return rows.map((r, i) => ({ r, i })).sort((a, b) => {
      const ta = U.toMin(a.r.ev.start), tb = U.toMin(b.r.ev.start);
      if (ta != null && tb != null) return ta - tb || a.i - b.i;
      if (ta != null) return 1;
      if (tb != null) return -1;
      return a.i - b.i;
    }).map((x) => x.r);
  }
  /** Booking/search links for a leg, by its mode (js/places.js; the store keeps a leg's links in step with it). */
  const travelLinks = (mode, a, b, date) => App.places.legLinks(mode, a, b, date);
  /** The site a link goes to ("Trip.com"), from its URL. */
  function siteOf(url) {
    try { const h = new URL(url).hostname.replace(/^www\./, ""); const parts = h.split("."); const d = parts.slice(-2).join("."); return d.charAt(0).toUpperCase() + d.slice(1); } catch (e) { return ""; }
  }
  /** Travel card buttons: each named after its site when the label is long, never two identical buttons. */
  function bookLinks(links) {
    const seenU = new Set(), seenS = new Set(), out = [];
    (links || []).forEach((l) => {
      if (!l?.url) return;
      const u = String(l.url).trim().replace(/\/+$/, "").toLowerCase();
      const lb = String(l.label || "").trim();
      const site = siteOf(l.url);
      const short = lb && lb.length <= 22 ? lb : site ? `Book on ${site}` : "Book";
      if (seenU.has(u) || seenS.has(short.toLowerCase())) return;
      seenU.add(u); seenS.add(short.toLowerCase());
      out.push({ ...l, short });
    });
    return out;
  }
  const memberName = (plan, id) => G.member(plan, id)?.name || "Someone";
  const organizerName = (plan) => G.members(plan).find((m) => m.role === "organizer")?.name || "the organizer";

  // ───────────── Suggestions: plain sentences + cards ─────────────
  /** "Apr 2–5", "Apr 30–May 3" (no year: the trip header already says it). */
  function shortRange(a, b) {
    if (!a) return "";
    if (!b || a === b) return U.fmtDate(a);
    const ma = U.fmtDate(a, { month: "short" }), mb = U.fmtDate(b, { month: "short" });
    return ma === mb ? `${U.fmtDate(a)}–${U.fmtDate(b, { day: "numeric" })}` : `${U.fmtDate(a)}–${U.fmtDate(b)}`;
  }
  const whenText = (x) => (x?.date ? `${U.fmtDay(x.date).replace(/,.*$/, "")}${x.start ? " " + U.fmtTime(x.start) : ""}` : x?.start ? U.fmtTime(x.start) : "");
  const listJoin = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
  /** What changes, as verb phrases about `name` ("moving Dinner to Fri, May 15", "changing its time to 9pm"). The
   *  first phrase names the thing; the rest say "it"/"its". */
  function changePhrases(plan, s, name) {
    const d = s.data || {}, b = s.before || {}, out = [];
    const subj = () => (out.length ? "it" : name), poss = () => (out.length ? "its" : `${name}'s`);
    if ("date" in d && d.date !== b.date) out.push(d.date ? `moving ${subj()} to ${U.fmtDay(d.date)}` : `making ${subj()} an idea (no day)`);
    if (("start" in d || "end" in d) && (d.start !== b.start || d.end !== b.end)) {
      const st = "start" in d ? d.start : b.start, en = "end" in d ? d.end : b.end;
      out.push(st ? `changing ${poss()} time to ${U.fmtTimeRange(st, en)}` : `making ${subj()} any time`);
    }
    if ("optional" in d && !!d.optional !== !!b.optional) out.push(d.optional ? `making ${subj()} a backup option` : `making ${subj()} part of the plan`);
    if ("title" in d && d.title !== b.title) out.push(`renaming ${subj()} “${d.title}”`);
    if ("location" in d && d.location !== b.location) out.push(d.location ? `changing ${poss()} place to ${d.location}` : `removing ${poss()} place`);
    if ("cost" in d && JSON.stringify(d.cost) !== JSON.stringify(b.cost)) out.push(costText(d.cost) ? `setting ${poss()} cost to ${costText(d.cost)}` : `removing ${poss()} cost`);
    if ("status" in d && d.status !== b.status) out.push(d.status === "booked" ? `marking ${subj()} booked` : `marking ${subj()} not booked`);
    if ("notes" in d && d.notes !== b.notes) out.push(`updating ${poss()} notes`);
    if (("checkin" in d || "checkout" in d) && (d.checkin !== b.checkin || d.checkout !== b.checkout)) {
      const ci = d.checkin || b.checkin, co = d.checkout || b.checkout, n = ci && co ? U.daysBetween(ci, co) : 0;
      out.push(`changing ${poss()} dates to ${shortRange(ci, co)}${n ? ` (${nightsText(n)})` : ""}`);
    }
    if ("name" in d && d.name !== b.name) out.push(`renaming ${subj()} ${d.name}`);
    return out;
  }
  function sentence(plan, s, { inDay = false } = {}) {
    const who = memberName(plan, s.authorId), d = s.data || {}, b = s.before || {};
    // Under its own day, the day name would repeat the header ("Adding Fado night · 9pm" under Saturday).
    const when = inDay && d.date ? (d.start ? U.fmtTime(d.start) : "") : whenText(d);
    switch (s.type) {
      case "add_event": return `${who} suggests adding ${d.title || "something"}${when ? ` · ${when}` : ""}`;
      case "edit_event": { const t = b.title || "this", ph = changePhrases(plan, s, t); return `${who} suggests ${ph.length ? listJoin(ph) : `changing ${t}`}`; }
      case "remove_event": return `${who} suggests removing ${b.title || "this"}`;
      case "idea": return `${who} has an idea: ${d.title || "Idea"}`;
      case "hotel": return d?.name ? `${who} suggests staying at ${d.name}${d.pn != null ? ` (${U.money(d.pn)}/night)` : ""}` : `${who} suggests no hotel here`;
      case "add_stop": return `${who} suggests adding a stop: ${d.name || "new stop"}${d.checkin ? ` (${shortRange(d.checkin, d.checkout)})` : ""}`;
      case "remove_stop": return `${who} suggests removing the stop ${b.name || ""}`.trim();
      case "edit_stop": { const t = b.name || Q.stay(plan, s.targetId)?.name || "this stop", ph = changePhrases(plan, s, t); return `${who} suggests ${ph.length ? listJoin(ph) : `changing ${t}`}`; }
      default: return `${who} suggests a change`;
    }
  }
  /** The suggestion without its author ("Adding Hotpot · 7pm"): the card's "Suggested by Bea" label names them. */
  function whatOf(plan, s, opts) {
    const full = sentence(plan, s, opts), who = memberName(plan, s.authorId);
    let r = full;
    if (full.startsWith(`${who} suggests `)) r = full.slice(who.length + 10);
    else if (full.startsWith(`${who} has an idea: `)) r = "Idea: " + full.slice(who.length + 14);
    return r.charAt(0).toUpperCase() + r.slice(1);
  }
  function proposalHTML(plan, s, { open = false, inDay = false } = {}) {
    const m = G.member(plan, s.authorId), t = G.tally(plan, s), me = G.meId(plan), my = s.votes?.[me] || 0;
    const canDecide = G.canDecide(plan), ro = App.readOnly?.(plan);
    const by = `<small class="gp-by" data-testid="proposal-by">Suggested by <b>${esc(s.authorId === me ? "you" : m?.name || "someone")}</b></small>`;
    if (ro) return `<div class="sp-prop gp-ghost" data-testid="proposal" data-sug="${esc(s.id)}" style="--c:${esc(m?.color || "#1a73e8")}">
      <div class="sp-prop-main">${G.avatar(m, 26)}
        <div class="sp-prop-txt">${by}<b>${esc(whatOf(plan, s, { inDay }))}</b>${s.message ? `<small>“${esc(s.message)}”</small>` : ""}</div></div>
      ${t.up || t.down ? `<div class="sp-prop-acts"><span class="sp-tally">👍 ${t.up || 0} · 👎 ${t.down || 0}</span></div>` : ""}</div>`;
    return `<div class="sp-prop gp-ghost" data-testid="proposal" data-sug="${esc(s.id)}" ${open ? `data-act="open-sug"` : ""} style="--c:${esc(m?.color || "#1a73e8")}">
      <div class="sp-prop-main">${G.avatar(m, 26)}
        <div class="sp-prop-txt">${by}<b>${esc(whatOf(plan, s, { inDay }))}</b>${s.message ? `<small>“${esc(s.message)}”</small>` : ""}${s.comments?.length ? `<small class="sp-prop-c">💬 ${plural(s.comments.length, "comment")}</small>` : ""}</div></div>
      <div class="sp-prop-acts">
        <button class="sp-vote ${my > 0 ? "on" : ""}" data-act="vote" data-v="1" data-testid="vote-up" aria-label="Vote yes" aria-pressed="${my > 0}">👍 <span>${t.up || ""}</span></button>
        <button class="sp-vote ${my < 0 ? "on" : ""}" data-act="vote" data-v="-1" data-testid="vote-down" aria-label="Vote no" aria-pressed="${my < 0}">👎 <span>${t.down || ""}</span></button>
        ${canDecide ? `<span class="sp-grow"></span><button class="gp-accept sp-accept" data-act="accept" data-testid="accept">Accept</button><button class="gp-decline sp-decline" data-act="decline" data-testid="decline">Not now</button>` : ""}
      </div></div>`;
  }
  /** Shared click handling for proposal buttons (used by the plan list and the item sheet). Returns true if handled. */
  function proposalAction(act, el) {
    const card = el.closest("[data-sug]"); if (!card) return false;
    const plan = App.store.active(), sid = card.dataset.sug, s = plan?.suggestions?.find((x) => x.id === sid);
    if (!s) return false;
    if (act === "vote") { G.vote(plan.id, sid, +el.dataset.v); return true; }
    if (act === "accept") {
      const title = G.describe(plan, s).title;
      if (G.accept(plan.id, sid)) App.undoToast(`Accepted: ${title}`); else App.ui.toast("Couldn't apply that suggestion: the item may have been removed.");
      return true;
    }
    if (act === "decline") { G.decline(plan.id, sid); App.undoToast(`Not now: ${G.describe(plan, s).title}`); return true; }
    return false;
  }

  /** "$180/night · $720 for 2 rooms" using the same numbers as the hotel sheet and Costs. */
  function hotelPrice(h, stay, plan) {
    const m = (n) => (App.costs?.money ? App.costs.money(n, {}, plan) : U.money(n));
    const x = App.hotelSheet?.nums ? App.hotelSheet.nums(h, stay, plan) : { pn: h.pn, total: h.total, rooms: 1 };
    if (x.pn == null && x.total == null) return "";
    return [x.pn != null ? `${m(x.pn)}/night` : "", x.total != null ? `${m(x.total)} for ${x.rooms} room${x.rooms === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  }

  // ───────────── Model for rendering ─────────────
  function build(plan) {
    const stays = plan.stays, days = Q.days(plan), tIso = today();
    // Suggestions about dates that have passed live under "Past dates" in To decide, not inline
    const fresh = (x) => !App.decide?.isPast?.(plan, x);
    const open = G.open(plan).filter(fresh), targets = {};
    Object.entries(G.targetsIndex(plan)).forEach(([k, v]) => { const f = v.filter(fresh); if (f.length) targets[k] = f; });
    const byStay = new Map(stays.map((s) => [s.id, { stay: s, days: [], legs: [], ideas: [], ideaSugs: [], sugs: [] }]));
    const orphan = { ideas: [], ideaSugs: [], sugs: [] };
    const dayStay = (iso) => (stays.length ? Q.stayForDate(plan, iso) : null);
    // intercity legs → connector before their destination stop
    const legIds = new Set();
    plan.events.filter((e) => e.kind === "travel" && e.intercity).sort(Q.cmpEvents).forEach((e) => {
      const st = stays.find((s) => s.id === e.stayId) || (e.date && stays.find((s) => s.checkin === e.date));
      if (st) { byStay.get(st.id).legs.push(e); legIds.add(e.id); }
    });
    const dayRows = {};
    days.forEach((iso) => (dayRows[iso] = []));
    plan.events.forEach((e) => {
      if (legIds.has(e.id)) return;
      if (!e.date) {
        const g = e.stayId && byStay.get(e.stayId);
        (g ? g.ideas : orphan.ideas).push(e);
        return;
      }
      if (dayRows[e.date]) dayRows[e.date].push({ kind: "item", ev: e });
      else if (e.endDate) U.dateRange(e.date, e.endDate).forEach((d) => dayRows[d]?.push({ kind: "item", ev: e }));
      else { const g = e.stayId && byStay.get(e.stayId); (g ? g.ideas : orphan.ideas).push(e); } // outside the trip's dates
    });
    open.forEach((s) => {
      const d = s.data || {};
      if (s.type === "add_event") {
        if (d.date && dayRows[d.date]) dayRows[d.date].push({ kind: "ghost", s, ev: d });
        else { const g = d.stayId && byStay.get(d.stayId); (g ? g.ideaSugs : orphan.ideaSugs).push(s); }
      } else if (s.type === "idea") { const g = d.stayId && byStay.get(d.stayId); (g ? g.ideaSugs : orphan.ideaSugs).push(s); }
      else if (s.type === "hotel" || s.type === "edit_stop" || s.type === "remove_stop") { const g = byStay.get(s.targetId); (g ? g.sugs : orphan.sugs).push(s); }
      else if (s.type === "add_stop") orphan.sugs.push(s);
      else if (s.targetId && !plan.events.some((e) => e.id === s.targetId)) orphan.sugs.push(s);
    });
    days.forEach((iso, i) => {
      const st = dayStay(iso);
      const g = st && byStay.get(st.id);
      if (g) g.days.push({ iso, n: i + 1, rows: sortRows(dayRows[iso]), today: iso === tIso });
    });
    // Undated stops: "Day 1, Day 2…" slots from `nights` (their activities live in Ideas until dates are set)
    if (stays.some((s) => !s.checkin)) {
      let n = days.length;
      stays.forEach((s) => {
        if (s.checkin) return;
        const k = Math.max(1, nightsOf(s));
        for (let i = 0; i < k; i++) byStay.get(s.id).days.push({ iso: null, slot: `${s.id}:${i}`, stayId: s.id, n: ++n, rows: [], today: false });
      });
    }
    return { stays, days, byStay, orphan, targets, tIso, legIds, dayRows, dayStay };
  }

  // ───────────── HTML ─────────────
  function routeHTML(plan, M) {
    const chips = M.stays.map((s) => {
      const img = stayImage(s), n = nightsOf(s);
      return `<button class="sp-chip" data-act="chip" data-stay="${esc(s.id)}" data-testid="route-chip" style="--sc:${esc(s.color)}">
        <span class="sp-chip-img" ${img ? `style="background-image:url('${esc(img)}')"` : ""}>${img ? "" : esc((s.name || "?")[0])}</span>
        <span class="sp-chip-t"><b>${esc(s.name)}</b><small>${n ? nightsText(n) : "No dates"}</small></span></button>`;
    }).join(`<span class="sp-chip-sep" aria-hidden="true">›</span>`);
    return `<nav class="sp-route" aria-label="Stops">${chips}<button class="sp-chip add" data-act="add-stop" data-testid="add-stop">＋ Stop</button></nav>`;
  }

  /** "Preview Day 1": the Today card exactly as it will look on Day 1 (before the trip only). */
  const previewOn = new Set();
  function previewing(plan, M) {
    if (!previewOn.has(plan.id) || !M.days.length || !plan.startDate || M.tIso >= plan.startDate) return null;
    return M.days[0];
  }
  /** The stop you sleep at on night `iso` (none on the last day of the trip). */
  const tonightStay = (M, iso) => M.stays.find((s) => s.checkin && iso >= s.checkin && iso < s.checkout) || null;
  /** What's next on day `t`: the first timed thing not over yet (on the real today), else the first "any time" one.
   *  { next, go }: next is shown as NEXT even without a place (it offers "Add place", UX audit 12); go is then the
   *  first thing after it that has a place, which gets the Directions button. */
  function nextUp(plan, t, real) {
    const evs = Q.eventsOn(plan, t).filter((e) => e.kind !== "note");
    const now = new Date().getHours() * 60 + new Date().getMinutes();
    const timed = evs.filter((e) => e.start).sort((a, b) => U.toMin(a.start) - U.toMin(b.start));
    const list = [...timed.filter((e) => !real || (U.toMin(e.end || e.start) ?? 0) >= now), ...evs.filter((e) => !e.start)];
    const next = list[0] || null;
    return { next, go: next && !directionsUrl(next) ? list.find((e) => directionsUrl(e)) || null : null };
  }
  /** During the trip (or "Preview Day 1"): today's day itself sits at the top, marked Today: its things (with
   *  Directions on the next one), its add box and tonight's hotel. It is the real day, not a copy: the stop below
   *  doesn't list it again, and tonight's hotel row moves up here instead of showing twice. */
  function todayBlock(plan, M, pv) {
    const t = pv || M.tIso;
    if (!plan.startDate || !plan.endDate || t < plan.startDate || t > plan.endDate || !M.days.includes(t)) return null;
    const st = M.dayStay(t), g = st && M.byStay.get(st.id);
    const d = g?.days.find((x) => x.iso === t) || { iso: t, n: M.days.indexOf(t) + 1, rows: sortRows(M.dayRows[t] || []), today: t === M.tIso };
    const legs = M.stays.flatMap((s) => M.byStay.get(s.id).legs.filter((e) => e.date === t));
    const { next, go } = nextUp(plan, t, !pv && t === U.today());
    const ts = tonightStay(M, t);
    const ro = App.readOnly?.(plan);
    const children = [];
    if (pv) children.push({ key: "pv", html: `<div class="sp-today-pv"><span class="sp-pv-tag" data-testid="preview-tag">Preview</span><span>This is what you'll see on ${esc(U.fmtDayLong(t))}</span><button class="sp-link" data-act="exit-preview" data-testid="exit-preview">Exit preview</button></div>` });
    children.push({
      key: "day:" + t, wrap: `<div class="sp-day" data-testid="day" data-date="${t}"></div>`,
      children: [{ key: "h", html: dayHeadHTML(plan, { ...d, today: !pv && d.today }, M, { top: true }) },
        { key: "items", html: dayItemsHTML(plan, d, M, { next, go, legs, stay: ts || st, today: true }) },
        ...(ro ? [] : [{ key: "add", html: addHTML(t) }])],
    });
    if (ts) children.push({ key: "tonight", html: `<div class="sp-tonight" data-testid="tonight"><small class="sp-tonight-l">Tonight</small>${hotelRowHTML(plan, ts, { tonight: true })}</div>` });
    return {
      t, tonightId: ts?.id || null,
      block: { key: "today", wrap: `<section class="sp-today ${pv ? "preview" : ""}" data-testid="today-card" ${pv ? `data-preview="1"` : ""}></section>`, children },
    };
  }

  /** Before the trip: a countdown with "Preview Day 1". After it: "Trip finished". (During it: the Today card.) */
  function phaseHTML(plan, M) {
    const t = M.tIso;
    if (!plan.startDate || !plan.endDate || !M.days.length) return "";
    if (t < plan.startDate) {
      const n = U.daysBetween(t, plan.startDate);
      return `<section class="sp-phase" data-testid="countdown-card"><span class="sp-phase-ic" aria-hidden="true">🗓</span>
        <span class="sp-phase-t"><b>Trip starts ${n === 1 ? "tomorrow" : `in ${n} days`}</b><small>${esc(U.fmtDayLong(plan.startDate))}</small></span>
        <button class="sp-link" data-act="preview" data-testid="preview-day1">Preview Day 1</button></section>`;
    }
    if (t > plan.endDate) {
      return `<section class="sp-phase done" data-testid="finished-card"><span class="sp-phase-ic" aria-hidden="true">✓</span>
        <span class="sp-phase-t"><b>Trip finished</b><small>${esc(U.fmtRange(plan.startDate, plan.endDate))}</small></span>
        <button class="sp-link" data-act="goto-day" data-iso="${M.days[0]}" data-nofocus="1">See the whole plan</button></section>`;
    }
    return "";
  }
  /** During the trip, days before today fold into one "Earlier days (n)" row unless unfolded. */
  const inTrip = (plan, M) => !!(plan.startDate && plan.endDate && M.tIso >= plan.startDate && M.tIso <= plan.endDate);
  const pastCount = (plan, M) => (inTrip(plan, M) ? M.days.filter((d) => d < M.tIso).length : 0);
  const pastFolded = (plan, M) => pastCount(plan, M) > 0 && !pastOpen.has(plan.id);
  function earlierHTML(plan, M) {
    const n = pastCount(plan, M); if (!n) return "";
    const open = pastOpen.has(plan.id);
    return `<button class="sp-earlier" data-act="toggle-past" data-testid="earlier-days" aria-expanded="${open}">
      <span>✓</span><b>Earlier days</b><span class="sp-earlier-n">(${n})</span><small>${open ? "Hide" : `Day 1–${n}`}</small><span class="sp-chev">${open ? "▾" : "▸"}</span></button>`;
  }

  /** The modes a leg card offers: the app-wide order, minus the ones that make no sense for it (js/places.js). */
  const legModes = (plan, e) => (App.places?.legModes ? App.places.legModes(plan, e) : ["flight", "train", "bus", "car", "ferry"]);
  const NOW_A = { flight: "Now a flight", train: "Now a train", bus: "Now a bus", car: "Now by car", ferry: "Now a ferry", metro: "Now by metro", walk: "Now on foot" };
  const MODE_WORD = { train: "Train", flight: "Flight", car: "Car", bus: "Bus", ferry: "Ferry", metro: "Metro", walk: "Walk" };
  /** The card's second line: compact ends ("LIS → MAD", "Chengdu East → Zhangjiajie West"), or nothing when the title
   *  already says them. */
  function endsLine(head, a, b) {
    const h = head.toLowerCase();
    if (a.code && b.code) return h.includes(a.code.toLowerCase()) && h.includes(b.code.toLowerCase()) ? "" : `${a.code} → ${b.code}`;
    const short = (pt) => String(pt.name || "").replace(/\s+(?:(?:railway|rail|train)\s+)?station$/i, "").replace(/\s\([A-Z]{3}\)$/, "").trim();
    const x = short(a), y = short(b);
    return x && y && h.includes(x.toLowerCase()) && h.includes(y.toLowerCase()) ? "" : `${x} → ${y}`;
  }
  function travelHTML(plan, e, M, { next = false, dirNext = false, stay = null } = {}) {
    const from = e.from?.name || "", to = e.to?.name || Q.stay(plan, e.stayId)?.name || "";
    const booked = e.status === "booked";
    const timeTxt = e.start ? U.fmtTimeRange(e.start, e.end) + (e.end ? ` · ${U.duration(e.start, e.end)}` : "") : "";
    let links = bookLinks(e.links).slice(0, 2);
    if (!links.length && from && to) links = bookLinks(travelLinks(e.mode, { name: from }, { name: to }, e.date)).slice(0, 1);
    const sugs = M.targets[e.id] || [];
    const removing = sugs.find((s) => s.type === "remove_event");
    const badges = badgesHTML(plan, e, { booked: false });
    const head = e.title && !/^untitled$/i.test(e.title) ? e.title : from && to ? `${from} → ${to}` : "Travel";
    const ro = App.readOnly?.(plan);
    const modes = !(ro || removing);
    // Booked: one chip, in the place of the booking links. Not booked: a one-tap "Booked?" like the hotel row's.
    const bookState = booked ? `<span class="tb-chip green" data-testid="leg-booked-state">Booked ✓</span>`
      : ro ? "" : `<button class="sp-hbook" data-act="leg-booked" data-id="${esc(e.id)}" data-testid="leg-booked-toggle" aria-pressed="false" title="Tap once you've booked it">Booked?</button>`;
    const sub = [e.date ? U.fmtDay(e.date) : "No date", timeTxt, e.cost ? costText(e.cost, true) : ""].filter(Boolean).map(esc).join(" · ");
    return `<div class="sp-travel ${removing ? "gp-removing" : ""} ${modes ? "has-modes" : ""}" data-testid="travel-card" data-id="${esc(e.id)}">
      <div class="sp-travel-in" data-testid="item" data-id="${esc(e.id)}" data-act="open-item" tabindex="0">
      ${modes ? "" : `<span class="sp-travel-ic">${U.eventIcon(e)}</span>`}
      <span class="sp-travel-b">
        ${next ? `<small class="sp-next-l" data-testid="next-label">Next</small>` : ""}<b>${esc(head)}</b>
        ${from && to ? ((ft) => (ft ? `<small class="sp-travel-ft" data-testid="travel-ends" title="${esc(from)} → ${esc(to)}">${esc(ft)}</small>` : ""))(endsLine(head, e.from || { name: from }, e.to || { name: to })) : ""}
        <small data-testid="travel-sub">${sub}</small>
        ${modes ? `<span class="sp-legmodes" role="group" aria-label="How">${legModes(plan, e).filter((m) => MODE_WORD[m]).map((m) => `<button type="button" class="${e.mode === m ? "on" : ""}" data-act="leg-mode" data-id="${esc(e.id)}" data-mode="${m}" data-testid="leg-mode" aria-pressed="${e.mode === m}" title="${MODE_WORD[m]}" aria-label="${MODE_WORD[m]}">${U.MODE_ICON[m]}</button>`).join("")}</span>` : ""}
      </span>
        ${badges.length ? `<span class="sp-badges">${badges.join("")}</span>` : ""}
      </span>
      <span class="sp-travel-links">${next ? nextActHTML(plan, e, stay) : dirNext ? dirButton(directionsUrl(e, stay), "today-directions", e.title) : ""}${bookState}${booked ? "" : links.map((l) => `<a class="sp-book" data-act="link" data-testid="travel-book" href="${esc(l.url)}" target="_blank" rel="noopener" title="${esc(l.label || l.url)}">${esc(l.short)} ↗</a>`).join("")}</span>
    </div></div>${sugs.map((s) => proposalHTML(plan, s)).join("")}`;
  }

  /** The stop's hotel row: "Choose a hotel", or the chosen one with its price, booked state and a "Book ↗" link. */
  function hotelRowHTML(plan, s, { tonight = false } = {}) {
    const h = s.hotel, booked = !!(h?.booked || s.hotelBooked || s.booked || h?.status === "booked");
    if (!h) {
      const nHotels = App.data.hotelsFor(s).length;
      return `<div class="sp-hotel-wrap"><button class="sp-hotel" data-act="hotel" data-stay="${esc(s.id)}" data-testid="hotel-row"><span class="sp-hotel-ic">🛏</span><span class="sp-hotel-t"><b>Choose a hotel</b><small>${tonight ? `in ${esc(s.name)} · ` : ""}${nHotels ? `${nHotels} options with prices` : "Search or add your own"}</small></span><span class="sp-chev">›</span></button></div>`;
    }
    const thumb = h.images?.[0] || h.image;
    const dir = tonight ? directionsUrl({ lat: h.lat, lng: h.lng, location: h.address || h.name }, s) : null;
    // Not booked yet: "Booked?" beside the row, one tap (Undo in the toast). Booked: the row itself says so (un-marking
    // lives in the hotel sheet). View-only links just see the state.
    const toggle = booked || App.readOnly?.(plan) ? ""
      : `<button class="sp-hbook" data-act="hotel-booked" data-stay="${esc(s.id)}" data-testid="hotel-booked-toggle" aria-pressed="false" title="Tap once you've booked it">Booked?</button>`;
    return `<div class="sp-hotel-wrap"><button class="sp-hotel chosen" data-act="hotel" data-stay="${esc(s.id)}" data-testid="hotel-row">
        ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.remove()">` : `<span class="sp-hotel-ic">🛏</span>`}
        <span class="sp-hotel-t"><b data-testid="hotel-row-name">${esc(h.name)}</b><small data-testid="hotel-row-sub">${tonight && (h.address || h.area) ? esc(h.address || h.area) : hotelPrice(h, s, plan)}</small></span>
        ${booked ? `<span class="tb-chip green" data-testid="hotel-booked-state">Booked ✓</span>` : App.readOnly?.(plan) ? `<span class="tb-chip amber">Not booked</span>` : ""}</button>
      <span class="sp-hotel-acts">${toggle}
      ${booked ? "" : `<a class="sp-book" data-act="link" data-testid="hotel-book" href="${esc(hotelBookUrl(h, s, plan))}" target="_blank" rel="noopener" title="Book ${esc(h.name)}">Book ↗</a>`}
      ${dir ? dirButton(dir, "tonight-directions", h.name) : ""}</span></div>`;
  }

  function stopHeadHTML(plan, s, g, M, { noHotel = false } = {}) {
    const img = stayImage(s), n = nightsOf(s);
    const removing = g.sugs.find((x) => x.type === "remove_stop");
    const hotelRow = noHotel ? "" : hotelRowHTML(plan, s);
    const ro = App.readOnly?.(plan);
    // View only: the same header (photo, name, dates, nights), just nothing to edit.
    const editAttr = (extra = "") => (ro ? "" : ` data-act="stop-edit" data-stay="${esc(s.id)}"${extra}`);
    const nightsHTML = !(s.checkin || !plan.startDate) ? ""
      : ro ? (n ? `<div class="sp-nights ro" data-testid="stop-nights-inline"><span>${nightsText(n)}</span></div>` : "")
      : `<div class="sp-nights" data-testid="stop-nights-inline"><button data-act="nights" data-d="-1" data-stay="${esc(s.id)}" aria-label="One night fewer in ${esc(s.name)}" ${n <= 1 ? "disabled" : ""}>−</button><span>${nightsText(n)}</span><button data-act="nights" data-d="1" data-stay="${esc(s.id)}" aria-label="Add a night in ${esc(s.name)}">+</button></div>`;
    return `<header class="sp-stop-head" data-testid="stop-head">
      <div class="sp-stop-photo ${img ? "" : "noimg"} ${ro ? "ro" : ""}" ${img ? `style="background-image:url('${esc(img)}')"` : ""}${editAttr()}>
        <div class="sp-stop-title ${removing ? "gp-removing" : ""}" ${ro ? "" : `role="button" tabindex="0" data-testid="stop-edit" aria-label="Edit ${esc(s.name)}"`}${editAttr()}><h2>${esc(s.name)}</h2><span>${s.checkin ? esc(U.fmtRange(s.checkin, s.checkout)) : "Dates not set"}</span></div>
        ${nightsHTML}
        ${ro ? "" : `<button class="sp-stop-edit" data-act="stop-menu" data-stay="${esc(s.id)}" data-testid="stop-menu" aria-label="More options for ${esc(s.name)}">⋯</button>`}
      </div>
      <div class="sp-stop-acts ${hotelRow ? "" : "solo"}">${hotelRow}
        <button class="sp-guide" data-act="guide" data-stay="${esc(s.id)}" data-testid="guide-link"><span>📖</span><span><b>Guide</b><small>${App.data.guideFor(s) ? "Places & food" : `About ${esc(String(s.name || "").split(/[·,]/)[0].trim())}`}</small></span></button></div>
      ${!s.checkin ? `<p class="sp-nodates">Dates not set yet.${ro ? "" : ` <button class="sp-link" data-act="set-dates" data-testid="set-dates">Set dates</button>`}</p>` : ""}
      ${g.sugs.map((x) => proposalHTML(plan, x)).join("")}
    </header>`;
  }

  function dayHeadHTML(plan, d, M, { top = false } = {}) {
    if (!d.iso) return `<div class="sp-day-h slot"><h3><span class="sp-day-n">Day ${d.n}</span></h3></div>`;
    const st = M.dayStay(d.iso);
    // Today's block sits above the stops: it says which stop it belongs to ("Today in Lisbon"), so that stop's own
    // section doesn't seem to start on the next day.
    const arrive = st && st.checkin === d.iso && d.n > 1;
    const tag = top && d.today ? `<span class="sp-today-tag" data-testid="today-tag">Today${st ? ` in <span data-testid="today-where">${esc(st.name)}</span>` : ""}</span> ` : "";
    const where = top && d.today ? "" : top && st ? ` <small class="sp-arrive" data-testid="today-where">${arrive ? "Arrive " : ""}${esc(st.name)}</small>`
      : arrive ? ` <small class="sp-arrive">Arrive ${esc(st.name)}</small>` : "";
    return `<div class="sp-day-h ${d.today ? "is-today" : ""}" data-act="day-select" data-iso="${d.iso}">
      <h3>${tag}<span class="sp-day-n">Day ${d.n}</span> · ${esc(U.fmtDay(d.iso))}${d.today && !top ? ` <span class="tb-chip blue">Today</span>` : ""}${where}</h3>
      <button class="s-icon sp-day-menu" data-act="day-menu" data-iso="${d.iso}" data-testid="day-menu" aria-label="More for this day" title="More for this day">⋯</button></div>`;
  }

  function badgesHTML(plan, e, { booked = true } = {}) {
    const badges = [];
    if (booked && e.status === "booked") badges.push(`<span class="tb-chip green">Booked</span>`);
    if (e.optional) badges.push(`<span class="tb-chip">Optional</span>`);
    if (G.members(plan).length > 1) {
      const me = G.meId(plan);
      const out = G.members(plan).filter((m) => G.rsvpOf(e, m.id) === "no");
      const names = out.map((m) => (m.id === me ? "You" : m.name));
      if (out.length) badges.push(`<span class="tb-chip red">${out.length > 2 ? `${out.length} are out` : out.length === 1 && out[0].id === me ? "You're out" : `${esc(names.join(" & "))} ${out.length > 1 ? "are" : "is"} out`}</span>`);
    }
    return badges;
  }

  /** 📍 only for an activity that is on the map; a neutral dot for one without a place (meals etc. keep theirs). */
  const itemIcon = (e) => (e.kind === "travel" || (e.kind && e.kind !== "activity") || e.lat != null ? U.eventIcon(e) : `<span class="sp-dot" aria-hidden="true">•</span>`);
  function itemHTML(plan, e, M, { grouped = false, next = false, dirNext = false, stay = null, today = false } = {}) {
    const sugs = M.targets[e.id] || [];
    const removing = sugs.find((s) => s.type === "remove_event");
    const remAuthor = removing && G.member(plan, removing.authorId);
    const img = eventImage(plan, e);
    const badges = badgesHTML(plan, e);
    const place = placeLine(e);
    // Today: every thing with a place gets a one-tap ➤ (the next one has the big Directions button)
    const go = today && !next && !dirNext ? directionsUrl(e, stay) : null;
    return `<div class="sp-item ${removing ? "gp-removing" : ""} ${next ? "is-next" : ""} k-${esc(e.kind)}" data-testid="item" data-id="${esc(e.id)}" data-act="open-item" tabindex="0">
      <span class="sp-time">${e.start ? `${esc(U.fmtTime(e.start))}${e.end ? `<small>${esc(U.fmtTime(e.end))}</small>` : ""}` : grouped ? "" : `<span class="any">Any time</span>`}</span>
      <span class="sp-ic">${itemIcon(e)}</span>
      <span class="sp-body">${next ? `<small class="sp-next-l" data-testid="next-label">Next</small>` : ""}<b>${esc(e.title)}</b>${place ? `<small>${esc(place)}</small>` : ""}${badges.length ? `<span class="sp-badges">${badges.join("")}</span>` : ""}</span>
      ${remAuthor ? `<span class="sp-rem-av" title="${esc(remAuthor.name)} suggests removing this">${G.avatar(remAuthor, 20)}</span>` : ""}
      ${e.cost ? `<span class="sp-cost">${esc(costText(e.cost, true))}</span>` : ""}
      ${img && !next && !go && !dirNext ? `<img class="sp-thumb" src="${esc(img)}" alt="" loading="lazy" onerror="this.remove()">` : ""}
      ${go ? `<a class="sp-go" data-act="link" data-testid="item-go" href="${esc(go)}" target="_blank" rel="noopener" title="Directions to ${esc(e.title)}" aria-label="Directions to ${esc(e.title)}">➤</a>` : ""}
      ${next ? nextActHTML(plan, e, stay) : dirNext ? dirButton(directionsUrl(e, stay), "today-directions", e.title) : ""}
    </div>${sugs.map((s) => proposalHTML(plan, s)).join("")}`;
  }

  /** opts (today's day only): next = the next thing (gets Directions), legs = travel between stops that day. */
  function dayItemsHTML(plan, d, M, { next = null, go = null, legs = [], stay = null, today = false } = {}) {
    const legHTML = legs.map((e) => travelHTML(plan, e, M, { next: next?.id === e.id, dirNext: go?.id === e.id, stay })).join("");
    if (!d.rows.length) return `<div class="sp-items">${legHTML || `<p class="sp-day-empty">Nothing planned yet.</p>`}</div>`;
    // Untimed activities come first (sortRows); when the day also has timed ones they sit under one small "Any time" label.
    const untimed = d.rows.filter((r) => !r.ev?.start).length, grouped = untimed > 0 && untimed < d.rows.length;
    const row = (r) => (r.kind === "ghost" ? proposalHTML(plan, r.s, { open: true, inDay: true }) : itemHTML(plan, r.ev, M, { grouped: grouped && !r.ev?.start, next: !!next && next.id === r.ev.id, dirNext: !!go && go.id === r.ev.id, stay, today }));
    return `<div class="sp-items">${legHTML}${grouped ? `<p class="sp-any-h" data-testid="any-time-label">Any time</p>${d.rows.slice(0, untimed).map(row).join("")}<div class="sp-any-end" aria-hidden="true"></div>${d.rows.slice(untimed).map(row).join("")}` : d.rows.map(row).join("")}</div>`;
  }
  const addHTML = (iso, d) => iso
    ? `<div class="sp-add"><span class="sp-add-ic">＋</span><input class="sp-add-in" data-testid="day-add-input" data-date="${iso}" placeholder="Add to ${esc(U.fmtDay(iso))}…" aria-label="Add something to ${esc(U.fmtDayLong(iso))}" autocomplete="off" enterkeyhint="done"></div>`
    : `<div class="sp-add"><span class="sp-add-ic">＋</span><input class="sp-add-in" data-testid="day-add-input" data-date="" data-stay="${esc(d.stayId)}" placeholder="Add an idea for Day ${d.n}…" aria-label="Add an idea for Day ${d.n}" autocomplete="off" enterkeyhint="done"></div>`;

  function ideasHTML(plan, key, ideas, sugs, M) {
    const n = ideas.length + sugs.length;
    if (!n) return "";
    const isOpen = !closedIdeas.has(key);
    return `<div class="sp-ideas ${isOpen ? "open" : ""}" data-testid="ideas">
      <button class="sp-ideas-h" data-act="toggle-ideas" data-key="${esc(key)}" aria-expanded="${isOpen}">💡 Ideas <span>(${n})</span><small>${key === "none" ? "not tied to a stop" : "no day yet"}</small><span class="sp-chev">${isOpen ? "▾" : "▸"}</span></button>
      ${isOpen ? `<div class="sp-ideas-list">${ideas.map((e) => `<div class="sp-idea" data-testid="item" data-idea="1" data-id="${esc(e.id)}" data-act="open-item">
          <span class="sp-ic">${U.eventIcon(e)}</span><span class="sp-idea-t"><b>${esc(e.title)}</b>${placeLine(e) ? `<small>${esc(placeLine(e))}</small>` : ""}</span>
          <button class="s-btn sm" data-act="idea-move" data-id="${esc(e.id)}" data-testid="idea-move">Move to day…</button></div>`).join("")}
        ${sugs.map((s) => proposalHTML(plan, s, { open: s.type === "add_event" })).join("")}</div>` : ""}
    </div>`;
  }

  function emptyHTML() {
    return `<section class="sp-empty" data-testid="plan-empty"><div class="sp-empty-art">🧭</div><h2>Where are you going?</h2>
      <p class="s-muted">Add your first stop: a city or town where you'll sleep. You can add more later.</p>
      <div class="sp-empty-search"><input class="tb-input sp-first-in" data-testid="first-stop-input" placeholder="Search a city, e.g. Tokyo" autocomplete="off"></div></section>`;
  }

  // ───────────── Keyed reconciliation ─────────────
  /** blocks: [{ key, html } | { key, wrap, children: blocks }]. Replaces only blocks whose html changed. */
  function reconcile(parent, blocks) {
    const existing = new Map();
    [...parent.children].forEach((el) => { if (el.dataset.key) existing.set(el.dataset.key, el); });
    let prev = null;
    blocks.forEach((b) => {
      const old = existing.get(b.key);
      existing.delete(b.key);
      let el = old;
      if (b.children) {
        if (!el || el._wrap !== b.wrap) { el = U.h(b.wrap); el._wrap = b.wrap; el.dataset.key = b.key; if (old) old.remove(); }
        reconcile(el, b.children);
      } else if (!el || el._html !== b.html) {
        el = b.html ? U.h(b.html) : document.createElement("div");
        el._html = b.html; el.dataset.key = b.key;
        if (old) { if (old.contains(document.activeElement)) restoreFocus = { key: b.key }; old.remove(); }
      }
      const want = prev ? prev.nextSibling : parent.firstChild;
      if (want !== el) parent.insertBefore(el, want);
      prev = el;
    });
    existing.forEach((el) => el.remove());
  }
  let restoreFocus = null;

  // ───────────── Render ─────────────
  function render(plan) {
    if (!root || !plan) return;
    const scroller = host, top = scroller.scrollTop;
    const M = build(plan);
    const blocks = [], ro = App.readOnly?.(plan);
    const addBlock = (html) => (ro ? [] : [{ key: "add", html }]);
    if (!M.stays.length) {
      blocks.push({ key: "empty", html: emptyHTML() });
    } else {
      blocks.push({ key: "route", html: routeHTML(plan, M) });
      if (ro) blocks.push({ key: "ro-note", html: `<p class="sp-ro-note" data-testid="viewer-note"><span aria-hidden="true">👁</span> You can view this trip. Only the people planning it can make changes.</p>` });
      const top = todayBlock(plan, M, previewing(plan, M));
      if (top) blocks.push(top.block);
      else { const ph = phaseHTML(plan, M); if (ph) blocks.push({ key: "phase", html: ph }); }
      const fold = pastFolded(plan, M), earlier = earlierHTML(plan, M);
      if (earlier) blocks.push({ key: "earlier", html: earlier });
      M.stays.forEach((s) => {
        const g = M.byStay.get(s.id);
        // Folded past: a stop you've already left disappears; the current stop shows from today on.
        if (fold && s.checkout && s.checkout <= M.tIso && g.days.every((d) => d.iso && d.iso < M.tIso)) return;
        const gd = { ...g, days: g.days.filter((d) => !(fold && d.iso && d.iso < M.tIso) && !(top && d.iso === top.t)) };
        g.legs.forEach((e) => { if (!(fold && e.date && e.date < M.tIso) && !(top && e.date === top.t)) blocks.push({ key: "leg:" + e.id, html: `<div class="sp-leg">${travelHTML(plan, e, M)}</div>` }); });
        const children = [{ key: "head", html: stopHeadHTML(plan, s, g, M, { noHotel: top?.tonightId === s.id }) }];
        if (!gd.days.length && !g.days.length) children.push({ key: "nodays", html: `<div class="sp-nodays"><p>${s.checkin ? "This stop is outside the trip's dates." : "No dates for this stop yet."}</p>${ro ? "" : `<button class="s-btn sm" data-act="stop-edit" data-stay="${esc(s.id)}">Set dates</button>`}</div>` });
        gd.days.forEach((d) => children.push(d.iso ? {
          key: "day:" + d.iso, wrap: `<div class="sp-day" data-testid="day" data-date="${d.iso}"></div>`,
          children: [{ key: "h", html: dayHeadHTML(plan, d, M) }, { key: "items", html: dayItemsHTML(plan, d, M) }, ...addBlock(addHTML(d.iso))],
        } : {
          key: "slot:" + d.slot, wrap: `<div class="sp-day slot" data-testid="day" data-date="" data-slot="${esc(d.slot)}"></div>`,
          children: [{ key: "h", html: dayHeadHTML(plan, d, M) }, ...addBlock(addHTML(null, d))],
        }));
        const ih = ideasHTML(plan, s.id, g.ideas, g.ideaSugs, M);
        if (ih) children.push({ key: "ideas", html: ih });
        blocks.push({ key: "stop:" + s.id, wrap: `<section class="sp-stop" data-testid="stop" data-stay="${esc(s.id)}" style="--sc:${esc(s.color)}"></section>`, children });
      });
    }
    const oi = ideasHTML(plan, "none", M.orphan.ideas, M.orphan.ideaSugs, M);
    if (oi) blocks.push({ key: "ideas:none", html: `<section class="sp-stop sp-orphans">${oi}</section>` });
    if (M.orphan.sugs.length) blocks.push({ key: "sugs:none", html: `<section class="sp-orphan-sugs"><h3>Other suggestions</h3>${M.orphan.sugs.map((s) => proposalHTML(plan, s)).join("")}</section>` });
    blocks.push({ key: "foot", html: `<div class="sp-foot"></div>` });

    restoreFocus = null;
    reconcile(root, blocks);
    if (lastPlanId === plan.id) scroller.scrollTop = top; else { scroller.scrollTop = 0; lastPlanId = plan.id; lastDayEmitted = null; }
    observeDays();
    if (dd.input && !dd.input.isConnected) hideDD();
    wireFirstStop();
  }

  // ───────────── Scrolling / selection ─────────────
  function findTarget(x) {
    if (!root || !x) return null;
    if (isISO(x)) return $(`[data-testid=day][data-date="${x}"]`, root);
    const sel = CSS.escape(String(x));
    return $(`[data-testid=item][data-id="${sel}"]`, root) || $(`[data-testid=travel-card][data-id="${sel}"]`, root) || $(`[data-testid=stop][data-stay="${sel}"]`, root);
  }
  function scrollTo(x, { flash = true, block = "start" } = {}) {
    let el = findTarget(x);
    if (!el) {
      // an idea in a collapsed list: open it first
      const plan = App.store.active(), e = plan?.events.find((v) => v.id === x);
      if (e && !e.date) { closedIdeas.delete(e.stayId || "none"); render(plan); el = findTarget(x); }
    }
    if (!el) {
      // a day (or item, stop) folded under "Earlier days": unfold, then go
      const plan = App.store.active();
      if (plan && !pastOpen.has(plan.id)) { pastOpen.add(plan.id); render(plan); el = findTarget(x); }
    }
    if (!el) return false;
    el.scrollIntoView({ behavior: "smooth", block });
    if (flash) { el.classList.remove("sp-flash"); void el.offsetWidth; el.classList.add("sp-flash"); setTimeout(() => el.classList.remove("sp-flash"), 1600); }
    return true;
  }
  function observeDays() {
    if (!io) return;
    $$("[data-testid=day]", root).forEach((el) => { if (!el._obs) { el._obs = true; io.observe(el); } });
  }
  const visible = new Map();
  function onIntersect(entries) {
    entries.forEach((en) => { if (en.isIntersecting) visible.set(en.target, en.boundingClientRect.top); else visible.delete(en.target); });
    if (!userScrolled) return;
    let best = null, bt = Infinity;
    visible.forEach((t, el) => { if (!el.isConnected) { visible.delete(el); return; } const top = el.getBoundingClientRect().top; if (top < bt) { bt = top; best = el; } });
    const iso = best?.dataset.date;
    if (iso && iso !== lastDayEmitted) { lastDayEmitted = iso; App.emit("select:day", { iso, source: "plan" }); }
  }

  // ───────────── Inline add (dropdown) ─────────────
  const dd = { el: null, input: null, items: [], idx: -1, seq: 0 };
  function ddEl() {
    if (!dd.el) { dd.el = U.h(`<div class="sp-dd" role="listbox" data-testid="add-dropdown"></div>`); document.body.appendChild(dd.el);
      dd.el.addEventListener("mousedown", (e) => { const o = e.target.closest("[data-i]"); e.preventDefault(); if (o) pickOpt(dd.items[+o.dataset.i]); }); }
    return dd.el;
  }
  function hideDD() { if (dd.el) dd.el.classList.remove("open"); dd.items = []; dd.idx = -1; dd.input = null; dd.seq++; }
  function placeDD() {
    if (!dd.input || !dd.el) return;
    const r = dd.input.getBoundingClientRect(), below = innerHeight - r.bottom;
    dd.el.style.left = Math.max(8, r.left - 30) + "px"; dd.el.style.width = Math.min(innerWidth - 16, r.width + 30) + "px";
    if (below < 260 && r.top > below) { dd.el.style.top = ""; dd.el.style.bottom = (innerHeight - r.top + 4) + "px"; dd.el.style.maxHeight = Math.min(360, r.top - 12) + "px"; }
    else { dd.el.style.bottom = ""; dd.el.style.top = (r.bottom + 4) + "px"; dd.el.style.maxHeight = Math.min(360, below - 12) + "px"; }
  }
  function renderDD(loading) {
    const el = ddEl();
    let lastGroup = null;
    const rows = dd.items.map((o, i) => {
      const head = o.group !== lastGroup ? `<div class="sp-dd-h">${esc(o.group)}</div>` : ""; lastGroup = o.group;
      return `${head}<div class="sp-dd-o ${i === dd.idx ? "on" : ""}" data-i="${i}" role="option" data-testid="add-option">
        ${o.image ? `<img src="${esc(o.image)}" alt="" loading="lazy" onerror="this.remove()">` : `<span class="sp-dd-ic">${o.icon || "📍"}</span>`}
        <span><b>${esc(o.name)}</b>${o.sub ? `<small>${esc(o.sub)}</small>` : ""}</span></div>`;
    }).join("");
    const q = dd.input?.value.trim() || "";
    // Enter adds what the hint says: the matching place (with its location) when one matches closely, else the text.
    const m = q && dd.idx < 0 ? exactMatch(q) : null;
    const hint = !q ? "" : m ? `Press Enter to add <b>${esc(m.name)}</b>${m.type === "geo" ? " (place)" : ""}` : `Press Enter to add “${esc(q)}”`;
    el.innerHTML = rows + (loading ? `<div class="sp-dd-h">Searching places…</div>` : "") + (q ? `<div class="sp-dd-hint" data-testid="add-hint">${hint}</div>` : "");
    if (m) el.querySelector(`[data-i="${dd.items.indexOf(m)}"]`)?.classList.add("match");
    el.classList.toggle("open", !!(rows || loading || q));
    placeDD();
  }
  function stayOfInput(plan, input) {
    if (input.dataset.stay) return Q.stay(plan, input.dataset.stay);
    return plan.stays.length && input.dataset.date ? Q.stayForDate(plan, input.dataset.date) : null;
  }
  function localOptions(plan, input, q) {
    const st = stayOfInput(plan, input), ql = q.toLowerCase();
    const match = (...xs) => xs.some((x) => x && String(x).toLowerCase().includes(ql));
    const out = [];
    plan.events.filter((e) => !e.date && (!st || e.stayId === st.id || !e.stayId) && match(e.title, e.location)).slice(0, 3)
      .forEach((e) => out.push({ type: "idea", group: "Your ideas", ev: e, name: e.title, sub: "Move this idea here", icon: "💡" }));
    if (st) {
      const have = new Set(plan.events.map((e) => norm(e.title)));
      guideIndex(st).filter((g) => match(g.name, g.localName, g.category, g.cuisine, g.area)).slice(0, 5).forEach((g) => out.push({
        type: "guide", group: `From the ${st.name} guide`, g, name: g.name,
        sub: [g._food ? g.cuisine || "Food" : g.category, g._food ? g.price : g.ticket, have.has(norm(g.name)) ? "already in your trip" : ""].filter(Boolean).join(" · "),
        image: g.image || App.data.placeImage(g.name), icon: g._food ? "🍜" : "📍",
      }));
    }
    return out;
  }
  const NEAR_KM = 60;
  const runSearch = U.debounce(async (input) => {
    if (dd.input !== input) return;
    const q = input.value.trim(), my = ++dd.seq, plan = App.store.active();
    if (!q) { dd.items = []; dd.idx = -1; renderDD(); dd.el?.classList.remove("open"); return; }
    const loc = localOptions(plan, input, q);
    dd.items = loc; dd.idx = Math.min(dd.idx, loc.length - 1);
    renderDD(q.length >= 3);
    if (q.length < 3) return;
    const st = stayOfInput(plan, input);
    try {
      // Only places around this stop (~60 km): typing "Dinner at Gonpachi" in Tokyo must not offer Vermont.
      const r = await App.geo.search(q, { limit: 5, ...(st?.lat != null ? { near: [st.lng, st.lat], withinKm: NEAR_KM } : {}) });
      if (my !== dd.seq || dd.input !== input) return;
      const geo = r.filter((p) => !loc.some((l) => norm(l.name) === norm(p.name))).slice(0, 5).map((p) => ({ type: "geo", group: "Places", p, name: p.name, sub: p.label, icon: "📍" }));
      dd.items = [...loc, ...geo]; renderDD();
    } catch (e) { if (my === dd.seq) renderDD(); }
  }, 200);

  const MEAL_RE = /\b(breakfast|brunch|lunch|dinner|supper|dim sum|restaurant|caf[eé]|coffee|hotpot|bbq|noodles?|ramen|sushi|bistro|bakery|food)\b/i;
  function parseFree(text) {
    let start = null;
    const m = text.match(/(?:^|\s)(?:at\s+|@\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i) || text.match(/(?:^|\s)(?:at\s+|@\s*)?([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (m) {
      let h = +m[1]; const min = +(m[2] || 0), ap = (m[3] || "").toLowerCase();
      if (ap === "pm" && h < 12) h += 12; if (ap === "am" && h === 12) h = 0;
      if (h < 24) { start = U.toHHMM(h * 60 + min); text = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim(); }
    }
    return { title: text || "Untitled", start, kind: MEAL_RE.test(text) ? "meal" : "activity" };
  }

  /** Accents, case and punctuation don't count: "pasteis de belem" is "Pastéis de Belém". */
  const foldName = (s) => norm(s).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  /** Same name, or one starts with the other and covers at least 80% of it ("Belem Towe" ~ "Belem Tower"). */
  const closeName = (a, b) => {
    if (!a || !b) return false;
    if (a === b) return true;
    const [s, l] = a.length <= b.length ? [a, b] : [b, a];
    if (l.startsWith(s) && s.length >= 0.8 * l.length) return true;
    // Same words in another order, ignoring little words ("Belem Tower" ~ "Tower of Belém", "Museu Gulbenkian" ~ "Gulbenkian Museu")
    const STOP = new Set(["of", "the", "de", "do", "da", "dos", "das", "del", "la", "le", "el", "di", "du", "des", "and", "&", "y", "e"]);
    const words = (x) => new Set(x.split(" ").filter((w) => w && !STOP.has(w)));
    const A = words(a), B = words(b);
    return A.size >= 2 && A.size === B.size && [...A].every((w) => B.has(w));
  };
  /** Plain Enter adds free text, unless an option is what was typed (then use it: it has a place): any option with the
   *  same name, or the top guide pick / top place result when its name is a close match. */
  function exactMatch(text) {
    if (dd.input == null) return null;
    const q = foldName(text);
    if (!q) return null;
    const opts = dd.items.filter((o) => o.type !== "idea");
    return opts.find((o) => foldName(o.name) === q)
      || ["guide", "geo"].map((t) => opts.find((o) => o.type === t)).find((o) => o && closeName(q, foldName(o.name)))
      || opts.find((o) => o.type === "guide" && q.length >= 4 && foldName(o.name).startsWith(q)) || null;
  }
  /** Enter pressed before place results came (UX audit 12): when they arrive shortly after and one is what was typed
   *  (the Enter-match rule: same name, or the top result's name is a close match), the item just added (or the
   *  suggestion) gets that place: coordinates and address only, the title stays. Once; not an undo step of its own
   *  (Undo of "Added …" removes the item with its place). */
  function placeLater(planId, added, title, st) {
    const q = foldName(title), t0 = Date.now(), sugId = added._sug?.id || null, evId = sugId ? null : added.id;
    App.geo.search(title, { limit: 5, ...(st?.lat != null ? { near: [st.lng, st.lat], withinKm: NEAR_KM } : {}) }).then((r) => {
      if (Date.now() - t0 > 10000 || !r?.length) return;
      const m = r.find((p) => foldName(p.name) === q) || (closeName(q, foldName(r[0].name)) ? r[0] : null);
      if (!m || m.lat == null) return;
      const patch = (e) => { if (!e || e.lat != null || e.title !== title) return false; Object.assign(e, { location: m.label || m.name, lat: m.lat, lng: m.lng }); return true; };
      const p = App.store.get(planId); if (!p) return;
      const target = sugId ? p.suggestions?.find((x) => x.id === sugId && x.status === "open")?.data : p.events.find((x) => x.id === evId);
      if (!target || target.lat != null || target.title !== title) return;
      App.store.update(planId, (pl) => { patch(sugId ? pl.suggestions.find((x) => x.id === sugId)?.data : pl.events.find((x) => x.id === evId)); }, "set place", { undoable: false });
    }).catch(() => {});
  }
  function pickOpt(o) { if (dd.input) addFrom(dd.input, o); }
  function addFrom(input, o) {
    const plan = App.store.active(), iso = input.dataset.date || null;
    if (!plan || (!iso && !input.dataset.stay)) return;
    const text = input.value.trim();
    if (!o && !text) return;
    const st = stayOfInput(plan, input);
    let title;
    const suggest = G.suggestMode(plan.id);
    if (o?.type === "idea") {
      title = o.ev.title;
      if (iso || st?.id !== o.ev.stayId) App.store.updateEvent(plan.id, o.ev.id, { date: iso, stayId: st?.id || o.ev.stayId }, "schedule idea");
    } else {
      let ev;
      if (o?.type === "guide") {
        const g = o.g;
        ev = { kind: g._food ? "meal" : "activity", title: g.name, location: g.localName ? `${g.name} (${g.localName})` : g.area ? `${g.name}, ${g.area}` : g.name, lat: g.lat ?? null, lng: g.lng ?? null,
          cost: g.priceUsd > 0 ? { usd: g.priceUsd, perPerson: true } : null, notes: [g.summary, g.hours && `Hours: ${g.hours}`].filter(Boolean).join("\n"),
          links: g.url ? [{ label: "More info", url: g.url }] : [], ref: { guide: st?.dataKey || null, [g._food ? "food" : "place"]: g.name } };
      } else if (o?.type === "geo") {
        const p = o.p;
        ev = { kind: MEAL_RE.test(`${p.name} ${p.type || ""}`) || /restaurant|cafe|fast_food|food_court/.test(p.type || "") ? "meal" : "activity", title: p.name, location: p.label || p.name, lat: p.lat, lng: p.lng };
      } else {
        const f = parseFree(text);
        ev = { kind: f.kind, title: f.title, start: f.start, location: "" };
      }
      title = ev.title;
      const added = App.store.addEvent(plan.id, { ...ev, date: iso, stayId: st?.id || null, status: "planned" }, "add activity");
      if (!o && added && ev.title.length >= 3) placeLater(plan.id, added, ev.title, st);
    }
    input.value = "";
    // Place results still on their way belong to the text just added: drop them (no stale dropdown over the new item).
    dd.seq++; dd.items = []; dd.idx = -1; renderDD(); dd.el?.classList.remove("open");
    if (document.activeElement !== input && input.isConnected) input.focus();
    if (!suggest) App.undoToast(iso ? `Added ${title} to ${weekday(iso)}` : `Added ${title} to ${st?.name || "the trip"} ideas`);
  }

  // ───────────── Day menu / ideas / stop add ─────────────
  function dayMenu(btn, iso) {
    const plan = App.store.active(); if (!plan) return;
    const items = Q.eventsOn(plan, iso).filter((e) => !(e.kind === "travel" && e.intercity));
    const suggest = G.suggestMode(plan.id);
    const menu = [];
    if (!suggest) menu.push({ icon: "✨", label: "Fill this day for me", sub: "Adds places from the guide and your ideas", onClick: () => fillDay(iso) });
    if (items.length) menu.push({ icon: "🧹", label: suggest ? "Suggest clearing this day" : "Clear day", danger: true, onClick: () => clearDay(iso) });
    if (!menu.length) menu.push({ label: "Nothing to do here yet", disabled: true });
    App.ui.menu(btn, menu);
  }
  function fillDay(iso) {
    const plan = App.store.active(); if (!plan || !App.scheduler?.generate) return App.ui.toast("Auto-fill isn't available");
    let gen = [];
    try { gen = App.scheduler.generate(plan, { dates: [iso], pace: "balanced" }).filter((e) => e.date === iso && e.kind !== "travel"); }
    catch (e) { console.error(e); return App.ui.toast("Couldn't fill this day"); }
    if (!gen.length) return App.ui.toast(`${weekday(iso)} is already full`);
    App.store.update(plan.id, (p) => {
      gen.forEach((ev) => {
        const c = { ...ev, status: ev.status === "idea" ? "planned" : ev.status, ref: { ...(ev.ref || {}), generated: true } };
        const ex = p.events.find((x) => x.id === c.id);
        if (ex) Object.assign(ex, c); else p.events.push(App.model.normalizeEvent(c));
      });
    }, "fill day");
    App.undoToast(`Added ${plural(gen.length, "thing")} to ${weekday(iso)}`);
  }
  function clearDay(iso) {
    const plan = App.store.active(); if (!plan) return;
    const ids = Q.eventsOn(plan, iso).filter((e) => !(e.kind === "travel" && e.intercity)).map((e) => e.id);
    if (G.suggestMode(plan.id)) { ids.forEach((id) => App.store.deleteEvent(plan.id, id)); return; }
    App.store.update(plan.id, (p) => { p.events = p.events.filter((e) => !ids.includes(e.id)); }, "clear day");
    App.undoToast(`Cleared ${U.fmtDay(iso)}`);
  }
  function ideaMove(btn, id) {
    const plan = App.store.active(); const e = plan?.events.find((x) => x.id === id); if (!e) return;
    const days = Q.days(plan);
    const groups = new Map();
    days.forEach((d) => { const st = Q.stayForDate(plan, d); const k = st?.id || ""; if (!groups.has(k)) groups.set(k, { st, days: [] }); groups.get(k).days.push(d); });
    const ordered = [...groups.values()].sort((a, b) => (b.st?.id === e.stayId) - (a.st?.id === e.stayId));
    const items = [];
    if (!days.length) items.push({ icon: "📅", label: "Set trip dates to plan days…", onClick: () => App.sheets.open("trip-settings") });
    ordered.forEach((g) => {
      items.push({ header: g.st?.name || "Trip" });
      g.days.forEach((d) => items.push({ icon: "📅", label: `Day ${days.indexOf(d) + 1} · ${U.fmtDay(d)}`, onClick: () => moveIdea(e, d) }));
    });
    items.push({ divider: true }, { icon: "🗑", label: "Delete idea", danger: true, onClick: () => { App.store.deleteEvent(plan.id, id); if (!G.suggestMode(plan.id)) App.undoToast(`Deleted ${e.title}`); } });
    App.ui.menu(btn, items);
  }
  function moveIdea(e, iso) {
    const plan = App.store.active();
    const st = Q.stayForDate(plan, iso);
    App.store.updateEvent(plan.id, e.id, { date: iso, stayId: st?.id || e.stayId }, "move to day");
    if (!G.suggestMode(plan.id)) App.undoToast(`Moved ${e.title} to ${weekday(iso)}`);
    setTimeout(() => scrollTo(e.id, { block: "center" }), 30);
  }

  function stopMenu(btn, stayId) {
    const plan = App.store.active(), s = Q.stay(plan, stayId); if (!s) return;
    // Only what isn't one tap away already: the name/dates open the stop, the hotel row opens hotels.
    App.ui.menu(btn, [
      { icon: "🗑", label: "Remove stop", sub: "Its activities move to Ideas", danger: true, onClick: () => App.plan.util.removeStop(plan, stayId) },
    ]);
  }

  function wireFirstStop() {
    const inp = $(".sp-first-in", root);
    if (!inp || inp._wired) return;
    inp._wired = true;
    let picked = false;
    App.ui.placeSearch(inp, { stops: true, onPick: (p) => { picked = true; addFirstStop(p); }, onText: (t) => { if (!picked) { picked = true; addFirstStop({ name: t }); } } });
    inp.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || picked) return;
      setTimeout(() => { if (!picked && !e.defaultPrevented && inp.value.trim() && !$(".tb-typeahead.open", inp.parentElement)) addFirstStop({ name: inp.value.trim() }); }, 0);
    });
  }
  function addFirstStop(p) {
    const plan = App.store.active(); if (!plan) return;
    App.plan.util.addStop(plan, { name: p.name, lat: p.lat ?? null, lng: p.lng ?? null, checkin: plan.startDate || U.today(), nights: 3 });
  }

  // ───────────── Delegated events ─────────────
  function onClick(e) {
    const el = e.target.closest("[data-act]"); if (!el || !root.contains(el)) return;
    const act = el.dataset.act, plan = App.store.active();
    if (act === "link") return; // let the browser open it
    // View only: nothing here may change the trip (the editing controls aren't drawn; this is the backstop).
    if (App.readOnly?.(plan) && ["vote", "accept", "decline", "add-stop", "stop-edit", "nights", "set-dates", "stop-menu", "idea-move", "day-menu", "hotel", "add-place", "leg-mode", "hotel-booked", "leg-booked"].includes(act)) return;
    if (["vote", "accept", "decline"].includes(act)) { e.stopPropagation(); proposalAction(act, el); return; }
    switch (act) {
      case "open-item": App.sheets.open("item", { id: el.dataset.id }); App.emit("select:item", { id: el.dataset.id, source: "plan" }); break;
      case "add-place": e.stopPropagation(); App.sheets.open("item", { id: el.dataset.id, focus: "place" }); App.emit("select:item", { id: el.dataset.id, source: "plan" }); break;
      case "open-sug": App.sheets.open("item", { id: "sug:" + el.dataset.sug }); break;
      case "chip": scrollTo(el.dataset.stay, { flash: false }); App.emit("select:stay", { id: el.dataset.stay }); break;
      case "add-stop": App.sheets.open("stop", {}); break;
      case "stop-edit": e.stopPropagation(); App.sheets.open("stop", { stayId: el.dataset.stay }); break;
      case "hotel": App.sheets.open("hotel", { stayId: el.dataset.stay }); break;
      case "guide": App.sheets.open("guide", { stayId: el.dataset.stay }); break;
      case "day-menu": dayMenu(el, el.dataset.iso); break;
      case "goto-day": scrollTo(el.dataset.iso); if (!el.dataset.nofocus) setTimeout(() => $(`[data-testid=day][data-date="${el.dataset.iso}"] .sp-add-in`, root)?.focus({ preventScroll: true }), 400); break;
      case "preview": previewOn.add(plan.id); render(plan); host.scrollTo({ top: 0, behavior: "smooth" }); $("[data-testid=today-card]", root)?.focus?.({ preventScroll: true }); break;
      case "exit-preview": previewOn.delete(plan.id); render(plan); break;
      case "toggle-past": pastOpen.has(plan.id) ? pastOpen.delete(plan.id) : pastOpen.add(plan.id); render(plan); break;
      case "toggle-ideas": { const k = el.dataset.key; closedIdeas.has(k) ? closedIdeas.delete(k) : closedIdeas.add(k); render(plan); break; }
      case "day-select": if (e.target.closest(".sp-day-menu")) break; lastDayEmitted = el.dataset.iso; App.emit("select:day", { iso: el.dataset.iso, source: "plan" }); break;
      case "nights": {
        const st = Q.stay(plan, el.dataset.stay); if (!st) break;
        const n = Math.max(1, nightsOf(st) + +el.dataset.d);
        if (st.checkin) App.plan.util.changeStopDates(plan, st.id, st.checkin, n); else App.store.updateStay(plan.id, st.id, { nights: n });
        break;
      }
      case "set-dates": App.sheets.open("trip-settings"); break;
      case "stop-menu": e.stopPropagation(); stopMenu(el, el.dataset.stay); break;
      case "idea-move": ideaMove(el, el.dataset.id); break;
      case "leg-mode": {
        // One tap: the ends move to airports/stations, an app-written title and the booking links follow (js/places.js)
        const ev = plan.events.find((x) => x.id === el.dataset.id), m = el.dataset.mode;
        if (!ev || ev.mode === m) break;
        // A train booking isn't a flight booking: a booked leg goes back to "Booked?" (same change, so Undo restores both).
        const wasBooked = ev.status === "booked";
        App.store.updateEvent(plan.id, ev.id, { mode: m, ...(wasBooked ? { status: "planned" } : {}) }, "change mode");
        const now = App.store.active().events.find((x) => x.id === ev.id) || ev, ends = App.places.shortEnds?.(now) || "";
        if (!G.suggestMode(plan.id)) App.undoToast(`${NOW_A[m] || MODE_WORD[m]}${ends ? ` · ${ends}` : ""}${wasBooked ? " · not booked yet" : ""}`);
        App.emit("select:item", { id: ev.id, source: "plan" });
        break;
      }
      case "leg-booked": {
        // Like the hotel row: one tap, applied directly (it's a fact, not a plan change), Undo in the toast.
        const ev = plan.events.find((x) => x.id === el.dataset.id); if (!ev) break;
        const was = ev.status === "booked";
        App.store.update(plan.id, (p) => { const x = p.events.find((y) => y.id === ev.id); if (x) x.status = was ? "planned" : "booked"; }, was ? "mark not booked" : "mark booked");
        App.undoToast(was ? `${ev.title}: not booked` : `${ev.title}: booked ✓`);
        break;
      }
      case "hotel-booked": {
        const st = Q.stay(plan, el.dataset.stay); if (!st?.hotel) break;
        const was = !!(st.hotel.booked || st.hotelBooked || st.booked || st.hotel.status === "booked");
        App.store.update(plan.id, (p) => {
          const s = p.stays.find((x) => x.id === st.id); if (!s?.hotel) return;
          s.hotel.booked = !was;
          if (was) { delete s.hotelBooked; delete s.booked; if (s.hotel.status === "booked") delete s.hotel.status; }
        }, was ? "mark hotel not booked" : "mark hotel booked");
        App.undoToast(was ? `${st.hotel.name}: not booked` : `${st.hotel.name}: booked ✓`);
        break;
      }
    }
  }
  function onKey(e) {
    const t = e.target;
    if (t.classList?.contains("sp-add-in")) {
      if (e.key === "ArrowDown" && dd.items.length) { e.preventDefault(); dd.idx = Math.min(dd.idx + 1, dd.items.length - 1); renderDD(); }
      else if (e.key === "ArrowUp" && dd.items.length) { e.preventDefault(); dd.idx = Math.max(dd.idx - 1, -1); renderDD(); }
      else if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); addFrom(t, dd.idx >= 0 ? dd.items[dd.idx] : exactMatch(t.value)); }
      else if (e.key === "Escape") { e.stopPropagation(); if (dd.el?.classList.contains("open")) hideDD(); else { t.value = ""; t.blur(); } }
      return;
    }
    if ((e.key === "Enter" || e.key === " ") && t.dataset?.act === "open-item" && t.matches(".sp-item")) { e.preventDefault(); t.click(); }
  }
  function onInput(e) {
    const t = e.target;
    if (!t.classList?.contains("sp-add-in")) return;
    if (dd.input !== t) { dd.input = t; dd.idx = -1; }
    runSearch(t);
  }
  function onFocusIn(e) { if (e.target.classList?.contains("sp-add-in") && dd.input !== e.target) { hideDD(); dd.input = e.target; if (e.target.value.trim()) runSearch(e.target); } }
  function onFocusOut(e) { if (e.target.classList?.contains("sp-add-in")) setTimeout(() => { if (dd.input === e.target && document.activeElement !== e.target) hideDD(); }, 120); }
  let hovered = null;
  function onOver(e) {
    const it = e.target.closest?.("[data-testid=item], [data-testid=travel-card]");
    const id = it?.dataset.id || null;
    if (id !== hovered) { hovered = id; App.emit("hover:item", { id, source: "plan" }); }
  }

  // ───────────── Public ─────────────
  function mount(el) {
    host = el;
    host.innerHTML = `<div class="sp-root" data-testid="plan-list"></div>`;
    root = $(".sp-root", host);
    root.addEventListener("click", onClick);
    root.addEventListener("keydown", onKey);
    root.addEventListener("input", onInput);
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    root.addEventListener("mouseover", onOver);
    root.addEventListener("mouseleave", () => { if (hovered) { hovered = null; App.emit("hover:item", { id: null, source: "plan" }); } });
    host.addEventListener("scroll", () => { placeDD(); }, { passive: true });
    ["wheel", "touchmove", "keydown"].forEach((ev) => host.addEventListener(ev, () => { userScrolled = true; }, { passive: true }));
    io?.disconnect();
    io = "IntersectionObserver" in window ? new IntersectionObserver(onIntersect, { root: host, rootMargin: "0px 0px -65% 0px", threshold: 0 }) : null;
    lastPlanId = null;
  }

  App.on("select:item", ({ id, source } = {}) => { if (source !== "plan" && id && root?.isConnected) scrollTo(id, { block: "center" }); });
  App.on("select:stay", ({ id, source } = {}) => { if (source === "map" && id && root?.isConnected) scrollTo(id, { flash: false }); });
  window.addEventListener("resize", () => placeDD());

  App.plan = {
    mount,
    render(plan) { if (!root) return; render(plan); },
    scrollTo: (x) => scrollTo(x),
    util: { travelLinks, sentence, proposalHTML, proposalAction, directionsUrl, mapSearchUrl, costText, eventImage, stayImage, guideIndex, organizerName },
  };
})();

/* ───────────── "stop" sheet: add or edit a stop ───────────── */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, G = App.group, { $, esc } = U;

  function legMode(km) { return km == null ? "train" : km < 2 ? "walk" : km < 40 ? "car" : km < 1200 ? "train" : "flight"; }
  const MODE_LABEL = { walk: "Walk", car: "Car", train: "Train", flight: "Flight", bus: "Bus", ferry: "Ferry", metro: "Metro" };
  const travelLinks = (...a) => App.plan.util.travelLinks(...a);

  /** Add a stop (+ a "to book" travel leg from the previous stop/origin), in one undo step. */
  function addStop(plan, { name, lat = null, lng = null, checkin, nights = 2 }) {
    checkin = checkin || null;
    nights = Math.max(1, nights);
    const checkout = checkin ? U.addDays(checkin, nights) : null;
    if (G.suggestMode(plan.id)) { App.store.addStay(plan.id, { name, lat, lng, checkin, checkout, nights }); return null; }
    const id = U.uid("stay");
    App.store.update(plan.id, (p) => {
      const prev = (checkin ? [...p.stays].filter((s) => s.checkout && s.checkout <= checkin).pop() : p.stays.at(-1)) || (p.stays.length ? null : p.origin);
      p.stays.push(App.model.normalizeStay({ id, name, lat, lng, checkin, checkout, nights, createdBy: G.meId(p) }, p.stays.length));
      if (prev && prev.name && name) {
        const a = { name: prev.name, lat: prev.lat ?? null, lng: prev.lng ?? null }, b = { name, lat, lng };
        const km = a.lat != null && lat != null ? U.km([a.lng, a.lat], [lng, lat]) : null;
        const mode = legMode(km);
        p.events.push(App.model.normalizeEvent({ id: U.uid("ev"), kind: "travel", mode, intercity: true, title: `${MODE_LABEL[mode]} · ${a.name} → ${b.name}`, date: checkin, stayId: id,
          location: a.name, lat: a.lat, lng: a.lng, from: a, to: b, status: "planned", links: travelLinks(mode, a, b, checkin), notes: km != null ? `About ${Math.round(km)} km.` : "" }));
      }
      if (checkin && (!p.startDate || checkin < p.startDate)) p.startDate = checkin;
      if (checkout && (!p.endDate || checkout > p.endDate)) p.endDate = checkout;
    }, "add stop");
    App.undoToast(`Added ${name}`);
    setTimeout(() => App.plan.scrollTo(id), 60);
    return id;
  }

  /** Change a stop's check-in/nights; later stops and their activities shift so the route stays chained. */
  function changeStopDates(plan, stayId, checkin, nights) {
    const s0 = Q.stay(plan, stayId); if (!s0) return;
    const checkout = U.addDays(checkin, Math.max(1, nights));
    if (s0.checkin === checkin && s0.checkout === checkout) return;
    if (G.suggestMode(plan.id)) { App.store.updateStay(plan.id, stayId, { checkin, checkout }); return; }
    let toIdeas = 0;
    App.store.update(plan.id, (p) => {
      const s = p.stays.find((x) => x.id === stayId);
      const oldIn = s.checkin, oldOut = s.checkout;
      s.nights = nights;
      const oldFirst = p.stays[0]?.checkin, oldLast = p.stays.at(-1)?.checkout;
      const dIn = oldIn ? U.daysBetween(oldIn, checkin) : 0, dOut = oldOut ? U.daysBetween(oldOut, checkout) : 0;
      const later = oldOut ? p.stays.filter((x) => x !== s && x.checkin && x.checkin >= oldOut) : [];
      const laterIds = new Set(later.map((x) => x.id));
      const shift = (e, d) => { if (!d || !e.date) return; e.date = U.addDays(e.date, d); if (e.endDate) e.endDate = U.addDays(e.endDate, d); };
      p.events.forEach((e) => {
        if (!e.date) return;
        if (e.stayId === s.id) {
          shift(e, dIn);
          const last = U.addDays(checkout, 0);
          if (!(e.kind === "travel" && e.intercity) && (e.date > last || (e.date === last && later.length))) { e.date = null; e.start = e.end = null; toIdeas++; }
        } else if (laterIds.has(e.stayId) || (!e.stayId && oldOut && e.date >= oldOut)) shift(e, dOut);
      });
      later.forEach((x) => { x.checkin = U.addDays(x.checkin, dOut); x.checkout = U.addDays(x.checkout, dOut); });
      s.checkin = checkin; s.checkout = checkout;
      const sorted = [...p.stays].sort((a, b) => (a.checkin || "").localeCompare(b.checkin || ""));
      if (p.startDate === oldFirst || !p.startDate) p.startDate = sorted[0]?.checkin || p.startDate;
      if (p.endDate === oldLast || !p.endDate) p.endDate = sorted.at(-1)?.checkout || p.endDate;
    }, "change stop dates");
    App.undoToast(toIdeas ? `Dates updated · ${toIdeas} ${toIdeas === 1 ? "activity" : "activities"} moved to Ideas` : "Dates updated");
  }

  /** Remove a stop. Nothing is lost: its activities become Ideas; the travel leg into it goes. Undo in the toast. */
  function removeStop(plan, stayId) {
    const s = Q.stay(plan, stayId); if (!s) return;
    const acts = plan.events.filter((e) => e.stayId === stayId && !(e.kind === "travel" && e.intercity)).length;
    if (App.sheets.current()?.id === "stop") App.sheets.close();
    if (G.suggestMode(plan.id)) { App.store.deleteStay(plan.id, stayId); return; }
    App.store.update(plan.id, (p) => {
      p.events = p.events.filter((e) => !(e.stayId === stayId && e.kind === "travel" && e.intercity));
      p.events.forEach((e) => { if (e.stayId === stayId) { e.stayId = null; e.date = null; e.start = e.end = null; } });
      p.stays = p.stays.filter((x) => x.id !== stayId);
    }, "remove stop");
    App.undoToast(`Removed ${s.name}${acts ? ` · ${acts} ${acts === 1 ? "activity" : "activities"} moved to Ideas` : ""}`);
  }

  App.sheets.register("stop", {
    title: (args, plan) => (args.stayId ? `Edit ${Q.stay(plan, args.stayId)?.name || "stop"}` : "Add a stop"),
    width: 440,
    render(el, args, plan) {
      const s = args.stayId ? Q.stay(plan, args.stayId) : null;
      if (args.stayId && !s) { el.innerHTML = `<p class="s-muted">This stop was removed.</p>`; return; }
      const last = plan.stays.at(-1);
      const undated = !plan.startDate;
      const d = (args._draft = args._draft || (s ? null : { name: "", lat: null, lng: null, checkin: undated ? "" : last?.checkout || plan.startDate || U.today(), nights: 2 }));
      const cur = s ? { name: s.name, checkin: s.checkin || "", nights: Q.nights(s) || +s.nights || 1 } : d;
      const suggest = G.suggestMode(plan.id);
      el.innerHTML = `<div class="sp-stopform" data-testid="stop-sheet">
        ${suggest ? `<div class="si-banner">Your changes go to ${esc(App.plan.util.organizerName(plan))} for approval.</div>` : ""}
        <div class="tb-field"><span>Where?</span><div class="sp-field-wrap"><input class="tb-input" data-testid="stop-name" aria-label="Where?" value="${esc(cur.name)}" placeholder="Search a city or town" ${s ? "" : "autofocus"}></div></div>
        <div class="tb-row">
          <label class="tb-field"><span>Check in</span><input class="tb-input" type="date" data-testid="stop-checkin" value="${esc(cur.checkin)}"></label>
          <div class="tb-field"><span>Nights</span><div class="sp-stepper"><button class="s-icon" data-testid="stop-nights-minus" aria-label="Fewer nights" ${cur.nights <= 1 ? "disabled" : ""}>−</button><b data-testid="stop-nights">${cur.nights}</b><button class="s-icon" data-testid="stop-nights-plus" aria-label="More nights">＋</button></div></div>
        </div>
        <p class="s-muted sp-leave">${cur.checkin ? `Check out ${esc(U.fmtDayLong(U.addDays(cur.checkin, cur.nights)))}${s ? ". Later stops move with it." : ""}` : "Dates not set yet: that's fine."}</p>
        ${s ? `<div class="sp-stopform-foot"><button class="s-btn danger" data-testid="stop-delete">Remove stop</button></div>`
            : `<button class="s-btn primary sp-wide" data-testid="stop-save" ${d.name.trim() ? "" : "disabled"}>Add stop</button>
               ${last ? `<p class="s-muted sp-hint">Travel from ${esc(last.name)} is added for you to book.</p>` : ""}`}
      </div>`;
      const name = $("[data-testid=stop-name]", el), ci = $("[data-testid=stop-checkin]", el), save = $("[data-testid=stop-save]", el);
      const refreshLeave = () => { const c = ci.value || cur.checkin; $(".sp-leave", el).textContent = c ? `Check out ${U.fmtDayLong(U.addDays(c, cur.nights))}${s ? ". Later stops move with it." : ""}` : "Dates not set yet: that's fine."; };
      let pickedName = null;
      const near = () => { const ref = s || last; return ref?.lat != null ? [ref.lng, ref.lat] : undefined; };
      App.ui.placeSearch(name, { near, stops: true, onPick: (p, how) => {
        pickedName = p.name;
        if (s) {
          App.store.updateStay(plan.id, s.id, { name: p.name, lat: p.lat, lng: p.lng, dataKey: null });
          // Came from the hotel list's "Fix location": straight back to the hotels, now at the right place.
          if (args.fix) setTimeout(() => App.sheets.open("hotel", { stayId: s.id }), 0);
        } else {
          Object.assign(d, { name: p.name, lat: p.lat, lng: p.lng }); if (save) save.disabled = false;
          if (how?.enter && save?.isConnected) save.click(); // Enter pressed before the suggestions came: add it now
        }
      }, onText: (t) => { if (!s && save?.isConnected) { d.name = t; d.lat = d.lng = null; save.disabled = false; save.click(); } } });
      name.addEventListener("input", () => { if (!s) { d.name = name.value; d.lat = d.lng = null; save.disabled = !name.value.trim(); } });
      name.addEventListener("change", () => { if (s && name.value.trim() && name.value.trim() !== s.name && name.value !== pickedName) App.store.updateStay(plan.id, s.id, { name: name.value.trim() }); });
      // Enter adds the stop right away (picking a highlighted place with Enter also adds it: one keystroke, no extra click).
      // (capture phase: runs before the typeahead's own Enter handler closes its list)
      name.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || s) return;
        const wasOpen = !!$(".tb-typeahead.open", el);
        setTimeout(() => { if (!wasOpen && !e.defaultPrevented && d.name.trim() && save.isConnected) save.click(); }, 0);
      }, true);
      // "Fix location" (hotel list): the place search opens with the stop's name, ready to pick the right place.
      if (s && args.fix) setTimeout(() => { if (!name.isConnected) return; name.focus(); name.select(); name.dispatchEvent(new Event("input")); }, 60);
      ci.addEventListener("change", () => {
        if (!ci.value) return;
        if (s) { const p = App.store.active(), f = Q.stay(p, s.id); changeStopDates(p, s.id, ci.value, Q.nights(f) || +f.nights || cur.nights); refreshLeave(); } else { d.checkin = ci.value; refreshLeave(); }
      });
      const step = (delta) => {
        if (s) {
          const p = App.store.active(), f = Q.stay(p, s.id); if (!f) return;
          const n = Math.max(1, (Q.nights(f) || +f.nights || 1) + delta);
          if (f.checkin) changeStopDates(p, s.id, f.checkin, n); else App.store.updateStay(p.id, s.id, { nights: n });
          const g = Q.stay(App.store.active(), s.id), nn = Q.nights(g) || +g?.nights || n;
          cur.nights = nn; $("[data-testid=stop-nights]", el).textContent = nn; $("[data-testid=stop-nights-minus]", el).disabled = nn <= 1; refreshLeave();
          return;
        }
        const n = Math.max(1, cur.nights + delta);
        { d.nights = n; $("[data-testid=stop-nights]", el).textContent = n; $("[data-testid=stop-nights-minus]", el).disabled = n <= 1; refreshLeave(); }
      };
      $("[data-testid=stop-nights-minus]", el).addEventListener("click", () => step(-1));
      $("[data-testid=stop-nights-plus]", el).addEventListener("click", () => step(1));
      save?.addEventListener("click", () => {
        if (!d.name.trim() || save.dataset.done) return;
        save.dataset.done = "1"; save.disabled = true; // no duplicate stop from a fast double click during the close animation
        App.sheets.close();
        addStop(App.store.active(), { name: d.name.trim(), lat: d.lat, lng: d.lng, checkin: d.checkin, nights: d.nights });
      });
      $("[data-testid=stop-delete]", el)?.addEventListener("click", () => removeStop(App.store.active(), s.id));
    },
  });

  App.plan.util.addStop = addStop;
  App.plan.util.changeStopDates = changeStopDates;
  App.plan.util.removeStop = removeStop;
})();
