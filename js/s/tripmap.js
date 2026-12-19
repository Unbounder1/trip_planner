/* Tripboard (simple): the trip map pane.
 *
 * App.tripmap = { mount(el), render(plan), focus({day, itemId, stayId, lng, lat}), resize() }
 *
 * A calm MapLibre map (OpenFreeMap "liberty" style, English labels). No filters, no panels. It shows:
 *   - stop pins (the stop's initial, stop color, photo tooltip on hover) HTML markers
 *   - routes between stops: train solid, flight dashed arc, car/bus dotted   "routes" source
 *     (legs run between airports / stations when the leg has them, js/places.js; stop pins stay at the stop)
 *   - those airports ✈ and stations 🚉 as small badges, name on hover   "ports" source (airports labelled with their code)
 *   - a dotted line from each stop's city pin to the airport or train station serving it   "portlinks" source
 *     (stations also get a short name label at region zoom: "ports-station")
 *   - activities: the selected day's in time order as numbered pins; others faint   "acts" source
 *   - the selected day's path (hotel → 1 → 2 …) as a thin line            "daypath" source
 *   - chosen hotels as star pins                                          "hotels" source
 *   - open suggestions with coordinates as dashed pins in the author's color   HTML markers
 * Hotel mode (while the hotel sheet is open): the options as price pills ("hopts" source; pills collide so they never
 * overlap illegibly, every hotel keeps a small dot), the chosen one green, the hovered/selected one dark. Day pins,
 * suggestions and chosen-hotel stars are hidden meanwhile; routes and faint stop pins stay.
 *   showHotels(stay, [{id, name, lng, lat, label, img, sub, chosen}], {selectedId})  enter/update (fits on entering)
 *   highlightHotel(id|null, {select, reveal})   clearHotels()   fitHotels()   onHotelBoundsChange(cb({w,s,e,n}))
 *   zoomOut()   Pins emit "hotel:pin" {id, kind: "hover"|"click"} (hover id null on leave). Bounds callbacks
 *   cb({w,s,e,n}, {user}) fire after every move in hotel mode; user = the person moved it (drag, wheel, zoom buttons).
 * Bus: listens to select:day / hover:item / select:stay; clicking a pin emits select:item {id}.
 * The map is created once per mount; render() only updates sources.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, { $, esc } = U;
  const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
  const WORLD = { center: [15, 25], zoom: 1.2 };
  const fc = (features) => ({ type: "FeatureCollection", features });
  const pt = (ll, properties) => ({ type: "Feature", properties, geometry: { type: "Point", coordinates: ll } });
  const has = (o) => o && o.lat != null && o.lng != null && !isNaN(o.lat) && !isNaN(o.lng);

  let host = null, mapEl = null, map = null, ready = false, plan = null, planId = null;
  const counts = {};
  let day = null, hoverId = null, fitted = false, pendingFocus = null;
  // The camera is still where the app put it on opening (nobody has panned, zoomed or focused something since):
  // then a resize (the phone's Map button) re-applies the opening view instead of keeping a view fitted to 0×0 px.
  let autoView = true;
  const todayIso = () => (App.today?.() || U.today());
  /** During the trip the map opens on today (its day's pins, or today's stop) instead of the whole trip. */
  const tripToday = (p) => { const t = todayIso(); return p?.startDate && p.endDate && t >= p.startDate && t <= p.endDate ? t : null; };
  let stopMarkers = [], stopSig = "", sugMarkers = [], originMarker = null, tip = null;
  // Hotel mode: { stay, list, sig, hl (hover), sel (selected), saved camera, fitPending }
  let hm = null, hotelCb = null, userMove = false;
  const HM_HIDE = ["acts", "acts-hl", "acts-num", "acts-label", "daypath", "hotels", "hotels-label"];

  // ───────────── geometry helpers ─────────────
  function arc(a, b, n = 48) {
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], dx = b[0] - a[0], dy = b[1] - a[1], k = 0.2;
    let c = [mid[0] - dy * k, mid[1] + dx * k];
    if ((c[1] - mid[1]) * (mid[1] >= 0 ? 1 : -1) < 0) c = [mid[0] + dy * k, mid[1] - dx * k];
    const out = [];
    for (let i = 0; i <= n; i++) { const t = i / n; out.push([(1 - t) ** 2 * a[0] + 2 * (1 - t) * t * c[0] + t * t * b[0], (1 - t) ** 2 * a[1] + 2 * (1 - t) * t * c[1] + t * t * b[1]]); }
    return out;
  }
  const unwrap = (a, b) => (b[0] - a[0] > 180 ? [b[0] - 360, b[1]] : a[0] - b[0] > 180 ? [b[0] + 360, b[1]] : b);
  const modeClass = (m) => (m === "flight" ? "flight" : m === "train" || m === "metro" ? "train" : "car");

  // ───────────── derived data ─────────────
  const stays = () => (plan?.stays || []).filter(has);
  const located = () => (plan ? Q.located(plan) : []);
  /** The selected day's located items in time order (travel items with a destination count too). */
  function dayItems(iso) {
    if (!plan || !iso) return [];
    return Q.eventsOn(plan, iso).filter((e) => e.kind !== "travel" && has(e));
  }
  function hotelFor(stay) {
    if (!stay) return null;
    const h = stay.hotel;
    return h && has(h) ? [h.lng, h.lat] : null;
  }
  function stayPhoto(s) {
    return App.data.placeImage(s.dataKey) || App.data.placeImage(s.name) || null;
  }
  function itemPhoto(e) {
    return App.data.placeImage(e.location) || App.data.placeImage(e.title) || null;
  }

  function routesData() {
    if (!plan) return fc([]);
    return fc(Q.intercity(plan).filter((e) => has(e.from) && has(e.to)).map((e) => {
      const a = [e.from.lng, e.from.lat], b = unwrap(a, [e.to.lng, e.to.lat]), mode = modeClass(e.mode);
      return { type: "Feature", properties: { id: e.id, mode }, geometry: { type: "LineString", coordinates: mode === "flight" ? arc(a, b) : [a, b] } };
    }));
  }
  /** Airports and stations at the legs' ends (one badge per place). */
  function portsData() {
    if (!plan) return fc([]);
    const seen = new Map();
    Q.intercity(plan).forEach((e) => [e.from, e.to].forEach((p) => {
      if (!has(p) || (p.kind !== "airport" && p.kind !== "station")) return;
      const k = `${(+p.lat).toFixed(3)},${(+p.lng).toFixed(3)}`;
      const off = portOff[k] || [0, 0];
      if (!seen.has(k)) seen.set(k, pt([p.lng, p.lat], { id: e.id, kind: p.kind, name: p.name, code: p.code || "", short: String(p.name || "").replace(/\s+(Railway\s+)?Station$/i, "").replace(/^(.{0,22}).*$/, "$1"), key: k, off, toff: [off[0] / 11, off[1] / 11 + 1.2] }));
    }));
    return fc([...seen.values()]);
  }
  /** Faint lines joining each airport to the stop (city pin) it serves: the city pin stays where people sleep, the
   *  airport gets its own labelled pin ("✈ SZX"), and this line shows they belong together. */
  function airportLinksData() {
    if (!plan) return fc([]);
    const norm = (x) => String(x || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const stays = (plan.stays || []).filter(has), seen = new Set(), out = [];
    const km = (a, b) => { const R = 6371, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
      const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
    Q.intercity(plan).forEach((e) => [e.from, e.to].forEach((p) => {
      if (!has(p) || (p.kind !== "airport" && p.kind !== "station")) return;
      // the stop it serves: the one named as its city, else the nearest stop within 120 km
      const byCity = p.city && stays.find((s) => norm(s.name) === norm(p.city.name));
      let st = byCity, best = Infinity;
      if (!st) stays.forEach((s) => { const d = km(s, p); if (d < best && d <= 120) { best = d; st = s; } });
      if (!st) return;
      const k = `${st.id}|${(+p.lat).toFixed(3)},${(+p.lng).toFixed(3)}`;
      if (seen.has(k) || km(st, p) < 0.5) return;
      seen.add(k);
      out.push({ type: "Feature", properties: { stay: st.id, code: p.code || "", kind: p.kind, name: p.name || "", color: st.color || Q.colorOf?.(plan, st) || "#5f6368" }, geometry: { type: "LineString", coordinates: [[st.lng, st.lat], [p.lng, p.lat]] } });
    }));
    return fc(out);
  }
  /** Badges that would sit under a stop pin on screen are nudged just outside it (px, set after each move). */
  let portOff = {};
  function nudgePorts() {
    if (!ready || !map || hm) return;
    const pins = stays().map((s) => map.project([s.lng, s.lat]));
    const next = {};
    portsData().features.forEach((f) => {
      const k = f.properties.key, q = map.project(f.geometry.coordinates);
      let best = null;
      pins.forEach((p) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < 30 && (!best || d < best.d)) best = { p, d }; });
      if (!best) return;
      // Away from the pin's center (up and to the right when they coincide), to 30 px from it
      let dx = q.x - best.p.x, dy = q.y - best.p.y, n = Math.hypot(dx, dy);
      if (n < 1) { dx = 0.75; dy = -0.66; n = 1; }
      next[k] = [Math.round((dx / n) * 30 - dx), Math.round((dy / n) * 30 - dy)];
    });
    if (JSON.stringify(next) === JSON.stringify(portOff)) return;
    portOff = next;
    map.getSource("ports")?.setData(portsData());
    map.getSource("portlinks")?.setData(airportLinksData());
  }
  function actsData() {
    if (!plan) return fc([]);
    const order = {};
    if (day) dayItems(day).forEach((e, i) => (order[e.id] = i + 1));
    return fc(Q.located(plan).filter((e) => e.date || e.stayId).map((e) => {
      const n = order[e.id] || 0;
      const color = Q.stay(plan, e.stayId)?.color || Q.colorOf(plan, e);
      return pt([e.lng, e.lat], { id: e.id, title: e.title, n: n ? String(n) : "", on: n ? 1 : 0, faint: day && !n ? 1 : 0, color, sk: n ? -n : 100 });
    }));
  }
  function dayPathData() {
    if (!plan || !day) return fc([]);
    const items = dayItems(day); if (!items.length) return fc([]);
    const stay = Q.stayForDate(plan, day);
    const start = hotelFor(stay);
    const coords = [...(start ? [start] : []), ...items.map((e) => [e.lng, e.lat])];
    return coords.length > 1 ? fc([{ type: "Feature", properties: { color: stay?.color || "#1a73e8" }, geometry: { type: "LineString", coordinates: coords } }]) : fc([]);
  }
  const shortName = (n) => { n = String(n || "").split(/\s[-–·|]\s|·/)[0].trim(); return n.length > 28 ? n.slice(0, 26) + "…" : n; };
  function hotelsData() {
    if (!plan) return fc([]);
    return fc(plan.stays.filter((s) => s.hotel && has(s.hotel)).map((s) => pt([s.hotel.lng, s.hotel.lat], { id: s.id, name: s.hotel.name, short: shortName(s.hotel.name), color: s.color })));
  }

  // ───────────── map setup ─────────────
  function englishLabels() {
    const field = ["coalesce", ["get", "name:en"], ["get", "name_en"], ["get", "name:latin"], ["get", "name"]];
    for (const l of map.getStyle().layers) {
      if (l.type !== "symbol") continue;
      const tf = map.getLayoutProperty(l.id, "text-field");
      if (tf != null && JSON.stringify(tf).includes("name")) { try { map.setLayoutProperty(l.id, "text-field", field); } catch (e) { /* ignore */ } }
    }
  }
  function starImage(size = 30) {
    const pr = 2, c = document.createElement("canvas"); c.width = c.height = size * pr;
    const g = c.getContext("2d"); g.scale(pr, pr);
    const r = size / 2 - 2;
    g.shadowColor = "rgba(0,0,0,.35)"; g.shadowBlur = 3; g.shadowOffsetY = 1;
    g.beginPath(); g.arc(size / 2, size / 2, r, 0, Math.PI * 2); g.fillStyle = "#d93025"; g.fill();
    g.shadowColor = "transparent"; g.lineWidth = 2; g.strokeStyle = "#fff"; g.stroke();
    // 5-point star
    g.beginPath();
    for (let i = 0; i < 10; i++) {
      const rr = i % 2 ? r * 0.28 : r * 0.62, a = -Math.PI / 2 + (i * Math.PI) / 5;
      g[i ? "lineTo" : "moveTo"](size / 2 + rr * Math.cos(a), size / 2 + rr * Math.sin(a));
    }
    g.closePath(); g.fillStyle = "#fff"; g.fill();
    return [g.getImageData(0, 0, size * pr, size * pr), { pixelRatio: pr }];
  }

  /** A rounded pill that stretches around its text (icon-text-fit). */
  function pillImage(bg, line) {
    const pr = 2, W = 28, H = 24, r = 11, c = document.createElement("canvas"); c.width = W * pr; c.height = H * pr;
    const g = c.getContext("2d"); g.scale(pr, pr);
    g.beginPath(); g.roundRect ? g.roundRect(1, 1, W - 2, H - 2, r) : g.rect(1, 1, W - 2, H - 2);
    g.fillStyle = bg; g.fill(); g.lineWidth = 1.2; g.strokeStyle = line; g.stroke();
    return [g.getImageData(0, 0, W * pr, H * pr), { pixelRatio: pr, stretchX: [[(r + 1) * pr, (W - r - 1) * pr]], stretchY: [[(r - 2) * pr, (H - r + 2) * pr]], content: [8 * pr, 3 * pr, (W - 8) * pr, (H - 3) * pr] }];
  }

  /** A small round badge with an emoji (airport / station). */
  function badgeImage(glyph, size = 22) {
    const pr = 2, c = document.createElement("canvas"); c.width = c.height = size * pr;
    const g = c.getContext("2d"); g.scale(pr, pr);
    g.shadowColor = "rgba(0,0,0,.3)"; g.shadowBlur = 2; g.shadowOffsetY = 1;
    g.beginPath(); g.arc(size / 2, size / 2, size / 2 - 1.5, 0, Math.PI * 2); g.fillStyle = "#fff"; g.fill();
    g.shadowColor = "transparent"; g.lineWidth = 1.2; g.strokeStyle = "#5f6368"; g.stroke();
    g.font = `${Math.round(size * 0.55)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
    g.textAlign = "center"; g.textBaseline = "middle"; g.fillStyle = "#202124"; g.fillText(glyph, size / 2, size / 2 + 1);
    return [g.getImageData(0, 0, size * pr, size * pr), { pixelRatio: pr }];
  }

  function createMap() {
    mapEl = U.h(`<div class="tm-map"></div>`);
    host.appendChild(mapEl);
    host.appendChild(U.h(`<div class="tm-hint" hidden><div><b>Your trip will appear here</b><span>Add a stop to see it on the map.</span></div></div>`));
    if (!window.maplibregl) {
      mapEl.innerHTML = `<div class="tm-offline"><div class="big">🗺️</div><b>The map couldn't load</b><span>Check your connection and reload. Everything else still works.</span></div>`;
      return;
    }
    try {
      map = new maplibregl.Map({ container: mapEl, style: STYLE_URL, center: WORLD.center, zoom: WORLD.zoom, attributionControl: { compact: true }, fadeDuration: 120, dragRotate: false, pitchWithRotate: false });
      // Leaving a trip while tiles are loading aborts requests: that's expected, not an error worth logging.
      map.on("error", (e) => { const err = e?.error; if (err && (err.name === "AbortError" || /aborted/i.test(err.message || ""))) return; console.warn("Map:", err?.message || err); });
    } catch (e) {
      console.warn("map init failed", e);
      mapEl.innerHTML = `<div class="tm-offline"><div class="big">🗺️</div><b>The map couldn't start</b><span>Your browser may not support WebGL.</span></div>`;
      map = null; return;
    }
    map.touchZoomRotate?.disableRotation?.();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    try { map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false, showAccuracyCircle: false }), "bottom-right"); } catch (e) { /* no geolocation */ }
    map.on("error", (e) => { if (e?.error && !/fetch|network|load|tile/i.test(String(e.error.message || ""))) console.warn("[tripmap]", e.error.message); });
    tip = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 14, maxWidth: "240px", className: "tm-tip" });
    map.on("load", onLoad);
    // Phones: the map credit starts folded into its (i) button (MapLibre opens it on load), so it never sits over the
    // plan. Tapping (i) still shows it. (CSS hides it entirely while the list is showing.)
    const foldCredit = () => {
      if (!matchMedia("(max-width: 900px)").matches) return;
      const a = mapEl.querySelector(".maplibregl-ctrl-attrib.maplibregl-compact");
      if (a && !a._userOpened) { a.classList.remove("maplibregl-compact-show"); a.removeAttribute("open"); }
      if (a && !a._wired) { a._wired = true; a.querySelector(".maplibregl-ctrl-attrib-button")?.addEventListener("click", () => { a._userOpened = true; }); }
    };
    map.on("load", foldCredit); map.on("styledata", foldCredit); map.on("resize", foldCredit);
  }

  function onLoad() {
    englishLabels();
    map.addImage("tm-star", ...starImage());
    map.addImage("tm-airport", ...badgeImage("✈"));
    map.addImage("tm-station", ...badgeImage("🚉"));
    ["routes", "ports", "portlinks", "acts", "daypath", "hotels"].forEach((id) => map.addSource(id, { type: "geojson", data: fc([]) }));
    // City pin ↔ its airport: a faint dashed line (drawn under everything else)
    map.addLayer({ id: "portlinks", type: "line", source: "portlinks", minzoom: 5, layout: { "line-cap": "round" },
      paint: { "line-color": ["get", "color"], "line-width": 2.5, "line-opacity": 0.75, "line-dasharray": [0.6, 1.6] } });
    // Routes
    map.addLayer({ id: "route-casing", type: "line", source: "routes", filter: ["==", ["get", "mode"], "train"], layout: { "line-cap": "round" }, paint: { "line-color": "#fff", "line-width": 7, "line-opacity": 0.9 } });
    [["train", "#1a73e8", null, 3.5], ["flight", "#5f6368", [2, 2], 2.5], ["car", "#5f6368", [0.2, 2], 3.5]].forEach(([mode, color, dash, w]) => {
      const paint = { "line-color": color, "line-width": w, "line-opacity": ["interpolate", ["linear"], ["zoom"], 8, 0.85, 12, 0.3] };
      if (dash) paint["line-dasharray"] = dash;
      map.addLayer({ id: "route-" + mode, type: "line", source: "routes", filter: ["==", ["get", "mode"], mode], layout: { "line-cap": "round", "line-join": "round" }, paint });
    });
    // Airports / stations at the legs' ends
    map.addLayer({ id: "ports", type: "symbol", source: "ports", minzoom: 3.5, layout: {
      "icon-image": ["case", ["==", ["get", "kind"], "airport"], "tm-airport", "tm-station"], "icon-allow-overlap": true,
      "icon-size": ["interpolate", ["linear"], ["zoom"], 4, 0.75, 10, 1], "icon-offset": ["get", "off"],
    } });
    // Airports carry their code as a label from country zoom ("SZX"); full names (and stations) when zoomed in
    map.addLayer({ id: "ports-code", type: "symbol", source: "ports", minzoom: 4, maxzoom: 10, filter: ["all", ["==", ["get", "kind"], "airport"], ["!=", ["get", "code"], ""]], layout: {
      "text-field": ["get", "code"], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-offset": ["get", "toff"], "text-anchor": "top", "text-allow-overlap": true,
    }, paint: { "text-color": "#3c4043", "text-halo-color": "#fff", "text-halo-width": 1.8 } });
    map.addLayer({ id: "ports-station", type: "symbol", source: "ports", minzoom: 6, maxzoom: 10, filter: ["==", ["get", "kind"], "station"], layout: {
      "text-field": ["get", "short"], "text-font": ["Noto Sans Bold"], "text-size": 10.5, "text-offset": ["get", "toff"], "text-anchor": "top", "text-optional": true, "text-max-width": 9,
    }, paint: { "text-color": "#1a73e8", "text-halo-color": "#fff", "text-halo-width": 1.8 } });
    map.addLayer({ id: "ports-label", type: "symbol", source: "ports", minzoom: 10, layout: {
      "text-field": ["get", "name"], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-offset": ["get", "toff"], "text-anchor": "top", "text-optional": true, "text-max-width": 10,
    }, paint: { "text-color": "#3c4043", "text-halo-color": "#fff", "text-halo-width": 1.8 } });
    // Day path
    map.addLayer({ id: "daypath", type: "line", source: "daypath", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": 3, "line-opacity": 0.55, "line-dasharray": [1, 1.6] } });
    // Activities
    map.addLayer({ id: "acts", type: "circle", source: "acts", minzoom: 5, layout: { "circle-sort-key": ["*", -1, ["get", "sk"]] }, paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, ["case", ["==", ["get", "on"], 1], 9, 3], 12, ["case", ["==", ["get", "on"], 1], 12, 6]],
      "circle-color": ["get", "color"],
      "circle-opacity": ["case", ["==", ["get", "faint"], 1], 0.28, 1],
      "circle-stroke-color": "#fff", "circle-stroke-width": ["case", ["==", ["get", "on"], 1], 2.5, 1.5],
      "circle-stroke-opacity": ["case", ["==", ["get", "faint"], 1], 0.4, 1],
    } });
    map.addLayer({ id: "acts-hl", type: "circle", source: "acts", filter: ["==", ["get", "id"], ""], paint: {
      "circle-radius": ["case", ["==", ["get", "on"], 1], 17, 11], "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": "#202124", "circle-stroke-width": 3,
    } });
    map.addLayer({ id: "acts-num", type: "symbol", source: "acts", filter: ["==", ["get", "on"], 1], layout: {
      "text-field": ["get", "n"], "text-font": ["Noto Sans Bold"], "text-size": 12.5, "text-allow-overlap": true, "text-ignore-placement": true, "symbol-sort-key": ["get", "sk"],
    }, paint: { "text-color": "#fff" } });
    map.addLayer({ id: "acts-label", type: "symbol", source: "acts", minzoom: 11, filter: ["==", ["get", "on"], 1], layout: {
      "text-field": ["get", "title"], "text-font": ["Noto Sans Bold"], "text-size": 12, "text-offset": [0, 1.35], "text-anchor": "top", "text-optional": true, "text-max-width": 10,
    }, paint: { "text-color": "#202124", "text-halo-color": "#fff", "text-halo-width": 1.8 } });
    // Chosen hotels
    map.addLayer({ id: "hotels", type: "symbol", source: "hotels", layout: { "icon-image": "tm-star", "icon-allow-overlap": true, "icon-size": ["interpolate", ["linear"], ["zoom"], 4, 0.6, 11, 0.95] } });
    map.addLayer({ id: "hotels-label", type: "symbol", source: "hotels", minzoom: 14, layout: {
      "text-field": ["get", "short"], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-offset": [0, 1.3], "text-anchor": "top", "text-optional": true, "text-max-width": 10,
    }, paint: { "text-color": "#b3261e", "text-halo-color": "#fff", "text-halo-width": 1.8 } });

    // Hotel options (hotel mode): a dot for every hotel, price pills where they fit, the highlighted one on top.
    map.addImage("tm-pill", ...pillImage("#ffffff", "rgba(0,0,0,.28)"));
    map.addImage("tm-pill-ch", ...pillImage("#188038", "#0d652d"));
    map.addImage("tm-pill-hl", ...pillImage("#202124", "#202124"));
    map.addSource("hopts", { type: "geojson", data: fc([]) });
    map.addLayer({ id: "hopts-dot", type: "circle", source: "hopts", paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 3, 15, 4.5], "circle-color": ["case", ["==", ["get", "chosen"], 1], "#188038", "#3c4043"],
      "circle-opacity": 0.75, "circle-stroke-color": "#fff", "circle-stroke-width": 1,
    } });
    const pillText = { "text-field": ["get", "label"], "text-font": ["Noto Sans Bold"], "text-size": 12.5, "icon-text-fit": "both", "icon-text-fit-padding": [1, 2, 1, 2] };
    // Options: earlier in the list (the current sort) wins a collision; the rest keep their dot.
    map.addLayer({ id: "hopts-pill", type: "symbol", source: "hopts", filter: ["!=", ["get", "chosen"], 1], layout: { ...pillText,
      "icon-image": "tm-pill", "symbol-sort-key": ["get", "sk"], "icon-padding": 3,
    }, paint: { "text-color": "#202124" } });
    // Your hotel: always drawn (green), and other pills make way for it.
    map.addLayer({ id: "hopts-ch", type: "symbol", source: "hopts", filter: ["==", ["get", "chosen"], 1], layout: { ...pillText,
      "icon-image": "tm-pill-ch", "icon-allow-overlap": true, "text-allow-overlap": true,
    }, paint: { "text-color": "#ffffff" } });
    map.addLayer({ id: "hopts-hl", type: "symbol", source: "hopts", filter: ["==", ["get", "id"], ""], layout: { ...pillText,
      "icon-image": "tm-pill-hl", "icon-allow-overlap": true, "text-allow-overlap": true, "icon-ignore-placement": true, "text-ignore-placement": true, "text-size": 13.5,
    }, paint: { "text-color": "#ffffff" } });

    wire();
    ready = true;
    push();
    if (hm) { applyHotels(true); return; }
    if (pendingFocus) { const f = pendingFocus; pendingFocus = null; f(); }
    else if (!fitted) openingView();
  }

  function wire() {
    const pointer = (on) => (map.getCanvas().style.cursor = on ? "pointer" : "");
    map.on("mousemove", "acts", (e) => {
      pointer(true);
      const f = e.features[0], ev = plan?.events.find((x) => x.id === f.properties.id); if (!ev) return;
      const img = itemPhoto(ev);
      tip.setLngLat(f.geometry.coordinates).setHTML(`<div class="tm-tipc">${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}<b>${esc(ev.title)}</b><span>${esc([ev.date ? U.fmtDay(ev.date) : "Idea", ev.start ? U.fmtTime(ev.start) : ""].filter(Boolean).join(" · "))}</span></div>`).addTo(map);
    });
    map.on("mouseleave", "acts", () => { pointer(false); tip.remove(); });
    map.on("mousemove", "ports", (e) => {
      pointer(true);
      const p = e.features[0].properties;
      tip.setLngLat(e.features[0].geometry.coordinates).setHTML(`<div class="tm-tipc"><b>${esc(p.name)}</b><span>${p.kind === "airport" ? "Airport" : "Station"}</span></div>`).addTo(map);
    });
    map.on("mouseleave", "ports", () => { pointer(false); tip.remove(); });
    map.on("click", "ports", (e) => { tip.remove(); App.emit("select:item", { id: e.features[0].properties.id }); });
    map.on("click", "acts", (e) => { const id = e.features[0].properties.id; tip.remove(); setHover(id); App.emit("select:item", { id }); });
    map.on("mousemove", "hotels", (e) => {
      pointer(true);
      const s = Q.stay(plan, e.features[0].properties.id); if (!s?.hotel) return;
      const img = (s.hotel.images || [])[0];
      tip.setLngLat(e.features[0].geometry.coordinates).setHTML(`<div class="tm-tipc">${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}<b>${esc(s.hotel.name)}</b><span>Your hotel in ${esc(s.name)}</span></div>`).addTo(map);
    });
    map.on("mouseleave", "hotels", () => { pointer(false); tip.remove(); });
    map.on("click", "hotels", (e) => { if (!hm) App.sheets?.open?.("hotel", { stayId: e.features[0].properties.id }); });
    // Hotel pins: hover = highlight (pin + card), click/tap = select (the list scrolls to its card)
    let hovered = null;
    const hoptsAt = (e) => map.queryRenderedFeatures(e.point, { layers: ["hopts-hl", "hopts-ch", "hopts-pill", "hopts-dot"] })[0];
    const hotelTip = (f) => {
      const p = f.properties;
      tip.setLngLat(f.geometry.coordinates).setHTML(`<div class="tm-tipc">${p.img ? `<img src="${esc(p.img)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}<b>${esc(p.name)}</b><span>${esc([p.priced ? p.label + " /night" : "No price yet", p.sub].filter(Boolean).join(" · "))}</span></div>`).addTo(map);
    };
    map.on("mousemove", (e) => {
      if (!hm) return;
      const f = hoptsAt(e), id = f?.properties.id || null;
      if (id === hovered) return;
      hovered = id; pointer(!!id);
      if (id) hotelTip(f); else tip.remove();
      hm.hl = id; paintHl();
      App.emit("hotel:pin", { id, kind: "hover" });
    });
    map.getCanvas().addEventListener("mouseleave", () => { if (!hm || !hovered) return; hovered = null; tip.remove(); hm.hl = null; paintHl(); App.emit("hotel:pin", { id: null, kind: "hover" }); });
    map.on("click", (e) => {
      if (!hm) return;
      const f = hoptsAt(e); if (!f) return;
      hm.sel = f.properties.id; paintHl(); hotelTip(f);
      App.emit("hotel:pin", { id: f.properties.id, kind: "click" });
    });
    // A move counts as the user's when their hand is on the map (drag, wheel, pinch, keys, zoom buttons); the app's own
    // fits and eases reset the flag first.
    ["pointerdown", "wheel", "touchstart", "keydown"].forEach((t) => map.getContainer().addEventListener(t, () => { userMove = true; }, { passive: true, capture: true }));
    map.on("movestart", () => { if (hm && userMove) hm.autoFit = false; });
    // Hotel mode: the list follows the visible area after every move (the opening fit included).
    map.on("moveend", () => { if (hm && hotelCb) hotelCb(bounds(), { user: userMove }); userMove = false; });
    map.on("zoom", () => host?.classList.toggle("tm-close", map.getZoom() >= 10.5));
    map.on("moveend", declutter);
    map.on("moveend", nudgePorts);
    ["dragstart", "zoomstart"].forEach((ev) => map.on(ev, (e) => { if (e.originalEvent) autoView = false; }));
  }

  // ───────────── markers (stops, origin, suggestions) ─────────────
  /** A stop pin shows the stop's initial ("L" for Lisbon), else 🛏: never a number, which is what the day's activity
   *  pins show. */
  const stopGlyph = (s) => { const c = Array.from(String(s.name || "").trim())[0] || ""; return /\p{L}/u.test(c) ? c.toUpperCase() : "🛏"; };
  function buildStopMarkers() {
    if (!map) return;
    const list = stays();
    const sig = JSON.stringify([list.map((s) => [s.id, s.lat, s.lng, s.color, s.name, s.checkin, s.checkout]), plan?.origin]);
    if (sig === stopSig) return;
    stopSig = sig;
    stopMarkers.forEach((m) => m.remove()); stopMarkers = [];
    originMarker?.remove(); originMarker = null;
    if (plan && has(plan.origin)) {
      const el = U.h(`<div class="tm-origin" title="${esc("Start: " + plan.origin.name)}"></div>`);
      originMarker = new maplibregl.Marker({ element: el }).setLngLat([plan.origin.lng, plan.origin.lat]).addTo(map);
    }
    list.forEach((s, i) => {
      const nights = Q.nights(s);
      const el = U.h(`<div class="tm-stop" data-stop="${esc(s.id)}">
        <button class="tm-stop-pin" style="--c:${esc(s.color)}" data-testid="stop-pin" aria-label="${esc(`Stop ${i + 1}: ${s.name}`)}" title="${esc(s.name)}">${esc(stopGlyph(s))}</button>
        <div class="tm-stop-name">${esc(s.name)}</div>
        <div class="tm-stop-tip"><div class="ph" style="--c:${esc(s.color)}"></div><b>${esc(s.name)}</b><span>${esc([s.checkin ? U.fmtRange(s.checkin, s.checkout) : "", nights ? `${nights} night${nights === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "))}</span></div>
      </div>`);
      el.addEventListener("mouseenter", () => {
        const ph = $(".ph", el); const src = stayPhoto(s);
        if (src && !ph.dataset.loaded) { ph.dataset.loaded = 1; const img = new Image(); img.referrerPolicy = "no-referrer"; img.alt = ""; img.addEventListener("error", () => img.remove()); img.src = src; ph.appendChild(img); }
      });
      $(".tm-stop-pin", el).addEventListener("click", (e) => { e.stopPropagation(); fitStay(s.id); App.emit("select:stay", { id: s.id, fromMap: true }); });
      el.style.zIndex = "3";
      stopMarkers.push(new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([s.lng, s.lat]).addTo(map));
    });
    declutter();
  }
  /** Hide stop names that would overlap an earlier stop's name (pins stay). */
  function declutter() {
    if (!map || !stopMarkers.length) return;
    const placed = [];
    stopMarkers.forEach((m) => {
      const p = map.project(m.getLngLat()), el = m.getElement(), name = el.querySelector(".tm-stop-name");
      const w = Math.max(40, (name?.textContent.length || 6) * 7.2);
      const box = [p.x - w / 2, p.y - 18, p.x + w / 2, p.y + 52];
      const hit = placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
      el.classList.toggle("tm-nolabel", hit);
      if (!hit) placed.push(box);
    });
  }
  function buildSugMarkers() {
    if (!map) return;
    sugMarkers.forEach((m) => m.remove()); sugMarkers = [];
    if (!plan || !App.group?.virtualEvents) return;
    let ghosts = [];
    try { ghosts = App.group.virtualEvents(plan).filter(has); } catch (e) { return; }
    ghosts.forEach((g) => {
      const author = App.group.member(plan, g._sug?.authorId);
      const c = author?.color || "#9334e6";
      const faint = day && g.date !== day;
      const by = g._sug?.authorId && g._sug.authorId === App.group.meId(plan) ? "you" : author?.name || "someone";
      const label = `Suggested by ${by}: ${g.title}`;
      const el = U.h(`<button class="tm-sug ${faint ? "faint" : ""}" data-testid="map-suggestion" data-sid="${esc(g._sug?.id || "")}" style="--c:${esc(c)}" title="${esc(label)}" aria-label="${esc(label)}"><span aria-hidden="true">💡</span></button>`);
      // Tap = open that suggestion (To decide, scrolled to it). Read-only viewers get the same card without controls.
      el.addEventListener("click", (e) => { e.stopPropagation(); App.sheets?.open?.("decide", { focus: g._sug?.id }); });
      // Smaller than a stop pin, nudged up-right and drawn underneath stop pins, so it never hides a stop number.
      el.style.zIndex = "1";
      sugMarkers.push(new maplibregl.Marker({ element: el, offset: [20, -22] }).setLngLat([g.lng, g.lat]).addTo(map));
      el.setAttribute("aria-label", label); // MapLibre sets a generic "Map marker" name on the element
    });
  }

  // ───────────── updates ─────────────
  function push() {
    if (!ready || !map) return;
    const d = { routes: routesData(), ports: portsData(), portlinks: airportLinksData(), acts: actsData(), daypath: dayPathData(), hotels: hotelsData() };
    Object.entries(d).forEach(([k, v]) => { map.getSource(k).setData(v); counts[k] = v.features.length; });
    buildStopMarkers();
    buildSugMarkers();
    nudgePorts();
    setHover(hoverId);
    host?.classList.toggle("tm-hasday", !!day);
  }
  function setHover(id) {
    hoverId = id || null;
    if (ready) map.setFilter("acts-hl", ["==", ["get", "id"], hoverId || ""]);
  }
  function updateHint() {
    const hint = host && $(".tm-hint", host);
    if (hint) hint.hidden = !!stays().length || !!located().length;
  }

  // ───────────── camera ─────────────
  function padding() {
    const w = mapEl?.clientWidth || 600, h = mapEl?.clientHeight || 400;
    const p = Math.round(Math.min(70, w * 0.12, h * 0.14));
    return { top: p, bottom: p + 10, left: p, right: p + 30 };
  }
  function fitCoords(coords, { maxZoom = 14, duration = 650 } = {}) {
    if (!map || !coords.length) return false;
    if (coords.length === 1) { map.easeTo({ center: coords[0], zoom: Math.min(maxZoom, 13), duration }); return true; }
    const b = new maplibregl.LngLatBounds(coords[0], coords[0]);
    coords.forEach((c) => b.extend(c));
    try { map.fitBounds(b, { padding: padding(), maxZoom, duration }); } catch (e) { /* zero-size container */ }
    return true;
  }
  function fitTrip(duration = 650) {
    if (!map) return;
    fitted = true;
    const coords = stays().map((s) => [s.lng, s.lat]);
    if (plan && has(plan.origin)) coords.push([plan.origin.lng, plan.origin.lat]);
    if (!coords.length) located().forEach((e) => coords.push([e.lng, e.lat]));
    if (!coords.length) { map.jumpTo(WORLD); return; }
    fitCoords(coords, { maxZoom: 11, duration });
  }
  function fitDay(iso, duration) {
    const items = dayItems(iso), stay = Q.stayForDate(plan, iso);
    const coords = items.map((e) => [e.lng, e.lat]);
    const h = hotelFor(stay); if (h) coords.push(h);
    if (!coords.length && has(stay)) coords.push([stay.lng, stay.lat]);
    // Travel day without located items: show the route of that day
    if (!items.length) Q.eventsOn(plan, iso).filter((e) => e.intercity && has(e.from) && has(e.to)).forEach((e) => { coords.push([e.from.lng, e.from.lat], [e.to.lng, e.to.lat]); });
    if (coords.length) { fitted = true; fitCoords(coords, { maxZoom: 14.5, duration }); return true; }
    return false;
  }
  /** Where the map starts: today's day during the trip (falls back to today's stop), else the whole trip. */
  function openingView() {
    const t = tripToday(plan);
    if (t && day === t) {
      if (fitDay(t, 0)) return;
      const st = Q.stayForDate(plan, t);
      if (st && has(st)) { fitted = true; fitCoords([[st.lng, st.lat]], { maxZoom: 12, duration: 0 }); return; }
    }
    fitTrip(0);
  }
  function fitStay(id) {
    const s = Q.stay(plan, id); if (!s) return;
    const coords = Q.located(plan).filter((e) => e.stayId === id && e.date && e.date >= (s.checkin || "") && e.date <= (s.checkout || "~")).map((e) => [e.lng, e.lat]);
    const h = hotelFor(s); if (h) coords.push(h);
    if (has(s)) coords.push([s.lng, s.lat]);
    if (coords.length) { fitted = true; fitCoords(coords, { maxZoom: 13.5 }); }
  }
  const whenReady = (fn) => { if (ready) fn(); else pendingFocus = fn; };
  /** A leg (intercity travel): show both of its ends. onlyIfHidden: leave the camera alone when both are on screen. */
  function fitLeg(id, { onlyIfHidden = false } = {}) {
    const e = plan?.events.find((x) => x.id === id);
    if (!map || hm || !e?.intercity || !has(e.from) || !has(e.to)) return false;
    const a = [e.from.lng, e.from.lat], b = unwrap(a, [e.to.lng, e.to.lat]);
    if (onlyIfHidden) { const bb = map.getBounds(); if (bb.contains(a) && bb.contains(b)) return true; }
    autoView = false; fitted = true;
    fitCoords([a, b], { maxZoom: 12 });
    return true;
  }
  const isLeg = (id) => !!plan?.events.some((x) => x.id === id && x.intercity && has(x.from) && has(x.to));
  let legHover = null;
  const hoverLeg = U.debounce(() => { if (legHover && legHover === hoverId && ready) fitLeg(legHover, { onlyIfHidden: true }); }, 380);

  // ───────────── hotel mode ─────────────
  const bounds = () => { const b = map.getBounds(); return { w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() }; };
  function paintHl() { if (ready && hm) map.setFilter("hopts-hl", ["==", ["get", "id"], hm.hl || hm.sel || ""]); }
  function hotelData() {
    return fc(hm.list.filter(has).map((h, i) => pt([h.lng, h.lat], { id: h.id, name: h.name, label: h.label || "?", priced: h.priced === false ? 0 : (h.priced ? 1 : (/\d/.test(h.label || "") && !/^★/.test(h.label || "") ? 1 : 0)), img: h.img || "", sub: h.sub || "", chosen: h.chosen ? 1 : 0, sk: h.chosen ? -1 : i })));
  }
  /** Center the map on the stop's hotels; outliers (an airport hotel 30 km out) don't zoom the city away. */
  function fitHotels(duration = 650) {
    if (!map || !hm) return;
    userMove = false;
    const pts = hm.list.filter(has);
    let coords = pts.map((h) => [h.lng, h.lat]);
    if (pts.length >= 12) {
      const xs = coords.map((c) => c[0]).sort((a, b) => a - b), ys = coords.map((c) => c[1]).sort((a, b) => a - b);
      const lo = Math.floor(pts.length * 0.06), hi = Math.ceil(pts.length * 0.94) - 1;
      coords = [[xs[lo], ys[lo]], [xs[hi], ys[hi]]];
    }
    pts.filter((h) => h.chosen).forEach((h) => coords.push([h.lng, h.lat]));
    // Few or no hotels known yet: show the stop's own area (~11 km across), so the list starts with the city.
    if (pts.length < 8 && has(hm.stay)) {
      const dLat = 0.05, dLng = 0.05 / Math.max(0.2, Math.cos((hm.stay.lat * Math.PI) / 180));
      coords.push([hm.stay.lng - dLng, hm.stay.lat - dLat], [hm.stay.lng + dLng, hm.stay.lat + dLat]);
    }
    if (coords.length) { fitted = true; fitCoords(coords, { maxZoom: 15, duration }); }
  }
  function applyHotels(entering) {
    if (!ready || !hm) return;
    HM_HIDE.forEach((id) => map.getLayer(id) && map.setLayoutProperty(id, "visibility", "none"));
    host?.classList.add("tm-hotelmode");
    const sig = JSON.stringify(hm.list.map((h) => [h.id, h.label, h.chosen ? 1 : 0, h.lng, h.lat]));
    if (sig !== hm.sig) { hm.sig = sig; const d = hotelData(); map.getSource("hopts").setData(d); counts.hotelPins = d.features.length; }
    paintHl();
    if (entering) {
      hm.autoFit = true;
      // The sheet changes the map's size on phones: measure first, then fit.
      requestAnimationFrame(() => { if (!hm) return; map.resize(); fitHotels(0); });
    }
  }
  function leaveHotels() {
    const was = hm; hm = null;
    host?.classList.remove("tm-hotelmode");
    tip?.remove();
    if (!ready || !was) return;
    map.getSource("hopts").setData(fc([])); counts.hotelPins = 0;
    HM_HIDE.forEach((id) => map.getLayer(id) && map.setLayoutProperty(id, "visibility", "visible"));
    requestAnimationFrame(() => { map.resize(); if (was.saved) map.jumpTo(was.saved); else openingView(); });
  }

  // ───────────── public API ─────────────
  App.tripmap = {
    mount(el) {
      if (host === el && map) return;
      // Removing a map whose style is still loading aborts that request; the style reports it after it has been
      // detached from the map (so it would land in the console as an error). Listen on the style itself to drop it.
      if (map) { try { map.style?.on?.("error", () => {}); map.remove(); } catch (e) { /* ignore */ } }
      map = null; ready = false; fitted = false; stopSig = ""; stopMarkers = []; sugMarkers = []; originMarker = null; pendingFocus = null;
      host = el; host.classList.add("tm-host"); host.innerHTML = "";
      createMap();
    },
    render(p) {
      if (!p) return;
      if (p.id !== planId) { planId = p.id; day = tripToday(p); hoverId = null; fitted = false; autoView = true; }
      plan = p;
      updateHint();
      if (!map) return;
      push();
      if (ready && !fitted) openingView();
    },
    focus({ day: iso, itemId, stayId, lng, lat } = {}) {
      autoView = false;
      if (iso !== undefined) { day = iso || null; push(); }
      whenReady(() => {
        if (itemId) {
          const ev = plan?.events.find((e) => e.id === itemId);
          if (ev && has(ev)) { setHover(itemId); fitted = true; map.easeTo({ center: [ev.lng, ev.lat], zoom: Math.max(map.getZoom(), 14), duration: 600 }); return; }
        }
        if (lng != null && lat != null) { fitted = true; map.easeTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 13), duration: 600 }); return; }
        if (stayId) return fitStay(stayId);
        if (iso) return fitDay(iso);
        if (iso === null) fitTrip();
      });
    },
    resize() {
      if (!map) return;
      map.resize();
      if (ready && hm) { if (hm.autoFit) fitHotels(0); return; }
      if (ready && (!fitted || autoView)) openingView();
    },
    showHotels(stay, list = [], { selectedId } = {}) {
      if (!stay) return;
      const entering = !hm || hm.stay?.id !== stay.id;
      if (entering) {
        const saved = hm?.saved || (ready ? { center: map.getCenter(), zoom: map.getZoom() } : null);
        hm = { stay, list, sig: "", hl: null, sel: selectedId || null, saved };
      } else { hm.stay = stay; hm.list = list; if (selectedId !== undefined) hm.sel = selectedId; }
      applyHotels(entering);
    },
    /** Card hover (no select) or tap (select: stays dark; reveal: pan there if it's off screen). */
    highlightHotel(id, { select, reveal } = {}) {
      if (!hm) return;
      if (select) { hm.sel = id || null; hm.hl = null; } else hm.hl = id || null;
      paintHl();
      if (reveal && id && ready) {
        const h = hm.list.find((x) => x.id === id);
        if (h && has(h) && !map.getBounds().contains([h.lng, h.lat])) { hm.autoFit = false; userMove = false; map.easeTo({ center: [h.lng, h.lat], duration: 450 }); }
      }
    },
    fitHotels() { if (hm) { hm.autoFit = true; fitHotels(); } },
    clearHotels: () => leaveHotels(),
    /** "Zoom out" from the hotel list's empty state: counts as the person's move (the list follows it). */
    zoomOut() { if (!ready) return; if (hm) hm.autoFit = false; userMove = true; map.easeTo({ zoom: Math.max(2, map.getZoom() - 1.5), duration: 400 }); },
    onHotelBoundsChange(cb) { hotelCb = cb; },
    hotelBounds: () => (ready ? bounds() : null),
    /** For tests: hotel pins drawn as pills right now, with their position on the page. */
    hotelsOnScreen() {
      if (!ready || !hm) return [];
      const r = map.getCanvas().getBoundingClientRect();
      return map.queryRenderedFeatures({ layers: ["hopts-pill", "hopts-ch"] }).map((f) => { const p = map.project(f.geometry.coordinates); return { id: f.properties.id, x: r.left + p.x, y: r.top + p.y }; });
    },
    /** For tests: the route lines and airport/station badges as GeoJSON. */
    sources: () => ({ routes: routesData(), ports: portsData(), portlinks: airportLinksData() }),
    /** For tests: airport/station badges and stop pins on the page (badge positions include their nudge). */
    portsOnScreen() {
      if (!ready) return { ports: [], stops: [] };
      const r = map.getCanvas().getBoundingClientRect();
      const ports = portsData().features.map((f) => { const p = map.project(f.geometry.coordinates), o = f.properties.off || [0, 0]; return { name: f.properties.name, x: r.left + p.x + o[0], y: r.top + p.y + o[1] }; });
      const stops = stopMarkers.map((m) => { const b = m.getElement().querySelector(".tm-stop-pin").getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width }; });
      return { ports, stops, bounds: map.getBounds().toArray() };
    },
    fitLeg: (id) => whenReady(() => fitLeg(id)),
    /** For tests: what's on the map right now. */
    debug: () => ({ portLinks: airportLinksData().features.map((f) => [f.properties.kind, f.properties.name]), hotelLabels: hm ? Object.fromEntries((hm.list || []).map((h) => [h.name, h.label])) : {}, layers: map ? ["portlinks", "ports-code", "ports-station"].filter((id) => map.getLayer(id)) : [], ready, day, autoView, hoverId, stops: stopMarkers.length, sugs: sugMarkers.length, zoom: map?.getZoom(), center: map?.getCenter(), moving: !!map?.isMoving?.(),
      dayPins: day ? dayItems(day).length : 0, ...counts,
      hotelMode: !!hm, hotelHl: hm ? hm.hl || hm.sel || null : null, hotelSel: hm?.sel || null,
      // hotel pins actually drawn in the current view (dots: one per hotel; pills: the ones that fit without overlap)
      hotelDots: ready && hm ? map.queryRenderedFeatures({ layers: ["hopts-dot"] }).length : 0,
      hotelPills: ready && hm ? map.queryRenderedFeatures({ layers: ["hopts-pill", "hopts-ch"] }).length : 0,
      actsVisible: ready ? map.getLayoutProperty("acts", "visibility") !== "none" : null }),
  };

  App.on("select:day", ({ iso } = {}) => { if (!plan) return; App.tripmap.focus({ day: iso || null }); });
  App.on("hover:item", (d) => { setHover(d?.id || null); legHover = d?.id && isLeg(d.id) ? d.id : null; if (legHover) hoverLeg(); });
  // Opening a leg (its card, its quick mode switch) shows both ends: where you leave from and where you land.
  App.on("select:item", (d) => { if (plan && d?.id && isLeg(d.id)) whenReady(() => fitLeg(d.id)); });
  App.on("select:stay", (d) => { if (!plan || !d?.id || d.fromMap) return; whenReady(() => fitStay(d.id)); });
})();
