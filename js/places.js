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
    // An app-written title only repeats the ends: its codes say nothing new (and must not undo a picked airport).
    const ours = e.autoTitle != null && e.title === e.autoTitle;
    const [hA, hB] = ours ? [null, null] : halves(e.title);
    ["from", "to"].forEach((k, i) => {
      const pt = e[k];
      if (!pt || !isAuto(p, pt)) return;
      if (e.mode === "flight") {
        if (pt.kind === "airport" && pt.picked) return; // the user chose this airport in the leg's From/To search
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
  // ───────────── Titles and booking links follow the leg (mode, ends, date) ─────────────
  const WORD = { train: "Train", flight: "Flight", car: "Car", bus: "Bus", ferry: "Ferry", metro: "Metro", walk: "Walk" };
  const firstPart = (s) => String(s || "").split(/\s·\s|,/)[0].trim();
  const stationShort = (n) => String(n || "").replace(/\s+(?:(?:railway|rail|train)\s+)?station$/i, "").trim();
  /** How a leg's end reads in its title: "Lisbon (LIS)", "Guangzhou South", "Rome". */
  function endLabel(pt) {
    if (!pt?.name) return "";
    if (pt.kind === "airport" && pt.code) { const c = firstPart(pt.city?.name) || App.geo.airport(pt.code)?.city || ""; return c ? `${c} (${pt.code})` : pt.code; }
    if (pt.kind === "station") return stationShort(pt.name);
    return String(pt.name).trim();
  }
  /** The title the app writes for a leg ("Flight · Lisbon (LIS) → Madrid (MAD)"), or null without both ends. */
  function legTitle(e) {
    const a = endLabel(e.from), b = endLabel(e.to);
    return a && b ? `${WORD[e.mode] || "Travel"} · ${a} → ${b}` : null;
  }
  const lc = (s) => String(s || "").trim().toLowerCase();
  /** Older plans don't say who wrote a leg's title: it is ours when it is "<Mode> · A → B" with A and B the names of
   *  stops or of the leg's ends (as stored or as we label them). Anything else ("Train G2445 · …") is the user's. */
  function looksAuto(p, e) {
    const t = String(e.title || "").trim();
    if (!t || /^(untitled|travel)$/i.test(t)) return true;
    const m = t.match(/^(?:Train|Flight|Car|Bus|Ferry|Metro|Walk|Travel) · (.+?) → (.+)$/);
    if (!m) return false;
    const names = new Set();
    [...(p.stays || []), p.origin].forEach((s) => s?.name && names.add(lc(s.name)));
    [e.from, e.to].forEach((pt) => { if (!pt) return; [pt.name, pt.city?.name, endLabel(pt), stationShort(pt.name)].forEach((x) => x && names.add(lc(x))); });
    return names.has(lc(m[1])) && names.has(lc(m[2]));
  }
  const endId = (pt) => (pt ? pt.code || lc(pt.name) : "");

  /** Booking/search links for a leg, by mode: flights → flight searches (airport codes when known), trains → train
   *  searches, bus/ferry → route planners with transit, car → driving directions. */
  function legLinks(mode, a, b, date) {
    if (!a?.name || !b?.name) return [];
    const city = (x) => firstPart(x.city?.name) || (x.kind === "station" ? stationShort(x.name) : x.kind === "airport" ? App.geo.airport(x.code)?.city || x.name : x.name);
    const A = encodeURIComponent(city(a)), B = encodeURIComponent(city(b)), on = date ? ` on ${date}` : "";
    const r2r = { label: "Rome2rio", url: `https://www.rome2rio.com/map/${A}/${B}` };
    const gm = (how) => ({ label: "Google Maps", url: `https://www.google.com/maps/dir/?api=1&origin=${A}&destination=${B}&travelmode=${how}` });
    if (mode === "flight") {
      const ca = a.code || (a.kind === "airport" ? "" : App.geo.airport(a)?.code) || "", cb = b.code || (b.kind === "airport" ? "" : App.geo.airport(b)?.code) || "";
      const out = [{ label: "Google Flights", url: `https://www.google.com/travel/flights?q=${encodeURIComponent(`Flights from ${ca || city(a)} to ${cb || city(b)}${on} one way`)}` }];
      if (ca && cb) out.push({ label: "Trip.com flights", url: `https://www.trip.com/flights/showfarefirst?dcity=${ca.toLowerCase()}&acity=${cb.toLowerCase()}${date ? `&ddate=${date}` : ""}&triptype=ow&class=y&quantity=1` });
      else out.push(r2r);
      return out;
    }
    if (mode === "train") {
      const sa = encodeURIComponent(a.kind === "station" ? stationShort(a.name) : city(a)), sb = encodeURIComponent(b.kind === "station" ? stationShort(b.name) : city(b));
      return [{ label: "Trip.com trains", url: `https://www.trip.com/trains/?from=${sa}&to=${sb}${date ? `&date=${date}` : ""}` }, r2r];
    }
    if (mode === "bus") return [{ label: "Rome2rio", url: `${r2r.url}#bus` }, gm("transit")];
    if (mode === "ferry") return [{ label: "Rome2rio", url: `${r2r.url}#ferry` }, gm("transit")];
    if (mode === "walk") return [gm("walking")];
    if (mode === "metro") return [gm("transit")];
    return [gm("driving")];
  }
  App.places.legLinks = legLinks;
  App.places.legTitle = legTitle;
  App.places.endLabel = endLabel;

  /** Which kind of trip a booking link is for (null = any, e.g. Rome2rio or a confirmation). */
  function linkMode(l) {
    const s = `${l.url || ""} ${l.label || ""}`.toLowerCase();
    if (/flight|kiwi|skyscanner|kayak|airline|google\.[a-z.]+\/travel/.test(s)) return "flight";
    if (/train|rail|12306|trainline|renfe|sncf|bahn|amtrak|eurostar|trenitalia|italo|\bcp\.pt/.test(s)) return "train";
    if (/\bbus\b|flixbus|busbud|#bus/.test(s)) return "bus";
    if (/ferr/.test(s)) return "ferry";
    return null;
  }
  const GEN_LABELS = /^(rome2rio|trip\.com|trip\.com (trains|flights)|google flights|google maps)$/i;
  const isGenerated = (l) => !!l.auto || GEN_LABELS.test(String(l.label || "").trim());
  const siteOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };
  /** A leg's links after its mode/ends/date changed: confirmations and the leg's own links for this mode stay (a
   *  seeded "Kiwi.com search" stays on a flight, goes on a train); the app's own searches are made again. */
  function relink(e) {
    const own = (e.links || []).filter((l) => l?.url && (/confirm/i.test(l.label || "") || (!isGenerated(l) && [null, e.mode].includes(linkMode(l)))));
    const sites = new Set(own.map((l) => siteOf(l.url) + "|" + (linkMode(l) || "")));
    const gen = legLinks(e.mode, e.from, e.to, e.date).filter((g) => !sites.has(siteOf(g.url) + "|" + (linkMode(g) || ""))).map((g) => ({ ...g, auto: true }));
    return [...own, ...gen];
  }

  /** Title + links of one leg, after its ends were fixed. */
  function retitle(p, e) {
    let changed = false;
    if (e.autoTitle === undefined) { e.autoTitle = looksAuto(p, e) ? e.title || null : null; changed = true; }
    const key = [e.mode, endId(e.from), endId(e.to)].join("|");
    if (e.autoKey !== key) {
      if (e.autoTitle != null && (e.title === e.autoTitle || !e.title)) {
        const g = legTitle(e);
        if (g) { if (e.title !== g) e.title = g; e.autoTitle = g; }
      }
      e.autoKey = key; changed = true;
    }
    const lkey = key + "|" + (e.date || "");
    if (e.linksKey !== lkey && e.from?.name && e.to?.name) {
      const next = relink(e);
      if (JSON.stringify(next) !== JSON.stringify(e.links || [])) e.links = next;
      e.linksKey = lkey; changed = true;
    }
    return changed;
  }

  App.places.fixPlan = function (p) {
    if (!p?.events) return false;
    let n = 0;
    p.events.forEach((e) => {
      if (e.kind !== "travel" || !e.intercity || !(e.from || e.to)) return;
      let c = false;
      if (window.AIRPORTS && fixLeg(p, e)) c = true;
      if (retitle(p, e)) c = true;
      if (c) n++;
    });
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
