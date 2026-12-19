/* Tripboard (simple): live flight options in a flight leg's sheet (js/s/item.js).
 *
 * For a flight leg with airport codes at both ends (js/places.js snaps flights to airports) and a date, when the app
 * talks to a Tripboard server (signed in): "Flights on <date>" lists the cheapest options from GET /api/flights
 * (server/flight_providers.py: SerpApi Google Flights, then Travelpayouts/Aviasales; cached 6 h on the server):
 * airline, times, duration, stops, price per person and × travelers, "Book ↗", and "Use this flight", which fills the
 * leg's title (flight number), times, cost per person and booking link in ONE undoable change.
 * Every answer also lists the airlines that actually fly the route, from Wikipedia airport articles (no key needed;
 * server/flight_routes.py): with no priced flights (no key, nothing that day) "Airlines flying SZX → HRB" shows them
 * one per row with "Check prices ↗" (a Google Flights search for that airline, route and date), plus Trip.com / Kiwi
 * links and "Routes: Wikipedia (CC BY-SA)"; with priced flights they stay collapsed under "All airlines on this route".
 * Routes off (FLIGHT_ROUTES=0) or unavailable and no key: one line saying a key is needed. Offline / local mode /
 * train legs: nothing (the existing search links only).
 *
 *   App.flights.applies(e) → bool                  flight leg with from/to codes and a date
 *   App.flights.mount(el, e, plan, use)             fill the section; use(patch, message) saves the pick
 *   App.flights.patchFor(e, f) → patch               what "Use this flight" writes (exported for tests)
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, G = App.group, { $$, esc } = U;
  const TIMEOUT = 15000, SHOW = 4, MAX = 12;
  const memo = new Map(); // query key → { at, data } | { at, pending: Promise }
  const MEMO_MS = 10 * 60 * 1000;

  const codeOf = (pt) => (pt && /^[A-Z]{3}$/.test(pt.code || "") ? pt.code : "");
  const online = () => !!(App.sync?.online && App.auth?.user);
  const applies = (e) => !!(e && e.kind === "travel" && e.mode === "flight" && e.date && codeOf(e.from) && codeOf(e.to) && codeOf(e.from) !== codeOf(e.to));
  const travelers = (plan, e) => Math.max(1, G.attendees(plan, e).length || plan.people || 1);
  const currency = (plan) => (plan.currency || "USD").toUpperCase();

  function query(e, plan) {
    return { from: codeOf(e.from), to: codeOf(e.to), date: e.date, adults: Math.min(9, travelers(plan, e)), currency: currency(plan) };
  }
  const keyOf = (q) => [q.from, q.to, q.date, q.adults, q.currency].join("|");

  function load(q) {
    const k = keyOf(q), m = memo.get(k);
    if (m && (m.pending || Date.now() - m.at < MEMO_MS)) return m.pending || Promise.resolve(m.data);
    const ctl = window.AbortController ? new AbortController() : null;
    let timer;
    const p = Promise.race([
      fetch("/api/flights?" + new URLSearchParams(q), { credentials: "same-origin", headers: { Accept: "application/json" }, signal: ctl?.signal })
        .then((r) => r.json().catch(() => null).then((j) => (j && (r.ok || j.code === "rate_limited") ? j : null))),
      new Promise((res) => { timer = setTimeout(() => { try { ctl?.abort(); } catch (err) { /* */ } res(null); }, TIMEOUT); }),
    ]).catch(() => null).finally(() => clearTimeout(timer)).then((data) => {
      // keep answers for a while, but not a failed / still-running airline lookup (null routes): ask again next time
      if (data && data.code !== "rate_limited" && data.routes !== null) memo.set(k, { at: Date.now(), data }); else memo.delete(k);
      return data;
    });
    memo.set(k, { at: Date.now(), pending: p });
    return p;
  }

  // ───────────── formatting ─────────────
  const hm = (iso) => (iso && /T\d\d:\d\d/.test(iso) ? iso.slice(11, 16) : "");
  const dayOf = (iso) => (iso ? iso.slice(0, 10) : "");
  function dur(min) {
    if (!min) return "";
    const h = Math.floor(min / 60), m = min % 60;
    return h ? `${h}h${m ? ` ${String(m).padStart(2, "0")}m` : ""}` : `${m}m`;
  }
  function plusDays(a, b) {
    const d = (Date.parse(dayOf(b)) - Date.parse(dayOf(a))) / 86400000;
    return d > 0 ? `<sup title="arrives ${d} day${d > 1 ? "s" : ""} later">+${d}</sup>` : "";
  }
  const stopsText = (f) => (!f.stops ? "Nonstop" : `${f.stops} stop${f.stops > 1 ? "s" : ""}${f.stopAirports?.length ? ` (${f.stopAirports.join(", ")})` : ""}`);
  const fnText = (f) => (f.flightNumbers || []).map((x) => String(x).replace(/\s+/g, "")).join(" / ");
  const PROVIDER = { serpapi: "Google Flights", travelpayouts: "Aviasales" };

  // ───────────── researched fares (bundled data/flights.json: real fares collected by hand, e.g. on Chase Travel) ─────────────
  const toMin = (t) => { const m = /(\d+)h\s*(\d+)?/.exec(t || ""); return m ? +m[1] * 60 + (+m[2] || 0) : null; };
  const isoAt = (date, hhmm) => { const m = /(\d\d):(\d\d)(?:\s*\(\+(\d+) day)?/.exec(hhmm || ""); if (!m || !date) return null;
    const d = new Date(date + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + (+m[3] || 0)); return `${d.toISOString().slice(0, 10)}T${m[1]}:${m[2]}`; };
  /** Researched options for this leg (same date; departing from its airport, arriving at its airport), as flight rows. */
  function researched(e) {
    const R = App.data?.flights, A = codeOf(e.from), B = codeOf(e.to);
    if (!R?.routes || !A || !B) return null;
    const route = R.routes.find((r) => r.date === e.date && (r.options || []).some((o) => o.fromAirport === A && o.toAirport === B));
    if (!route) return null;
    const flights = route.options.filter((o) => o.fromAirport === A && o.toAirport === B && o.perPersonUsd != null).map((o) => {
      const nums = String(o.flights || "").split(/\s*,\s*/).filter(Boolean);
      return { airline: o.airline, flightNumbers: nums, depart: isoAt(route.date, o.depart), arrive: isoAt(route.date, o.arrive),
        durationMin: toMin(o.duration), stops: o.stops || 0, stopAirports: o.via ? [o.via] : [], price: o.perPersonUsd, currency: "USD",
        points: o.points || null, refundable: !!o.refundable,
        bookingUrl: `https://www.google.com/travel/flights?q=${encodeURIComponent(`Flights from ${A} to ${B} on ${route.date} ${nums.join(" ")}`)}` };
    }).sort((a, b) => a.price - b.price || (a.durationMin || 0) - (b.durationMin || 0));
    if (!flights.length) return null;
    flights[0].cheapest = true;
    const fast = flights.reduce((x, y) => ((y.durationMin || 1e9) < (x.durationMin || 1e9) ? y : x)); if (fast !== flights[0]) fast.fastest = true;
    const when = R.collectedAt ? new Date(R.collectedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    const pax = /(\d+) adults?/.exec(R.notes || "")?.[1];
    return { flights, provider: "research", researched: { source: R.source || "research", when, pax } };
  }

  function ago(iso) {
    const t = Date.parse(iso || "");
    if (!isFinite(t)) return "";
    const m = Math.round((Date.now() - t) / 60000);
    return m < 2 ? "just now" : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
  }

  function rowHTML(f, i, n, cur) {
    const tags = [f.cheapest ? `<span class="fl-tag cheap">Cheapest</span>` : "", f.fastest ? `<span class="fl-tag fast">Fastest</span>` : ""].join("");
    const same = cur && cur === fnText(f);
    return `<li class="fl-opt" data-testid="flight-option" data-i="${i}" ${i >= SHOW ? "hidden" : ""}>
      <div class="fl-air">${f.logo ? `<img src="${esc(f.logo)}" alt="" width="24" height="24" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : `<span class="fl-noic" aria-hidden="true">✈</span>`}</div>
      <div class="fl-main">
        <div class="fl-times"><b>${esc(hm(f.depart) || "—")}${f.arrive ? ` → ${esc(hm(f.arrive))}${plusDays(f.depart, f.arrive)}` : ""}</b>${tags}</div>
        <div class="fl-sub">${esc([f.airline, fnText(f)].filter(Boolean).join(" · "))}</div>
        <div class="fl-sub">${esc([dur(f.durationMin), stopsText(f)].filter(Boolean).join(" · "))}</div>
      </div>
      <div class="fl-price">
        <b data-testid="flight-price">${esc(U.money(f.price))}</b><small>per person</small>
        ${n > 1 ? `<small data-testid="flight-total">${esc(U.money(f.price * n))} for ${n}</small>` : ""}
        ${f.points ? `<small data-testid="flight-points">or ${esc(Math.round(f.points).toLocaleString())} pts</small>` : ""}
        <div class="fl-btns">
          ${f.bookingUrl ? `<a class="s-btn sm" data-testid="flight-book" href="${esc(f.bookingUrl)}" target="_blank" rel="noopener">Book ↗</a>` : ""}
          <button type="button" class="s-btn sm primary" data-testid="flight-use" ${same ? "disabled" : ""}>${same ? "Chosen" : "Use this flight"}</button>
        </div>
      </div>
    </li>`;
  }

  // ───────────── airlines on the route (Wikipedia) ─────────────
  const ext = (url, label, cls = "", tid = "") => `<a class="${cls}" ${tid ? `data-testid="${tid}"` : ""} href="${esc(url)}" target="_blank" rel="noopener">${esc(label)} ↗</a>`;
  function routeRowHTML(r) {
    const tags = [r.seasonal ? `<span class="fl-tag season" title="Flies only part of the year">Seasonal</span>` : "",
      r.charter ? `<span class="fl-tag charter" title="Charter flights">Charter</span>` : ""].join("");
    return `<li class="fl-route" data-testid="flight-route">
      <div class="fl-rname"><b>${esc(r.airline)}</b>${r.iata ? ` <small class="s-muted">${esc(r.iata)}</small>` : ""}${tags}</div>
      <div class="fl-rlinks">${ext(r.links.googleFlights, "Check prices", "s-btn sm", "flight-route-check")}${r.links.airline ? ext(r.links.airline, "Airline", "sp-link", "flight-route-airline") : ""}</div>
    </li>`;
  }
  function searchLinksHTML(d, skipGoogle) {
    const ls = (d.links || []).filter((l) => !(skipGoogle && /google/i.test(l.label)));
    return ls.length ? `<p class="fl-note fl-search" data-testid="flights-search-links">Search: ${ls.map((l) => ext(l.url, l.label, "sp-link")).join(" · ")}</p>` : "";
  }
  function sourceHTML(d) {
    const s = d.routesSource;
    if (!s) return "";
    const lic = s.license ? ` (${esc(s.license.replace(/ \d.*$/, ""))})` : "";
    return `<p class="fl-note s-muted" data-testid="flights-routes-source">Routes: <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name || "Wikipedia")}</a>${lic}</p>`;
  }
  function routesHTML(d, e, open) {
    const rs = d.routes || [], A = codeOf(e.from), B = codeOf(e.to);
    if (!rs.length) {
      return `<p class="fl-note" data-testid="flights-no-routes">No direct flights listed on Wikipedia; connections may still exist</p>${searchLinksHTML(d, false)}`;
    }
    const list = `<ul class="fl-routes">${rs.map(routeRowHTML).join("")}</ul>`;
    if (open) {
      return `<div class="fl-rhead" data-testid="flights-routes-title">Airlines flying ${esc(A)} → ${esc(B)}</div>${list}${searchLinksHTML(d, true)}${sourceHTML(d)}`;
    }
    return `<details class="fl-rmore" data-testid="flights-routes-more"><summary>All airlines on this route (${rs.length})</summary>${list}${sourceHTML(d)}</details>`;
  }

  function bodyHTML(d, e, plan) {
    if (!d) return "";
    const flights = (d.flights || []).slice(0, MAX), hasRoutes = Array.isArray(d.routes);
    const keyHint = `<p class="fl-note s-muted" data-testid="flights-key-hint">A free SerpApi key adds live prices and times (Admin → Server)</p>`;
    if (!flights.length) {
      if (!hasRoutes) {
        if (d.needsKey) return `<p class="fl-note s-muted" data-testid="flights-needs-key">Live flight prices need a free SerpApi or Travelpayouts key (Admin → Server)</p>`;
        return d.note ? `<p class="fl-note s-muted" data-testid="flights-note">${esc(d.note)}</p>` : "";
      }
      return routesHTML(d, e, true) + (d.needsKey ? keyHint : d.note ? `<p class="fl-note s-muted" data-testid="flights-note">${esc(d.note)}</p>` : "");
    }
    const n = travelers(plan, e), cur = pickedOf(e);
    return `<ul class="fl-list">${flights.map((f, i) => rowHTML(f, i, n, cur)).join("")}</ul>
      ${flights.length > SHOW ? `<button type="button" class="sp-link fl-more" data-testid="flights-more">Show ${flights.length - SHOW} more</button>` : ""}
      <p class="fl-note s-muted" data-testid="flights-source" title="${esc(d.note || "")}">${d.researched
        ? esc(`Researched on ${d.researched.source}${d.researched.when ? `, ${d.researched.when}` : ""}${d.researched.pax ? ` for ${d.researched.pax} adults` : ""} · per person, one way · prices may have changed`)
        : `${esc(PROVIDER[d.provider] || d.providerName || "")} · ${esc(d.cached ? `updated ${ago(d.cachedAt)}` : "just now")} · per person, one way`}</p>
      ${d.researched && d.needsKey ? `<p class="fl-note s-muted" data-testid="flights-key-hint">A free SerpApi key adds live prices (Admin → Server)</p>` : ""}
      ${hasRoutes && d.routes.length ? routesHTML(d, e, false) : ""}`;
  }

  /** The flight number(s) already chosen for this leg, from its "Book …" pick link. */
  function pickedOf(e) {
    const l = (e.links || []).find((x) => x?.flight);
    return l ? l.flight : "";
  }

  /** "Use this flight": title (flight number), times, cost per person and the booking link, as one patch. */
  function patchFor(e, f) {
    const fn = fnText(f), A = codeOf(e.from), B = codeOf(e.to);
    const auto = !e.title || e.title === e.autoTitle || /^(?:Flight|Travel) · /.test(e.title);
    const title = auto ? `Flight · ${[f.airline, fn].filter(Boolean).join(" ")} · ${A} → ${B}`
      : fn && !e.title.includes(fn) ? `${e.title.replace(/\s*\([A-Z0-9]{2}\d[^)]*\)\s*$/, "")} (${fn})` : e.title;
    const dep = hm(f.depart), arr = dayOf(f.arrive) === dayOf(f.depart) ? hm(f.arrive) : "";
    const links = (e.links || []).filter((l) => !l?.flight);
    if (f.bookingUrl) links.unshift({ label: `Book ${fn || f.airline}`, url: f.bookingUrl, flight: fn || f.airline });
    const patch = { start: dep || null, end: dep && arr ? arr : null, cost: { ...(e.cost || {}), usd: Math.round(f.price * 100) / 100, perPerson: true, label: null }, links };
    if (title !== e.title) patch.title = title;
    if (e.title === e.autoTitle && patch.title) patch.autoTitle = null; // a picked flight's title is ours to keep
    return patch;
  }

  function mount(el, e, plan, use) {
    if (!el) return;
    const res = applies(e) ? researched(e) : null;
    if (!applies(e) || (!online() && !res)) { el.hidden = true; return; }
    const q = query(e, plan), k = keyOf(q), body = el.querySelector(".fl-body");
    let data = null;
    // No live prices (offline, no key, nothing found): show researched fares for this exact flight, if any.
    const withResearch = (d) => (res && !(d?.flights || []).length ? { ...(d || {}), ...res, routes: d?.routes, routesSource: d?.routesSource, routesSources: d?.routesSources } : d);
    if (!online()) { data = res; body.innerHTML = bodyHTML(data, e, plan); }
    const paint = () => {
      body.innerHTML = data ? bodyHTML(data, e, plan) : `<p class="fl-note s-muted" data-testid="flights-loading">Looking up flights…</p>`;
      if (data && !body.innerHTML.trim()) el.hidden = true;
    };
    const m = memo.get(k);
    if (!online()) { /* researched only (painted above) */ }
    else if (m && m.data) { data = withResearch(m.data); paint(); } else {
      if (res) { data = res; paint(); } else paint();
      load(q).then((d) => { if (!el.isConnected) return; data = withResearch(d || { flights: [] }); paint(); });
    }
    el.addEventListener("click", (ev) => {
      const more = ev.target.closest("[data-testid=flights-more]");
      if (more) { $$(".fl-opt[hidden]", el).forEach((li) => { li.hidden = false; }); more.remove(); return; }
      const b = ev.target.closest("[data-testid=flight-use]");
      if (!b || !data) return;
      const f = (data.flights || [])[+b.closest(".fl-opt").dataset.i];
      if (!f) return;
      use(patchFor(e, f), `Using ${fnText(f) || f.airline} · ${hm(f.depart)}${f.arrive ? `–${hm(f.arrive)}` : ""} · ${U.money(f.price)} per person`);
    });
  }

  function sectionHTML(e) {
    return `<div class="tb-field fl" data-testid="leg-flights"><span>Flights on ${esc(U.fmtDay(e.date))}</span><div class="fl-body"></div></div>`;
  }

  App.flights = { applies: (e) => applies(e) && (online() || !!researched(e)), mount, sectionHTML, patchFor, researched, _memo: memo };
})();
