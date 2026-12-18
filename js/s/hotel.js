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
 * the list scrolls to its card. "Search as I move the map" (on by default): after the user pans/zooms, the list shows
 * only hotels in the visible area ("23 hotels in this area · Show all").
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, S = App.store, { $, $$, esc } = U;
  const enc = encodeURIComponent;
  const CHASE = "https://secure.chase.com/web/auth/dashboard#/dashboard/travel";
  const PAGE = 30;
  const MAX_OPTS = [["", "Any price"], ["50", "Up to $50"], ["100", "Up to $100"], ["200", "Up to $200"], ["400", "Up to $400"]];
  const ui = { sort: "price", max: "", limit: PAGE, changing: false, adding: false, stayId: null, follow: true, area: null, ids: [], sel: null };
  const live = {}; // stayId -> { key (coords|dates|guests|currency), list: "loading" | [hotels], meta: { live, provider, providerName, cachedAt } }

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
      if (src === "live" && n.pn != null) seen.set(k, { ...old, pn: n.pn, total: n.total, src, images: old.images.length ? old.images : n.images });
    };
    App.data.hotelsFor(stay).forEach((h) => add(h, "bundled"));
    const l = live[stay.id];
    if (Array.isArray(l?.list)) l.list.forEach((h) => add(h, l.meta?.live ? "live" : "server"));
    return [...seen.values()];
  }
  const LIVE_TIMEOUT = 6000, NEARBY_TIMEOUT = 4000;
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
  const liveKey = (stay, plan) => [stay.lat, stay.lng, stay.checkin, stay.checkout, adultsPerRoom(plan), (plan.currency || "USD").toUpperCase()].join("|");
  /** Hotels near the stop from the server (online only). Two requests run at the same time:
   *  - hotels the server already has around the stop (/api/hotels?bbox), ~4 s max: settles the "Looking for hotels…"
   *    heading quickly, so a slow or missing live provider never keeps people waiting;
   *  - live prices for the stop's dates (/api/hotels/live: LiteAPI / Google Hotels / OpenStreetMap fallback), ~6 s max:
   *    when they arrive they replace the nearby list ("Live prices · <provider> · updated N min ago").
   *  Failures are silent: the bundled list (if any) is still there. */
  function fetchLive(stay, plan) {
    const key = liveKey(stay, plan);
    if (live[stay.id]?.key === key || !has(stay) || !/^https?:/.test(location.protocol)) return;
    const entry = live[stay.id] = { key, list: "loading", meta: null };
    let gotLive = false, pending = 2;
    const settle = (list, meta) => {
      if (live[stay.id] !== entry) return;
      entry.list = Array.isArray(list) ? list : []; entry.meta = meta || null;
      if (sheetOn(stay)) App.sheets.refresh();
    };
    const done = () => { if (--pending === 0 && entry.list === "loading") settle([]); };
    const dLat = 0.12, dLng = 0.12 / Math.max(0.2, Math.cos((stay.lat * Math.PI) / 180));
    const bbox = [stay.lng - dLng, stay.lat - dLat, stay.lng + dLng, stay.lat + dLat].map((x) => x.toFixed(4)).join(",");
    getJSON(`/api/hotels?bbox=${bbox}`, NEARBY_TIMEOUT).then((j) => {
      if (!gotLive) settle(Array.isArray(j) ? j : j?.hotels || j?.items || []);
      done();
    });
    if (!(stay.checkin && stay.checkout && stay.checkout > stay.checkin)) { done(); return; }
    const qs = new URLSearchParams({ lat: (+stay.lat).toFixed(5), lng: (+stay.lng).toFixed(5), radiusKm: "5", checkin: stay.checkin, checkout: stay.checkout,
      adults: String(adultsPerRoom(plan)), currency: (plan.currency || "USD").toUpperCase(), q: stay.name || "" });
    getJSON(`/api/hotels/live?${qs}`, LIVE_TIMEOUT).then((j) => {
      if (j?.hotels?.length) {
        gotLive = true;
        const list = j.hotels.map((h) => ({ ...h, pn: h.perNight ?? null, total: h.total ?? null, priceUsd: undefined }));
        settle(list, { live: !!j.live, provider: j.provider, providerName: j.providerName, cachedAt: j.cachedAt });
      }
      done();
    });
  }
  /** "Live prices for your dates · updated 5 min ago · taxes may differ on the booking site". The provider's name is only a tooltip
   *  (travelers don't know what "LiteAPI" is). `one`: the chosen hotel's own price. */
  function liveNote(stay, { one = false } = {}) {
    const m = live[stay.id]?.meta;
    if (!m?.live) return "";
    const t = Date.parse(m.cachedAt || ""), mins = isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 60000)) : null;
    const when = mins == null ? "" : mins < 1 ? " · updated just now" : mins < 120 ? ` · updated ${mins} min ago` : ` · updated ${Math.round(mins / 60)} h ago`;
    const who = m.providerName || m.provider;
    // One line (UX audit 9): what it is, how fresh, and that the booking site may add taxes.
    return `<div class="ht-live-box"><p class="ht-live" data-testid="hotel-live-note"${who ? ` title="${esc(`Prices from ${who}`)}"` : ""}><span class="ht-live-dot" aria-hidden="true"></span><span>${one ? "Live price" : "Live prices"} for your dates${esc(when)} · taxes may differ on the booking site</span></p></div>`;
  }
  /** Is the chosen hotel's price one of the live prices we just got? */
  function chosenIsLive(stay, h) {
    const l = live[stay.id];
    return !!(l?.meta?.live && Array.isArray(l.list) && h?.pn != null && l.list.some((x) => norm(x.name) === norm(h.name)));
  }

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
  /** "$180 /night per room" + "Total for 2 rooms · 2 nights: $720" */
  function priceHTML(h, stay, plan, { big } = {}) {
    const x = stayNums(h, stay, plan);
    if (x.pn == null && x.total == null) return `<div class="ht-price"><small class="s-muted">${big ? "No price yet" : "Price not listed"}</small></div>`;
    return `<div class="ht-price">${x.pn != null ? `<span><b>${U.money(x.pn)}</b><small> /night per room</small></span>` : ""}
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
  /** City-wide search links for the empty state. */
  function searchLinks(stay, plan) {
    const dates = stay.checkin ? `&checkin=${stay.checkin}&checkout=${stay.checkout}` : "";
    const adults = travelersOf(plan), rooms = roomsOf(plan), cur = plan.currency || "USD";
    return [
      ["Search on Booking.com", `https://www.booking.com/searchresults.html?ss=${enc(stay.name)}${dates}&group_adults=${adults}&no_rooms=${rooms}&group_children=0&selected_currency=${cur}`, "hotel-search-booking"],
      ["Google Hotels", `https://www.google.com/travel/search?q=${enc("hotels in " + stay.name)}${dates}&adults=${adults}&rooms=${rooms}`, "hotel-search-google"],
    ];
  }
  const stars = (n) => (n ? `<span class="ht-stars" aria-label="${n} stars">${"★".repeat(Math.round(n))}</span>` : "");
  const photo = (h, cls) => {
    const src = (h.images || [])[0];
    return `<div class="${cls} ht-ph">${src ? `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}<span>🏨</span></div>`;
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
    const meta = [h.rating ? `<span class="ht-rating">${esc(h.rating)}</span>` : "", distText(h.km) ? `<span>${esc(distText(h.km))}</span>` : "", h.src === "server" ? `<span class="ht-src">nearby</span>` : ""].filter(Boolean).join("");
    return `<article class="ht-opt ${isChosen ? "is-chosen" : ""} ${ui.sel && ui.sel === hid(h) ? "is-hl" : ""}" data-testid="hotel-option" data-id="${esc(hid(h))}" data-name="${esc(h.name)}">
      ${photo(h, "ht-opt-img")}
      <div class="ht-opt-body">
        <h4>${esc(h.name)}</h4>
        <div class="ht-meta">${stars(h.stars)}${meta}${perk(h)}</div>
        <div class="ht-opt-foot">
          ${priceHTML(h, stay, plan)}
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
    if (ui.stayId !== stayId) Object.assign(ui, { stayId, limit: PAGE, changing: false, adding: false, area: null, sel: null });
    fetchLive(stay, plan);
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
    // The map shows `filtered`; the list shows the part of it inside the map's visible area once the user moved the map.
    const area = showList && ui.follow ? ui.area : null;
    const list = area ? filtered.filter((h) => inArea(h, area)) : filtered;
    const shown = list.slice(0, ui.limit);
    ui.ids = list.map(hid);

    const loading = live[stay.id]?.list === "loading";
    const empty = !total;
    el.innerHTML = `<div class="ht">
      <div class="ht-head"><p class="ht-sub">${stay.checkin ? `${esc(U.fmtRange(stay.checkin, stay.checkout))} · ` : ""}${n || "?"} night${n === 1 ? "" : "s"}</p>${roomsHTML(plan, canEditRooms)}</div>
      ${pending.length ? `<div class="ht-pending">💡 ${pending.map((s) => `${esc(G().member(plan, s.authorId)?.name || "Someone")} suggested <b>${esc(s.data?.name || "no hotel")}</b>`).join("; ")} <button class="ht-linkbtn" data-act="decide">See</button></div>` : ""}
      ${chosen ? chosenCard(chosen, stay, plan) : ""}
      ${showList && empty ? `
        <div class="ht-empty" data-testid="hotel-empty">
          <b>${loading ? `Looking for hotels near ${esc(stay.name)}…` : `We don't have a hotel list for ${esc(stay.name)}.`}</b>
          <span>Find one on a booking site (your dates and ${plural(travelersOf(plan), "guest")} are filled in), then add it here.</span>
          <div class="ht-links">${searchLinks(stay, plan).map(([l, u, t]) => `<a class="s-btn sm" href="${esc(u)}" target="_blank" rel="noopener" data-testid="${t}">${esc(l)} ↗</a>`).join("")}</div>
        </div>
        ${addForm(plan, stay, { cancel: false })}
      ` : ""}
      ${showList && !empty ? `
        <div class="ht-controls">
          <div class="ht-seg" role="group" aria-label="Sort">${[["price", "Price"], ["rating", "Rating"], ["closest", "Closest"]].map(([k, l]) => `<button data-sort="${k}" class="${ui.sort === k ? "on" : ""}" aria-pressed="${ui.sort === k}">${l}</button>`).join("")}</div>
          <select class="ht-max" aria-label="Max price per night" data-testid="hotel-max">${MAX_OPTS.map(([v, l]) => `<option value="${v}" ${ui.max === v ? "selected" : ""}>${v ? l.replace("$", App.costs?.symbol?.(plan) || "$") : l}</option>`).join("")}</select>
          ${App.tripmap?.showHotels ? `<label class="ht-follow"><input type="checkbox" data-testid="hotel-follow-map" ${ui.follow ? "checked" : ""}> Search as I move the map</label>` : ""}
        </div>
        ${ui.adding ? addForm(plan, stay) : `<button class="ht-addbtn" data-act="add" data-testid="hotel-add-own">＋ ${ADD_TITLE}</button>`}
        ${liveNote(stay)}
        <p class="ht-count" data-testid="hotel-count">${area ? `${plural(list.length, "hotel")} in this area · <button class="ht-linkbtn" data-act="show-all" data-testid="hotel-show-all">Show all</button>` : filtered.length === total ? `${total} hotels` : `${filtered.length} of ${total} hotels`}${loading ? " · looking for more nearby…" : ""}</p>
        <div class="ht-list">${shown.map((h) => optionRow(h, stay, plan, chosen?.name)).join("")}</div>
        ${list.length > shown.length ? `<button class="s-btn ht-more" data-act="more">Show more (${list.length - shown.length})</button>` : ""}
        ${max && !filtered.length ? `<p class="s-muted">Nothing at that price. Try a higher limit.</p>` : area && !list.length ? `<p class="s-muted">No hotels in this part of the map. Zoom out or move the map.</p>` : ""}
      ` : ""}
    </div>`;

    // Broken photos → placeholder (no inline handlers: CSP)
    if (!el.dataset.htImgGuard) {
      el.dataset.htImgGuard = 1;
      el.addEventListener("error", (e) => { if (e.target.tagName === "IMG" && e.target.closest(".ht-ph")) e.target.remove(); }, true);
    }
    const byName = new Map(shown.map((h) => [h.name, h]));
    $$("[data-testid=hotel-choose]", el).forEach((b) => b.addEventListener("click", () => choose(plan, stay, byName.get(b.closest(".ht-opt").dataset.name))));
    $$("[data-sort]", el).forEach((b) => b.addEventListener("click", () => { ui.sort = b.dataset.sort; ui.limit = PAGE; render(el, { stayId }, plan); }));
    $(".ht-max", el)?.addEventListener("change", (e) => { ui.max = e.target.value; ui.limit = PAGE; render(el, { stayId }, plan); });
    $("[data-testid=hotel-follow-map]", el)?.addEventListener("change", (e) => {
      ui.follow = e.target.checked; ui.limit = PAGE;
      ui.area = ui.follow ? App.tripmap?.hotelBounds?.() || null : null;
      render(el, { stayId }, plan);
    });
    // Card ↔ pin: hover a card lights up its pin; tapping a card (not its buttons) selects the pin and shows it.
    $$(".ht-opt", el).forEach((c) => {
      c.addEventListener("mouseenter", () => App.tripmap?.highlightHotel?.(c.dataset.id));
      c.addEventListener("mouseleave", () => App.tripmap?.highlightHotel?.(null));
      c.addEventListener("click", (e) => { if (!e.target.closest("button, a, input, label")) { ui.sel = c.dataset.id; markCard(ui.sel, "is-hl"); App.tripmap?.highlightHotel?.(c.dataset.id, { select: true, reveal: true }); } });
    });
    const act = (a, fn) => $$(`[data-act=${a}]`, el).forEach((b) => b.addEventListener("click", fn));
    act("more", () => { ui.limit += PAGE * 2; render(el, { stayId }, plan); });
    act("show-all", () => { ui.area = null; ui.limit = PAGE; render(el, { stayId }, plan); App.tripmap?.fitHotels?.(); });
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
    const pin = (h) => ({ id: hid(h), name: h.name, lng: h.lng, lat: h.lat, label: h.pn != null ? U.money(Math.round(h.pn)) : "Hotel", img: (h.images || [])[0] || "",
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
      if (i < 0) ui.area = null; else ui.limit = Math.max(ui.limit, i + PAGE);
      App.sheets.refresh();
    }
    const card = markCard(id, "is-hl"); if (!card) return;
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    card.classList.remove("ht-flash"); void card.offsetWidth; card.classList.add("ht-flash");
  });
  App.tripmap?.onHotelBoundsChange?.((b) => {
    // Never re-draw under a half-typed "Add your own hotel" form.
    if (!onHotelSheet() || !ui.follow || ui.adding || $(".ht-add", body())) return;
    ui.area = b; ui.limit = PAGE;
    App.sheets.refresh();
    const bd = body(); if (bd) bd.scrollTop = 0;
  });

  App.sheets.register("hotel", {
    width: 560,
    modal: false, side: "left",   // look around the map while choosing
    title: (args, plan) => `Where will you sleep in ${Q.stay(plan, args?.stayId)?.name || "this stop"}?`,
    render,
    onClose() { ui.changing = false; ui.adding = false; ui.area = null; ui.sel = null; App.tripmap?.clearHotels?.(); },
  });
  App.hotelSheet = { options: (stay) => options(stay), links: (h, stay, plan) => bookingLinks(h, stay, plan), nums: stayNums, priceHTML, rooms: roomsOf };
})();
