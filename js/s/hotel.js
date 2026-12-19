/* Tripboard (simple): hotel chooser sheet, one per stop.
 *
 * App.sheets.open("hotel", { stayId })
 *   - rooms stepper: App.roomsFor(plan) = ceil(travelers / 2) until someone changes it here (then plan.rooms with
 *     plan.roomsSet = true), so the count follows the group as people join. Costs uses the same helper.
 *   - chosen hotel on top (photo, price per night per room, "Total for 2 rooms · 2 nights: $720", Booked toggle,
 *     booking links, Change)
 *   - options: bundled research (App.data.hotelsFor) + server hotels near the stop (online only): first live prices for
 *     the stop's dates (/api/hotels/live, "Live prices for your dates · updated N min ago · taxes may differ on the booking site", one line,
 *     provider in a tooltip), with /api/hotels?bbox= in parallel;
 *     merged and deduped by name (a live price replaces an older bundled one); two controls only: sort (Price / Rating / Closest) and max price per night
 *   - no list for the city: no sort/filter, just "Search on Booking.com" / "Google Hotels" (dates + guests filled in)
 *     and "＋ Add your own hotel": ONE name field (suggestions: "Use “…” as typed" first, then places near the stop;
 *     a typed name sits at the stop) + optional price
 * Prices: `pn` = per room per night, `total` = per room for the whole stay (what js/budget.js expects).
 * Totals come from App.costs.hotelStay so this sheet and the Costs sheet always agree.
 * "Booked" is stored as stay.hotel.booked (cleared when another hotel is chosen).
 * Booking: the chosen hotel shows "Book ↗" (its own booking url, else a Booking.com search with the dates, guests and
 * rooms filled in); the "Hotel in X: Y" toast after choosing has "Book ↗" and "Undo".
 * Map: the sheet is non-modal (over the plan pane on desktop, under a map on phones) and the options show on the map as
 * price pills (App.tripmap.showHotels): exactly the filtered list. Hover a card ↔ its pin lights up; click/tap a pin →
 * the list scrolls to its card.
 * The list is the map: it shows every known hotel inside the visible map area ("212 hotels in this area") and follows
 * panning and zooming. Opening the sheet fits the map to the stop's area first. Server hotels are fetched for the
 * visible area (/api/hotels?bbox=, padded, up to 500 nearest the view's centre, debounced) and live prices for a circle
 * covering the view (≤ 50 km); a new area that isn't covered by an earlier answer is fetched again. Empty answers are
 * not kept for the session: reopening the sheet asks again after a minute (a running admin job may have added hotels).
 * Nothing in view (online): "No hotels in this map area. Zoom out, or Fix location if “X” is in the wrong place".
 * Bundled research prices (Chase Travel snapshot) get one line above the list ("Prices from Chase Travel, checked Dec 17
 * for Jan 6–7 · may have changed for your dates"), a small "Chase" marker on those cards and the points price.
 * Every card can be checked/booked in one click: "Website ↗" (own site), "Prices ↗" (Booking.com, dates and guests
 * filled in), "Google ↗"; live offers from several sites show as "Agoda $124 · Booking.com $135 · +2".
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, S = App.store, { $, $$, esc } = U;
  const enc = encodeURIComponent;
  const CHASE = "https://secure.chase.com/web/auth/dashboard#/dashboard/travel";
  const PAGE = 30;
  const MAX_OPTS = [["", "Any price"], ["50", "Up to $50"], ["100", "Up to $100"], ["200", "Up to $200"], ["400", "Up to $400"]];
  const ui = { sort: "price", max: "", limit: PAGE, changing: false, adding: false, stayId: null, area: null, ids: [], sel: null, viewSig: "", pendingSel: null };
  /** stayId -> what the server told us around this stop:
   *  { pos (coords), sig (dates|guests|currency), boxes: [{b, loading, failed, at, n, full}] (/api/hotels areas asked),
   *    circles: [{c:[lng,lat], r, loading, failed, at, n}] (/api/hotels/live), srv: Map (server hotels), lv: Map (live),
   *    meta: { live, provider, providerName, cachedAt, sites }, reach: true once the server answered } */
  const live = {};
  const SRV_LIMIT = 500, LIVE_MAX_KM = 50, EMPTY_TTL = 60000;

  const has = (o) => o && o.lat != null && o.lng != null && !isNaN(o.lat) && !isNaN(o.lng);
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9一-鿿]+/g, "");
  const G = () => App.group;

  function nightsOf(stay) { return Math.max(1, Q.nights(stay) || 1); }
  /** Normalize any hotel record (bundled, server, own) to { name, pn, total(per room), ... }. */
  function normHotel(h, stay, src) {
    const n = nightsOf(stay);
    let pn = h.perNightUsd ?? h.pn ?? h.pricePerNight ?? h.price ?? null;
    let total = h.totalUsd ?? h.total ?? null;
    if (pn == null && total != null) pn = total / n;
    if (total == null && pn != null) total = pn * n;
    const images = (h.images || (h.image ? [h.image] : h.photo ? [h.photo] : [])).filter(Boolean);
    const out = { ...h, name: h.name, pn: pn != null ? Math.round(pn * 100) / 100 : null, total: total != null ? Math.round(total * 100) / 100 : null, images, src };
    out.km = has(h) && has(stay) ? U.km([h.lng, h.lat], [stay.lng, stay.lat]) : null;
    return out;
  }
  function options(stay) {
    const seen = new Map();
    const add = (h, src) => {
      if (!h?.name) return; const k = norm(h.name); if (!k) return;
      const n = normHotel(h, stay, src), old = seen.get(k);
      if (!old) { seen.set(k, n); return; }
      // A live price for a hotel we already list (e.g. bundled research) replaces the older price, keeps the rest.
      if (src === "live" && n.pn != null) seen.set(k, { ...old, pn: n.pn, total: n.total, src, offers: n.offers, url: old.url || n.url, images: old.images.length ? old.images : n.images });
    };
    App.data.hotelsFor(stay).forEach((h) => add(h, "bundled"));
    const e = live[stay.id];
    if (e) { e.srv.forEach((h) => add(h, "server")); e.lv.forEach((h) => add(h, h._src)); }
    return [...seen.values()];
  }
  // Live prices: the first lookup for a city can take ~8 s (finding its TripAdvisor location and hotel list); later ones ~4 s.
  const LIVE_TIMEOUT = 12000, NEARBY_TIMEOUT = 4000, LIVE_REASKS = 8;
  const sheetOn = (stay) => App.sheets.current()?.id === "hotel" && App.sheets.current().args?.stayId === stay.id;
  /** GET JSON with a timeout; resolves to null on any failure (offline, signed out, slow, no server). */
  function getJSON(url, ms) {
    const ctl = window.AbortController ? new AbortController() : null;
    let timer;
    return Promise.race([
      fetch(url, { credentials: "same-origin", headers: { Accept: "application/json" }, signal: ctl?.signal }).then((r) => (r.ok ? r.json() : null)),
      new Promise((res) => { timer = setTimeout(() => { try { ctl?.abort(); } catch (e) { /* */ } res(null); }, ms); }),
    ]).catch(() => null).finally(() => clearTimeout(timer));
  }
  /** Guests in one room: live prices are per room (the sheet multiplies by the room count, like Costs does). */
  const adultsPerRoom = (plan) => Math.min(12, Math.max(1, Math.ceil(travelersOf(plan) / roomsOf(plan))));
  // ───────────── hotels around the map view (server + live prices) ─────────────
  const posKey = (stay) => `${stay.lat}|${stay.lng}`;
  const liveSig = (stay, plan) => [stay.checkin, stay.checkout, adultsPerRoom(plan), (plan.currency || "USD").toUpperCase()].join("|");
  function entryFor(stay, plan) {
    let e = live[stay.id];
    if (!e || e.pos !== posKey(stay)) e = live[stay.id] = { pos: posKey(stay), sig: liveSig(stay, plan), boxes: [], circles: [], srv: new Map(), lv: new Map(), meta: null, reach: false };
    if (e.sig !== liveSig(stay, plan)) Object.assign(e, { sig: liveSig(stay, plan), circles: [], lv: new Map(), meta: null });
    return e;
  }
  /** The stop's own area (~13 km around the pin): what the list covers before the map has reported its view. */
  function stopArea(stay) {
    const dLat = 0.12, dLng = 0.12 / Math.max(0.2, Math.cos((stay.lat * Math.PI) / 180));
    return { w: stay.lng - dLng, s: stay.lat - dLat, e: stay.lng + dLng, n: stay.lat + dLat };
  }
  const clampBox = (b) => (b.e - b.w >= 360 ? { w: -180, e: 180, s: Math.max(-90, b.s), n: Math.min(90, b.n) }
    : { w: Math.max(-180, b.w), e: Math.min(180, b.e), s: Math.max(-90, b.s), n: Math.min(90, b.n) });
  const padBox = (b, f) => { const x = (b.e - b.w) * f, y = (b.n - b.s) * f; return { w: b.w - x, e: b.e + x, s: b.s - y, n: b.n + y }; };
  const boxIn = (outer, b) => outer.w <= b.w && outer.e >= b.e && outer.s <= b.s && outer.n >= b.n;
  const boxArea = (b) => Math.max(1e-9, (b.e - b.w) * (b.n - b.s));
  const boxCenter = (b) => [(b.w + b.e) / 2, (b.s + b.n) / 2];
  const halfDiagKm = (b) => U.km([b.w, b.s], [b.e, b.n]) / 2;
  const fresh = (x, now) => x.loading || (!x.failed && (x.n > 0 || now - x.at < EMPTY_TTL));
  /** Reopening the sheet: forget empty or failed answers older than a minute, so hotels added meanwhile show up. */
  function pruneEmpty(stay) {
    const e = live[stay.id]; if (!e) return;
    const now = Date.now();
    e.boxes = e.boxes.filter((x) => fresh(x, now));
    e.circles = e.circles.filter((x) => fresh(x, now));
  }
  /** Ask the server for whatever part of the view it hasn't answered yet. Two kinds of request, in parallel:
   *  - hotels it already has (/api/hotels?bbox = the view, padded; ~4 s max; up to 500 nearest the view's centre);
   *  - live prices for the stop's dates (/api/hotels/live, a circle covering the view, ≤ 50 km; ~6 s max): they
   *    replace older prices for the same hotel ("Live prices for your dates · …").
   *  Failures are silent: the bundled list (if any) is still there. */
  function fetchView(stay, plan) {
    if (!has(stay) || !/^https?:/.test(location.protocol)) return;
    const e = entryFor(stay, plan), v = clampBox(ui.area || stopArea(stay));
    // A failed answer also counts as asked (no retry loop); reopening the sheet asks again (pruneEmpty).
    if (!e.boxes.some((x) => boxIn(x.b, v) && (x.loading || x.failed || !x.full || boxArea(v) * 4 >= boxArea(x.b)))) {
      const b = clampBox(padBox(v, 0.25)), x = { b, loading: true, at: Date.now(), n: 0, full: false };
      e.boxes.push(x);
      const bbox = [b.w, b.s, b.e, b.n].map((n) => n.toFixed(4)).join(",");
      getJSON(`/api/hotels?bbox=${bbox}&limit=${SRV_LIMIT}&sort=near`, NEARBY_TIMEOUT).then((j) => {
        Object.assign(x, { loading: false, at: Date.now() });
        if (live[stay.id] !== e) return;
        const list = Array.isArray(j) ? j : j?.hotels || j?.items || null;
        if (!list) x.failed = true;
        else { e.reach = true; x.n = list.length; x.full = list.length >= SRV_LIMIT; list.forEach((h) => h?.name && e.srv.set(h.id != null ? "id:" + h.id : norm(h.name), h)); }
        refreshSoon(stay);
      });
    }
    if (!(stay.checkin && stay.checkout && stay.checkout > stay.checkin)) return;
    const c = boxCenter(v), need = Math.min(halfDiagKm(v), LIVE_MAX_KM);
    const covered = e.circles.some((k) => (U.km(k.c, c) + need <= k.r * 1.05 + 0.3 || (need >= LIVE_MAX_KM && k.r >= LIVE_MAX_KM && U.km(k.c, c) <= 15)));
    if (covered) return;
    const r = [3, 5, 10, 20, 35, LIVE_MAX_KM].find((x) => x >= need) || LIVE_MAX_KM;
    const k = { c: [Math.round(c[0] * 100) / 100, Math.round(c[1] * 100) / 100], r, loading: true, at: Date.now(), n: 0, tries: 0 };
    e.circles.push(k);
    fetchCircle(stay, plan, e, k);
  }
  function fetchCircle(stay, plan, e, k) {
    const qs = new URLSearchParams({ lat: k.c[1].toFixed(5), lng: k.c[0].toFixed(5), radiusKm: String(k.r), checkin: stay.checkin, checkout: stay.checkout,
      adults: String(adultsPerRoom(plan)), currency: (plan.currency || "USD").toUpperCase(), q: stay.name || "", limit: k.r > 10 ? "100" : "50" });
    k.loading = true;
    getJSON(`/api/hotels/live?${qs}`, LIVE_TIMEOUT).then((j) => {
      Object.assign(k, { loading: false, at: Date.now() });
      if (live[stay.id] !== e || !e.circles.includes(k)) return;
      if (!j || !Array.isArray(j.hotels)) {
        // A timeout or hiccup: the server keeps working and caches what it found, so ask again once, a bit later.
        if (!k.retried) { k.retried = true; k.loading = true; setTimeout(() => { if (live[stay.id] === e) fetchCircle(stay, S.get(plan.id) || plan, e, k); }, 3000); return; }
        k.failed = true; refreshSoon(stay); return;
      }
      k.n = j.hotels.length; // (only /api/hotels answering counts as "the server's hotel list is reachable")
      const src = j.live ? "live" : "server";
      j.hotels.forEach((h) => {
        if (!h?.name) return;
        const offers = Array.isArray(h.offers) ? h.offers.filter((o) => o && o.name && +o.rate > 0).sort((a, b) => a.rate - b.rate) : [];
        const pn = h.perNight ?? (offers.length ? +offers[0].rate : null);
        e.lv.set(norm(h.name), { ...h, offers, pn, total: h.total ?? null, priceUsd: undefined, _src: src });
      });
      if (j.live && j.hotels.length) {
        const sites = [...new Set([...e.lv.values()].flatMap((h) => (h.offers || []).map((o) => o.name)))];
        e.meta = { live: true, provider: j.provider, providerName: j.providerName, cachedAt: j.cachedAt, sites };
      }
      // Prices arrive a few hotels at a time (Xotelo): keep asking every 3 s while some are pending (cached server-side).
      if (+j.pending > 0 && k.tries < LIVE_REASKS) { k.tries++; k.loading = true; setTimeout(() => { if (live[stay.id] === e) fetchCircle(stay, S.get(plan.id) || plan, e, k); }, 3000); }
      refreshSoon(stay);
    });
  }
  // "Looking for hotels…" waits for the server's own list only (~4 s max): slow live prices fill in later, silently.
  const loadingNow = (e) => !!e && e.boxes.some((x) => x.loading);
  /** Re-draw with new data, unless someone is typing in "Add your own hotel". */
  function refreshSoon(stay) {
    if (!sheetOn(stay)) return;
    const f = $(".ht-add", body());
    if (f && $$("input", f).some((i) => i.value)) return;
    App.sheets.refresh();
  }
  /** "Live prices for your dates · from Booking.com, Agoda and others · updated 5 min ago" (without offers from several
   *  sites: "… · taxes may differ on the booking site"). The provider's name is only a tooltip (travelers don't know
   *  what "LiteAPI" is). `one`: the chosen hotel's own price. */
  function liveNote(stay, { one = false } = {}) {
    const m = live[stay.id]?.meta;
    if (!m?.live) return "";
    const t = Date.parse(m.cachedAt || ""), mins = isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 60000)) : null;
    const when = mins == null ? "" : mins < 1 ? " · updated just now" : mins < 120 ? ` · updated ${mins} min ago` : ` · updated ${Math.round(mins / 60)} h ago`;
    const who = m.providerName || m.provider;
    const sites = (m.sites || []).map(siteName);
    const from = sites.length > 2 ? ` · from ${sites[0]}, ${sites[1]} and others` : sites.length ? ` · from ${sites.join(" and ")}` : "";
    // One line (UX audit 9): what it is, how fresh, and that the booking site may add taxes.
    return `<div class="ht-live-box"><p class="ht-live" data-testid="hotel-live-note"${who ? ` title="${esc(`Prices from ${who}`)}"` : ""}><span class="ht-live-dot" aria-hidden="true"></span><span>${one ? "Live price" : "Live prices"} for your dates${esc(from)}${esc(when)}${from ? "" : " · taxes may differ on the booking site"}</span></p></div>`;
  }
  /** Is the chosen hotel's price one of the live prices we just got? */
  function chosenIsLive(stay, h) {
    const l = live[stay.id];
    const x = l?.meta?.live && h?.pn != null ? l.lv.get(norm(h.name)) : null;
    return !!(x && x._src === "live");
  }
  /** "Agoda.com" → "Agoda" (but "Booking.com" and "Hotels.com" keep their name). */
  const siteName = (n) => { n = String(n || "").trim(); const b = n.replace(/\.com$/i, ""); return /^(booking|hotels)$/i.test(b) ? n : b; };

  // A new online trip counts the people it was planned for until they have joined (plan.expectedPeople).
  const travelersOf = (plan) => Math.max(1, G()?.members?.(plan)?.length || plan.people || 2, +plan.expectedPeople || 0);
  /** Rooms the group books (one definition, shared with Costs): one per two travelers, following the group as people
   *  join or leave, until someone sets the number in the hotel sheet (plan.roomsSet). A plan.rooms stored at creation
   *  is only the default of that moment, so it is not used on its own. */
  App.roomsFor = (plan) => (plan?.roomsSet && +plan.rooms > 0 ? Math.min(30, Math.max(1, Math.round(+plan.rooms))) : Math.max(1, Math.ceil(travelersOf(plan || {}) / 2)));
  const roomsOf = (plan) => App.roomsFor(plan);
  /** { pn, nights, rooms, total } for this hotel at this stop: shared with the Costs sheet. */
  function stayNums(h, stay, plan) {
    const r = roomsOf(plan);
    if (App.costs?.hotelStay) {
      const x = App.costs.hotelStay(h, stay, plan);
      return x.rooms === r ? x : { ...x, rooms: r, total: x.perRoom != null ? x.perRoom * r : null };
    }
    const n = nightsOf(stay), per = h.pn != null ? h.pn * n : h.total;
    return { pn: h.pn, nights: n, rooms: r, perRoom: per, total: per != null ? per * r : null };
  }
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  /** What stands in for a missing price: the star rating ("★4"), else "?" (same rule on cards and map pins). */
  const noPriceLabel = (h) => (h?.stars ? `★${Math.round(h.stars)}` : "?");
  const noPriceBubble = (h) => `<span class="ht-np${h?.stars ? "" : " unknown"}" data-testid="hotel-no-price-badge" title="${h?.stars ? `${Math.round(h.stars)}-star hotel, no price yet` : "No price or rating yet"}">${esc(noPriceLabel(h))}</span>`;
  /** "$180 /night per room" + "Total for 2 rooms · 2 nights: $720" */
  function priceHTML(h, stay, plan, { big, card } = {}) {
    const x = stayNums(h, stay, plan);
    if (x.pn == null && x.total == null) {
      // No price: the star rating in the price spot ("★4"), else an empty "?" bubble; plus a link to check the price.
      if (card) return `<div class="ht-price">${noPriceBubble(h)}<small class="s-muted" data-testid="hotel-no-price"><a href="${esc(siteLinks(h, stay, plan).booking)}" target="_blank" rel="noopener" data-testid="hotel-check">Check price ↗</a></small></div>`;
      return `<div class="ht-price"><small class="s-muted">${big ? "No price yet" : "Price not listed"}</small></div>`;
    }
    // Bundled research (Chase Travel) also has a points price.
    const pts = h.src === "bundled" && +h.points > 0 ? `<small class="ht-pts" data-testid="hotel-points"> or ${Math.round(+h.points).toLocaleString("en-US")} pts</small>` : "";
    return `<div class="ht-price">${x.pn != null ? `<span><b>${U.money(x.pn)}</b><small> /night per room</small>${pts}</span>` : ""}
      ${x.total != null ? `<span class="ht-total" data-testid="hotel-total">Total for ${plural(x.rooms, "room")} · ${plural(x.nights, "night")}: <b>${U.money(x.total)}</b></span>` : ""}</div>`;
  }
  function bookingLinks(h, stay, plan) {
    const q = `${h.name} ${stay.name}`;
    const dates = stay.checkin ? `&checkin=${stay.checkin}&checkout=${stay.checkout}` : "";
    const adults = travelersOf(plan), rooms = roomsOf(plan), cur = plan.currency || "USD";
    const chase = h.url || App.data.hotels[stay.dataKey]?.searchUrl || null;
    return [
      chase ? ["Book on Chase", chase] : null,
      ["Booking.com", `https://www.booking.com/searchresults.html?ss=${enc(q)}${dates}&group_adults=${adults}&no_rooms=${rooms}&group_children=0&selected_currency=${cur}`],
      ["Google Hotels", `https://www.google.com/travel/search?q=${enc(q)}${dates}&adults=${adults}&rooms=${rooms}`],
    ].filter(Boolean);
  }
  /** One hotel's searches on the big sites, with the stop's dates, adults and rooms filled in. */
  function siteLinks(h, stay, plan) {
    const q = `${h.name}, ${stay.name}`;
    const ci = stay.checkin || "", co = stay.checkout || "";
    const dates = ci ? `&checkin=${ci}&checkout=${co}` : "";
    const adults = travelersOf(plan), rooms = roomsOf(plan), cur = plan.currency || "USD";
    const google = `https://www.google.com/travel/search?q=${enc(q)}${dates}&adults=${adults}&rooms=${rooms}`;
    const expedia = (host) => `https://www.${host}/Hotel-Search?destination=${enc(q)}${ci ? `&startDate=${ci}&endDate=${co}` : ""}&adults=${adults}&rooms=${rooms}`;
    return {
      booking: `https://www.booking.com/searchresults.html?ss=${enc(q)}${dates}&group_adults=${adults}&no_rooms=${rooms}&group_children=0&selected_currency=${cur}`,
      google,
      /** A site from a live offer ("Agoda.com", "Expedia", …): its own search where a simple one exists, else Google Hotels. */
      site(name) {
        const n = String(name || "").toLowerCase();
        if (n.includes("booking")) return this.booking;
        if (n.includes("expedia")) return expedia("expedia.com");
        if (n.includes("hotels.com")) return expedia("hotels.com");
        return google;
      },
    };
  }
  /** "Agoda $124 · Booking.com $135 · +2": the cheapest offers from live prices, each a link to that site. */
  function offersHTML(h, stay, plan) {
    const o = h.offers || []; if (!o.length || h.src !== "live") return "";
    const L = siteLinks(h, stay, plan);
    return `<div class="ht-offers" data-testid="hotel-offers">${o.slice(0, 2).map((x) => `<a href="${esc(L.site(x.name))}" target="_blank" rel="noopener">${esc(siteName(x.name))} ${esc(U.money(x.rate))}</a>`).join(" · ")}${o.length > 2 ? ` · <span title="${esc(o.slice(2).map((x) => `${siteName(x.name)} ${U.money(x.rate)}`).join(", "))}">+${o.length - 2}</span>` : ""}</div>`;
  }
  /** City-wide search links for the empty state. */
  function searchLinks(stay, plan) {
    const dates = stay.checkin ? `&checkin=${stay.checkin}&checkout=${stay.checkout}` : "";
    const adults = travelersOf(plan), rooms = roomsOf(plan), cur = plan.currency || "USD";
    return [
      ["Search on Booking.com", `https://www.booking.com/searchresults.html?ss=${enc(stay.name)}${dates}&group_adults=${adults}&no_rooms=${rooms}&group_children=0&selected_currency=${cur}`, "hotel-search-booking"],
      ["Google Hotels", `https://www.google.com/travel/search?q=${enc("hotels in " + stay.name)}${dates}&adults=${adults}&rooms=${rooms}`, "hotel-search-google"],
    ];
  }
  /** The bundled research's snapshot: { when: "Dec 17", range: "Jan 6–7", differs: the stop's dates aren't those }. */
  function snapshotOf(stay) {
    const d = stay?.dataKey ? App.data.hotels?.[stay.dataKey] : null;
    if (!d?.collectedAt || !d.checkin || !d.checkout) return null;
    const md = (iso) => U.fmtDate(iso, { month: "short", day: "numeric" });
    const range = d.checkin.slice(0, 7) === d.checkout.slice(0, 7) ? `${md(d.checkin)}–${U.dt(d.checkout).getDate()}` : `${md(d.checkin)}–${md(d.checkout)}`;
    return { when: md(String(d.collectedAt).slice(0, 10)), range, differs: !!stay.checkin && (stay.checkin !== d.checkin || stay.checkout !== d.checkout) };
  }
  const stars = (n) => (n ? `<span class="ht-stars" aria-label="${n} stars">${"★".repeat(Math.round(n))}</span>` : "");
  /** Photo, or a neutral placeholder (building + the hotel's initial) of the same size, so the list never jumps. */
  const photo = (h, cls) => {
    const src = (h.images || [])[0], init = (String(h.name || "").trim().match(/[\p{L}\p{N}]/u) || ["?"])[0].toUpperCase();
    return `<div class="${cls} ht-ph">${src ? `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}<span class="ht-ph-ic" aria-hidden="true">🏨<i>${esc(init)}</i></span></div>`;
  };
  const perk = (h) => (h.theEdit || h.selectHotelCredit ? `<span class="ht-perk" title="Eligible for a credit-card hotel perk">card perk</span>` : "");
  const distText = (km) => (km == null ? "" : km < 1 ? `${Math.round(km * 1000)} m from center` : `${km.toFixed(km < 10 ? 1 : 0)} km from center`);

  const short = (n) => { n = String(n || "").split(/\s[-–|]\s|·/)[0].trim(); return n.length > 30 ? n.slice(0, 28) + "…" : n; };
  function organizerName(plan) {
    return G()?.members(plan).find((m) => m.role === "organizer")?.name || "the organizer";
  }

  // ───────────── actions ─────────────
  function choose(plan, stay, h) {
    // With a nightly price we don't store a per-room stay total: it goes stale when nights change and reads like the
    // trip's hotel cost. Totals are always worked out from pn × nights × rooms (App.costs.hotelStay).
    const hotel = { ...U.pickHotelFields({ ...h }), pn: h.pn ?? null, total: h.pn != null ? null : h.total ?? null };
    const suggest = G()?.suggestMode?.(plan.id);
    if (suggest) {
      // Same as the store's interception, with a clearer message for this screen.
      G().suggest(plan.id, { type: "hotel", targetId: stay.id, data: hotel });
      App.sheets.close();
      App.ui.toast(`Suggested ${short(h.name)}. ${organizerName(plan)} will decide.`, { action: App.sheets && { label: "View", fn: () => App.sheets.open("decide") }, ms: 4000 });
      return;
    }
    App.store.setHotel(plan.id, stay.id, hotel);
    ui.changing = false; ui.adding = false;
    App.sheets.close();
    chosenToast(`Hotel in ${stay.name}: ${short(h.name)}`, bookingLinks(hotel, stay, S.get(plan.id) || plan)[0]);
  }
  /** "Hotel in Lisbon: Grand · Book ↗ · Undo": booking is the next step, so it is one click away. */
  function chosenToast(msg, [site, url]) {
    let host = $("#tb-toasts"); if (!host) { host = U.h(`<div id="tb-toasts" aria-live="polite"></div>`); document.body.appendChild(host); }
    const t = U.h(`<div class="tb-toast ht-toast" data-testid="toast"><span>${esc(msg)}</span>
      <a href="${esc(url)}" target="_blank" rel="noopener" data-testid="toast-book" title="${esc(`Opens ${site.replace(/^Book on /, "")}`)}">Book ↗</a>
      <button data-testid="toast-undo">Undo</button></div>`);
    let timer;
    const kill = () => { clearTimeout(timer); t.classList.remove("in"); t.removeAttribute("data-testid"); setTimeout(() => t.remove(), 200); };
    $("[data-testid=toast-undo]", t).addEventListener("click", () => { App.store.undo(); kill(); });
    $("[data-testid=toast-book]", t).addEventListener("click", () => setTimeout(kill, 300));
    host.appendChild(t); App.ui.placeToasts?.(host); requestAnimationFrame(() => t.classList.add("in"));
    [...host.querySelectorAll(".tb-toast:not(.gone)")].slice(0, -2).forEach((o) => o.remove());
    timer = setTimeout(kill, 9000);
    t.addEventListener("mouseenter", () => clearTimeout(timer));
    t.addEventListener("mouseleave", () => { clearTimeout(timer); timer = setTimeout(kill, 4000); });
  }
  function setBooked(plan, stay, on) {
    App.store.update(plan.id, (p) => { const s = p.stays.find((x) => x.id === stay.id); if (s?.hotel) s.hotel.booked = !!on; }, on ? "mark hotel booked" : "mark hotel not booked");
  }

  // ───────────── render ─────────────
  function chosenCard(h, stay, plan) {
    return `<section class="ht-chosen" data-testid="hotel-chosen">
      ${photo(h, "ht-chosen-img")}
      <div class="ht-chosen-body">
        <div class="ht-kicker">Your hotel ${perk(h)}</div>
        <h3>${esc(h.name)}</h3>
        <div class="ht-meta">${stars(h.stars)}${h.rating ? `<span class="ht-rating">${esc(h.rating)}</span>` : ""}${h.area ? `<span class="ht-area">${esc(String(h.area).split(";")[0])}</span>` : ""}</div>
        ${priceHTML(h, stay, plan, { big: true })}
        ${!ui.changing && chosenIsLive(stay, h) ? liveNote(stay, { one: true }) : ""}
        <label class="ht-booked ${h.booked ? "on" : ""}"><input type="checkbox" data-testid="hotel-booked" ${h.booked ? "checked" : ""}><span class="sw"></span><span>${h.booked ? "Booked ✓" : "Booked?"}</span></label>
        ${linksHTML(h, stay, plan)}
        <div class="ht-chosen-foot"><button class="s-btn sm" data-act="change">${ui.changing ? "Hide other hotels" : "Change"}</button><button class="ht-linkbtn" data-act="remove">Remove</button></div>
      </div></section>`;
  }
  /** "Book ↗" (the hotel's own booking link, else Booking.com with dates, guests and rooms) + the other sites, smaller. */
  function linksHTML(h, stay, plan) {
    const [[site, url], ...rest] = bookingLinks(h, stay, plan);
    return `<div class="ht-links"><a class="s-btn sm ${h.booked ? "" : "primary"}" href="${esc(url)}" target="_blank" rel="noopener" data-testid="hotel-book" title="${esc(`Opens ${site.replace(/^Book on /, "")}`)}">Book ↗</a>
      ${rest.map(([l, u]) => `<a class="ht-alt" href="${esc(u)}" target="_blank" rel="noopener">${esc(l)} ↗</a>`).join("")}</div>`;
  }
  const hid = (h) => norm(h.name);
  const inArea = (h, a) => has(h) && h.lat >= a.s && h.lat <= a.n && (a.w <= a.e ? h.lng >= a.w && h.lng <= a.e : h.lng >= a.w || h.lng <= a.e);
  function optionRow(h, stay, plan, chosenName) {
    const isChosen = chosenName && norm(chosenName) === norm(h.name);
    const snap = h.src === "bundled" && h.pn != null && snapshotOf(stay);
    const meta = [h.rating ? `<span class="ht-rating">${esc(h.rating)}</span>` : "", distText(h.km) ? `<span>${esc(distText(h.km))}</span>` : "", h.src === "server" ? `<span class="ht-src">nearby</span>` : "",
      snap ? `<span class="ht-src ht-snap" data-testid="hotel-snap-mark" title="${esc(`Price from Chase Travel, checked ${snap.when}`)}">Chase</span>` : ""].filter(Boolean).join("");
    const L = siteLinks(h, stay, plan);
    return `<article class="ht-opt ${isChosen ? "is-chosen" : ""} ${ui.sel && ui.sel === hid(h) ? "is-hl" : ""}" data-testid="hotel-option" data-id="${esc(hid(h))}" data-name="${esc(h.name)}">
      ${photo(h, "ht-opt-img")}
      <div class="ht-opt-body">
        <h4>${esc(h.name)}</h4>
        <div class="ht-meta">${stars(h.stars)}${meta}${perk(h)}</div>
        ${offersHTML(h, stay, plan)}
        <div class="ht-opt-links">${h.src !== "bundled" && h.url && /^https?:/i.test(h.url) ? `<a href="${esc(h.url)}" target="_blank" rel="noopener" data-testid="hotel-website">Website ↗</a>` : ""}<a href="${esc(L.booking)}" target="_blank" rel="noopener" data-testid="hotel-prices" title="Booking.com: your dates and guests are filled in">Prices ↗</a><a href="${esc(L.google)}" target="_blank" rel="noopener" data-testid="hotel-prices-google" title="Google Hotels: your dates and guests are filled in">Google ↗</a></div>
        <div class="ht-opt-foot">
          ${priceHTML(h, stay, plan, { card: true })}
          ${isChosen ? `<span class="ht-yours">✓ Your hotel <a href="${esc(bookingLinks(h, stay, plan)[0][1])}" target="_blank" rel="noopener" data-testid="hotel-opt-book">Book ↗</a></span>` : `<button class="s-btn sm primary" data-testid="hotel-choose">Choose</button>`}
        </div>
      </div></article>`;
  }
  /** One field: type the hotel's name, pick it from the place search (fills name + map location), optional price,
   *  either per night (per room) or the total for the stay from the booking confirmation (converted: total ÷ nights ÷
   *  rooms, since `pn` is per room per night). One name for the form everywhere: "Add your own hotel". */
  const ADD_TITLE = "Add your own hotel";
  function addForm(plan, stay, { cancel = true } = {}) {
    // The trip's currency, never a dollar-scale example ("120" means nothing in a yen trip).
    const sym = App.costs?.symbol?.(plan) || "$", cur = (plan?.currency || "USD").toUpperCase();
    const n = Q.nights(stay) || 0, r = roomsOf(plan);
    const stayLabel = `total for the stay (${[plural(n, "night"), r > 1 ? plural(r, "room") : ""].filter(Boolean).join(", ")})`;
    return `<form class="ht-add" data-testid="hotel-add-form">
      <h4>${ADD_TITLE}</h4>
      <label><span>Hotel</span><div class="ht-ps"><input class="tb-input" name="place" required placeholder="Type the hotel's name" data-testid="hotel-add-place" aria-label="Hotel name"></div></label>
      <div class="ht-add-price"><span class="ht-add-lbl">Price <small class="s-muted">(optional, ${esc(cur)})</small></span>
        <div class="ht-money"><span data-testid="hotel-add-currency">${esc(sym)}</span><input class="tb-input" name="pn" inputmode="decimal" placeholder="per night" data-testid="hotel-add-price" aria-label="Price in ${esc(cur)}">
        <select name="per" class="ht-add-per" data-testid="hotel-add-per" aria-label="What the price covers"><option value="night">per night, per room</option>${n ? `<option value="stay">${esc(stayLabel)}</option>` : ""}</select></div></div>
      <div class="ht-add-actions">${cancel ? `<button type="button" class="s-btn" data-act="add-cancel">Cancel</button>` : ""}<button type="submit" class="s-btn primary" data-testid="hotel-add-save">Use this hotel</button></div>
    </form>`;
  }
  /** The "Add your own hotel" name field's suggestions. Row 1 is always "Use “<typed>” as typed"; place-search
   *  results (only in the stop's area) follow. Enter takes the highlighted row, which is the typed text unless a
   *  result's name matches it (accents, case and punctuation ignored): Enter never swaps in a different hotel.
   *  The list sits in the form's flow (it pushes the price down instead of covering it) and closes on pick, Enter,
   *  Escape and blur. Returns { picked(name) }: the picked result, or null when the name was typed. */
  function hotelNameSearch(input, stay, onPick) {
    const box = U.h(`<div class="tb-typeahead ht-sugg" role="listbox" data-testid="hotel-add-suggest"></div>`);
    input.closest(".ht-ps").appendChild(box);
    input.setAttribute("autocomplete", "off");
    const key = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    let found = [], idx = 0, seq = 0, open = false, picked = null;
    const typed = () => input.value.trim();
    const rows = () => (typed() ? [{ typed: true, name: typed() }, ...found] : []);
    const draw = () => {
      const r = open && document.activeElement === input ? rows() : [];
      box.innerHTML = r.map((p, i) => p.typed
        ? `<div class="opt ${i === idx ? "on" : ""}" data-i="${i}" role="option" data-testid="hotel-add-as-typed"><span class="ic">✎</span><span><b>Use “${esc(p.name)}” as typed</b></span></div>`
        : `<div class="opt ${i === idx ? "on" : ""}" data-i="${i}" role="option"><span class="ic">🏨</span><span><b>${esc(p.name)}</b><small>${esc(p.label || "")}</small></span></div>`).join("");
      box.classList.toggle("open", r.length > 0);
      $$(".opt", box).forEach((o) => (o.onmousedown = (e) => { e.preventDefault(); pick(rows()[+o.dataset.i]); }));
    };
    const close = () => { open = false; seq++; draw(); };
    const pick = (p) => { if (!p) return; picked = p.typed ? null : p; input.value = p.name; close(); onPick?.(); };
    /** Highlight a result only when its name is the typed name; otherwise "as typed". */
    const autoIdx = () => { const t = key(typed()), i = found.findIndex((p) => key(p.name) === t); return t && i >= 0 ? i + 1 : 0; };
    const run = U.debounce(async () => {
      const q = typed(), my = ++seq;
      if (q.length < 3) return;
      try {
        const r = await App.geo.search(q, { near: has(stay) ? { lng: stay.lng, lat: stay.lat, withinKm: 40 } : undefined });
        if (my !== seq || !open) return;
        found = r.filter((p) => p.name).slice(0, 8); idx = autoIdx(); draw();
      } catch (e) { /* offline: the "as typed" row is enough */ }
    }, 220);
    input.addEventListener("input", () => { picked = null; found = []; idx = 0; open = true; draw(); run(); });
    input.addEventListener("keydown", (e) => {
      if (!box.classList.contains("open")) return; // Enter submits the form
      const n = rows().length;
      if (e.key === "ArrowDown") { idx = Math.min(idx + 1, n - 1); draw(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { idx = Math.max(idx - 1, 0); draw(); e.preventDefault(); }
      else if (e.key === "Enter") { e.preventDefault(); pick(rows()[idx]); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    });
    input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) close(); }, 120));
    return { picked: (name) => (picked && picked.name === name ? picked : null) };
  }
  /** The add form's price as per room per night (null when empty). */
  function addFormPn(form, plan, stay) {
    const v = parseFloat(String($("[name=pn]", form).value).replace(/[^0-9.]/g, ""));
    if (isNaN(v)) return null;
    const n = Q.nights(stay) || 0, r = roomsOf(plan);
    if ($("[name=per]", form)?.value === "stay" && n) return Math.round((v / n / r) * 100) / 100;
    return v;
  }
  function roomsHTML(plan, canEdit) {
    const r = roomsOf(plan), t = travelersOf(plan);
    return `<div class="ht-rooms" role="group" aria-label="Rooms">
      <span>Rooms</span>
      ${canEdit ? `<button type="button" data-act="rooms" data-d="-1" data-testid="hotel-rooms-minus" aria-label="One room fewer" ${r <= 1 ? "disabled" : ""}>−</button>` : ""}
      <b data-testid="hotel-rooms">${r}</b>
      ${canEdit ? `<button type="button" data-act="rooms" data-d="1" data-testid="hotel-rooms-plus" aria-label="One more room" ${r >= 30 ? "disabled" : ""}>+</button>` : ""}
      <small>for ${plural(t, "traveler")}</small>
    </div>`;
  }

  function render(el, { stayId }, plan) {
    const stay = Q.stay(plan, stayId);
    if (!stay) { el.innerHTML = `<p class="s-muted">This stop no longer exists.</p>`; return; }
    if (ui.stayId !== stayId) { Object.assign(ui, { stayId, limit: PAGE, changing: false, adding: false, area: null, sel: null, viewSig: "", pendingSel: null }); pruneEmpty(stay); }
    fetchView(stay, plan);
    const n = Q.nights(stay);
    const chosen = stay.hotel;
    const canEditRooms = !App.readOnly?.(plan) && !G()?.suggestMode?.(plan.id);
    const showList = !chosen || ui.changing;
    const pending = (G()?.open?.(plan) || []).filter((s) => s.type === "hotel" && s.targetId === stay.id);

    let filtered = options(stay);
    const total = filtered.length;
    const max = +ui.max || 0;
    if (max) filtered = filtered.filter((h) => h.pn != null && h.pn <= max);
    const big = 1e9;
    if (ui.sort === "price") filtered.sort((a, b) => (a.pn ?? big) - (b.pn ?? big));
    else if (ui.sort === "rating") filtered.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || (b.stars ?? 0) - (a.stars ?? 0) || (a.pn ?? big) - (b.pn ?? big));
    else filtered.sort((a, b) => (a.km ?? big) - (b.km ?? big));
    // The map shows `filtered`; the list is the part of it inside the visible map area (all of it before the map has
    // reported its view, or without a map).
    const area = ui.area;
    // Until the map has settled on the stop's area (just after opening), hold the list: otherwise it would show every
    // hotel and then re-sort under the user's pointer a moment later (max ~1.2 s; without a map, never hold).
    if (!area && App.tripmap?.hotelBounds && ui.viewWait == null) {
      ui.viewWait = setTimeout(() => {
        ui.viewWait = "done";
        // never re-draw under a half-typed "Add your own hotel" form
        const typing = [...(body()?.querySelectorAll(".ht-add input, .ht-add select") || [])].some((x) => x === document.activeElement || (x.tagName === "INPUT" && x.value));
        if (onHotelSheet() && !typing) App.sheets.refresh();
      }, 1200);
    }
    const holding = !area && ui.viewWait != null && ui.viewWait !== "done";
    const list = holding ? [] : area ? filtered.filter((h) => inArea(h, area)) : filtered;
    const allInView = area ? options(stay).filter((h) => inArea(h, area)).length : total;
    const shown = list.slice(0, ui.limit);
    ui.ids = list.map(hid);
    ui.viewSig = ui.ids.join(",");

    const e = live[stay.id];
    const loading = loadingNow(e);
    const online = !!e?.reach;
    const empty = !total;
    // Nothing in view: online (the server's list was asked), or hotels exist elsewhere on the map.
    const noneHere = !holding && !list.length && !(max && allInView) && ((online && !loading) || (!empty && !!area));
    const snap = shown.some((h) => h.src === "bundled" && h.pn != null) ? snapshotOf(stay) : null;
    const countText = area ? `${max && list.length !== allInView ? `${list.length} of ${allInView}` : list.length} hotel${(max ? allInView : list.length) === 1 ? "" : "s"} in this area`
      : filtered.length === total ? plural(total, "hotel") : `${filtered.length} of ${total} hotels`;
    const fixHTML = `<div class="ht-none" data-testid="hotel-none-here"><b>No hotels in this map area.</b>
        <span>Zoom out, or Fix location if “${esc(stay.name)}” is in the wrong place.</span>
        <div class="ht-links">${App.tripmap?.zoomOut && area ? `<button class="s-btn sm" data-act="zoom-out" data-testid="hotel-zoom-out">Zoom out</button>` : ""}${!App.readOnly?.(plan) ? `<button class="s-btn sm" data-act="fix-loc" data-testid="hotel-fix-location">Fix location</button>` : ""}</div></div>`;
    el.innerHTML = `<div class="ht">
      <div class="ht-head"><p class="ht-sub">${stay.checkin ? `${esc(U.fmtRange(stay.checkin, stay.checkout))} · ` : ""}${n || "?"} night${n === 1 ? "" : "s"}</p>${roomsHTML(plan, canEditRooms)}</div>
      ${pending.length ? `<div class="ht-pending">💡 ${pending.map((s) => `${esc(G().member(plan, s.authorId)?.name || "Someone")} suggested <b>${esc(s.data?.name || "no hotel")}</b>`).join("; ")} <button class="ht-linkbtn" data-act="decide">See</button></div>` : ""}
      ${chosen ? chosenCard(chosen, stay, plan) : ""}
      ${showList && empty ? `
        ${noneHere ? fixHTML : ""}
        <div class="ht-empty" data-testid="hotel-empty">
          ${noneHere ? "" : `<b>${loading ? `Looking for hotels near ${esc(stay.name)}…` : `We don't have a hotel list for ${esc(stay.name)}.`}</b>`}
          <span>Find one on a booking site (your dates and ${plural(travelersOf(plan), "guest")} are filled in), then add it here.</span>
          <div class="ht-links">${searchLinks(stay, plan).map(([l, u, t]) => `<a class="s-btn sm" href="${esc(u)}" target="_blank" rel="noopener" data-testid="${t}">${esc(l)} ↗</a>`).join("")}</div>
        </div>
        ${addForm(plan, stay, { cancel: false })}
      ` : ""}
      ${showList && !empty ? `
        <div class="ht-controls">
          <div class="ht-seg" role="group" aria-label="Sort">${[["price", "Price"], ["rating", "Rating"], ["closest", "Closest"]].map(([k, l]) => `<button data-sort="${k}" class="${ui.sort === k ? "on" : ""}" aria-pressed="${ui.sort === k}">${l}</button>`).join("")}</div>
          <select class="ht-max" aria-label="Max price per night" data-testid="hotel-max">${MAX_OPTS.map(([v, l]) => `<option value="${v}" ${ui.max === v ? "selected" : ""}>${v ? l.replace("$", App.costs?.symbol?.(plan) || "$") : l}</option>`).join("")}</select>
        </div>
        ${ui.adding ? addForm(plan, stay) : `<button class="ht-addbtn" data-act="add" data-testid="hotel-add-own">＋ ${ADD_TITLE}</button>`}
        ${liveNote(stay)}
        ${snap ? `<p class="ht-snapline" data-testid="hotel-snapshot">Prices from Chase Travel, checked ${esc(snap.when)} for ${esc(snap.range)}${snap.differs ? " · may have changed for your dates" : ""}</p>` : ""}
        <p class="ht-count" data-testid="hotel-count">${holding ? "Finding hotels in this area…" : `${countText}${loading ? " · looking for more…" : ""}`}</p>
        ${noneHere ? fixHTML : ""}
        <div class="ht-list">${shown.map((h) => optionRow(h, stay, plan, chosen?.name)).join("")}</div>
        ${list.length > shown.length ? `<button class="s-btn ht-more" data-act="more">Show more (${list.length - shown.length})</button>` : ""}
        ${max && !list.length && allInView ? `<p class="s-muted">Nothing at that price. Try a higher limit.</p>` : ""}
      ` : ""}
    </div>`;

    // A held re-sort (see onHotelBoundsChange) happens once the pointer leaves the list.
    $(".ht-list", el)?.addEventListener("pointerleave", () => { if (ui.heldRefresh) { ui.heldRefresh = false; if (onHotelSheet()) App.sheets.refresh(); } });
    // Broken photos → placeholder (no inline handlers: CSP)
    if (!el.dataset.htImgGuard) {
      el.dataset.htImgGuard = 1;
      el.addEventListener("error", (e) => { if (e.target.tagName === "IMG" && e.target.closest(".ht-ph")) e.target.remove(); }, true);
    }
    const byName = new Map(shown.map((h) => [h.name, h]));
    $$("[data-testid=hotel-choose]", el).forEach((b) => b.addEventListener("click", () => choose(plan, stay, byName.get(b.closest(".ht-opt").dataset.name))));
    $$("[data-sort]", el).forEach((b) => b.addEventListener("click", () => { ui.sort = b.dataset.sort; ui.limit = PAGE; render(el, { stayId }, plan); }));
    $(".ht-max", el)?.addEventListener("change", (e) => { ui.max = e.target.value; ui.limit = PAGE; render(el, { stayId }, plan); });
    // Card ↔ pin: hover a card lights up its pin; tapping a card (not its buttons) selects the pin and shows it.
    $$(".ht-opt", el).forEach((c) => {
      c.addEventListener("mouseenter", () => App.tripmap?.highlightHotel?.(c.dataset.id));
      c.addEventListener("mouseleave", () => App.tripmap?.highlightHotel?.(null));
      c.addEventListener("click", (e) => { if (!e.target.closest("button, a, input, label")) { ui.sel = c.dataset.id; markCard(ui.sel, "is-hl"); App.tripmap?.highlightHotel?.(c.dataset.id, { select: true, reveal: true }); } });
    });
    const act = (a, fn) => $$(`[data-act=${a}]`, el).forEach((b) => b.addEventListener("click", fn));
    act("more", () => { ui.limit += PAGE * 2; render(el, { stayId }, plan); });
    act("zoom-out", () => App.tripmap?.zoomOut?.());
    act("fix-loc", () => App.sheets.open("stop", { stayId: stay.id, fix: true }));
    act("change", () => { ui.changing = !ui.changing; render(el, { stayId }, plan); if (ui.changing) $(".ht-controls", el)?.scrollIntoView({ behavior: "smooth", block: "start" }); });
    act("remove", () => { App.store.setHotel(plan.id, stay.id, null); App.ui.toast(`Removed the hotel in ${stay.name}`, { action: { label: "Undo", fn: () => App.store.undo() } }); });
    act("decide", () => App.sheets.open("decide"));
    act("add", () => { ui.adding = true; render(el, { stayId }, plan); $("[name=place]", el)?.focus(); });
    act("rooms", (e) => {
      const d = +e.currentTarget.dataset.d, cur = roomsOf(S.get(plan.id) || plan), next = Math.min(30, Math.max(1, cur + d));
      if (next === cur) return;
      S.update(plan.id, (p) => { p.rooms = next; p.roomsSet = true; }, "rooms");
      App.undoToast?.(`${plural(next, "room")}. Costs updated.`);
    });
    $("[data-testid=hotel-booked]", el)?.addEventListener("change", (e) => {
      const on = e.target.checked, lab = e.target.closest(".ht-booked");
      lab.classList.toggle("on", on); lab.lastElementChild.textContent = on ? "Booked ✓" : "Booked?";
      setBooked(plan, stay, on);
    });

    syncMap(stay, showList ? filtered : [], chosen);

    const form = $(".ht-add", el);
    if (form) {
      act("add-cancel", () => { ui.adding = false; render(el, { stayId }, plan); });
      const placeInput = $("[name=place]", form);
      const search = hotelNameSearch(placeInput, stay, () => $("[name=pn]", form)?.focus());
      $("[name=per]", form)?.addEventListener("change", (e) => { $("[name=pn]", form).placeholder = e.target.value === "stay" ? "total" : "per night"; });
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = placeInput.value.trim();
        if (!name) { placeInput.focus(); return; }
        const place = search.picked(name);
        const pn = addFormPn(form, plan, stay);
        // A name typed without picking a search result sits at the stop (no foreign address, no far-away pin).
        const h = place
          ? normHotel({ name, pn, lat: place.lat ?? null, lng: place.lng ?? null, area: place.label || null }, stay, "own")
          : normHotel({ name, pn, lat: has(stay) ? stay.lat : null, lng: has(stay) ? stay.lng : null, area: null }, stay, "own");
        ui.adding = false;
        choose(plan, stay, h);
      });
    }
  }

  // ───────────── map sync ─────────────
  function syncMap(stay, list, chosen) {
    if (!App.tripmap?.showHotels) return;
    const chosenId = chosen ? hid(chosen) : null;
    const pin = (h) => ({ id: hid(h), name: h.name, lng: h.lng, lat: h.lat, label: h.pn != null ? U.money(Math.round(h.pn)) : noPriceLabel(h), priced: h.pn != null, img: (h.images || [])[0] || "",
      sub: [h.stars ? `${Math.round(h.stars)}★` : "", h.rating ? `${h.rating}` : ""].filter(Boolean).join(" · "), chosen: hid(h) === chosenId });
    const pins = list.filter(has).map(pin);
    if (chosen && has(chosen) && !pins.some((p) => p.chosen)) pins.unshift(pin(normHotel(chosen, stay, "own")));
    App.tripmap.showHotels(stay, pins);
  }
  const body = () => App.sheets.current()?.el?.querySelector(".s-sheet-body");
  /** Only one card carries `cls` (is-hl = the pin's card). */
  function markCard(id, cls) {
    const b = body(); if (!b) return null;
    $$(`.ht-opt.${cls}`, b).forEach((c) => c.dataset.id !== id && c.classList.remove(cls));
    const card = id ? $(`.ht-opt[data-id="${id}"]`, b) : null;
    card?.classList.add(cls);
    return card;
  }
  const onHotelSheet = () => App.sheets.current()?.id === "hotel";
  App.on("hotel:pin", ({ id, kind } = {}) => {
    if (!onHotelSheet()) return;
    // Hover ends → back to the selected hotel's card
    if (kind !== "click") { markCard(id || ui.sel, "is-hl"); return; }
    if (!id) return;
    ui.sel = id;
    // Make sure its card is drawn: past the "Show more" page, or outside the area the list follows.
    if (!$(`.ht-opt[data-id="${id}"]`, body()) && !$(".ht-add", body())) {
      const i = ui.ids.indexOf(id);
      // Not in the map area: show it on the map; the list follows the map, then its card is scrolled to.
      if (i < 0) { ui.pendingSel = id; App.tripmap?.highlightHotel?.(id, { select: true, reveal: true }); return; }
      ui.limit = Math.max(ui.limit, i + PAGE);
      App.sheets.refresh();
    }
    const card = markCard(id, "is-hl"); if (!card) return;
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    card.classList.remove("ht-flash"); void card.offsetWidth; card.classList.add("ht-flash");
  });
  // The list follows the map: every move (the opening fit, the person's pans and zooms, "Zoom out") re-filters it to
  // the visible area; new areas are fetched from the server after the map has been still for ~400 ms.
  const fetchSoon = U.debounce(() => {
    const cur = App.sheets.current(); if (cur?.id !== "hotel") return;
    const plan = App.store.active(), stay = plan && Q.stay(plan, cur.args?.stayId);
    if (stay) { fetchView(stay, plan); if (loadingNow(live[stay.id])) refreshSoon(stay); }
  }, 400);
  App.tripmap?.onHotelBoundsChange?.((b, { user } = {}) => {
    if (!onHotelSheet()) return;
    ui.area = b;
    fetchSoon();
    // Never re-draw under a half-typed "Add your own hotel" form.
    if (ui.adding || $(".ht-add", body())) return;
    const plan = App.store.active(), stay = plan && Q.stay(plan, App.sheets.current().args?.stayId); if (!stay) return;
    const before = ui.viewSig;
    if (user) ui.limit = PAGE;
    // A map move the user didn't make (fitting, a pin focus) never re-sorts the list under their pointer: wait until
    // the pointer leaves the list (see the pointerleave handler below).
    const lst = $(".ht-list", body());
    if (!user && lst && lst.matches(":hover")) { ui.heldRefresh = true; return; }
    if (ui.viewWait && ui.viewWait !== "done") { clearTimeout(ui.viewWait); ui.viewWait = "done"; }
    App.sheets.refresh();
    const bd = body();
    if (bd && user && ui.viewSig !== before) bd.scrollTop = 0;
    if (ui.pendingSel) { const id = ui.pendingSel; ui.pendingSel = null; App.emit("hotel:pin", { id, kind: "click" }); }
  });

  App.sheets.register("hotel", {
    width: 560,
    modal: false, side: "left",   // look around the map while choosing
    title: (args, plan) => `Where will you sleep in ${Q.stay(plan, args?.stayId)?.name || "this stop"}?`,
    render,
    onClose() { clearTimeout(ui.viewWait); ui.viewWait = null; ui.heldRefresh = false; ui.changing = false; ui.adding = false; ui.area = null; ui.sel = null; ui.stayId = null; App.tripmap?.clearHotels?.(); },
  });
  App.hotelSheet = { options: (stay) => options(stay), links: (h, stay, plan) => bookingLinks(h, stay, plan), nums: stayNums, priceHTML, rooms: roomsOf };
})();
