/* Tripboard: airports and stations for intercity legs.
 *
 * Flights start and end at airports, trains at the station the leg names, not at the city center (the stop pin stays
 * where people sleep). Endpoint shape: { name, lat, lng, kind?: "airport"|"station", code?, city?: {name, lat, lng} }
 * (`city` = the stop point it was resolved from, so a later mode change can go back to it).
 *
 *   App.geo.airport("SZX" | {lat, lng})   bundled OurAirports data (data/airports.js): by IATA code, or the nearest
 *                                          large airport within ~80 km (else medium, else any large within 150 km)
 *   App.places.fixPlan(plan)               sync, in place: flight endpoints → airports (code in the endpoint name or the
 *                                          title, else nearest); non-flight legs drop auto airports. Called by the store
 *                                          on every update/create/import, so new and edited legs snap at once.
 *   App.places.resolveStations(planId)     async, online: train endpoints still at a stop center whose leg names a
 *                                          station ("Guangzhou South") → Photon lookup, saved into the plan once.
 * An endpoint the user picked (no kind, not at a stop/origin point) is never touched.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util;
  let byCode = null;
  const rows = () => window.AIRPORTS || [];
  const toAirport = (r) => r && { code: r[0], name: r[1], city: r[2], country: r[3], lat: r[4], lng: r[5], large: !!r[6] };
  const has = (o) => o && o.lat != null && o.lng != null && !isNaN(o.lat) && !isNaN(o.lng);
  const dist = (a, b) => U.km([a.lng, a.lat], [b.lng, b.lat]);

  App.geo.airport = function (q) {
    if (typeof q === "string") {
      if (!byCode) { byCode = {}; rows().forEach((r) => (byCode[r[0]] = r)); }
      return toAirport(byCode[q.trim().toUpperCase()]);
    }
    if (!has(q)) return null;
    let bestL = null, bestM = null;
    rows().forEach((r) => {
      const d = dist(q, { lat: r[4], lng: r[5] });
      if (r[6]) { if (!bestL || d < bestL.d) bestL = { r, d }; }
      else if (!bestM || d < bestM.d) bestM = { r, d };
    });
    const pick = bestL && bestL.d <= 80 ? bestL : bestM && bestM.d <= 80 ? bestM : bestL && bestL.d <= 150 ? bestL : null;
    return pick ? toAirport(pick.r) : null;
  };
  App.data.airports = rows;

  /** IATA codes named in a text: "Pudong (PVG)", or the whole text is one ("SZX" of "SZX → HRB"). Only codes in the
   *  bundled data count; a bare capitalised word inside a sentence ("USA") does not. */
  function codesIn(text) {
    const t = String(text || "").trim(), out = [];
    if (/^[A-Z]{3}$/.test(t)) out.push(t);
    t.replace(/\(([A-Z]{3})\)/g, (m, c) => { out.push(c); return m; });
    return out.filter((c) => App.geo.airport(c));
  }
  /** The title's "A → B" halves (after the last "·"): ["Shenzhen (SZX)", "Harbin (HRB)"]. */
  function halves(title) {
    const t = String(title || "").split("·").pop();
    const m = t.split(/\s*(?:→|->|–>|\bto\b)\s*/);
    return m.length >= 2 ? [m[0], m.slice(1).join(" ")] : [null, null];
  }
  const near = (a, b) => has(a) && has(b) && dist(a, b) < 0.5;
  /** Points an auto endpoint may sit on: stops and the trip's origin. */
  const anchors = (p) => [...(p.stays || []), ...(p.origin ? [p.origin] : [])].filter(has);
  const cityOf = (pt) => (pt.city && has(pt.city) ? pt.city : { name: pt.name, lat: pt.lat, lng: pt.lng });
  /** Auto (may be changed by us): resolved by us earlier, or still at a stop/origin point, or without coordinates. */
  const isAuto = (p, pt) => !!pt && (pt.kind === "airport" || pt.kind === "station" || !has(pt) || anchors(p).some((s) => near(s, pt)));

  function airportPoint(ap, city) {
    return { name: `${ap.name} (${ap.code})`, code: ap.code, lat: ap.lat, lng: ap.lng, kind: "airport", city: city ? { name: city.name, lat: city.lat, lng: city.lng } : undefined };
  }
  App.places = { airportPoint: (code, city) => { const ap = App.geo.airport(code); return ap ? airportPoint(ap, city) : null; } };

  /** Snap one leg in place; returns true when something changed. */
  function fixLeg(p, e) {
    let changed = false;
    const fromWas = e.from;
    const [hA, hB] = halves(e.title);
    ["from", "to"].forEach((k, i) => {
      const pt = e[k];
      if (!pt || !isAuto(p, pt)) return;
      if (e.mode === "flight") {
        // Our own airport name is not the user's words: then the title says which airport; else the name they typed first.
        const named = pt.kind === "airport" ? [...codesIn(i ? hB : hA), ...codesIn(pt.name)] : [...codesIn(pt.name), ...codesIn(i ? hB : hA)];
        const city = cityOf(pt);
        const ap = named.length ? App.geo.airport(named[0]) : pt.kind === "airport" ? null : App.geo.airport(city);
        if (!ap || (pt.kind === "airport" && pt.code === ap.code)) return;
        e[k] = airportPoint(ap, has(city) ? city : null);
        changed = true;
      } else if (pt.kind === "airport") {
        // Not a flight any more: back to the stop it came from (a train leg may then find its station).
        const c = pt.city || {};
        e[k] = { name: c.name || pt.name, lat: c.lat ?? pt.lat, lng: c.lng ?? pt.lng };
        changed = true;
      }
    });
    // The leg's own place (Directions) follows its departure point when it was derived from it.
    if (changed && e.from !== fromWas && has(e.from) && (!has(e) || (fromWas && near(e, fromWas)))) {
      e.lat = e.from.lat; e.lng = e.from.lng; e.location = e.from.name;
    }
    return changed;
  }
  App.places.fixPlan = function (p) {
    if (!p?.events || !window.AIRPORTS) return false;
    let n = 0;
    p.events.forEach((e) => { if (e.kind === "travel" && e.intercity && (e.from || e.to) && fixLeg(p, e)) n++; });
    return n > 0;
  };

  // ───────────── Stations (online, cached into the plan) ─────────────
  const STATION_WORD = /\b(north|south|east|west|central|station|kowloon|futian|hbf|hauptbahnhof|bahnhof|gare|termini|stazione|estaci[oó]n)\b/i;
  /** The station a leg's end names, if any ("Shenzhen North or Futian" → "Shenzhen North"). */
  function stationName(e, k, pt) {
    const [hA, hB] = halves(e.title);
    for (const raw of [pt?.name, k === "from" ? hA : hB]) {
      const s = String(raw || "").split(/\s+or\s+|\/|,|\(/i)[0].trim();
      if (s && STATION_WORD.test(s)) return s;
    }
    return null;
  }
  const tried = new Set();
  App.places.resolveStations = async function (planId) {
    const p = App.store.get(planId);
    if (!p || App.readOnly?.(p) || navigator.onLine === false) return 0;
    const jobs = [];
    p.events.forEach((e) => {
      if (e.kind !== "travel" || !e.intercity || e.mode !== "train") return;
      ["from", "to"].forEach((k) => {
        const pt = e[k];
        if (!pt || pt.kind || !has(pt) || !anchors(p).some((s) => near(s, pt))) return;
        const name = stationName(e, k, pt), key = `${e.id}:${k}:${name}`;
        if (!name || tried.has(key)) return;
        tried.add(key); jobs.push({ id: e.id, k, name, at: { lat: pt.lat, lng: pt.lng }, was: pt });
      });
    });
    const found = [];
    for (const j of jobs) {
      try {
        const q = /station/i.test(j.name) ? j.name : `${j.name} railway station`;
        const res = await App.geo.search(q, { limit: 6, near: { lng: j.at.lng, lat: j.at.lat, withinKm: 60 } });
        const r = res.find((x) => /^(station|train_station|halt|stop)$/.test(x.type || "") && /station|railway|站/i.test(x.name + " " + x.type));
        if (r) found.push({ ...j, pt: { name: /station/i.test(r.name) ? r.name : `${j.name} Station`, lat: +(+r.lat).toFixed(5), lng: +(+r.lng).toFixed(5), kind: "station", city: { name: j.was.name, lat: j.was.lat, lng: j.was.lng } } });
      } catch (err) { tried.delete(`${j.id}:${j.k}:${j.name}`); return 0; } // offline: try again next time
    }
    if (!found.length) return 0;
    App.store.update(planId, (pl) => {
      found.forEach((f) => {
        const e = pl.events.find((x) => x.id === f.id); const cur = e?.[f.k];
        if (!cur || cur.kind || !near(cur, f.was)) return; // changed meanwhile
        const derived = f.k === "from" && has(e) && near(e, cur);
        e[f.k] = f.pt;
        if (derived) { e.lat = f.pt.lat; e.lng = f.pt.lng; e.location = f.pt.name; }
      });
    }, "auto", { undoable: false });
    return found.length;
  };

  // ───────────── Migration: plans made before legs snapped to airports ─────────────
  function migrate(planId) {
    const p = App.store.get(planId);
    if (!p || App.readOnly?.(p)) return;
    const probe = U.clone(p);
    if (App.places.fixPlan(probe)) App.store.update(planId, (pl) => App.places.fixPlan(pl), "auto", { undoable: false });
    setTimeout(() => App.places.resolveStations(planId).catch(() => {}), 1500);
  }
  App.places.migrate = migrate;
  App.on("boot", () => App.store.plans().forEach((p) => migrate(p.id)));
  App.on("plan:switched", (p) => { if (p?.id) migrate(p.id); });
})();
