/* Tripboard map view: MapLibre map + Google Maps-style side panel, built on the Plan model.
 *
 * Layers: stays (numbered HTML pins), origin (hollow pin), intercity routes (train / flight arc / car),
 * located events (dots; meals as 🍴 badges), guide picks (optional), hotels (price pills, symbol collision).
 * Panel: Trip / Places / Hotels / Getting around tabs + stay, day, event, hotel, guide-place, live-place and leg details.
 * Public API: App.map = { focus({lng,lat,zoom}), focusEvent(id), focusStay(id), instance }.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;

  const HOTEL_MINZOOM = 10.5, LIST_PAGE = 60, MOBILE_W = 760;
  const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
  const SAT_TILES = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const CHASE = "https://secure.chase.com/web/auth/dashboard#/dashboard/travel";
  const enc = encodeURIComponent;
  const WORLD = { center: [20, 25], zoom: 1.3 };

  // ───────────── State ─────────────
  let root, mapEl, panel, viewEl, qInput, resultsEl, map = null, ready = false, plan = null, lastPlanId;
  let hoverPopup = null, card = null, liveMarker = null, ctxMarker = null, originMarker = null;
  let stayMarkers = {};
  let pendingArgs = null, pendingFocus = null, visible = false;
  const prefs = () => App.store.prefs()["map"] || {};
  const savePrefs = (patch) => App.store.setPref("map", { ...prefs(), ...patch });
  const state = {
    tab: "trip", view: null, day: null, selectedHotel: null, satellite: false, listLimit: LIST_PAGE,
    layers: { plan: true, guide: false, hotels: true },
    filters: { sort: "price", max: "", stars: "", refundable: false, edit: false, credit: false, boost: false, picked: false },
    collapsed: false, sheet: 1, live: null,
    hiddenAuthors: [], cardKind: null, cardId: null,
  };
  state.layers.sug = true;
  // Derived data (rebuilt only when the plan changes)
  let D = emptyData();
  function emptyData() { return { days: [], events: [], eventById: {}, legs: [], hotels: [], hotelById: {}, guide: [], guideById: {}, index: [], bundledHotels: 0, sugs: [], sugById: {}, tidx: {}, ghosts: [] }; }

  // ───────────── Small helpers ─────────────
  const stayOf = (id) => App.q.stay(plan, id);
  const cityName = (s) => (s?.name || "").replace(/.*· /, "");
  const nightsOf = (s) => App.q.nights(s);
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const starStr = (n) => (n ? "★".repeat(Math.floor(n)) + (n % 1 ? "½" : "") : "");
  const isMobile = () => innerWidth <= MOBILE_W;
  const hasCoords = (o) => o && o.lat != null && o.lng != null && !isNaN(o.lat) && !isNaN(o.lng);
  const modeIcon = (m) => U.MODE_ICON[m] || "🚆";
  const modeClass = (m) => (m === "flight" ? "flight" : m === "train" || m === "metro" ? "train" : "car");
  const modeColor = (m) => ({ flight: "#3c4043", train: "#1a73e8", car: "#80868b" }[modeClass(m)]);
  const placeImg = (k) => (k ? App.data.placeImage(k) : null);
  const stayImg = (s) => placeImg(s?.dataKey) || App.data.guideFor(s)?.places?.find((p) => p.image)?.image || null;
  const inMapView = () => App.shell?.current === "map";

  // ───────────── Group helpers (suggestions, attribution) ─────────────
  const G = () => App.group || null;
  const isGroup = () => !!G() && G().members(plan).length > 1;
  const suggesting = () => !!(plan && G()?.suggestMode(plan.id));
  const meId = () => G()?.meId(plan) || null;
  const memberOf = (id) => G()?.member(plan, id) || null;
  const authorOf = (s) => memberOf(s?.authorId);
  const mColor = (m) => m?.color || "#1a73e8";
  const av = (m, size = 22, opts) => G()?.avatar(m, size, opts) || "";
  const who = (m) => m?.name || "Someone";
  const sugVisible = (s) => !!state.layers.sug && !state.hiddenAuthors.includes(s.authorId);
  const SUG_VERB = { add_event: "suggests adding", edit_event: "suggests changing", remove_event: "suggests removing", hotel: "suggests a hotel", add_stop: "suggests a new stop", edit_stop: "suggests changing", remove_stop: "suggests removing", idea: "has an idea" };
  /** The thing a suggestion is about, without the verb ("Hotpot dinner", "Canton Tower"). */
  function sugSubject(s) {
    const d = s.data || {}, b = s.before || {};
    if (s.type === "hotel") return d.name || `No hotel in ${cityName(stayOf(s.targetId)) || "this stop"}`;
    if (/stop/.test(s.type)) return d.name || b.name || "a stop";
    if (s.type === "idea") return d.title || "Idea";
    return d.title || D.eventById[s.targetId]?.title || b.title || "an item";
  }
  /** Dates an event suggestion touches (new and old date), for day views. */
  function sugDates(s) {
    if (!/event/.test(s.type)) return [];
    const d = s.data || {}, b = s.before || {}, cur = D.eventById[s.targetId];
    return [...new Set([d.date, s.type === "add_event" ? null : cur?.date ?? b.date].filter(Boolean))];
  }
  const hotelSugs = (h) => (D.tidx[h.stayId] || []).filter((s) => s.type === "hotel" && s.data?.name && s.data.name === h.name);
  const upVoters = (s) => Object.keys(s.votes || {}).filter((k) => s.votes[k] > 0);

  function guideDay(iso) {
    const s = App.q.stayForDate(plan, iso);
    const g = App.data.guideFor(s);
    // Only use the guide's day summary when the day actually follows the guide's schedule
    if (!(plan?.events || []).some((e) => e.date === iso && e.ref?.guide)) return null;
    return g?.schedule?.find((d) => d.date === iso) || null;
  }
  function nearestStay(ll) {
    let best = null, bk = Infinity;
    (plan?.stays || []).filter(hasCoords).forEach((s) => { const k = U.km(ll, [s.lng, s.lat]); if (k < bk) { bk = k; best = s; } });
    return best;
  }
  function draftDate(stay) {
    if (state.day && (!stay || App.q.stayForDate(plan, state.day)?.id === stay.id)) return state.day;
    return stay?.checkin || state.day || plan?.startDate || U.today();
  }

  // ───────────── Derived data ─────────────
  function rebuild() {
    D = emptyData();
    const p = plan; if (!p) return;
    D.days = App.q.days(p);
    p.events.forEach((e) => (D.eventById[e.id] = e));
    D.events = App.q.located(p);
    D.legs = App.q.intercity(p).filter((e) => hasCoords(e.from) && hasCoords(e.to));
    const inPlan = new Set();
    p.events.forEach((e) => [e.ref?.place, e.title, e.location].forEach((x) => x && inPlan.add(String(x).toLowerCase())));
    p.stays.forEach((s) => {
      const nights = Math.max(1, nightsOf(s));
      const pts = D.events.filter((e) => e.stayId === s.id).map((e) => [e.lng, e.lat]);
      let found = false;
      App.data.hotelsFor(s).forEach((h, i) => {
        if (h.lat == null || h.lng == null) return;
        const total = h.totalUsd ?? (h.perNightUsd != null ? h.perNightUsd * nights : null);
        const pn = h.perNightUsd ?? (total != null ? total / nights : null);
        const dist = pts.length ? pts.reduce((a, q) => a + U.km([h.lng, h.lat], q), 0) / pts.length : 0;
        if (s.hotel?.name === h.name) found = true;
        D.hotels.push({ ...h, id: `${s.id}:${i}`, stayId: s.id, total, pn, rank: h.recommendedRank ?? h.portalRank ?? i + 1, dist, stars: h.stars ? +h.stars : null });
        D.bundledHotels++;
      });
      if (s.hotel && !found) D.hotels.push({ ...s.hotel, id: `${s.id}:pick`, stayId: s.id, synthetic: true, total: s.hotel.total ?? null, pn: s.hotel.pn ?? null, rank: 0, dist: 0, stars: s.hotel.stars ? +s.hotel.stars : null });
      const g = App.data.guideFor(s);
      [["place", g?.places], ["food", g?.food]].forEach(([k, list]) => (list || []).forEach((pl, i) => {
        if (!hasCoords(pl)) return;
        const item = { ...pl, id: `${s.id}|${k}|${i}`, stayId: s.id, food: k === "food" || pl.category === "food", inPlan: inPlan.has(String(pl.name).toLowerCase()) };
        D.guide.push(item); D.guideById[item.id] = item;
      }));
    });
    D.hotels.forEach((h) => (D.hotelById[h.id] = h));
    rebuildSugs();
    buildIndex();
  }
  function rebuildSugs() {
    if (!G()) return;
    D.sugs = G().open(plan);
    D.sugs.forEach((s) => {
      D.sugById[s.id] = s;
      if (s.targetId) (D.tidx[s.targetId] = D.tidx[s.targetId] || []).push(s);
      const d = s.data || {}, b = s.before || {};
      const g = { s, title: sugSubject(s) };
      if (s.type === "add_event" && hasCoords(d) && d.kind !== "travel") D.ghosts.push({ ...g, kind: "add", lat: +d.lat, lng: +d.lng, date: d.date || null });
      else if (s.type === "edit_event" && hasCoords(d) && (d.lat !== b.lat || d.lng !== b.lng)) {
        const cur = D.eventById[s.targetId], from = hasCoords(cur) ? cur : hasCoords(b) ? b : null;
        D.ghosts.push({ ...g, kind: "move", lat: +d.lat, lng: +d.lng, date: d.date || cur?.date || b.date || null, from: from ? [+from.lng, +from.lat] : null });
      } else if (s.type === "hotel" && hasCoords(d)) D.ghosts.push({ ...g, kind: "hotel", lat: +d.lat, lng: +d.lng, date: null });
      else if (s.type === "add_stop" && hasCoords(d)) D.ghosts.push({ ...g, kind: "stop", lat: +d.lat, lng: +d.lng, date: null });
    });
  }
  const isPicked = (h) => !!h && stayOf(h.stayId)?.hotel?.name === h.name;
  const pickFor = (stayId) => D.hotels.find((h) => h.stayId === stayId && isPicked(h)) || null;

  function hotelPasses(h) {
    const f = state.filters;
    if (f.picked && !isPicked(h)) return false;
    if (f.max && (h.pn == null || h.pn > +f.max)) return false;
    if (f.stars && !(h.stars >= +f.stars)) return false;
    if (f.refundable && h.refundable !== true) return false;
    if (f.edit && !h.theEdit) return false;
    if (f.credit && !h.selectHotelCredit) return false;
    if (f.boost && !h.pointsBoost) return false;
    return true;
  }
  function sortHotels(list) {
    const by = {
      price: (a, b) => (a.pn ?? 1e9) - (b.pn ?? 1e9),
      stars: (a, b) => (b.stars ?? 0) - (a.stars ?? 0) || (a.pn ?? 1e9) - (b.pn ?? 1e9),
      rank: (a, b) => a.rank - b.rank,
      dist: (a, b) => a.dist - b.dist,
    }[state.filters.sort];
    return [...list].sort((a, b) => isPicked(b) - isPicked(a) || by(a, b));
  }

  // ───────────── GeoJSON ─────────────
  const fc = (features) => ({ type: "FeatureCollection", features });
  const pt = (ll, properties, id) => ({ type: "Feature", ...(id != null ? { id } : {}), properties, geometry: { type: "Point", coordinates: ll } });
  function arc(a, b, n = 64) {
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], dx = b[0] - a[0], dy = b[1] - a[1], k = 0.2;
    let c = [mid[0] - dy * k, mid[1] + dx * k];
    if ((c[1] - mid[1]) * (mid[1] >= 0 ? 1 : -1) < 0) c = [mid[0] + dy * k, mid[1] - dx * k]; // bow toward the pole, like great circles
    const pts = [];
    for (let i = 0; i <= n; i++) { const t = i / n; pts.push([(1 - t) ** 2 * a[0] + 2 * (1 - t) * t * c[0] + t * t * b[0], (1 - t) ** 2 * a[1] + 2 * (1 - t) * t * c[1] + t * t * b[1]]); }
    return pts;
  }
  // Shift b's longitude by ±360 so the line takes the short way across the antimeridian
  const unwrap = (a, b) => (b[0] - a[0] > 180 ? [b[0] - 360, b[1]] : a[0] - b[0] > 180 ? [b[0] + 360, b[1]] : b);
  function routesGeoJSON() {
    return fc(D.legs.map((e, i) => {
      const a = [e.from.lng, e.from.lat], b = unwrap(a, [e.to.lng, e.to.lat]);
      return { type: "Feature", id: i, properties: { i, id: e.id, mode: modeClass(e.mode), icon: "m-" + modeClass(e.mode) }, geometry: { type: "LineString", coordinates: e.mode === "flight" ? arc(a, b) : [a, b] } };
    }));
  }
  function routeMidsGeoJSON() {
    return fc(D.legs.map((e, i) => {
      const a = [e.from.lng, e.from.lat], b = unwrap(a, [e.to.lng, e.to.lat]);
      const c = e.mode === "flight" ? arc(a, b, 2)[1] : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      return pt(c, { i, id: e.id, icon: "m-" + modeClass(e.mode) }, i);
    }));
  }
  function actsGeoJSON() {
    return fc(D.events.map((e) => pt([e.lng, e.lat], { id: e.id, title: e.title, color: App.q.colorOf(plan, e), stayColor: stayOf(e.stayId)?.color || App.q.colorOf(plan, e), date: e.date || "", meal: e.kind === "meal", opt: !!e.optional, rm: (D.tidx[e.id] || []).some((s) => s.type === "remove_event" && sugVisible(s)) })));
  }
  function sugLinesGeoJSON() {
    return fc(D.ghosts.filter((g) => g.kind === "move" && g.from && sugVisible(g.s)).map((g) => ({ type: "Feature", properties: { color: mColor(authorOf(g.s)), date: g.date || "" }, geometry: { type: "LineString", coordinates: [g.from, [g.lng, g.lat]] } })));
  }
  function guideGeoJSON() {
    return fc(D.guide.filter((g) => !g.inPlan).map((g) => pt([g.lng, g.lat], { id: g.id, name: g.name, food: !!g.food, color: stayOf(g.stayId)?.color || "#5f6368" })));
  }
  function hotelsGeoJSON() {
    return fc(D.hotels.filter((h) => hasCoords(h) && hotelPasses(h)).map((h) => {
      const sel = state.selectedHotel === h.id, pk = isPicked(h);
      const sg = !sel && !pk && state.layers.sug ? hotelSugs(h).find(sugVisible) : null, sc = sg ? mColor(authorOf(sg)) : null;
      const pill = sel ? "pill-sel" : pk ? "pill-picked" : sc ? ensureSugPill(sc) : h.theEdit ? "pill-edit" : h.selectHotelCredit ? "pill-credit" : "pill";
      const label = (pk ? "★ " : sc ? "● " : h.theEdit ? "✦ " : "") + (h.pn != null ? U.money(h.pn) : h.points ? Math.round(h.points / 1000) + "k pts" : pk ? "Your hotel" : "?");
      const sortKey = sel ? -3 : pk ? -2 : sc ? -1.5 : h.theEdit || h.selectHotelCredit ? -1 : h.pn ?? 9999;
      return pt([h.lng, h.lat], { id: h.id, pill, label, sortKey, ...(sc ? { sc } : {}) });
    }));
  }
  const setData = (id, data) => map?.getSource(id)?.setData(data);
  function refreshHotels() { if (ready) setData("hotels", hotelsGeoJSON()); }
  function pushSources() {
    if (!ready) return;
    setData("routes", routesGeoJSON()); setData("route-mid", routeMidsGeoJSON());
    setData("acts", actsGeoJSON()); setData("guide", guideGeoJSON()); refreshHotels();
    setData("sug-lines", sugLinesGeoJSON()); buildSugMarkers();
    applyLayerVisibility(); applyDay();
  }
  /** Re-draw only the suggestion overlays (after toggling visibility). */
  function pushSugs() {
    if (!ready) return;
    setData("acts", actsGeoJSON()); setData("sug-lines", sugLinesGeoJSON()); refreshHotels(); buildSugMarkers(); applyDay();
  }
  /** Price-pill image with a border in a person's color (for hotels someone suggested). */
  function ensureSugPill(color) {
    const name = "pill-sug-" + String(color).replace(/[^a-z0-9]/gi, "");
    if (map && ready && !map.hasImage(name)) map.addImage(name, ...makePill("#ffffff", color, 2.25));
    return name;
  }

  // ───────────── Map setup ─────────────
  function initMap() {
    if (!window.maplibregl) { mapEl.innerHTML = `<div class="mp-offline"><div class="big">🗺️</div><b>The map couldn't load</b><p class="tb-muted">Check your internet connection and reload. Everything else still works.</p></div>`; return; }
    map = new maplibregl.Map({ container: mapEl, style: STYLE_URL, center: WORLD.center, zoom: WORLD.zoom, attributionControl: { compact: true }, fadeDuration: 150 });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");
    map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false }), "bottom-right");
    map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-left");
    map.on("error", () => { /* tile/network errors are non-fatal */ });
    hoverPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 14, maxWidth: "360px", className: "mp-tip" });
    card = new maplibregl.Popup({ closeButton: true, closeOnClick: false, offset: 18, maxWidth: "340px", className: "mp-card", focusAfterOpen: false });
    card.on("close", () => { state.cardKind = state.cardId = null; if (state.selectedHotel && state.view?.type !== "hotel") { state.selectedHotel = null; refreshHotels(); } });
    map.on("load", onLoad);
  }

  function englishLabels() {
    const field = ["coalesce", ["get", "name:en"], ["get", "name_en"], ["get", "name:latin"], ["get", "name"]];
    for (const l of map.getStyle().layers) {
      if (l.type !== "symbol") continue;
      const tf = map.getLayoutProperty(l.id, "text-field");
      if (tf != null && JSON.stringify(tf).includes("name")) { try { map.setLayoutProperty(l.id, "text-field", field); } catch (e) { /* ignore */ } }
    }
  }
  function canvasImg(w, h, draw, pr = 2) {
    const c = document.createElement("canvas"); c.width = w * pr; c.height = h * pr;
    const g = c.getContext("2d"); g.scale(pr, pr); draw(g);
    return { img: g.getImageData(0, 0, w * pr, h * pr), pr };
  }
  function makePill(fill, stroke, lw = 1.25) {
    const w = 48, h = 30, r = 12, ins = 3;
    const { img, pr } = canvasImg(w, h, (g) => {
      g.shadowColor = "rgba(0,0,0,.3)"; g.shadowBlur = 3; g.shadowOffsetY = 1;
      g.beginPath(); g.roundRect(ins, ins, w - ins * 2, h - ins * 2, r); g.fillStyle = fill; g.fill();
      g.shadowColor = "transparent"; g.lineWidth = lw; g.strokeStyle = stroke; g.stroke();
    });
    return [img, { pixelRatio: pr, stretchX: [[(r + ins) * pr, (w - r - ins) * pr]], stretchY: [[(h / 2 - 1) * pr, (h / 2 + 1) * pr]], content: [(ins + 6) * pr, (ins + 3) * pr, (w - ins - 6) * pr, (h - ins - 3) * pr] }];
  }
  function makeBadge(size, fill, stroke, glyph, glyphColor = "#fff", glyphSize = 0.55) {
    const { img, pr } = canvasImg(size, size, (g) => {
      const r = size / 2 - 2;
      g.shadowColor = "rgba(0,0,0,.35)"; g.shadowBlur = 2.5; g.shadowOffsetY = 1;
      g.beginPath(); g.arc(size / 2, size / 2, r, 0, Math.PI * 2); g.fillStyle = fill; g.fill();
      g.shadowColor = "transparent"; g.lineWidth = 2; g.strokeStyle = stroke; g.stroke();
      g.font = `${Math.round(size * glyphSize)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
      g.textAlign = "center"; g.textBaseline = "middle"; g.fillStyle = glyphColor;
      g.fillText(glyph, size / 2, size / 2 + 1);
    });
    return [img, { pixelRatio: pr }];
  }

  function onLoad() {
    englishLabels();
    const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
    map.addSource("sat", { type: "raster", tiles: [SAT_TILES], tileSize: 256, maxzoom: 19, attribution: "Imagery © Esri" });
    map.addLayer({ id: "sat", type: "raster", source: "sat", layout: { visibility: state.satellite ? "visible" : "none" } }, firstSymbol);
    [["pill", "#ffffff", "#5f6368"], ["pill-edit", "#fef7e0", "#b06000"], ["pill-credit", "#f3e8fd", "#7b1fa2"], ["pill-picked", "#d93025", "#d93025"], ["pill-sel", "#1a73e8", "#1a73e8"]]
      .forEach(([n, f, s]) => map.addImage(n, ...makePill(f, s)));
    map.addImage("meal", ...makeBadge(26, "#e37400", "#fff", "🍴", "#fff", 0.5));
    map.addImage("g-place", ...makeBadge(24, "#fff", "#9334e6", "★", "#9334e6", 0.6));
    map.addImage("g-food", ...makeBadge(24, "#fff", "#e37400", "🍴", "#e37400", 0.5));
    map.addImage("m-train", ...makeBadge(28, "#fff", "#1a73e8", "🚄", "#000", 0.5));
    map.addImage("m-flight", ...makeBadge(28, "#fff", "#3c4043", "✈️", "#000", 0.5));
    map.addImage("m-car", ...makeBadge(28, "#fff", "#80868b", "🚗", "#000", 0.5));

    const empty = fc([]);
    ["routes", "route-mid", "acts", "guide", "hotels", "sug-lines"].forEach((id) => map.addSource(id, { type: "geojson", data: empty }));

    // Routes
    map.addLayer({ id: "route-casing", type: "line", source: "routes", filter: ["!=", ["get", "mode"], "flight"], layout: { "line-cap": "round" }, paint: { "line-color": "#fff", "line-width": ["interpolate", ["linear"], ["zoom"], 3, 6, 10, 10] } });
    [["train", "#1a73e8", null], ["flight", "#3c4043", [2, 2]], ["car", "#80868b", [0.6, 1.6]]].forEach(([mode, color, dash]) => {
      const paint = { "line-color": ["case", ["boolean", ["feature-state", "hover"], false], "#174ea6", color], "line-width": ["interpolate", ["linear"], ["zoom"], 3, mode === "flight" ? 2.5 : 3.5, 10, 6] };
      if (dash) paint["line-dasharray"] = dash;
      map.addLayer({ id: "route-" + mode, type: "line", source: "routes", filter: ["==", ["get", "mode"], mode], layout: { "line-cap": "round", "line-join": "round" }, paint });
    });
    map.addLayer({ id: "route-hit", type: "line", source: "routes", paint: { "line-width": 18, "line-opacity": 0 } });
    map.addLayer({ id: "route-mid", type: "symbol", source: "route-mid", minzoom: 3.5, layout: { "icon-image": ["get", "icon"], "icon-size": ["interpolate", ["linear"], ["zoom"], 3.5, 0.75, 8, 1], "icon-allow-overlap": false } });

    // Guide picks
    map.addLayer({ id: "guide", type: "symbol", source: "guide", minzoom: 8.5, layout: { "icon-image": ["case", ["get", "food"], "g-food", "g-place"], "icon-size": ["interpolate", ["linear"], ["zoom"], 8.5, 0.7, 14, 1], "icon-allow-overlap": true } });
    map.addLayer({ id: "guide-label", type: "symbol", source: "guide", minzoom: 13, layout: { "text-field": ["get", "name"], "text-size": 11.5, "text-offset": [0, 1.2], "text-anchor": "top", "text-font": ["Noto Sans Italic"], "text-optional": true, "text-max-width": 9 }, paint: { "text-color": "#5f6368", "text-halo-color": "#fff", "text-halo-width": 1.6 } });

    // Hotels (symbol layer with collision, like Google Maps price pills)
    map.addLayer({ id: "hotel-dots", type: "circle", source: "hotels", minzoom: HOTEL_MINZOOM, paint: { "circle-radius": 2.5, "circle-color": "#5f6368", "circle-opacity": 0.55 } });
    map.addLayer({ id: "hotels", type: "symbol", source: "hotels", minzoom: HOTEL_MINZOOM, layout: {
      "icon-image": ["get", "pill"], "icon-text-fit": "both", "icon-text-fit-padding": [2, 6, 2, 6],
      "text-field": ["get", "label"], "text-size": 12.5, "text-font": ["Noto Sans Bold"], "symbol-sort-key": ["get", "sortKey"], "icon-padding": 1,
    }, paint: {
      "text-color": ["case", ["has", "sc"], ["get", "sc"], ["match", ["get", "pill"], "pill-picked", "#fff", "pill-sel", "#fff", "pill-edit", "#b06000", "pill-credit", "#7b1fa2", "#202124"]],
      "icon-opacity": ["interpolate", ["linear"], ["zoom"], HOTEL_MINZOOM, 0, HOTEL_MINZOOM + 0.4, 1],
      "text-opacity": ["interpolate", ["linear"], ["zoom"], HOTEL_MINZOOM, 0, HOTEL_MINZOOM + 0.4, 1],
    } });

    // Suggested moves: dashed line from where an item is to where someone suggests moving it
    map.addLayer({ id: "sug-lines", type: "line", source: "sug-lines", minzoom: 6, layout: { "line-cap": "round" }, paint: { "line-color": ["get", "color"], "line-width": 2.5, "line-dasharray": [1.5, 1.5], "line-opacity": 0.85 } });
    // Plan events (above hotels so your plans stay visible)
    map.addLayer({ id: "acts", type: "circle", source: "acts", minzoom: 6, filter: ["!", ["get", "meal"]], paint: {
      "circle-radius": 7, "circle-color": ["get", "stayColor"], "circle-stroke-color": ["case", ["get", "rm"], "#d93025", ["get", "opt"], "#dadce0", "#fff"], "circle-stroke-width": 2.5,
    } });
    map.addLayer({ id: "acts-meal", type: "symbol", source: "acts", minzoom: 6, filter: ["get", "meal"], layout: { "icon-image": "meal", "icon-allow-overlap": true, "icon-size": 0.85 } });
    const labelLayout = { "text-field": ["get", "title"], "text-size": 12, "text-offset": [0, 1.1], "text-anchor": "top", "text-font": ["Noto Sans Bold"], "text-optional": true, "text-max-width": 10 };
    const labelPaint = { "text-color": "#3c4043", "text-halo-color": "#fff", "text-halo-width": 1.8 };
    map.addLayer({ id: "acts-label", type: "symbol", source: "acts", minzoom: 12, layout: labelLayout, paint: labelPaint });
    map.addLayer({ id: "acts-day-label", type: "symbol", source: "acts", minzoom: 8, filter: ["==", ["get", "date"], "-"], layout: { ...labelLayout, "text-size": 12.5 }, paint: { ...labelPaint, "text-color": "#202124" } });

    wireMapEvents();
    ready = true;
    pushSources();
    buildMarkers();
    updateZoomUi();
    if (pendingFocus) { const f = pendingFocus; pendingFocus = null; f(); }
    else if (pendingArgs) { const a = pendingArgs; pendingArgs = null; applyArgs(a); }
    else fitPlan(0);
  }

  // ───────────── Markers ─────────────
  function buildMarkers() {
    if (!ready) return;
    Object.values(stayMarkers).forEach((m) => m.remove()); stayMarkers = {};
    originMarker?.remove(); originMarker = null;
    if (!plan) return;
    if (hasCoords(plan.origin)) {
      const el = U.h(`<div class="mp-startpin" role="img" aria-label="Start: ${esc(plan.origin.name)}"></div>`);
      originMarker = new maplibregl.Marker({ element: el }).setLngLat([plan.origin.lng, plan.origin.lat]).addTo(map);
      el.addEventListener("mouseenter", () => {
        const first = D.legs[0];
        tip([plan.origin.lng, plan.origin.lat], `<div class="pp"><h4>Start · ${esc(plan.origin.name)}</h4><div class="s">${esc(U.fmtDay(plan.startDate))}${first ? " · " + esc(first.title) : ""}</div></div>`, 12);
      });
      el.addEventListener("mouseleave", hideTip);
    }
    plan.stays.forEach((s, i) => {
      if (!hasCoords(s)) return;
      const wrap = U.h(`<div class="mp-pinwrap" data-stay-pin="${esc(s.id)}"><button class="mp-pin" style="background:${esc(s.color)}" aria-label="${esc(`Stop ${i + 1}: ${s.name}`)}"><span>${i + 1}</span></button><div class="mp-pinlbl">${esc(cityName(s))}</div></div>`);
      const pin = $(".mp-pin", wrap);
      stayMarkers[s.id] = new maplibregl.Marker({ element: wrap, anchor: "bottom", offset: [0, 0] }).setLngLat([s.lng, s.lat]).addTo(map);
      pin.addEventListener("mouseenter", () => { stayTip(s, i); $$(`[data-hover-stay="${CSS.escape(s.id)}"]`, root).forEach((x) => x.classList.add("hl")); });
      pin.addEventListener("mouseleave", () => { hideTip(); $$(`[data-hover-stay].hl`, root).forEach((x) => x.classList.remove("hl")); });
      pin.addEventListener("click", (e) => { e.stopPropagation(); hideTip(); openStay(s.id); });
    });
    highlightStayPin();
  }
  function highlightStayPin() {
    const id = state.view?.type === "stay" ? state.view.id : null;
    Object.entries(stayMarkers).forEach(([sid, m]) => m.getElement().classList.toggle("on", sid === id));
  }
  function stayTip(s, i) {
    const p = pickFor(s.id), img = stayImg(s), n = nightsOf(s);
    const evs = plan.events.filter((e) => e.stayId === s.id && e.kind !== "travel").length;
    tip([s.lng, s.lat], `<div class="pp">${img ? `<img class="pp-img" src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ""}<h4>${i + 1}. ${esc(s.name)}</h4>
      <div class="s">${s.checkin ? `${esc(U.fmtDay(s.checkin))} → ${esc(U.fmtDay(s.checkout))} · ${plural(n, "night")}` : "Dates not set"}</div>
      <div class="s">${evs ? plural(evs, "plan") : "No plans yet"}${p ? " · ★ " + esc(p.name) : ""}</div></div>`, [0, -46]);
  }

  // ───────────── Suggestion overlays (ghost pins + badges on existing dots) ─────────────
  let sugMarkers = [];
  const GHOST_BADGE = { add: "＋", move: "↦", hotel: "🏨", stop: "🛏" };
  const GHOST_TAG = { add: "Suggested", move: "Suggested move", hotel: "Suggested hotel", stop: "Suggested stop" };
  function buildSugMarkers() {
    sugMarkers.forEach((m) => m.remove()); sugMarkers = [];
    if (!ready || !plan || !G()) return;
    D.ghosts.forEach((g) => {
      if (!sugVisible(g.s)) return;
      const a = authorOf(g.s), c = mColor(a), t = G().tally(plan, g.s);
      const label = `${who(a)} ${SUG_VERB[g.s.type]} ${g.title}`;
      const el = U.h(`<div class="mp-ghost ${g.kind === "stop" ? "always" : ""}" style="--c:${esc(c)}" data-sug="${esc(g.s.id)}" data-date="${esc(g.date || "")}">
        <button class="mp-ghost-pin" aria-label="${esc(label)}">${av(a, 26)}<span class="mp-ghost-b" aria-hidden="true">${GHOST_BADGE[g.kind]}</span></button>
        <div class="mp-ghost-lbl"><span>${esc(GHOST_TAG[g.kind])}</span>${esc(g.title)}${t.up > 1 ? ` · 👍${t.up}` : ""}</div></div>`);
      const pin = $(".mp-ghost-pin", el);
      pin.addEventListener("mouseenter", () => tip([g.lng, g.lat], sugTipHtml(g.s), [0, -40]));
      pin.addEventListener("mouseleave", hideTip);
      pin.addEventListener("click", (e) => { e.stopPropagation(); showSugCard(g.s.id); });
      sugMarkers.push(new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([g.lng, g.lat]).addTo(map));
    });
    // Pending changes / proposed removals on existing plan dots
    Object.entries(D.tidx).forEach(([tid, list]) => {
      const e = D.eventById[tid]; if (!e || !hasCoords(e) || e.kind === "travel") return;
      const vis = list.filter((s) => /event/.test(s.type) && sugVisible(s)); if (!vis.length) return;
      const rm = vis.find((s) => s.type === "remove_event"), lead = rm || vis[0], a = authorOf(lead);
      const what = vis.map((s) => `${who(authorOf(s))} ${SUG_VERB[s.type]} this`).join("; ");
      const el = U.h(`<div class="mp-sugbadge-wrap" data-date="${esc(e.date || "")}"><button class="mp-sugbadge ${rm ? "rm" : ""}" style="--c:${esc(mColor(a))}" aria-label="${esc(`${e.title}: ${what}`)}">${av(a, 16)}<span>${rm ? "✕" : "✎"}</span>${vis.length > 1 ? `<b>${vis.length}</b>` : ""}</button></div>`);
      const b = $(".mp-sugbadge", el);
      b.addEventListener("mouseenter", () => tip([e.lng, e.lat], vis.length === 1 ? sugTipHtml(vis[0]) : `<div class="pp"><h4>${esc(e.title)}</h4>${vis.map((s) => `<div class="s">${esc(who(authorOf(s)))} ${esc(SUG_VERB[s.type])} it</div>`).join("")}<div class="s hint">Click to review</div></div>`, [10, -16]));
      b.addEventListener("mouseleave", hideTip);
      b.addEventListener("click", (ev) => { ev.stopPropagation(); showSugCard(vis[0].id, { list: vis.map((s) => s.id) }); });
      sugMarkers.push(new maplibregl.Marker({ element: el, anchor: "bottom-left", offset: [4, -4] }).setLngLat([e.lng, e.lat]).addTo(map));
    });
    applySugDay();
  }
  function applySugDay() {
    const d = state.day;
    sugMarkers.forEach((m) => { const el = m.getElement(); el.classList.toggle("dim", !!d && !!el.dataset.date && el.dataset.date !== d); });
  }
  function sugTipHtml(s) {
    const a = authorOf(s), d = G().describe(plan, s), t = G().tally(plan, s);
    return `<div class="pp mp-sugtip" style="--c:${esc(mColor(a))}"><div class="who">${av(a, 20)}<span><b>${esc(who(a))}</b> ${esc(SUG_VERB[s.type])}</span></div><h4>${esc(sugSubject(s))}</h4>${d.detail ? `<div class="s">${esc(d.detail)}</div>` : ""}<div class="s hint">👍 ${t.up}${t.down ? ` · 👎 ${t.down}` : ""} · click to vote or discuss</div></div>`;
  }
  /** Where to anchor a suggestion's card on the map (null if it has no place). */
  function sugLngLat(s) {
    const g = D.ghosts.find((x) => x.s.id === s.id); if (g) return { ll: [g.lng, g.lat], ghost: true };
    const e = D.eventById[s.targetId]; if (hasCoords(e)) return { ll: [e.lng, e.lat], ghost: false };
    const st = stayOf(s.targetId); if (hasCoords(st)) return { ll: [st.lng, st.lat], ghost: false };
    const d = s.data || {}; if (hasCoords(d)) return { ll: [d.lng, d.lat], ghost: false };
    return null;
  }
  function sugCardHtml(s, list) {
    const a = authorOf(s), c = mColor(a), d = G().describe(plan, s), t = G().tally(plan, s), me = meId(), mine = s.votes?.[me] || 0;
    const ups = upVoters(s), nc = (s.comments || []).length, isAuthor = s.authorId === me;
    const others = (list || []).filter((id) => id !== s.id && D.sugById[id]);
    const ago = s.createdAt ? timeAgo(s.createdAt) : "";
    return `<div class="mp-sgc" style="--c:${esc(c)}">
      <div class="mp-sgc-head">${av(a, 36)}<div class="grow"><div class="k"><b>${esc(isAuthor ? "You" : who(a))}</b> ${esc(isAuthor ? SUG_VERB[s.type].replace(/^suggests/, "suggested").replace(/^has/, "had") : SUG_VERB[s.type])}${ago ? ` · ${esc(ago)}` : ""}</div><div class="n">${esc(sugSubject(s))}</div></div></div>
      <div class="bc-body">
        ${d.diff?.length ? `<div class="mp-sgc-diff">${d.diff.map((x) => `<div><span class="l">${esc(x.label)}</span><s>${esc(x.from)}</s><span class="arr">→</span><b>${esc(x.to)}</b></div>`).join("")}</div>` : d.detail ? `<div class="bc-sub">${esc(d.detail)}</div>` : ""}
        ${s.type === "remove_event" ? `<div class="bc-sub">Would be removed from the plan.</div>` : ""}
        ${s.message ? `<p class="mp-sgc-why">“${esc(s.message)}”</p>` : ""}
        <div class="mp-sgc-votes">
          <button class="mp-vote ${mine > 0 ? "on" : ""}" data-do="sugVote" data-arg="${esc(s.id)}|1" aria-pressed="${mine > 0}" title="I'm in">👍 <b>${t.up}</b></button>
          <button class="mp-vote down ${mine < 0 ? "on" : ""}" data-do="sugVote" data-arg="${esc(s.id)}|-1" aria-pressed="${mine < 0}" title="Not for me">👎 <b>${t.down}</b></button>
          <span class="grow tb-small tb-muted">${t.majority ? "Most of the group is in" : `${t.up} of ${t.members} in favor`}</span>${ups.length ? G().avatarStack(plan, ups, 20, 4) : ""}
        </div>
        <div class="mp-sgc-acts">
          <button class="tb-btn sm primary" data-do="sugAccept" data-arg="${esc(s.id)}">Accept</button>
          <button class="tb-btn sm" data-do="sugDecline" data-arg="${esc(s.id)}">${isAuthor ? "Withdraw" : "Not now"}</button>
          <button class="tb-btn sm ghost" data-do="sugDiscuss" data-arg="${esc(s.id)}">💬 Discuss${nc ? ` · ${nc}` : ""}</button>
        </div>
        ${others.length ? `<div class="mp-sgc-more">${others.map((id) => { const o = D.sugById[id], oa = authorOf(o); return `<button class="mp-link" data-do="sugCard" data-arg="${esc(id)}|${esc(list.join(","))}">${av(oa, 16)} ${esc(who(oa))} ${esc(SUG_VERB[o.type])} this →</button>`; }).join("")}</div>` : ""}
      </div></div>`;
  }
  function timeAgo(iso) {
    const m = Math.round((Date.now() - new Date(iso)) / 60000);
    if (!(m >= 0)) return "";
    if (m < 1) return "just now"; if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60); if (h < 24) return `${h}h ago`;
    const dd = Math.round(h / 24); return dd < 14 ? `${dd}d ago` : U.fmtDate(iso.slice(0, 10));
  }
  function showSugCard(id, { list, fly = false } = {}) {
    const s = D.sugById[id]; if (!s) return;
    const where = sugLngLat(s);
    if (!where || !map) return openDiscuss(id);
    if (fly) flyTo(where.ll, 13);
    showCard(where.ll, sugCardHtml(s, list), { kind: "sug", id, list, offset: where.ghost ? [0, -44] : 14 });
  }
  function openDiscuss(id) {
    card?.remove();
    if (App.groupHub?.openSuggestion) App.groupHub.openSuggestion(id);
    else App.router.go("group", "suggestions", id);
  }
  /** Re-render an open card after the plan changed (votes, picks, mode). */
  function refreshCard() {
    if (!card?.isOpen() || !state.cardKind) return;
    if (state.cardKind === "sug") { const s = D.sugById[state.cardId]; if (!s) return card.remove(); card.setHTML(sugCardHtml(s, state.cardList)); }
    else if (state.cardKind === "hotel") { const h = D.hotelById[state.cardId]; if (!h) return card.remove(); card.setHTML(hotelCardHtml(h)); }
  }

  // ───────────── Popups ─────────────
  function tip(ll, html, offset = 14) { if (!hoverPopup || card?.isOpen()) return; hoverPopup.setOffset(offset).setLngLat(ll).setHTML(html).addTo(map); }
  function hideTip() { hoverPopup?.remove(); }
  function showCard(ll, html, { kind = null, id = null, list = null, offset = 18 } = {}) {
    hideTip();
    card.setOffset(offset).setLngLat(ll).setHTML(html).addTo(map);
    state.cardKind = kind; state.cardId = id; state.cardList = list; // after addTo (re-adding fires "close")
  }

  function carousel(imgs, height = 200) {
    imgs = [...new Set((imgs || []).filter(Boolean))];
    if (!imgs.length) return "";
    return `<div class="mp-car-wrap"><div class="mp-car" style="height:${height}px">${imgs.map((u, i) => `<img src="${esc(u)}" ${i ? 'loading="lazy"' : ""} alt="" referrerpolicy="no-referrer">`).join("")}</div>${imgs.length > 1 ? `<button class="mp-car-btn prev" data-car="-1" aria-label="Previous photo">‹</button><button class="mp-car-btn next" data-car="1" aria-label="Next photo">›</button><div class="mp-car-count">1 / ${imgs.length}</div>` : ""}</div>`;
  }
  const thumb = (u, cls = "mp-thumb", ph = "") => {
    const list = (Array.isArray(u) ? u : [u]).filter(Boolean);
    return list.length ? `<img class="${cls}" src="${esc(list[0])}" data-alt="${esc(JSON.stringify(list.slice(1, 4)))}" loading="lazy" alt="" referrerpolicy="no-referrer">` : `<div class="${cls} ph">${ph}</div>`;
  };
  const ext = (href, label, cls = "", note = "") => `<a class="mp-bk ${cls}" href="${esc(href)}" target="_blank" rel="noopener"><span>${label}</span>${note ? `<span class="note">${note}</span>` : "<span>↗</span>"}</a>`;

  // ───────────── Booking links ─────────────
  function bookingUrl(q, s) {
    const adults = Math.max(1, Math.ceil((plan?.people || 2) / (plan?.rooms || 1)));
    return `https://www.booking.com/searchresults.html?ss=${enc(q)}${s?.checkin ? `&checkin=${s.checkin}&checkout=${s.checkout}` : ""}&group_adults=${adults}&no_rooms=1&group_children=0&selected_currency=USD`;
  }
  function hotelLinks(h) {
    const s = stayOf(h.stayId), q = `${h.name} ${cityName(s)}`;
    return {
      chase: h.url || App.data.hotels[s?.dataKey]?.searchUrl || CHASE, chaseDirect: !!h.url,
      booking: bookingUrl(q, s), google: `https://www.google.com/travel/search?q=${enc(q)}`,
      maps: `https://www.google.com/maps/search/?api=1&query=${enc(q)}`,
    };
  }
  function staySearchLinks(s) {
    const c = cityName(s);
    const air = `https://www.airbnb.com/s/${enc(c)}/homes?adults=${plan.people}${s.checkin ? `&checkin=${s.checkin}&checkout=${s.checkout}` : ""}`;
    return [
      ["Chase Travel", App.data.hotels[s.dataKey]?.searchUrl || CHASE, "main", "8x points ↗"],
      ["Booking.com", `https://www.booking.com/searchresults.html?ss=${enc(c)}${s.checkin ? `&checkin=${s.checkin}&checkout=${s.checkout}` : ""}&group_adults=${plan.people}&no_rooms=${plan.rooms}&group_children=0&selected_currency=USD`],
      ["Google Hotels", `https://www.google.com/travel/search?q=${enc("hotels in " + c)}`],
      ["Airbnb", air],
    ];
  }
  const iata = (name) => (String(name || "").match(/\(([A-Z]{3})\)/) || [])[1] || null;
  function legLinks(e) {
    const out = [], from = e.from?.name || "", to = e.to?.name || "", date = e.date || "";
    (e.links || []).forEach((l) => l?.url && out.push([l.label || "Link", l.url]));
    const has = (re) => out.some(([, u]) => re.test(u));
    if (e.mode === "train" || e.mode === "metro") {
      if (plan.seed && !/12306/.test(JSON.stringify(out))) out.push(["12306 (official China Railway)", "https://www.12306.cn/en/index.html"]);
      if (!has(/trip\.com/)) out.push(["Trip.com trains", "https://www.trip.com/trains/"]);
      out.push(["Rome2Rio · all options", `https://www.rome2rio.com/map/${enc(from)}/${enc(to)}`]);
    } else if (e.mode === "flight") {
      const a = iata(from), b = iata(to), A = (a || from), B = (b || to);
      const slug = (x) => String(x).toLowerCase().replace(/\(.*?\)/g, "").trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (!has(/kiwi\.com/)) out.push(["Kiwi.com", `https://www.kiwi.com/en/search/results/${a ? a.toLowerCase() : slug(from)}/${b ? b.toLowerCase() : slug(to)}/${date}/no-return`]);
      out.push(["Trip.com flights", a && b ? `https://www.trip.com/flights/showfarefirst?dcity=${a.toLowerCase()}&acity=${b.toLowerCase()}&ddate=${date}&triptype=ow&class=y&quantity=${plan.people}&nonstoponly=off&locale=en-US&curr=USD` : `https://www.trip.com/flights/`]);
      out.push(["Google Flights", `https://www.google.com/travel/flights?q=${enc(`Flights from ${A} to ${B} on ${date} one way ${plan.people} adults`)}`]);
      out.push(["Chase Travel (points)", CHASE]);
    } else {
      out.push(["Google Maps directions", `https://www.google.com/maps/dir/?api=1&origin=${e.from.lat},${e.from.lng}&destination=${e.to.lat},${e.to.lng}&travelmode=${e.mode === "walk" ? "walking" : e.mode === "bus" || e.mode === "ferry" ? "transit" : "driving"}`]);
      out.push(["Rome2Rio · all options", `https://www.rome2rio.com/map/${enc(from)}/${enc(to)}`]);
    }
    return out.map((x, i) => [x[0], x[1], i === 0 ? "main" : ""]);
  }
  const legLinksHtml = (e, cls = "mp-bk") => legLinks(e).map(([label, href, k]) => `<a class="${cls} ${k}" href="${esc(href)}" target="_blank" rel="noopener"><span>${esc(label)}</span><span>↗</span></a>`).join("");
  const legData = (e) => {
    if (!plan.seed || !e.date) return {};
    return { tr: e.mode === "train" ? (App.data.trains?.legs || []).find((x) => x.date === e.date) : null, fl: e.mode === "flight" ? (App.data.flights?.routes || []).find((x) => x.date === e.date) : null };
  };
  const costText = (c) => (c ? c.label || `${U.money(c.usd)}${c.perPerson ? " pp" : ""}` : "");

  // ───────────── Cards ─────────────
  function hotelChips(h) {
    return `${h.theEdit ? '<span class="tb-chip amber">✦ The Edit</span>' : ""}${h.selectHotelCredit ? '<span class="tb-chip purple">$250 credit brand</span>' : ""}${h.refundable === true ? '<span class="tb-chip green">Free cancellation</span>' : h.refundable === false ? '<span class="tb-chip red">Non-refundable</span>' : ""}${h.pointsBoost ? '<span class="tb-chip blue">⚡ Points Boost</span>' : ""}`;
  }
  function showHotelCard(h) { showCard([h.lng, h.lat], hotelCardHtml(h), { kind: "hotel", id: h.id }); }
  function hotelCardHtml(h) {
    const s = stayOf(h.stayId), L = hotelLinks(h), rooms = plan.rooms, n = Math.max(1, nightsOf(s)), pb = pickBtn(h, true);
    return `
      ${carousel(h.images, 190)}
      <div class="bc-head" style="background:${esc(s.color)}"><div class="k">${esc(cityName(s))}${s.checkin ? ` · ${esc(U.fmtDate(s.checkin))} – ${esc(U.fmtDate(s.checkout))}` : ""}</div><div class="n">${esc(h.name)}</div></div>
      <div class="bc-body">
        <div class="bc-sub">${h.stars ? `<span class="stars">${starStr(h.stars)}</span> ` : ""}${h.rating ? esc(h.rating) : ""}</div>
        ${h.pn != null ? `<div class="bc-price"><b>${U.money(h.pn)}</b><span class="bc-sub">night · ${U.money(h.total)} total (${plural(n, "night")}, 1 room)</span></div>
        <div class="bc-sub">${rooms} room${rooms > 1 ? "s" : ""}: ${U.money(h.total != null ? h.total * rooms : null)} · ${U.money(h.total != null ? (h.total * rooms) / plan.people : null)} per person</div>` : ""}
        ${hotelSugBadge(h) ? `<div class="mp-hsugrow">${hotelSugBadge(h)}</div>` : ""}
        <div class="bc-chips">${hotelChips(h)}</div>
        <div class="bc-book">
          ${ext(L.chase, L.chaseDirect ? "Book on Chase Travel" : "Open Chase Travel", "main", L.chaseDirect ? "sign in · 8x pts ↗" : "↗")}
          <div class="bc-row2">${ext(L.booking, "Booking.com")}${ext(L.google, "Google Hotels")}</div>
          <div class="bc-row2"><button class="mp-bk ${pb.sug ? "sug" : ""}" data-do="${pb.act}" data-arg="${esc(pb.arg)}" ${pb.disabled ? "disabled" : ""} style="${pb.c ? `--c:${esc(pb.c)}` : ""}">${esc(pb.label)}</button><button class="mp-bk" data-do="hotel" data-arg="${esc(h.id)}">Details</button></div>
        </div>
      </div>`;
  }
  /** "Bea's pick · 👍2" badge for a hotel someone suggested. */
  function hotelSugBadge(h, size = 18) {
    const list = hotelSugs(h); if (!list.length) return "";
    const s = list[0], a = authorOf(s), t = G().tally(plan, s), me = meId();
    return `<span class="mp-hsug" style="--c:${esc(mColor(a))}" data-do="sugCard" data-arg="${esc(s.id)}" role="button" tabindex="0" title="${esc(who(a))} suggested this hotel. Click to vote.">${av(a, size)}<span>${esc(s.authorId === me ? "Your pick" : who(a) + "'s pick")} · 👍${t.up}${list.length > 1 ? ` +${list.length - 1}` : ""}</span></span>`;
  }
  /** The main hotel action adapts to suggest mode and to existing suggestions. */
  function pickBtn(h, short = false) {
    const pk = isPicked(h), sg = hotelSugs(h)[0], a = sg && authorOf(sg), me = meId(), city = cityName(stayOf(h.stayId));
    if (suggesting()) {
      if (sg && sg.authorId === me) return { label: "✓ You suggested this", act: "sugCard", arg: sg.id, sug: true, c: mColor(a) };
      if (sg) return { label: sg.votes?.[me] > 0 ? `👍 You back ${who(a)}'s pick` : `👍 Back ${who(a)}'s pick`, act: "sugVote", arg: `${sg.id}|1`, sug: true, c: mColor(a) };
      const c = mColor(G().me(plan));
      return pk ? { label: "💡 Suggest removing", act: "pick", arg: h.id, sug: true, c } : { label: "💡 Suggest this hotel", act: "pick", arg: h.id, sug: true, c };
    }
    if (sg && !pk) return { label: `★ Accept ${who(a)}'s pick`, act: "sugAccept", arg: sg.id, primary: true };
    return pk ? { label: "✕ Remove pick", act: "pick", arg: h.id } : { label: short ? "★ Pick" : `★ Pick for ${city}`, act: "pick", arg: h.id, primary: true };
  }
  function showLegCard(e, ll) {
    const { tr, fl } = legData(e), color = modeColor(e.mode);
    const opts = (tr?.options || []).slice(0, 4).map((o) => `<div class="bc-opt"><span><span class="t">${esc(o.train)}</span> ${esc(o.depart)} → ${esc(o.arrive)}<div class="bc-sub">${esc(o.fromStation || "")} → ${esc(o.toStation || "")}${o.availability ? " · " + esc(o.availability) : ""}</div></span><b>${U.money(o.secondClassUsd)}</b></div>`).join("")
      || (fl?.options || []).slice(0, 4).map((o) => `<div class="bc-opt"><span><span class="t">${esc(o.airline)}</span> ${esc(o.depart)} → ${esc(o.arrive)}<div class="bc-sub">${esc(o.flights || "")} · ${o.stops ? plural(o.stops, "stop") : "Nonstop"}</div></span><b>${U.money(o.perPersonUsd)}</b></div>`).join("");
    const destStay = stayOf(e.stayId);
    const img = placeImg(destStay?.dataKey) || stayImg(destStay);
    const c = e.cost;
    showCard(ll || [(e.from.lng + e.to.lng) / 2, (e.from.lat + e.to.lat) / 2], `
      ${carousel([img], 140)}
      <div class="bc-head" style="background:${color}"><div class="k">${modeIcon(e.mode)} ${esc(U.fmtDay(e.date))}${e.start ? " · " + esc(U.fmtTimeRange(e.start, e.end)) : ""}</div><div class="n">${esc(e.title)}</div></div>
      <div class="bc-body">
        <div class="bc-sub">${esc(e.from.name)} → ${esc(e.to.name)}${e.start && e.end ? ` · ${esc(U.duration(e.start, e.end))}` : ""}</div>
        ${c?.usd ? `<div class="bc-price"><b>${esc(c.label || U.money(c.usd))}</b><span class="bc-sub">${c.perPerson ? `per person · ~${U.money(c.usd * plan.people)} for ${plan.people}` : "total"}</span></div>` : ""}
        ${tr?.onSale ? `<div class="bc-chips"><span class="tb-chip amber">${esc(tr.onSale)}</span></div>` : ""}
        ${opts ? `<div class="bc-opts">${opts}</div>` : ""}
        <div class="bc-book">${legLinksHtml(e)}<div class="bc-row2"><button class="mp-bk" data-do="evt" data-arg="${esc(e.id)}">Details</button><button class="mp-bk" data-do="editEvt" data-arg="${esc(e.id)}">Edit</button></div></div>
      </div>`);
  }
  function showGuideCard(g) {
    const s = stayOf(g.stayId), img = g.image || placeImg(g.name);
    showCard([g.lng, g.lat], `
      ${carousel([img], 160)}
      <div class="bc-head" style="background:${g.food ? "#e37400" : "#9334e6"}"><div class="k">${g.food ? "🍴 " + esc(g.cuisine || "Food") : "★ " + esc(g.category || "Guide pick")} · ${esc(cityName(s))}</div><div class="n">${esc(g.name)}${g.localName ? ` <span class="local">${esc(g.localName)}</span>` : ""}</div></div>
      <div class="bc-body">
        ${g.summary ? `<div class="bc-text">${esc(g.summary)}</div>` : ""}
        <div class="bc-sub" style="margin-top:6px">${[g.duration && "⏱ " + esc(g.duration), g.hours && "🕘 " + esc(g.hours), g.price && esc(g.price), g.priceUsd && "~" + U.money(g.priceUsd) + " pp"].filter(Boolean).join(" · ")}</div>
        <div class="bc-book">
          ${g.inPlan ? `<div class="bc-sub">✓ Already in your plan</div>` : `<button class="mp-bk main" data-do="guideAdd" data-arg="${esc(g.id)}"><span>＋ Add to plan</span><span>${esc(U.fmtDate(draftDate(s)))}</span></button>`}
          <div class="bc-row2"><button class="mp-bk" data-do="guide" data-arg="${esc(g.id)}">Details</button>${ext(`https://www.google.com/maps/search/?api=1&query=${enc(g.name + " " + cityName(s))}`, "Google Maps")}</div>
        </div>
      </div>`);
  }

  // ───────────── Map interaction ─────────────
  const LAYER_PRIORITY = ["acts-meal", "acts", "guide", "hotels", "route-mid", "route-hit"];
  function topFeature(point) {
    const layers = LAYER_PRIORITY.filter((l) => map.getLayer(l));
    const fs = map.queryRenderedFeatures(point, { layers });
    if (!fs.length) return null;
    fs.sort((a, b) => LAYER_PRIORITY.indexOf(a.layer.id) - LAYER_PRIORITY.indexOf(b.layer.id));
    return fs[0];
  }
  function wireMapEvents() {
    let hoverKey = null, hoverRoute = null;
    const setRouteHover = (i) => {
      if (hoverRoute === i) return;
      if (hoverRoute != null) map.setFeatureState({ source: "routes", id: hoverRoute }, { hover: false });
      hoverRoute = i;
      if (i != null) map.setFeatureState({ source: "routes", id: i }, { hover: true });
    };
    map.on("mousemove", (e) => {
      const f = topFeature(e.point);
      const key = f ? f.layer.id + ":" + (f.properties.id ?? f.properties.i) : null;
      map.getCanvas().style.cursor = f ? "pointer" : "";
      const isRoute = f && (f.layer.id === "route-hit" || f.layer.id === "route-mid");
      setRouteHover(isRoute ? f.properties.i : null);
      if (key === hoverKey) { if (isRoute && !card.isOpen()) hoverPopup.setLngLat(e.lngLat); return; }
      hoverKey = key;
      $$(".mp-row.hl[data-hover-hotel]", root).forEach((x) => x.classList.remove("hl"));
      if (!f) return hideTip();
      const id = f.properties.id;
      if (f.layer.id === "acts" || f.layer.id === "acts-meal") eventTip(D.eventById[id]);
      else if (f.layer.id === "guide") { const g = D.guideById[id]; tip([g.lng, g.lat], `<div class="pp"><h4>${g.food ? "🍴" : "★"} ${esc(g.name)}</h4><div class="s">${esc(g.food ? [g.cuisine, g.price, g.area].filter(Boolean).join(" · ") : g.whyGo || g.summary || "")}</div><div class="s hint">Guide pick · click for details</div></div>`); }
      else if (f.layer.id === "hotels") { const h = D.hotelById[id]; tip([h.lng, h.lat], hotelMini(h), 16); $(`.mp-row[data-hover-hotel="${CSS.escape(h.id)}"]`, root)?.classList.add("hl"); }
      else if (isRoute) { const l = D.legs[f.properties.i]; tip(e.lngLat, `<div class="pp"><h4>${modeIcon(l.mode)} ${esc(l.title)}</h4><div class="s">${esc(U.fmtDay(l.date))}${l.start ? " · " + esc(U.fmtTimeRange(l.start, l.end)) : ""}${l.cost ? " · " + esc(costText(l.cost)) : ""}</div><div class="s">${esc(l.from.name)} → ${esc(l.to.name)}</div></div>`, 12); }
    });
    map.getCanvas().addEventListener("mouseleave", () => { hoverKey = null; setRouteHover(null); hideTip(); });
    map.on("click", (e) => {
      const f = topFeature(e.point);
      if (!f) { card.remove(); return; }
      const id = f.properties.id;
      if (f.layer.id === "acts" || f.layer.id === "acts-meal") openEvent(id, { fly: false });
      else if (f.layer.id === "guide") showGuideCard(D.guideById[id]);
      else if (f.layer.id === "hotels") {
        const h = D.hotelById[id];
        state.selectedHotel = h.id; refreshHotels(); showHotelCard(h);
        if (state.view?.type === "hotel") openHotel(h.id, { fly: false });
      } else showLegCard(D.legs[f.properties.i], e.lngLat);
    });
    map.on("zoomend", updateZoomUi);
    let mt; map.on("moveend", () => { clearTimeout(mt); mt = setTimeout(() => { if (state.tab === "hotels" && !state.view) render(true); }, 150); });
    // Context menu (right-click / long-press)
    map.on("contextmenu", (e) => { e.preventDefault?.(); openCtx(e.lngLat, e.originalEvent.clientX, e.originalEvent.clientY); });
    let lp = null, lpStart = null;
    mapEl.addEventListener("touchstart", (ev) => {
      clearTimeout(lp);
      if (ev.touches.length !== 1) return;
      const t = ev.touches[0]; lpStart = [t.clientX, t.clientY];
      lp = setTimeout(() => { const r = mapEl.getBoundingClientRect(); openCtx(map.unproject([t.clientX - r.left, t.clientY - r.top]), t.clientX, t.clientY); }, 550);
    }, { passive: true });
    mapEl.addEventListener("touchmove", (ev) => { const t = ev.touches[0]; if (!lpStart || !t || Math.hypot(t.clientX - lpStart[0], t.clientY - lpStart[1]) > 10) clearTimeout(lp); }, { passive: true });
    ["touchend", "touchcancel"].forEach((n) => mapEl.addEventListener(n, () => clearTimeout(lp), { passive: true }));
  }
  function eventTip(e) {
    if (!e) return;
    const img = placeImg(e.location) || placeImg(e.title) || guidePlaceFor(e)?.image;
    tip([e.lng, e.lat], `<div class="pp">${img ? `<img class="pp-img sm" src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ""}<h4>${U.eventIcon(e)} ${esc(e.title)}</h4><div class="s">${e.date ? esc(U.fmtDay(e.date)) + " · " : "Unscheduled · "}${esc(U.fmtTimeRange(e.start, e.end))}${e.cost?.usd ? " · " + esc(costText(e.cost)) : ""}</div>${e.location && e.location !== e.title ? `<div class="s">📍 ${esc(e.location)}</div>` : ""}</div>`);
  }
  function hotelMini(h) {
    const s = stayOf(h.stayId);
    return `<div class="pp hcard">${h.images?.length ? thumb(h.images, "mp-mini") : ""}<div class="grow"><h4>${isPicked(h) ? "★ " : ""}${esc(h.name)}</h4><div class="s">${starStr(h.stars)}${h.rating ? " · " + esc(h.rating) : ""}</div><div class="s">${esc(cityName(s))} · ${plural(nightsOf(s), "nt")}${h.theEdit ? " · ✦ The Edit" : h.selectHotelCredit ? " · $250 credit" : ""}</div>${hotelSugBadge(h, 16)}</div><div class="pr"><div class="p">${U.money(h.pn)}</div><div class="s">per night</div></div></div>`;
  }
  let lastCtx = 0;
  function openCtx(ll, x, y) {
    if (!plan || Date.now() - lastCtx < 700) return;
    lastCtx = Date.now();
    hideTip(); card?.remove();
    const lat = +ll.lat.toFixed(6), lng = +ll.lng.toFixed(6);
    ctxMarker?.remove();
    ctxMarker = new maplibregl.Marker({ element: U.h(`<div class="mp-dropped"></div>`) }).setLngLat([lng, lat]).addTo(map);
    const where = reverseGeocode(lat, lng);
    const done = () => { ctxMarker?.remove(); ctxMarker = null; };
    setTimeout(() => map.once("mousedown", done), 0);
    const near = nearestStay([lng, lat]);
    App.ui.menu({ x, y }, [
      { header: `${lat.toFixed(4)}, ${lng.toFixed(4)}` },
      { icon: "📍", label: "Add place here…", sub: near ? `to ${cityName(near)} · ${U.fmtDate(draftDate(near))}` : "", onClick: async () => {
        const w = await withTimeout(where, 1500);
        done();
        addToPlan({ title: w?.name || "Dropped pin", location: w?.label || `${lat.toFixed(5)}, ${lng.toFixed(5)}`, lat, lng, kind: "activity", stayId: near?.id || null, date: draftDate(near) });
      } },
      { icon: "🛏", label: "Add stop here…", onClick: async () => { const w = await withTimeout(where, 1500); done(); addStop({ name: w?.city || w?.name || "", lat, lng }); } },
      { divider: true },
      { icon: "↗", label: "Directions from here", sub: "Google Maps", onClick: () => { done(); window.open(`https://www.google.com/maps/dir/?api=1&origin=${lat},${lng}`, "_blank", "noopener"); } },
      { icon: "⌖", label: "Center map here", onClick: () => { done(); map.easeTo({ center: [lng, lat], padding: mapPadding() }); } },
    ]);
  }
  const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
  async function reverseGeocode(lat, lng) {
    try {
      const r = await fetch(`https://photon.komoot.io/reverse?lon=${lng}&lat=${lat}&lang=en`);
      if (!r.ok) return null;
      const p = (await r.json()).features?.[0]?.properties; if (!p) return null;
      const label = [p.name, p.street && [p.housenumber, p.street].filter(Boolean).join(" "), p.city, p.country].filter(Boolean);
      return { name: p.name || p.street || p.city || null, city: p.city || p.county || p.state || null, label: [...new Set(label)].join(", ") };
    } catch (e) { return null; }
  }

  // ───────────── Editor bridges ─────────────
  async function addToPlan(draft) {
    if (!plan) return null;
    if (App.editor?.openEvent) return App.editor.openEvent(plan.id, draft);
    const stay = stayOf(draft.stayId) || nearestStay([draft.lng, draft.lat]);
    const ev = App.store.addEvent(plan.id, { ...draft, stayId: draft.stayId || stay?.id || null, date: draft.date || stay?.checkin || plan.startDate });
    App.ui.toast(`Added “${draft.title}” to ${U.fmtDate(ev.date)}`, { action: { label: "Undo", fn: () => App.store.undo() } });
    return ev;
  }
  function addStop(draft) {
    if (!plan) return App.editor?.newPlan?.();
    if (App.editor?.addStop) return App.editor.addStop(plan.id, draft);
    App.ui.toast("The stop editor isn't available yet");
  }
  function editEvent(id) {
    const e = D.eventById[id]; if (!e) return;
    if (App.editor?.openEvent) App.editor.openEvent(plan.id, e); else App.ui.toast("The event editor isn't available yet");
  }

  // ───────────── Fit / focus ─────────────
  function mapPadding() {
    const mobile = isMobile();
    const sheetH = mobile ? panel.offsetHeight : 0;
    const left = mobile || state.collapsed ? 0 : panel.offsetWidth;
    const w = mapEl.clientWidth, h = mapEl.clientHeight;
    const pad = { top: 70, bottom: mobile ? sheetH + 80 : 110, left: left + 50, right: 60 };
    // Never let padding swallow the whole viewport
    if (pad.left + pad.right > w - 80) { pad.left = Math.min(pad.left, Math.max(0, w - 140)); pad.right = 20; }
    if (pad.top + pad.bottom > h - 80) { pad.bottom = Math.max(0, h - pad.top - 80); }
    return pad;
  }
  function fit(points, { maxZoom = 14, duration = 1100 } = {}) {
    if (!map || !points.length) return;
    if (points.length === 1) return map.flyTo({ center: points[0], zoom: Math.min(maxZoom, 11), padding: mapPadding(), duration, essential: true });
    const lngs = points.map((p) => p[0]);
    if (Math.max(...lngs) - Math.min(...lngs) > 180) points = points.map((p) => (p[0] < 0 ? [p[0] + 360, p[1]] : p));
    const b = new maplibregl.LngLatBounds(); points.forEach((p) => b.extend(p));
    map.fitBounds(b, { padding: mapPadding(), maxZoom, duration, essential: true });
  }
  function fitPlan(duration = 1000) {
    if (!map) return;
    const pts = (plan?.stays || []).filter(hasCoords).map((s) => [s.lng, s.lat]);
    if (hasCoords(plan?.origin)) pts.push([plan.origin.lng, plan.origin.lat]);
    if (!pts.length) D.events.forEach((e) => pts.push([e.lng, e.lat]));
    if (!pts.length) return map.jumpTo(WORLD);
    fit(pts, { maxZoom: 11, duration });
  }
  function flyTo(ll, zoom) { if (!map) return; map.flyTo({ center: ll, zoom: Math.max(map.getZoom(), zoom || 13.5), padding: mapPadding(), duration: 1000, essential: true }); }
  function whenReady(fn) { if (ready) fn(); else pendingFocus = fn; }

  // ───────────── Navigation within the panel ─────────────
  function syncRoute() {
    if (!inMapView()) return;
    const v = state.view;
    if (v?.type === "stay") App.router.replace("map", "stay", v.id);
    else if (v?.type === "day") App.router.replace("map", "day", v.iso);
    else if (!v) App.router.replace("map");
  }
  function pushView(v) {
    const cur = state.view;
    const from = cur && cur.type === v.type && cur.type !== "day" && cur.type !== "stay" ? cur.from : cur;
    state.view = { ...v, from };
    if (isMobile() && state.sheet === 0) setSheet(1);
  }
  function setTab(t) {
    state.tab = t; state.view = null; state.selectedHotel = null; state.listLimit = LIST_PAGE; liveMarker?.remove();
    refreshHotels(); render(); syncRoute(); highlightStayPin();
  }
  function goBack() {
    state.selectedHotel = null; refreshHotels();
    if (state.view?.type === "live") { liveMarker?.remove(); liveMarker = null; }
    state.view = state.view?.from || null;
    render(); syncRoute(); highlightStayPin();
  }
  function openStay(id, { fly = true } = {}) {
    const s = stayOf(id); if (!s) return;
    pushView({ type: "stay", id }); state.selectedHotel = null; state.listLimit = LIST_PAGE;
    refreshHotels(); render(); syncRoute(); highlightStayPin();
    if (fly && map && hasCoords(s)) {
      const pts = [[s.lng, s.lat], ...D.events.filter((e) => e.stayId === id).map((e) => [e.lng, e.lat])];
      const p = pickFor(id); if (hasCoords(p)) pts.push([p.lng, p.lat]);
      fit(pts, { maxZoom: 13.5 });
      if (D.hotels.some((h) => h.stayId === id && !h.synthetic)) map.once("moveend", () => { if (map.getZoom() < HOTEL_MINZOOM + 0.3) map.easeTo({ zoom: HOTEL_MINZOOM + 0.5, padding: mapPadding(), duration: 600 }); });
    }
  }
  function openDay(iso, { fly = true } = {}) {
    if (!iso) return;
    setDay(iso);
    pushView({ type: "day", iso }); state.selectedHotel = null; refreshHotels(); render(); syncRoute(); highlightStayPin();
    if (!fly || !map) return;
    const s = App.q.stayForDate(plan, iso);
    const pts = App.q.eventsOn(plan, iso).filter((e) => hasCoords(e) && e.kind !== "travel").map((e) => [e.lng, e.lat]);
    const p = s && pickFor(s.id); if (hasCoords(p)) pts.push([p.lng, p.lat]);
    D.legs.filter((l) => l.date === iso && l.mode !== "car").forEach((l) => pts.push([l.from.lng, l.from.lat], [l.to.lng, l.to.lat]));
    if (!pts.length && hasCoords(s)) pts.push([s.lng, s.lat]);
    fit(pts, { maxZoom: 13.5 });
  }
  function openEvent(id, { fly = true } = {}) {
    const e = D.eventById[id]; if (!e) return;
    if (e.date) setDay(e.date);
    pushView({ type: "event", id }); render();
    if (fly && map) {
      if (e.intercity && hasCoords(e.from) && hasCoords(e.to)) fit([[e.from.lng, e.from.lat], [e.to.lng, e.to.lat]], { maxZoom: 10 });
      else if (hasCoords(e)) flyTo([e.lng, e.lat], 14);
    }
  }
  function openHotel(id, { fly = true } = {}) {
    const h = D.hotelById[id]; if (!h) return;
    pushView({ type: "hotel", id }); state.selectedHotel = id; refreshHotels(); render();
    if (map && hasCoords(h)) {
      if (fly) flyTo([h.lng, h.lat], 14);
      else map.easeTo({ center: [h.lng, h.lat], padding: mapPadding(), duration: 500 });
    }
  }
  function openGuide(id) {
    const g = D.guideById[id]; if (!g) return;
    pushView({ type: "guide", id }); render();
    if (map) flyTo([g.lng, g.lat], 14.5);
  }
  function openLive(p) {
    state.live = p;
    pushView({ type: "live" }); render();
    if (!map) return;
    liveMarker?.remove();
    liveMarker = new maplibregl.Marker({ color: "#d93025" }).setLngLat([p.lng, p.lat]).addTo(map);
    map.flyTo({ center: [p.lng, p.lat], zoom: p.zoom || (/city|town|state|country/.test(p.type || "") ? 11 : 15), padding: mapPadding(), duration: 1100, essential: true });
  }
  function setDay(iso) {
    state.day = iso || null;
    applyDay();
    $$(".mp-tday", root).forEach((b) => b.classList.toggle("on", b.dataset.d === state.day));
    $$(".mp-tday-all", root).forEach((b) => b.classList.toggle("on", !state.day));
    const el = state.day && $(`.mp-tday[data-d="${state.day}"]`, root);
    el?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
  }
  function applyDay() {
    if (!ready) return;
    const d = state.day;
    const onDay = ["==", ["get", "date"], d || "-"];
    map.setPaintProperty("acts", "circle-radius", d ? ["case", onDay, 9.5, 5.5] : 7);
    const rmOp = ["case", ["get", "rm"], 0.55, 1];
    map.setPaintProperty("acts", "circle-opacity", d ? ["case", onDay, rmOp, 0.45] : rmOp);
    map.setPaintProperty("acts", "circle-stroke-opacity", d ? ["case", onDay, 1, 0.6] : 1);
    map.setLayoutProperty("acts-meal", "icon-size", d ? ["case", onDay, 1, 0.7] : 0.85);
    map.setPaintProperty("acts-meal", "icon-opacity", d ? ["case", onDay, 1, 0.6] : 1);
    map.setFilter("acts-day-label", onDay);
    map.setFilter("acts-label", d ? ["!=", ["get", "date"], d] : null);
    map.setPaintProperty("sug-lines", "line-opacity", d ? ["case", ["==", ["get", "date"], d], 0.9, 0.3] : 0.85);
    applySugDay();
  }
  function applyLayerVisibility() {
    if (!ready) return;
    const vis = (on) => (on ? "visible" : "none");
    ["acts", "acts-meal", "acts-label", "acts-day-label"].forEach((l) => map.setLayoutProperty(l, "visibility", vis(state.layers.plan)));
    ["guide", "guide-label"].forEach((l) => map.setLayoutProperty(l, "visibility", vis(state.layers.guide)));
    ["hotels", "hotel-dots"].forEach((l) => map.setLayoutProperty(l, "visibility", vis(state.layers.hotels)));
    map.setLayoutProperty("sug-lines", "visibility", vis(state.layers.sug));
  }
  function updateZoomUi() {
    if (!map) return;
    const z = map.getZoom();
    const showHint = state.layers.hotels && D.bundledHotels > 0 && z < HOTEL_MINZOOM && !!plan?.stays.length;
    $(".mp-zoomhint", root).classList.toggle("hide", !showHint);
    root.classList.toggle("mp-lbls", z >= 5.5);
    root.classList.toggle("mp-zlo", z < 5.8);
    root.classList.toggle("mp-zhi", z >= 10);
  }

  // ───────────── Rendering: chrome ─────────────
  function renderChips() {
    const el = $(".mp-chips", root);
    if (!plan || !plan.stays.length) { el.hidden = true; return; }
    el.hidden = false;
    const f = state.filters, hasHotels = D.bundledHotels > 0, hasGuide = D.guide.length > 0;
    const sel = (id, title, opts) => `<span class="mp-fchip ${f[id] && !(id === "sort" && f[id] === "price") ? "on" : ""}"><select data-filter="${id}" title="${title}" aria-label="${title}">${opts.map(([v, l]) => `<option value="${v}" ${String(f[id]) === v ? "selected" : ""}>${l}</option>`).join("")}</select></span>`;
    const tog = (k, label) => `<button class="mp-fchip ${f[k] ? "on" : ""}" data-toggle="${k}" aria-pressed="${f[k]}">${label}</button>`;
    const lay = (k, label) => `<button class="mp-fchip layer ${state.layers[k] ? "on" : ""}" data-layer="${k}" aria-pressed="${state.layers[k]}">${label}</button>`;
    el.innerHTML = [
      lay("plan", "📍 My plans"),
      sugChip(),
      hasGuide ? lay("guide", "★ Guide picks") : "",
      D.hotels.length ? lay("hotels", "🏨 Hotels") : "",
      hasHotels && state.layers.hotels ? `<span class="mp-chip-sep"></span>` +
        sel("sort", "Sort hotels", [["price", "Price: low → high"], ["stars", "Stars: high → low"], ["rank", "Recommended"], ["dist", "Closest to plans"]]) +
        sel("max", "Max per night", [["", "Any price"], ...[30, 50, 75, 100, 150, 200, 300].map((n) => [String(n), `Under $${n}`])]) +
        sel("stars", "Minimum stars", [["", "Any stars"], ["3", "3+ stars"], ["4", "4+ stars"], ["4.5", "4.5+ stars"], ["5", "5 stars"]]) +
        tog("refundable", "Free cancellation") + tog("edit", "✦ The Edit") + tog("credit", "$250 credit") + tog("boost", "⚡ Points Boost") + tog("picked", "★ My picks") : "",
    ].join("");
  }
  function sugChip() {
    if (!D.sugs.length) return "";
    const on = state.layers.sug, vis = D.sugs.filter(sugVisible).length, hidden = state.hiddenAuthors.filter((id) => D.sugs.some((s) => s.authorId === id)).length;
    const authors = [...new Set(D.sugs.map((s) => s.authorId))].filter((id) => !state.hiddenAuthors.includes(id));
    return `<span class="mp-fchip layer mp-sugchip ${on ? "on" : ""}"><button data-layer="sug" aria-pressed="${on}" title="Show suggestions on the map">💡 Suggestions${on ? ` <b>${vis}</b>` : ""}</button><button class="mp-sugwho" data-sugwho aria-label="Choose whose suggestions to show" title="Whose suggestions to show" aria-haspopup="dialog">${authors.length ? G().avatarStack(plan, authors, 18, 3) : ""}${hidden ? `<small>${hidden} hidden</small>` : ""}<span class="caret">▾</span></button></span>`;
  }
  function sugWhoPopover(anchor) {
    const counts = {}; D.sugs.forEach((s) => (counts[s.authorId] = (counts[s.authorId] || 0) + 1));
    const ms = G().members(plan).filter((m) => counts[m.id]);
    const el = U.h(`<div class="mp-sugpop"><div class="h">Show suggestions from</div>
      ${ms.map((m) => `<label class="row" style="--c:${esc(m.color)}"><input type="checkbox" data-author="${esc(m.id)}" ${state.hiddenAuthors.includes(m.id) ? "" : "checked"}>${av(m, 24)}<span class="grow">${esc(m.name)}${m.id === meId() ? ' <span class="tb-muted">(you)</span>' : ""}</span><span class="n">${counts[m.id]}</span></label>`).join("")}
      <div class="f"><button class="mp-link" data-all>Show everyone</button><button class="mp-link" data-only>Only mine</button></div></div>`);
    const apply = () => { savePrefs({ sugHidden: state.hiddenAuthors }); if (!state.layers.sug) toggleLayer("sug", true); else { pushSugs(); renderChips(); } };
    el.addEventListener("change", (e) => {
      const id = e.target.dataset.author; if (!id) return;
      state.hiddenAuthors = e.target.checked ? state.hiddenAuthors.filter((x) => x !== id) : [...new Set([...state.hiddenAuthors, id])];
      apply();
    });
    $("[data-all]", el).onclick = () => { state.hiddenAuthors = []; $$("input", el).forEach((i) => (i.checked = true)); apply(); };
    $("[data-only]", el).onclick = () => { state.hiddenAuthors = ms.map((m) => m.id).filter((id) => id !== meId()); $$("input", el).forEach((i) => (i.checked = i.dataset.author === meId())); apply(); };
    App.ui.popover(anchor, el, { className: "mp-sugpop-wrap" });
  }
  function renderTimeline() {
    const el = $(".mp-timeline", root);
    if (!plan || !plan.stays.length || !D.days.length || D.days.length > 120) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = `<button class="mp-tday-all ${state.day ? "" : "on"}" data-do="clearDay" title="Show all days"><div class="w">All</div><div class="n">${D.days.length}</div><div class="tr">days</div></button>` + D.days.map((d) => {
      const s = App.q.stayForDate(plan, d), leg = D.legs.find((l) => l.date === d) || plan.events.find((e) => e.date === d && e.kind === "travel" && e.mode === "flight");
      const n = App.q.eventsOn(plan, d).filter((e) => e.kind !== "travel").length;
      const gd = guideDay(d);
      const title = `${U.fmtDay(d)}${s ? " · " + s.name : ""}${gd?.title ? ": " + gd.title : ""} (${plural(n, "plan")})`;
      return `<button class="mp-tday ${state.day === d ? "on" : ""}" data-d="${d}" title="${esc(title)}" aria-label="${esc(title)}"><div class="w">${U.fmtDate(d, { weekday: "short" })}</div><div class="n">${U.dt(d).getDate()}</div><div class="tr">${leg ? modeIcon(leg.mode) : n ? "•".repeat(Math.min(3, Math.ceil(n / 2))) : ""}</div><div class="bar" style="background:${esc(s?.color || "#dadce0")}"></div>${D.sugs.some((x) => sugDates(x).includes(d)) ? `<i class="mp-tsug" title="Has suggestions"></i>` : ""}</button>`;
    }).join("");
  }
  function renderEmpty() {
    const el = $(".mp-empty", root);
    if (plan && plan.stays.length) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = plan
      ? `<div class="big">📍</div><h3>Where are you going?</h3><p class="tb-muted">Add the first stop of “${esc(plan.name)}” and it shows up here, with routes, hotels and your plans.</p><div class="btns"><button class="tb-btn primary" data-do="addStop">＋ Add your first stop</button></div><p class="tb-muted tb-small">Tip: right-click (or long-press) anywhere on the map to add a stop there.</p>`
      : `<div class="big">🧭</div><h3>Plan your next trip</h3><p class="tb-muted">Create a plan to see your stops, routes, hotels and day-by-day itinerary on the map.</p><div class="btns"><button class="tb-btn primary" data-do="newPlan">＋ New plan</button></div>`;
  }

  // ───────────── Rendering: panel ─────────────
  function render(keepScroll = false) {
    if (!viewEl) return;
    const sc = viewEl.scrollTop;
    const v = state.view;
    $$(".mp-tab", root).forEach((b) => { const on = b.dataset.tab === state.tab && !v; b.classList.toggle("on", on); b.setAttribute("aria-selected", on); });
    let html;
    try {
      if (!plan) html = viewNoPlan();
      else if (v?.type === "stay") html = viewStay(v.id);
      else if (v?.type === "day") html = viewDay(v.iso);
      else if (v?.type === "event") html = viewEvent(v.id);
      else if (v?.type === "hotel") html = viewHotel(v.id);
      else if (v?.type === "guide") html = viewGuide(v.id);
      else if (v?.type === "live") html = viewLive();
      else html = { trip: viewTrip, places: viewPlaces, hotels: viewHotels, transport: viewTransport }[state.tab]();
    } catch (err) { console.error(err); state.view = null; html = viewTrip(); }
    viewEl.innerHTML = html;
    viewEl.scrollTop = keepScroll ? sc : 0;
    loadWiki();
  }
  const back = () => `<button class="mp-back" data-do="back">← Back</button>`;
  /** Compact suggestion row: author avatar, plain-language summary, 👍 and ✓ Accept. */
  function sugRow(s) {
    const a = authorOf(s), d = G().describe(plan, s), t = G().tally(plan, s), me = meId(), mine = s.votes?.[me] || 0;
    const sub = d.diff?.length ? d.diff.map((x) => `${x.label}: ${x.to}`).join(" · ") : s.type === "remove_event" ? "Remove from the plan" : d.detail;
    return `<div class="mp-sug" style="--c:${esc(mColor(a))}" data-do="sugCard" data-arg="${esc(s.id)}" role="button" tabindex="0" aria-label="${esc(`${who(a)} ${SUG_VERB[s.type]} ${sugSubject(s)}`)}">
      ${av(a, 28)}
      <div class="grow"><div class="ttl ell"><span class="by">${esc(s.authorId === me ? "You" : who(a))}</span> <span class="vb">${esc(s.authorId === me ? SUG_VERB[s.type].replace(/^suggests/, "suggested").replace(/^has/, "had") : SUG_VERB[s.type])}</span> ${esc(sugSubject(s))}</div>
        <div class="tb-small tb-muted ell">${esc(sub || "")}${s.message ? `${sub ? " · " : ""}“${esc(s.message)}”` : ""}</div></div>
      <div class="mp-sug-acts">
        <button class="mp-vote sm ${mine > 0 ? "on" : ""}" data-do="sugVote" data-arg="${esc(s.id)}|1" aria-pressed="${mine > 0}" aria-label="Vote for this (${t.up} so far)" title="I'm in">👍<b>${t.up}</b></button>
        <button class="mp-ok" data-do="sugAccept" data-arg="${esc(s.id)}" aria-label="Accept" title="Accept: apply it to the plan">✓</button>
      </div></div>`;
  }
  function sugSection(list, title = "Suggested") {
    if (!list.length) return "";
    return `<div class="mp-sec slim mp-sughead"><h3>💡 ${esc(title)} <span class="tb-muted">· ${list.length}</span></h3><span class="tb-small tb-muted">Not in the plan yet</span></div><div class="mp-sugs">${list.map(sugRow).join("")}</div>`;
  }
  const byDate = (a, b) => (G().describe(plan, a).date || "~").localeCompare(G().describe(plan, b).date || "~");
  const sugsForDay = (iso) => D.sugs.filter((s) => sugDates(s).includes(iso)).sort(byDate);
  function sugsForStay(st) {
    const inStay = (d) => d && st.checkin && d >= st.checkin && d < st.checkout;
    return D.sugs.filter((s) => s.targetId === st.id || (/event/.test(s.type) && (sugDates(s).some(inStay) || (s.data?.stayId || D.eventById[s.targetId]?.stayId || s.before?.stayId) === st.id))).sort(byDate);
  }
  /** Pending-suggestion marker on an existing plan item (count badge, author colour). */
  function itemSugMark(e) {
    const list = (D.tidx[e.id] || []).filter((s) => /event/.test(s.type)); if (!list.length) return "";
    const a = authorOf(list[0]);
    return `<span class="mp-itemsug" style="--c:${esc(mColor(a))}" data-do="sugCard" data-arg="${esc(list[0].id)}|${esc(list.map((x) => x.id).join(","))}" role="button" tabindex="0" title="${esc(list.map((x) => `${who(authorOf(x))} ${SUG_VERB[x.type]} this`).join("\n"))}">${G().avatarStack(plan, [...new Set(list.map((x) => x.authorId))], 16, 2)}<span class="gp-sugdot">${list.some((x) => x.type === "remove_event") ? "−" : "✎"}${list.length > 1 ? list.length : ""}</span></span>`;
  }
  const isRemoving = (e) => (D.tidx[e.id] || []).some((s) => s.type === "remove_event");
  function addedBy(x) {
    const m = x?.createdBy && memberOf(x.createdBy);
    return m && isGroup() ? `<div class="mp-addedby">${av(m, 18)}<span>Added by <b style="color:${esc(m.color)}">${esc(m.id === meId() ? "you" : m.name)}</b></span></div>` : "";
  }
  const stat = (items) => `<div class="mp-stat">${items.map(([v, l]) => `<div><div class="v">${v}</div><div class="l">${l}</div></div>`).join("")}</div>`;

  function viewNoPlan() {
    return `<div class="mp-sec"><h1 class="mp-title">No plan yet</h1><p class="tb-muted">Create a trip to start planning: add stops, pick hotels, and build each day.</p><div class="mp-btns"><button class="tb-btn primary" data-do="newPlan">＋ New plan</button></div></div>`;
  }
  function legsByStay() {
    const out = {}, used = new Set();
    plan.stays.forEach((s) => {
      const l = D.legs.find((x) => !used.has(x.id) && x.date && x.date === s.checkin) || D.legs.find((x) => !used.has(x.id) && x.stayId === s.id);
      if (l) { used.add(l.id); out[s.id] = l; }
    });
    return { out, rest: D.legs.filter((l) => !used.has(l.id)) };
  }
  const legHtml = (l) => `<div class="mp-leg" data-do="leg" data-arg="${esc(l.id)}" role="button" tabindex="0"><div class="rail ${modeClass(l.mode)}"></div><div class="txt">${modeIcon(l.mode)} <b>${esc(U.fmtDate(l.date))}</b>${l.start ? ` ${esc(U.fmtTime(l.start))}` : ""} · ${esc(l.title)}${l.cost?.usd ? ` · ${esc(costText(l.cost))}` : ""}</div></div>`;
  function stayRow(s, i, { hotels = false } = {}) {
    const hs = D.hotels.filter((h) => h.stayId === s.id && h.pn != null && !h.synthetic), p = pickFor(s.id) || (s.hotel ? { name: s.hotel.name, pn: s.hotel.pn } : null);
    const from = hs.length ? Math.min(...hs.map((h) => h.pn)) : null;
    const nEv = plan.events.filter((e) => e.stayId === s.id && e.kind !== "travel").length;
    const sub = p ? `★ ${esc(p.name)}${p.pn != null ? ` · ${U.money(p.pn)}/nt` : ""}` : hotels ? (hs.length ? `${hs.length} hotels from ${U.money(from)}/nt` : "No hotel yet · search below") : nEv ? plural(nEv, "plan") : "No plans yet";
    return `<div class="mp-row" data-do="stay" data-arg="${esc(s.id)}" data-hover-stay="${esc(s.id)}" role="button" tabindex="0">
      <div class="mp-thumbwrap">${stayImg(s) ? thumb(stayImg(s), "mp-thumb sm") : `<div class="mp-thumb sm ph" style="--c:${esc(s.color)}">${esc((cityName(s)[0] || "?").toUpperCase())}</div>`}<div class="mp-badge" style="background:${esc(s.color)}">${i + 1}</div></div>
      <div class="grow"><div class="ttl ell">${esc(s.name)}${(() => { const n = D.sugs.length ? sugsForStay(s).length : 0; return n ? ` <span class="gp-sugdot" title="${plural(n, "open suggestion")}">${n}</span>` : ""; })()}</div>
      <div class="tb-small tb-muted">${s.checkin ? `${esc(U.fmtDay(s.checkin))} – ${esc(U.fmtDay(s.checkout))} · ${plural(nightsOf(s), "night")}` : "Dates not set"}</div>
      <div class="tb-small ell ${p ? "" : "tb-muted"}">${sub}</div></div><span class="tb-muted chev">›</span></div>`;
  }
  function reviewRow() {
    const n = D.sugs.length; if (!n) return "";
    const authors = [...new Set(D.sugs.map((s) => s.authorId))];
    const mineToVote = D.sugs.filter((s) => !(meId() in (s.votes || {}))).length;
    return `<a class="mp-review" href="#/group/suggestions" aria-label="Review ${plural(n, "open suggestion")}">${G().avatarStack(plan, authors, 24, 4)}<span class="grow"><b>${plural(n, "open suggestion")}</b><small>${mineToVote ? `${mineToVote} waiting for your vote` : "You've voted on all of them"}</small></span><span class="go">Review →</span></a>`;
  }
  function viewTrip() {
    const p = plan, { out, rest } = legsByStay();
    const located = D.events.length, total = p.events.filter((e) => e.kind !== "travel").length;
    const unsched = App.q.unscheduled(p).length;
    const header = `<div class="mp-sec"><div class="mp-kicker">${esc(U.fmtRange(p.startDate, p.endDate))} · ${plural(p.people, "person").replace("persons", "people")}</div>
      <h1 class="mp-title">${esc(p.emoji || "🧳")} ${esc(p.name)}</h1>
      ${stat([[p.stays.length, p.stays.length === 1 ? "stop" : "stops"], [D.days.length, "days"], [total, "plans"], [p.stays.filter((s) => s.hotel).length + "/" + p.stays.length, "hotels picked"]])}
      <div class="mp-btns"><button class="tb-btn sm" data-do="addStop">＋ Add stop</button><button class="tb-btn sm" data-do="gen">✨ Generate itinerary</button><button class="tb-btn sm ghost" data-do="editStops">Edit stops</button></div></div>${reviewRow()}`;
    if (!p.stays.length) return header + `<div class="mp-emptybox"><div class="big">🗺️</div><b>No stops yet</b><p class="tb-muted">Stops are the places you sleep. Add one to see it on the map, then add things to do each day.</p><button class="tb-btn primary" data-do="addStop">＋ Add your first stop</button></div>`;
    return header + `<div class="mp-list">
      ${hasCoords(p.origin) ? `<div class="mp-row" data-do="fly" data-arg="${p.origin.lng},${p.origin.lat},10" role="button" tabindex="0"><div class="mp-badge start">●</div><div class="grow"><div class="ttl">Start · ${esc(p.origin.name)}</div><div class="tb-small tb-muted">${esc(U.fmtDay(p.startDate))}</div></div></div>` : ""}
      ${p.stays.map((s, i) => (out[s.id] ? legHtml(out[s.id]) : "") + stayRow(s, i)).join("")}
      ${rest.map(legHtml).join("")}
      ${p.events.filter((e) => e.kind === "travel" && !e.intercity && e.mode === "flight" && e.date === p.endDate).map((e) => `<div class="mp-leg" data-do="evt" data-arg="${esc(e.id)}" role="button" tabindex="0"><div class="rail flight"></div><div class="txt">✈️ <b>${esc(U.fmtDate(e.date))}</b> · ${esc(e.title)}</div></div>`).join("")}
      </div>
      ${unsched ? `<div class="mp-note">🗂 ${plural(unsched, "idea")} without a date. <a href="#/calendar">Schedule them</a></div>` : ""}
      <div class="mp-tips tb-small tb-muted">${located ? "Hover pins for details · " : ""}Right-click the map to add a place · ← → step through days · / to search</div>`;
  }
  function eventRow(e, { showDate = false, showTime = true } = {}) {
    const color = App.q.colorOf(plan, e);
    const sub = [showDate && e.date ? U.fmtDay(e.date) : "", showTime ? U.fmtTimeRange(e.start, e.end) : "", e.location && e.location !== e.title ? e.location : "", e.cost?.usd ? costText(e.cost) : ""].filter(Boolean).map(esc).join(" · ");
    return `<div class="mp-row ev ${e.optional ? "opt" : ""}" data-do="evt" data-arg="${esc(e.id)}" role="button" tabindex="0">
      <div class="mp-evic" style="--c:${esc(color)}">${U.eventIcon(e)}</div>
      <div class="grow"><div class="ttl ell">${esc(e.title)}${e.status === "booked" ? ' <span class="tb-chip green">Booked</span>' : e.status === "idea" ? ' <span class="tb-chip">Idea</span>' : ""}</div><div class="tb-small tb-muted ell">${sub}</div></div>
      ${hasCoords(e) ? "" : `<span class="tb-small tb-muted" title="No location">⌀</span>`}
      <button class="tb-icon-btn sm" data-do="editEvt" data-arg="${esc(e.id)}" aria-label="Edit ${esc(e.title)}" title="Edit">✎</button></div>`;
  }
  function guideRow(g) {
    const img = g.image || placeImg(g.name);
    return `<div class="mp-row" data-do="guide" data-arg="${esc(g.id)}" role="button" tabindex="0">${img ? thumb(img, "mp-thumb sm") : `<div class="mp-evic" style="--c:${g.food ? "#e37400" : "#9334e6"}">${g.food ? "🍴" : "★"}</div>`}
      <div class="grow"><div class="ttl ell">${esc(g.name)}</div><div class="tb-small tb-muted ell">${esc(g.food ? [g.cuisine, g.price, g.area].filter(Boolean).join(" · ") : g.whyGo || g.summary || g.category || "")}</div></div>
      ${g.inPlan ? `<span class="tb-chip green" title="In your plan">✓</span>` : `<button class="tb-icon-btn sm add" data-do="guideAdd" data-arg="${esc(g.id)}" aria-label="Add ${esc(g.name)} to plan" title="Add to plan">＋</button>`}</div>`;
  }
  function viewPlaces() {
    const p = plan;
    if (!p.stays.length && !D.events.length) return `<div class="mp-emptybox"><div class="big">📍</div><b>No places yet</b><p class="tb-muted">Add a stop first, then right-click the map or search to add places.</p><button class="tb-btn primary" data-do="addStop">＋ Add stop</button></div>`;
    const groups = p.stays.map((s, i) => {
      const evs = D.events.filter((e) => e.stayId === s.id).sort(App.q.cmpEvents);
      const g = D.guide.filter((x) => x.stayId === s.id && !x.inPlan);
      return `<div class="mp-group"><div class="mp-ghead" data-do="stay" data-arg="${esc(s.id)}" role="button" tabindex="0"><span class="dot" style="background:${esc(s.color)}">${i + 1}</span><b>${esc(s.name)}</b><span class="tb-muted tb-small">${plural(evs.length, "place")}</span></div>
        ${evs.map((e) => eventRow(e, { showDate: true, showTime: false })).join("") || `<div class="mp-none">Nothing located here yet. <button class="mp-link" data-do="addToStay" data-arg="${esc(s.id)}">Add a place</button></div>`}
        ${g.length ? `<details class="mp-guide-more"><summary>★ ${plural(g.length, "guide pick")} nearby</summary>${g.slice(0, 30).map(guideRow).join("")}</details>` : ""}</div>`;
    }).join("");
    const orphan = D.events.filter((e) => !e.stayId || !stayOf(e.stayId));
    const unloc = p.events.filter((e) => !hasCoords(e) && e.kind !== "travel").length;
    return `<div class="mp-sec"><h3>Places on the map</h3><div class="tb-small tb-muted">${plural(D.events.length, "place")} in your plan${D.guide.length ? ` · ${D.guide.length} guide picks` : ""}${unloc ? ` · ${unloc} without a location` : ""}</div></div>
      ${groups}${orphan.length ? `<div class="mp-group"><div class="mp-ghead"><b>Other</b></div>${orphan.map((e) => eventRow(e, { showDate: true, showTime: false })).join("")}</div>` : ""}`;
  }
  function hotelRow(h, showStay = false) {
    const s = stayOf(h.stayId);
    const sub = [h.stars ? starStr(h.stars) : "", h.rating ? esc(h.rating) : "", showStay ? esc(cityName(s)) : "", state.filters.sort === "dist" && h.dist ? `${h.dist.toFixed(1)} km avg to plans` : ""].filter(Boolean).join(" · ");
    return `<div class="mp-row" data-do="hotel" data-arg="${esc(h.id)}" data-hover-hotel="${esc(h.id)}" role="button" tabindex="0">${thumb(h.images, "mp-thumb", "🏨")}<div class="grow">
        <div class="ttl ell">${isPicked(h) ? "★ " : ""}${esc(h.name)}</div>
        <div class="tb-small tb-muted ell">${sub || esc((h.area || "").slice(0, 80))}</div>
        <div class="mp-chiprow">${hotelSugBadge(h, 16)}${hotelChips(h)}</div>
      </div><div class="mp-price"><div class="price">${U.money(h.pn)}</div><div class="tb-small tb-muted">${h.total != null ? U.money(h.total) + " total" : ""}</div></div></div>`;
  }
  function hotelList(list, total) {
    const shown = list.slice(0, state.listLimit);
    return (list.length ? shown.map((h) => hotelRow(h, state.view?.type !== "stay")).join("") : `<div class="mp-none">${total ? "No hotels match the filters. <button class='mp-link' data-do='clearFilters'>Clear filters</button>" : "No hotel data for this area."}</div>`)
      + (list.length > shown.length ? `<button class="tb-btn mp-more" data-do="more">Show more (${list.length - shown.length} more)</button>` : "");
  }
  const searchLinksHtml = (s) => `<div class="bc-book">${staySearchLinks(s).map(([l, u, c, n]) => ext(u, `Search ${l}`, c, n)).join("")}</div>`;
  function viewHotels() {
    if (!plan.stays.length) return `<div class="mp-emptybox"><div class="big">🏨</div><b>No stops yet</b><p class="tb-muted">Add a stop to find hotels there.</p><button class="tb-btn primary" data-do="addStop">＋ Add stop</button></div>`;
    if (!D.bundledHotels || !map || map.getZoom() < HOTEL_MINZOOM - 1.5) {
      return `<div class="mp-sec"><h3>Hotels${D.bundledHotels ? ` · ${D.bundledHotels.toLocaleString()} priced` : ""}</h3><div class="tb-small tb-muted">${D.bundledHotels ? "Pick a stop or zoom into a city. The list follows the map as you pan." : "Pick a stop to search hotels for your dates, then save your choice."}</div></div>`
        + plan.stays.map((s, i) => stayRow(s, i, { hotels: true })).join("");
    }
    const b = map.getBounds();
    const inView = D.hotels.filter((h) => hasCoords(h) && b.contains([h.lng, h.lat]));
    const list = sortHotels(inView.filter(hotelPasses));
    return `<div class="mp-sec slim"><h3>${plural(list.length, "hotel")} in this area</h3><div class="tb-small tb-muted">Updates as you move the map · per room per night</div></div>${hotelList(list, inView.length)}`;
  }
  function viewTransport() {
    const legs = D.legs, local = plan.events.filter((e) => e.kind === "travel" && !e.intercity).sort(App.q.cmpEvents);
    if (!legs.length && !local.length) return `<div class="mp-emptybox"><div class="big">🚆</div><b>No travel yet</b><p class="tb-muted">Trains, flights and drives between your stops show up here and as routes on the map.</p>${plan.stays.length > 1 ? `<button class="tb-btn" data-do="addTravel">＋ Add travel</button>` : ""}</div>`;
    return `<div class="mp-sec"><h3>Getting around</h3><div class="tb-small tb-muted">Routes between stops, with booking links. Prices per person.</div></div>` +
      legs.map((l) => {
        const { tr, fl } = legData(l);
        let opts = "";
        if (tr?.options?.length) opts = `${tr.onSale ? `<div class="tb-small" style="margin-bottom:6px"><span class="tb-chip amber">${esc(tr.onSale)}</span></div>` : ""}<table class="mp-opts"><tr><th>Train</th><th>Depart</th><th>Arrive</th><th>Time</th><th>2nd</th></tr>${tr.options.map((o) => `<tr><td><b>${esc(o.train)}</b></td><td>${esc(o.depart)}<div class="tb-muted">${esc(o.fromStation || "")}</div></td><td>${esc(o.arrive)}<div class="tb-muted">${esc(o.toStation || "")}</div></td><td>${esc(o.duration || "")}</td><td>${U.money(o.secondClassUsd)}</td></tr>`).join("")}</table>${tr.recommendation ? `<div class="tb-small" style="margin-top:6px">👉 ${esc(tr.recommendation)}</div>` : ""}`;
        if (fl?.options?.length) opts = `<table class="mp-opts"><tr><th>Flight</th><th>Depart</th><th>Arrive</th><th>Stops</th><th>pp</th></tr>${fl.options.map((o) => `<tr><td><b>${esc(o.airline)}</b><div class="tb-muted">${esc(o.flights || "")}</div></td><td>${esc(o.depart)}<div class="tb-muted">${esc(o.fromAirport || "")}</div></td><td>${esc(o.arrive)}<div class="tb-muted">${esc(o.toAirport || "")}</div></td><td>${o.stops ? o.stops + (o.via ? " · " + esc(o.via) : "") : "Nonstop"}</td><td>${U.money(o.perPersonUsd)}</td></tr>`).join("")}</table>${fl.recommendation ? `<div class="tb-small" style="margin-top:6px">👉 ${esc(fl.recommendation)}</div>` : ""}`;
        return `<div class="mp-sec"><div class="mp-legh" data-do="leg" data-arg="${esc(l.id)}" role="button" tabindex="0">
          <div class="mi">${modeIcon(l.mode)}</div><div class="grow"><div class="ttl">${esc(l.title)}</div><div class="tb-small tb-muted">${esc(U.fmtDay(l.date))}${l.start ? " · " + esc(U.fmtTimeRange(l.start, l.end)) : ""} · ${esc(l.from.name)} → ${esc(l.to.name)}</div></div>
          <div class="price">${l.cost?.usd ? U.money(l.cost.usd) : ""}</div></div>
          ${l.notes ? `<div class="tb-small tb-muted" style="margin-top:6px">${esc(l.notes)}</div>` : ""}
          ${opts ? `<div class="mp-optwrap">${opts}</div>` : ""}
          <div class="mp-booklinks">${legLinksHtml(l, "tb-btn sm")}</div></div>`;
      }).join("") +
      (local.length ? `<div class="mp-sec slim"><h3>Local transfers</h3></div>${local.map((e) => eventRow(e, { showDate: true })).join("")}` : "");
  }

  function dayPicker(iso) {
    const i = D.days.indexOf(iso), prev = D.days[i - 1], next = D.days[i + 1];
    return `${prev ? `<button class="tb-btn sm" data-do="day" data-arg="${prev}">‹ ${esc(U.fmtDate(prev))}</button>` : ""}${next ? `<button class="tb-btn sm" data-do="day" data-arg="${next}">${esc(U.fmtDate(next))} ›</button>` : ""}`;
  }
  function viewStay(id) {
    const s = stayOf(id); if (!s) return viewTrip();
    const i = plan.stays.indexOf(s), p = pickFor(id), g = App.data.guideFor(s);
    const all = D.hotels.filter((h) => h.stayId === id && !h.synthetic);
    const list = sortHotels(all.filter(hotelPasses));
    const days = s.checkin && s.checkout ? U.dateRange(s.checkin, U.addDays(s.checkout, -1)) : [];
    const imgs = [stayImg(s), ...(g?.places || []).map((x) => x.image)].filter(Boolean).slice(0, 6);
    const n = nightsOf(s);
    return `${back()}${carousel(imgs, 170)}
      <div class="mp-sec"><div class="mp-kicker" style="color:${esc(s.color)}">Stop ${i + 1} of ${plan.stays.length}</div><h1 class="mp-title">${esc(s.name)}</h1>
        <div class="tb-muted">${s.checkin ? `${esc(U.fmtDate(s.checkin, { weekday: "long", month: "short", day: "numeric" }))} → ${esc(U.fmtDate(s.checkout, { weekday: "long", month: "short", day: "numeric" }))} · ${plural(n, "night")}` : "Dates not set"}</div>
        ${g?.tagline ? `<p class="mp-lead">${esc(g.tagline)}</p>` : ""}
        ${all.length && n < 2 ? '<div style="margin-top:6px"><span class="tb-chip amber">1 night: Chase hotel credits need 2+ nights</span></div>' : ""}
        ${s.notes ? `<p class="tb-small">${esc(s.notes)}</p>` : ""}
        <div class="mp-btns"><button class="tb-btn sm primary" data-do="addToStay" data-arg="${esc(s.id)}">＋ Add a place</button><button class="tb-btn sm" data-do="gen" data-arg="${esc(s.id)}">✨ Plan days</button>${g ? `<button class="tb-btn sm" data-do="guideView" data-arg="${esc(s.dataKey || s.id)}">📖 Guide</button>` : ""}<button class="tb-btn sm ghost" data-do="editStops">Edit</button></div>
        ${s.hotel ? `<div class="mp-row picked" ${p ? `data-do="hotel" data-arg="${esc(p.id)}"` : ""} role="button" tabindex="0"><div class="mp-badge pick">★</div><div class="grow"><div class="ttl ell">${esc(s.hotel.name)}</div><div class="tb-small tb-muted">Your hotel${s.hotel.pn != null ? ` · ${U.money(s.hotel.pn)}/nt` : ""}${s.hotel.total != null ? ` · ${U.money(s.hotel.total * plan.rooms)} for ${plural(plan.rooms, "room")}` : ""}</div></div></div>` : ""}
      </div>
      ${sugSection(sugsForStay(s), `Suggested for ${cityName(s) || "this stop"}`)}
      ${days.length ? `<div class="mp-days">${days.map((d) => dayBlock(s, d)).join("")}</div>` : ""}
      <div class="mp-sec slim"><h3>Hotels${all.length ? ` · ${list.length}${list.length !== all.length ? ` of ${all.length}` : ""}` : ""}</h3>
        <div class="tb-small tb-muted">${all.length ? "Per room per night incl. taxes. Use the chips on the map to sort and filter." : `Search for ${esc(cityName(s))}${s.checkin ? ` · ${esc(U.fmtDate(s.checkin))}–${esc(U.fmtDate(s.checkout))}` : ""} · ${plural(plan.people, "guest")}, ${plural(plan.rooms, "room")}`}</div>
        ${all.length ? "" : searchLinksHtml(s)}</div>
      ${all.length ? hotelList(list, all.length) : ""}`;
  }
  function dayBlock(s, iso) {
    const evs = App.q.eventsOn(plan, iso).filter((e) => e.kind !== "lodging");
    const gd = guideDay(iso);
    return `<div class="mp-day ${state.day === iso ? "on" : ""}" data-do="day" data-arg="${iso}" role="button" tabindex="0"><div class="d">${esc(U.fmtDay(iso))}${gd?.title ? ` · <span class="tb-muted">${esc(gd.title)}</span>` : ""}</div>
      <div class="mp-acts">${evs.slice(0, 8).map((e) => `<span class="mp-act ${isRemoving(e) ? "gp-removing" : ""}" data-do="evt" data-arg="${esc(e.id)}"><span class="dot" style="background:${esc(App.q.colorOf(plan, e))}"></span>${esc(e.title)}${(D.tidx[e.id] || []).length ? ' <span class="gp-sugdot">✎</span>' : ""}</span>`).join("")}${(() => { const g = D.sugs.filter((x) => x.type === "add_event" && x.data?.date === iso); return g.map((x) => `<span class="mp-act gp-ghost" style="--c:${esc(mColor(authorOf(x)))}" data-do="sugCard" data-arg="${esc(x.id)}" title="${esc(who(authorOf(x)))} suggests this">${av(authorOf(x), 14)}${esc(sugSubject(x))}</span>`).join(""); })()}${evs.length > 8 ? `<span class="mp-act more">+${evs.length - 8}</span>` : ""}${evs.length ? "" : `<span class="tb-small tb-muted">Nothing planned yet</span>`}</div></div>`;
  }
  function viewDay(iso) {
    const s = App.q.stayForDate(plan, iso), i = D.days.indexOf(iso), p = s && pickFor(s.id);
    const evs = App.q.eventsOn(plan, iso);
    const gd = guideDay(iso);
    const legs = D.legs.filter((l) => l.date === iso);
    const imgs = evs.map((e) => placeImg(e.location) || placeImg(e.title) || guidePlaceFor(e)?.image).filter(Boolean);
    const timeline = evs.length ? evs.map((e) => {
      const color = App.q.colorOf(plan, e);
      const dist = hasCoords(p) && hasCoords(e) && e.kind !== "travel" ? U.travelText(U.km([p.lng, p.lat], [e.lng, e.lat])) + " from hotel" : "";
      return `<div class="mp-tl ${e.optional ? "opt" : ""}" data-do="evt" data-arg="${esc(e.id)}" role="button" tabindex="0">
        <div class="t">${e.start ? `${esc(U.fmtTime(e.start))}${e.end ? `<small>${esc(U.fmtTime(e.end))}</small>` : ""}` : "<small>All day</small>"}</div>
        <div class="line" style="--c:${esc(color)}"><span>${U.eventIcon(e)}</span></div>
        <div class="grow"><div class="ttl"><span class="${isRemoving(e) ? "gp-removing" : ""}">${esc(e.title)}</span>${e.optional ? ' <span class="tb-chip">Optional</span>' : ""} ${itemSugMark(e)}</div>
          <div class="tb-small tb-muted">${[e.location && e.location !== e.title ? esc(e.location) : "", e.cost?.usd ? esc(costText(e.cost)) : "", dist].filter(Boolean).join(" · ")}</div></div>
        <button class="tb-icon-btn sm" data-do="editEvt" data-arg="${esc(e.id)}" aria-label="Edit ${esc(e.title)}" title="Edit">✎</button></div>`;
    }).join("") : `<div class="mp-emptybox small"><b>Nothing planned yet</b><p class="tb-muted">Add things to do, or let Tripboard draft a day for you.</p><div class="mp-btns center"><button class="tb-btn sm primary" data-do="addToDay" data-arg="${iso}">＋ Add to this day</button><button class="tb-btn sm" data-do="gen" data-arg="${iso}">✨ Generate</button></div></div>`;
    return `${back()}${carousel(imgs.slice(0, 6), 160)}
      <div class="mp-sec"><div class="mp-kicker" style="color:${esc(s?.color || "inherit")}">Day ${i + 1} of ${D.days.length}${s ? ` · ${esc(s.name)}` : ""}</div>
        <h1 class="mp-title">${esc(U.fmtDayLong(iso))}</h1>
        ${gd?.title ? `<div class="ttl">${esc(gd.title)}</div>` : ""}${gd?.summary ? `<p class="tb-small tb-muted" style="margin:4px 0 0">${esc(gd.summary)}</p>` : ""}
        ${legs.map((l) => `<div class="mp-dayleg" data-do="leg" data-arg="${esc(l.id)}" role="button" tabindex="0">${modeIcon(l.mode)} <b>${esc(l.title)}</b>${l.start ? ` · ${esc(U.fmtTimeRange(l.start, l.end))}` : ""}</div><div class="mp-booklinks">${legLinksHtml(l, "tb-btn sm")}</div>`).join("")}
        <div class="mp-btns">${dayPicker(iso)}${s ? `<button class="tb-btn sm ghost" data-do="stay" data-arg="${esc(s.id)}">All of ${esc(cityName(s))}</button>` : ""}<button class="tb-btn sm ghost" data-do="calendar" data-arg="${iso}">📅 Calendar</button></div>
      </div>
      <div class="mp-sec slim row"><h3>Schedule · ${plural(evs.length, "item")}</h3>${evs.length ? `<button class="tb-btn sm primary" data-do="addToDay" data-arg="${iso}">＋ Add to this day</button>` : ""}</div>
      <div class="mp-tls">${timeline}</div>
      ${sugSection(sugsForDay(iso), "Suggested for this day")}
      ${s ? (s.hotel ? `<div class="mp-sec slim"><h3>Sleeping at</h3></div>${p ? hotelRow(p) : `<div class="mp-row"><div class="mp-badge pick">★</div><div class="grow"><div class="ttl">${esc(s.hotel.name)}</div></div></div>`}` : `<div class="mp-note">No hotel picked for ${esc(cityName(s))} yet. <button class="mp-link" data-do="stayHotels" data-arg="${esc(s.id)}">Choose one</button></div>`) : ""}`;
  }
  function guidePlaceFor(e) {
    const s = stayOf(e.stayId) || App.q.stayForDate(plan, e.date);
    const g = App.data.guideFor(s); if (!g) return null;
    const names = [e.ref?.place, e.location, e.title].filter(Boolean).map((x) => String(x).toLowerCase());
    return [...(g.places || []), ...(g.food || [])].find((pl) => names.includes(String(pl.name).toLowerCase())) || null;
  }
  const wikiCache = {};
  function wikiSlot(title) { if (!title) return ""; const k = String(title).replace(/\s*\(.*?\)\s*/g, " ").trim(); return `<div class="mp-wiki" data-wiki="${esc(k)}"></div>`; }
  function loadWiki() {
    $$("[data-wiki]", viewEl).forEach(async (el) => {
      const k = el.dataset.wiki;
      if (!(k in wikiCache)) { el.innerHTML = `<div class="tb-skeleton" style="height:48px"></div>`; wikiCache[k] = App.geo.wiki(k).catch(() => null); }
      const w = await wikiCache[k];
      if (!el.isConnected) return;
      if (!w?.extract || /may refer to/.test(w.extract)) { el.remove(); return; }
      el.innerHTML = `${w.image && !el.closest(".mp-has-img") ? `<img class="mp-wiki-img" src="${esc(w.image)}" alt="" referrerpolicy="no-referrer">` : ""}<p>${esc(w.extract.length > 420 ? w.extract.slice(0, 420).replace(/\s\S*$/, "") + "…" : w.extract)} ${w.page ? `<a href="${esc(w.page)}" target="_blank" rel="noopener">Wikipedia ↗</a>` : ""}</p>`;
    });
  }
  function viewEvent(id) {
    const e = D.eventById[id]; if (!e) return viewTrip();
    const s = stayOf(e.stayId), gp = guidePlaceFor(e), p = s && pickFor(s.id);
    const pl = App.data.places[e.location] || App.data.places[e.title] || null;
    const imgs = [pl?.image, gp?.image].filter(Boolean);
    const summary = gp?.summary || pl?.extract || null;
    const q = (e.location || e.title) + (s ? " " + cityName(s) : "");
    const maps = hasCoords(e) ? `https://www.google.com/maps/search/?api=1&query=${e.lat},${e.lng}` : `https://www.google.com/maps/search/?api=1&query=${enc(q)}`;
    const dirs = hasCoords(e) ? `https://www.google.com/maps/dir/?api=1&destination=${e.lat},${e.lng}${hasCoords(p) ? `&origin=${p.lat},${p.lng}` : ""}` : null;
    const color = App.q.colorOf(plan, e);
    return `${back()}<div class="${imgs.length ? "mp-has-img" : ""}">${carousel(imgs, 200)}
      <div class="mp-sec"><div class="mp-kicker" style="color:${esc(color)}">${U.eventIcon(e)} ${esc((U.KIND[e.kind] || U.KIND.activity).label)}${s ? ` · ${esc(cityName(s))}` : ""}</div>
        <h1 class="mp-title">${esc(e.title)}</h1>
        <div class="tb-muted">${e.date ? esc(U.fmtDayLong(e.date)) : "Not scheduled yet"} · ${esc(U.fmtTimeRange(e.start, e.end))}${e.start && e.end ? ` (${esc(U.duration(e.start, e.end))})` : ""}</div>
        <div class="mp-chiprow" style="margin-top:6px">${e.status === "booked" ? '<span class="tb-chip green">Booked</span>' : e.status === "idea" ? '<span class="tb-chip">Idea</span>' : '<span class="tb-chip blue">Planned</span>'}${e.optional ? '<span class="tb-chip">Optional</span>' : ""}${isRemoving(e) ? '<span class="tb-chip red">Suggested for removal</span>' : ""}</div>
        ${addedBy(e)}${rsvpLine(e)}
        <div class="mp-btns"><button class="tb-btn sm primary" data-do="editEvt" data-arg="${esc(e.id)}">✎ Edit</button>${e.date ? `<button class="tb-btn sm" data-do="day" data-arg="${e.date}">Day plan</button>` : ""}<a class="tb-btn sm" href="${esc(maps)}" target="_blank" rel="noopener">Google Maps ↗</a>${dirs ? `<a class="tb-btn sm ghost" href="${esc(dirs)}" target="_blank" rel="noopener">Directions ↗</a>` : ""}</div>
      </div>
      ${sugSection((D.tidx[e.id] || []).filter((x) => /event/.test(x.type)), "Suggested changes")}
      ${summary ? `<div class="mp-sec"><p class="mp-summary">${esc(summary)}</p>${gp?.whyGo ? `<p class="tb-small"><b>Why go:</b> ${esc(gp.whyGo)}</p>` : ""}</div>` : e.kind !== "travel" && e.kind !== "note" && e.kind !== "free" ? `<div class="mp-sec">${wikiSlot(e.ref?.place || e.location || e.title)}</div>` : ""}
      <div class="mp-sec"><div class="mp-kv">
        ${e.intercity && e.from && e.to ? `<span class="i">${modeIcon(e.mode)}</span><span>${esc(e.from.name)} → ${esc(e.to.name)}</span>` : ""}
        ${e.location ? `<span class="i">📍</span><span>${esc(e.location)}</span>` : ""}
        ${e.cost?.usd ? `<span class="i">💵</span><span>${esc(costText(e.cost))}${e.cost.perPerson ? ` · ~${U.money(e.cost.usd * plan.people)} for ${plan.people}` : ""}</span>` : ""}
        ${gp?.hours ? `<span class="i">🕘</span><span>${esc(gp.hours)}</span>` : ""}
        ${gp?.ticket ? `<span class="i">🎟</span><span>${esc(gp.ticket)}</span>` : ""}
        ${gp?.duration ? `<span class="i">⏱</span><span>${esc(gp.duration)}${gp.bestTime ? ` · best: ${esc(gp.bestTime)}` : ""}</span>` : ""}
        ${gp?.mustOrder?.length ? `<span class="i">🍽</span><span>Must order: ${esc(gp.mustOrder.join(", "))}</span>` : ""}
        ${gp?.tips ? `<span class="i">💡</span><span class="tb-small">${esc(gp.tips)}</span>` : ""}
        ${hasCoords(p) && hasCoords(e) && e.kind !== "travel" ? `<span class="i">🏨</span><span>${esc(U.travelText(U.km([p.lng, p.lat], [e.lng, e.lat])))} from ${esc(p.name)}</span>` : ""}
        ${e.notes ? `<span class="i">📝</span><span class="tb-small mp-pre">${esc(e.notes)}</span>` : ""}
        ${!hasCoords(e) && e.kind !== "travel" ? `<span class="i">⌀</span><span class="tb-muted">No location on the map yet. <button class="mp-link" data-do="editEvt" data-arg="${esc(e.id)}">Add one</button></span>` : ""}
      </div>
      ${e.intercity ? `<div class="bc-book">${legLinksHtml(e)}</div>` : (e.links || []).length ? `<div class="mp-booklinks">${e.links.map((l) => `<a class="tb-btn sm" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label || "Link")} ↗</a>`).join("")}</div>` : ""}
      ${gp?.url ? `<div class="mp-booklinks"><a class="tb-btn sm ghost" href="${esc(gp.url)}" target="_blank" rel="noopener">More info ↗</a></div>` : ""}
      </div></div>`;
  }
  function rsvpLine(e) {
    if (!isGroup() || e.kind === "travel" && !e.intercity) return "";
    const ms = G().members(plan), st = (m) => G().rsvpOf(e, m.id);
    const going = ms.filter((m) => st(m) === "going").length, maybe = ms.filter((m) => st(m) === "maybe").length;
    if (going === ms.length) return `<div class="mp-rsvp"><span class="gp-rsvp">${ms.map((m) => av(m, 20)).join("")}</span><span class="tb-small tb-muted">Everyone's going</span></div>`;
    return `<div class="mp-rsvp" title="${esc(ms.map((m) => `${m.name}: ${st(m)}`).join(", "))}"><span class="gp-rsvp">${ms.map((m) => (st(m) === "going" ? av(m, 20) : av(m, 20).replace('class="gp-av ', `class="gp-av ${st(m)} `))).join("")}</span><span class="tb-small tb-muted">${going} going${maybe ? ` · ${maybe} maybe` : ""}${ms.length - going - maybe ? ` · ${ms.length - going - maybe} out` : ""}</span><button class="mp-link tb-small" data-do="editEvt" data-arg="${esc(e.id)}">Change</button></div>`;
  }
  function viewHotel(id) {
    const h = D.hotelById[id]; if (!h) return viewTrip();
    const s = stayOf(h.stayId), rooms = plan.rooms, n = nightsOf(s), L = hotelLinks(h);
    const acts = hasCoords(h) ? D.events.filter((e) => e.stayId === h.stayId).map((e) => ({ e, k: U.km([h.lng, h.lat], [e.lng, e.lat]) })).sort((x, y) => x.k - y.k) : [];
    const credit = h.theEdit || h.selectHotelCredit ? (n >= 2 ? "Chase credit eligible: 2+ nights, prepaid through Chase Travel" : "Chase credits don't apply: 1-night stay") : null;
    const pb = h.pointsBoost;
    const boost = pb && typeof pb === "object" ? (pb.boostedPoints ? `${Number(pb.boostedPoints).toLocaleString()} pts instead of ${Number(pb.originalPoints).toLocaleString()}` : Object.entries(pb).map(([k, v]) => `${k}: ${v}`).join(", ")) : pb;
    return `${back()}${carousel(h.images, 230)}
      <div class="mp-sec">
        <h1 class="mp-title">${esc(h.name)}</h1>
        <div class="tb-muted">${h.stars ? `<span class="stars">${starStr(h.stars)}</span> ${h.stars}-star` : "Hotel"}${h.rating ? " · " + esc(h.rating) : ""}${h.brand ? " · " + esc(h.brand) : ""}</div>
        <div class="mp-chiprow" style="margin-top:6px">${hotelChips(h)}${isPicked(h) ? '<span class="tb-chip red">★ Your pick</span>' : ""}</div>
        ${hotelSugBadge(h) ? `<div class="mp-hsugrow">${hotelSugBadge(h, 20)}</div>` : ""}
        <div class="mp-btns">${(() => { const pb = pickBtn(h); return `<button class="tb-btn ${pb.primary ? "primary" : ""} ${pb.sug ? "mp-sugbtn" : ""}" data-do="${pb.act}" data-arg="${esc(pb.arg)}" style="${pb.c || pb.sug ? `--c:${esc(pb.c || mColor(G()?.me(plan)))}` : ""}">${esc(pb.label)}</button>`; })()}</div>
        <div class="bc-book">
          ${ext(L.chase, L.chaseDirect ? "Book on Chase Travel" : "Open Chase Travel", "main", L.chaseDirect ? "sign in · 8x pts ↗" : "↗")}
          <div class="bc-row2">${ext(L.booking, "Booking.com")}${ext(L.google, "Google Hotels")}${ext(L.maps, "Maps")}</div>
        </div>
        ${h.pn != null ? stat([[U.money(h.pn), "per room / night"], [U.money(h.total != null ? h.total * rooms : null), `${plural(rooms, "room")} · ${n} nt`], [U.money(h.total != null ? (h.total * rooms) / plan.people : null), "per person"]]) : ""}
      </div>
      <div class="mp-sec"><div class="mp-kv">
        <span class="i">📅</span><span>${s.checkin ? `${esc(U.fmtDay(s.checkin))} → ${esc(U.fmtDay(s.checkout))} · ${plural(n, "night")} · ` : ""}${esc(s.name)}</span>
        ${h.area ? `<span class="i">📍</span><span>${esc(h.area)}${h.coordsApprox ? " <span class='tb-muted'>(approximate location)</span>" : ""}</span>` : ""}
        ${h.points != null ? `<span class="i">◎</span><span>${Number(h.points).toLocaleString()} points${boost ? ` · <b>Points Boost:</b> ${esc(boost)}` : ""}</span>` : ""}
        ${credit ? `<span class="i">💳</span><span>${credit}</span>` : ""}
        ${h.theEdit ? `<span class="i">✦</span><span>The Edit perks: daily breakfast for 2, $100 property credit, room upgrade and early/late checkout when available</span>` : ""}
        ${h.notes ? `<span class="i">ℹ︎</span><span class="tb-small">${esc(h.notes)}</span>` : ""}
      </div></div>
      ${acts.length ? `<div class="mp-sec slim"><h3>Distance to this stop's plans</h3><div class="tb-small tb-muted">Straight-line; times are rough estimates.</div></div>
      ${acts.slice(0, 25).map(({ e, k }) => `<div class="mp-row" data-do="evt" data-arg="${esc(e.id)}" role="button" tabindex="0"><div class="mp-evic sm" style="--c:${esc(App.q.colorOf(plan, e))}">${U.eventIcon(e)}</div><div class="grow"><div class="ttl ell">${esc(e.title)}</div><div class="tb-small tb-muted">${esc(e.date ? U.fmtDay(e.date) : "")}</div></div><div class="tb-small tb-muted dist">${esc(U.travelText(k))}</div></div>`).join("")}` : ""}`;
  }
  function viewGuide(id) {
    const g = D.guideById[id]; if (!g) return viewTrip();
    const s = stayOf(g.stayId), img = g.image || placeImg(g.name), p = pickFor(s.id);
    return `${back()}<div class="${img ? "mp-has-img" : ""}">${carousel([img], 200)}
      <div class="mp-sec"><div class="mp-kicker" style="color:${g.food ? "#e37400" : "#9334e6"}">${g.food ? "🍴 " + esc(g.cuisine || "Food") : "★ " + esc(g.category || "Guide pick")} · ${esc(cityName(s))}</div>
        <h1 class="mp-title">${esc(g.name)}${g.localName ? ` <span class="tb-muted mp-local">${esc(g.localName)}</span>` : ""}</h1>
        ${g.price || g.area ? `<div class="tb-muted">${esc([g.price, g.area].filter(Boolean).join(" · "))}</div>` : ""}
        <div class="mp-btns">${g.inPlan ? `<span class="tb-chip green">✓ In your plan</span>` : `<button class="tb-btn sm primary" data-do="guideAdd" data-arg="${esc(g.id)}">＋ Add to plan</button>`}<a class="tb-btn sm" href="https://www.google.com/maps/search/?api=1&query=${enc(g.name + " " + cityName(s))}" target="_blank" rel="noopener">Google Maps ↗</a>${g.url ? `<a class="tb-btn sm ghost" href="${esc(g.url)}" target="_blank" rel="noopener">Website ↗</a>` : ""}</div>
      </div>
      <div class="mp-sec">${g.summary ? `<p class="mp-summary">${esc(g.summary)}</p>` : wikiSlot(g.name)}${g.whyGo ? `<p class="tb-small"><b>Why go:</b> ${esc(g.whyGo)}</p>` : ""}
        <div class="mp-kv">
        ${g.hours ? `<span class="i">🕘</span><span>${esc(g.hours)}</span>` : ""}
        ${g.ticket ? `<span class="i">🎟</span><span>${esc(g.ticket)}</span>` : g.priceUsd ? `<span class="i">💵</span><span>~${U.money(g.priceUsd)} pp</span>` : ""}
        ${g.duration ? `<span class="i">⏱</span><span>${esc(g.duration)}${g.bestTime ? ` · best: ${esc(g.bestTime)}` : ""}</span>` : ""}
        ${g.mustOrder?.length ? `<span class="i">🍽</span><span>Must order: ${esc(g.mustOrder.join(", "))}</span>` : ""}
        ${g.tips ? `<span class="i">💡</span><span class="tb-small">${esc(g.tips)}</span>` : ""}
        ${hasCoords(p) ? `<span class="i">🏨</span><span>${esc(U.travelText(U.km([p.lng, p.lat], [g.lng, g.lat])))} from ${esc(p.name)}</span>` : ""}
      </div></div></div>`;
  }
  function viewLive() {
    const l = state.live; if (!l) return viewTrip();
    const near = nearestStay([l.lng, l.lat]);
    const k = near ? U.km([l.lng, l.lat], [near.lng, near.lat]) : null;
    return `${back()}<div class="mp-sec"><div class="mp-kicker">📍 ${esc(l.type || "Place")}</div><h1 class="mp-title">${esc(l.name)}</h1><div class="tb-muted">${esc(l.label || "")}</div>
      ${near && k != null ? `<div class="tb-small tb-muted" style="margin-top:4px">${k < 80 ? `${esc(U.travelText(k))} from ${esc(cityName(near))}` : `${Math.round(k).toLocaleString()} km from ${esc(cityName(near))}`}</div>` : ""}
      <div class="mp-btns"><button class="tb-btn sm primary" data-do="liveAdd">＋ Add to plan</button><button class="tb-btn sm" data-do="liveStop">🛏 Add as a stop</button><a class="tb-btn sm ghost" href="https://www.google.com/maps/search/?api=1&query=${l.lat},${l.lng}" target="_blank" rel="noopener">Google Maps ↗</a></div></div>
      <div class="mp-sec">${wikiSlot(l.name)}</div>`;
  }

  // ───────────── Search ─────────────
  function buildIndex() {
    const p = plan; if (!p) return;
    const ix = [];
    p.stays.forEach((s, i) => ix.push({ k: "stay", id: s.id, t: s.name, s: `Stop ${i + 1}${s.checkin ? ` · ${U.fmtDate(s.checkin)}–${U.fmtDate(s.checkout)}` : ""}`, ic: `<span style="color:${esc(s.color)}">●</span>` }));
    D.days.forEach((d) => { const gd = guideDay(d); ix.push({ k: "day", id: d, t: U.fmtDayLong(d), s: gd?.title || App.q.stayForDate(p, d)?.name || "", ic: "🗓" }); });
    p.events.forEach((e) => ix.push({ k: "evt", id: e.id, t: e.title, s: [e.date ? U.fmtDay(e.date) : "Unscheduled", e.location].filter(Boolean).join(" · "), ic: U.eventIcon(e) }));
    D.guide.filter((g) => !g.inPlan).forEach((g) => ix.push({ k: "guide", id: g.id, t: g.name, s: `Guide pick · ${cityName(stayOf(g.stayId))}${g.cuisine ? " · " + g.cuisine : ""}`, ic: g.food ? "🍴" : "★" }));
    D.hotels.forEach((h) => ix.push({ k: "hotel", id: h.id, t: h.name, s: `${cityName(stayOf(h.stayId))} · ${U.money(h.pn)}/nt${h.theEdit ? " · The Edit" : ""}`, ic: "🏨" }));
    ix.forEach((x) => (x.hay = (x.t + " " + x.s).toLowerCase()));
    D.index = ix;
  }
  const KIND_W = { stay: 0, day: 0.6, evt: 0.8, guide: 1.2, hotel: 2 };
  function searchLocal(q) {
    q = q.trim().toLowerCase(); if (!q) return [];
    const reEsc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const res = q.split(/\s+/).map((w) => new RegExp("(^|[^\\p{L}\\p{N}])" + reEsc(w), "u"));
    return D.index.filter((x) => res.every((r) => r.test(x.hay)))
      .map((x) => { const t = x.t.toLowerCase(); return { ...x, score: (t.startsWith(q) ? 0 : t.includes(q) ? 0.4 : res.every((r) => r.test(t)) ? 0.7 : 1.2) + KIND_W[x.k] }; })
      .sort((a, b) => a.score - b.score).slice(0, 10);
  }
  let resList = [], resIdx = 0, liveList = [], liveSeq = 0, liveState = "";
  function showResults() {
    const q = qInput.value.trim();
    resList = searchLocal(q);
    const all = [...resList, ...liveList.map((p) => ({ k: "live", p, t: p.name, s: p.label, ic: "📍" }))];
    resIdx = Math.min(resIdx, Math.max(0, all.length - 1));
    const row = (r, i) => `<div class="mp-res ${i === resIdx ? "on" : ""}" data-i="${i}" role="option" aria-selected="${i === resIdx}"><div class="ic">${r.ic}</div><div class="grow"><div class="t ell">${esc(r.t)}</div><div class="s ell">${esc(r.s || "")}</div></div></div>`;
    let html = "";
    if (resList.length) html += `<div class="mp-res-h">In your trip</div>` + resList.map(row).join("");
    if (liveList.length) html += `<div class="mp-res-h">Places on the map</div>` + liveList.map((p, j) => row({ ic: "📍", t: p.name, s: p.label }, resList.length + j)).join("");
    else if (liveState === "loading") html += `<div class="mp-res-h">Places on the map</div><div class="mp-res muted"><div class="tb-skeleton" style="height:14px;width:60%"></div></div>`;
    else if (liveState === "offline") html += `<div class="mp-res muted">Place search is offline right now.</div>`;
    if (!html && q) html = `<div class="mp-res muted">No matches for “${esc(q)}”</div>`;
    resultsEl.innerHTML = html;
    resultsEl.classList.toggle("open", !!q);
    resultsEl._all = all;
  }
  const runLive = U.debounce(async () => {
    const q = qInput.value.trim(), my = ++liveSeq;
    if (q.length < 3) { liveList = []; liveState = ""; showResults(); return; }
    liveState = "loading"; showResults();
    try {
      const c = map?.getCenter();
      const r = await App.geo.search(q, { limit: 6, near: c ? [c.lng, c.lat] : undefined });
      if (my !== liveSeq) return;
      liveList = r; liveState = "";
    } catch (e) { if (my !== liveSeq) return; liveList = []; liveState = "offline"; }
    showResults();
  }, 300);
  function choose(r) {
    if (!r) return;
    resultsEl.classList.remove("open"); qInput.blur();
    if (r.k === "live") return openLive(r.p);
    if (r.k === "stay") openStay(r.id);
    else if (r.k === "day") openDay(r.id);
    else if (r.k === "evt") openEvent(r.id);
    else if (r.k === "guide") { if (!state.layers.guide) toggleLayer("guide", true); openGuide(r.id); }
    else if (r.k === "hotel") openHotel(r.id);
  }

  // ───────────── Actions (event delegation) ─────────────
  function toggleLayer(k, on) {
    state.layers[k] = on ?? !state.layers[k];
    savePrefs({ layers: state.layers });
    if (k === "sug") pushSugs();
    applyLayerVisibility(); renderChips(); updateZoomUi();
  }
  const ACTIONS = {
    back: goBack, stay: (id) => openStay(id), day: (iso) => openDay(iso), evt: (id) => openEvent(id), hotel: (id) => openHotel(id), guide: (id) => openGuide(id),
    editEvt: (id) => editEvent(id),
    leg: (id) => { const e = D.legs.find((l) => l.id === id); if (!e) return openEvent(id); fit([[e.from.lng, e.from.lat], [e.to.lng, e.to.lat]], { maxZoom: 9 }); map?.once("moveend", () => showLegCard(e)); },
    fly: (arg) => { const [lng, lat, z] = arg.split(",").map(Number); map?.flyTo({ center: [lng, lat], zoom: z || 12, padding: mapPadding(), essential: true }); },
    pick: (id) => {
      const h = D.hotelById[id]; if (!h) return;
      const was = isPicked(h), s = stayOf(h.stayId), sug = suggesting();
      App.store.setHotel(plan.id, h.stayId, was ? null : { ...h, pn: h.pn, total: h.total }); // in suggest mode this becomes a suggestion (and toasts)
      if (!sug) App.ui.toast(was ? "Hotel pick removed" : `★ ${h.name} picked for ${cityName(s)}`, { action: { label: "Undo", fn: () => App.store.undo() } });
      if (card?.isOpen() && D.hotelById[id]) showHotelCard(D.hotelById[id]);
    },
    guideAdd: (id) => {
      const g = D.guideById[id]; if (!g) return;
      const s = stayOf(g.stayId);
      card?.remove();
      addToPlan({ title: g.name, kind: g.food ? "meal" : g.category === "shopping" ? "shopping" : g.category === "nightlife" ? "nightlife" : "activity", location: g.name, lat: g.lat, lng: g.lng, stayId: g.stayId, date: draftDate(s),
        notes: [g.summary, g.tips].filter(Boolean).join("\n"), cost: g.priceUsd ? { usd: g.priceUsd, perPerson: true } : null, links: g.url ? [{ label: "Info", url: g.url }] : [], ref: { place: g.name }, status: "idea" });
    },
    addStop: () => addStop(),
    sugCard: (arg) => { const [id, list] = String(arg).split("|"); showSugCard(id, { list: list ? list.split(",") : null, fly: !card?.isOpen() }); },
    sugVote: (arg) => { const [id, v] = String(arg).split("|"); if (D.sugById[id]) G().vote(plan.id, id, +v); },
    sugAccept: (id) => {
      const s = D.sugById[id]; if (!s) return;
      const a = authorOf(s), subj = sugSubject(s);
      if (G().accept(plan.id, id)) { if (state.cardKind === "sug" && state.cardId === id) card.remove(); App.ui.toast(`Accepted ${s.authorId === meId() ? "your" : who(a) + "'s"} suggestion: ${subj}`, { action: { label: "Undo", fn: () => App.store.undo() } }); }
      else App.ui.toast("Couldn't apply that: the item it changes no longer exists");
    },
    sugDecline: (id) => {
      const s = D.sugById[id]; if (!s) return;
      const mine = s.authorId === meId(), subj = sugSubject(s);
      if (mine) G().withdraw(plan.id, id); else G().decline(plan.id, id);
      if (state.cardKind === "sug" && state.cardId === id) card.remove();
      App.ui.toast(mine ? `Withdrew your suggestion: ${subj}` : `Not now: ${subj}`, { action: { label: "Undo", fn: () => App.store.undo() } });
    },
    sugDiscuss: (id) => openDiscuss(id),
    addTravel: () => addToPlan({ kind: "travel", intercity: true, title: "Travel", date: plan.startDate }),
    addToDay: (iso) => { const s = App.q.stayForDate(plan, iso); addToPlan({ date: iso, stayId: s?.id || null, kind: "activity" }); },
    addToStay: (id) => { const s = stayOf(id); addToPlan({ date: draftDate(s), stayId: id, kind: "activity" }); },
    stayHotels: (id) => { openStay(id); setTimeout(() => $(".mp-sec.slim h3", viewEl)?.scrollIntoView({ behavior: "smooth" }), 50); },
    gen: (arg) => {
      if (!App.scheduler?.open) return App.ui.toast("The itinerary generator isn't available yet");
      if (!arg) return App.scheduler.open(plan.id);
      App.scheduler.open(plan.id, /^\d{4}-\d\d-\d\d$/.test(arg) ? { date: arg } : { stayId: arg });
    },
    editStops: () => (App.editor?.editStops ? App.editor.editStops(plan.id) : App.ui.toast("The stops editor isn't available yet")),
    guideView: (k) => App.router.go("guides", k),
    calendar: (iso) => App.router.go("calendar", "day", iso),
    newPlan: () => (App.editor?.newPlan ? App.editor.newPlan() : App.ui.toast("Plan wizard isn't available yet")),
    more: () => { state.listLimit += LIST_PAGE * 2; render(true); },
    clearDay: () => { setDay(null); if (state.view?.type === "day") { state.view = state.view.from || null; render(); syncRoute(); } fitPlan(); },
    clearFilters: () => { Object.assign(state.filters, { max: "", stars: "", refundable: false, edit: false, credit: false, boost: false, picked: false }); renderChips(); refreshHotels(); render(true); },
    liveAdd: () => { const l = state.live; if (!l) return; const near = nearestStay([l.lng, l.lat]); addToPlan({ title: l.name, location: l.label || l.name, lat: l.lat, lng: l.lng, kind: "activity", stayId: near?.id || null, date: draftDate(near) }); },
    liveStop: () => { const l = state.live; if (l) addStop({ name: l.city || l.name, lat: l.lat, lng: l.lng }); },
  };
  function onRootClick(e) {
    const car = e.target.closest("[data-car]");
    if (car) { e.preventDefault(); e.stopPropagation(); const c = car.parentElement.querySelector(".mp-car"); c.scrollBy({ left: c.clientWidth * +car.dataset.car, behavior: "smooth" }); return; }
    const el = e.target.closest("[data-do]");
    if (!el || !root.contains(el)) return;
    const fn = ACTIONS[el.dataset.do]; if (!fn) return;
    e.preventDefault(); e.stopPropagation();
    fn(el.dataset.arg);
  }

  // ───────────── Mobile bottom sheet ─────────────
  function sheetHeights() { const h = root.clientHeight; return [150, Math.round(h * 0.5), h - 64]; }
  function setSheet(i, animate = true) {
    state.sheet = U.clamp(i, 0, 2);
    if (!isMobile()) { panel.style.height = ""; root.style.removeProperty("--sheet-h"); return; }
    const h = sheetHeights()[state.sheet];
    panel.classList.toggle("anim", animate);
    panel.style.height = h + "px"; root.style.setProperty("--sheet-h", h + "px");
    root.dataset.sheet = state.sheet;
    setTimeout(() => map?.resize(), animate ? 260 : 0);
  }
  function wireSheet() {
    const handle = $(".mp-handle", root);
    let startY = null, startH = 0, moved = false;
    handle.addEventListener("pointerdown", (e) => { if (!isMobile()) return; startY = e.clientY; startH = panel.offsetHeight; moved = false; panel.classList.remove("anim"); handle.setPointerCapture(e.pointerId); });
    handle.addEventListener("pointermove", (e) => {
      if (startY == null) return;
      const dy = e.clientY - startY; if (Math.abs(dy) > 4) moved = true;
      const [a, , c] = sheetHeights(), h = U.clamp(startH - dy, a - 40, c);
      panel.style.height = h + "px"; root.style.setProperty("--sheet-h", h + "px");
    });
    const end = () => {
      if (startY == null) return; startY = null;
      if (!moved) return setSheet((state.sheet + 1) % 3);
      const h = panel.offsetHeight, hs = sheetHeights();
      let best = 0; hs.forEach((x, i) => { if (Math.abs(x - h) < Math.abs(hs[best] - h)) best = i; });
      setSheet(best);
    };
    handle.addEventListener("pointerup", end); handle.addEventListener("pointercancel", end);
    handle.addEventListener("keydown", (e) => { if (e.key === "ArrowUp") setSheet(state.sheet + 1); if (e.key === "ArrowDown") setSheet(state.sheet - 1); });
  }

  // ───────────── Mount ─────────────
  function mount(el, p) {
    const pf = prefs();
    if (pf.layers) Object.assign(state.layers, pf.layers);
    state.satellite = !!pf.satellite;
    state.collapsed = !!pf.collapsed;
    state.hiddenAuthors = Array.isArray(pf.sugHidden) ? pf.sugHidden : [];
    root = U.h(`<div class="mp ${state.collapsed ? "pc" : ""}">
      <div class="mp-map" aria-label="Map"></div>
      <aside class="mp-panel" aria-label="Trip panel">
        <div class="mp-handle" role="button" tabindex="0" aria-label="Resize panel"><span></span></div>
        <button class="mp-collapse" aria-label="Collapse side panel" title="Collapse side panel">◀</button>
        <div class="mp-search" role="search">
          <input class="mp-q" type="search" placeholder="Search your trip or any place  ( / )" autocomplete="off" spellcheck="false" aria-label="Search" role="combobox" aria-expanded="false">
          <span class="icon" aria-hidden="true">⌕</span>
          <div class="mp-results" role="listbox"></div>
        </div>
        <nav class="mp-tabs" role="tablist">
          <button class="mp-tab on" data-tab="trip" role="tab">Trip</button>
          <button class="mp-tab" data-tab="places" role="tab">Places</button>
          <button class="mp-tab" data-tab="hotels" role="tab">Hotels</button>
          <button class="mp-tab" data-tab="transport" role="tab">Getting around</button>
        </nav>
        <div class="mp-view"></div>
      </aside>
      <div class="mp-chips" role="toolbar" aria-label="Map layers and filters"></div>
      <div class="mp-zoomhint hide">Zoom in on a city to see hotels and prices</div>
      <button class="mp-layers" title="Switch map type" aria-label="Switch map type"><span>Satellite</span></button>
      <div class="mp-timeline" role="toolbar" aria-label="Trip days"></div>
      <div class="mp-empty" hidden></div>
    </div>`);
    el.appendChild(root);
    mapEl = $(".mp-map", root); panel = $(".mp-panel", root); viewEl = $(".mp-view", root);
    qInput = $(".mp-q", root); resultsEl = $(".mp-results", root);

    root.addEventListener("click", onRootClick);
    root.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-do][role=button]")) { e.preventDefault(); e.target.click(); } });
    root.addEventListener("error", (e) => {
      const t = e.target; if (t.tagName !== "IMG") return;
      const l = JSON.parse(t.dataset.alt || "[]");
      if (l.length) { t.src = l.shift(); t.dataset.alt = JSON.stringify(l); }
      else if (t.closest(".mp-car")) { const car = t.closest(".mp-car-wrap"); t.remove(); if (car && !car.querySelector("img")) car.remove(); }
      else if (t.classList.contains("pp-img") || t.classList.contains("mp-wiki-img")) t.remove();
      else t.style.visibility = "hidden";
    }, true);
    root.addEventListener("scroll", (e) => {
      const car = e.target; if (!car.classList?.contains("mp-car")) return;
      const n = car.querySelectorAll("img").length, i = Math.round(car.scrollLeft / car.clientWidth) + 1;
      const c = car.parentElement.querySelector(".mp-car-count"); if (c) c.textContent = `${Math.min(i, n)} / ${n}`;
    }, true);
    root.addEventListener("mouseover", (e) => {
      const r = e.target.closest("[data-hover-hotel],[data-hover-stay]"); if (!r || r._hov) return;
      r._hov = true; r.addEventListener("mouseleave", () => { r._hov = false; hideTip(); stayMarkers[r.dataset.hoverStay]?.getElement().classList.remove("hl"); }, { once: true });
      if (r.dataset.hoverHotel) { const h = D.hotelById[r.dataset.hoverHotel]; if (h && hasCoords(h) && map && map.getZoom() >= HOTEL_MINZOOM - 1) tip([h.lng, h.lat], hotelMini(h), 16); }
      if (r.dataset.hoverStay) stayMarkers[r.dataset.hoverStay]?.getElement().classList.add("hl");
    });

    $$(".mp-tab", root).forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
    $(".mp-collapse", root).onclick = () => {
      state.collapsed = !state.collapsed; root.classList.toggle("pc", state.collapsed);
      $(".mp-collapse", root).textContent = state.collapsed ? "▶" : "◀";
      $(".mp-collapse", root).setAttribute("aria-label", state.collapsed ? "Expand side panel" : "Collapse side panel");
      savePrefs({ collapsed: state.collapsed });
    };
    $(".mp-collapse", root).textContent = state.collapsed ? "▶" : "◀";
    const chips = $(".mp-chips", root);
    chips.addEventListener("change", (e) => {
      const id = e.target.dataset.filter; if (!id) return;
      state.filters[id] = e.target.value; state.listLimit = LIST_PAGE;
      e.target.closest(".mp-fchip").classList.toggle("on", !!e.target.value && !(id === "sort" && e.target.value === "price"));
      refreshHotels(); render(true);
    });
    chips.addEventListener("click", (e) => {
      const t = e.target.closest("[data-toggle]"), l = e.target.closest("[data-layer]");
      if (t) { const k = t.dataset.toggle; state.filters[k] = !state.filters[k]; state.listLimit = LIST_PAGE; t.classList.toggle("on", state.filters[k]); t.setAttribute("aria-pressed", state.filters[k]); refreshHotels(); render(true); }
      if (l) toggleLayer(l.dataset.layer);
      const w = e.target.closest("[data-sugwho]"); if (w) sugWhoPopover(w);
    });
    const layersBtn = $(".mp-layers", root);
    const setLayerThumb = () => {
      layersBtn.style.backgroundImage = state.satellite ? "url(https://tile.openstreetmap.org/6/52/26.png)" : "url(https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/6/26/52)";
      $("span", layersBtn).textContent = state.satellite ? "Map" : "Satellite";
    };
    layersBtn.onclick = () => {
      state.satellite = !state.satellite; savePrefs({ satellite: state.satellite });
      if (ready) map.setLayoutProperty("sat", "visibility", state.satellite ? "visible" : "none");
      setLayerThumb();
    };
    setLayerThumb();
    $(".mp-timeline", root).addEventListener("click", (e) => { const b = e.target.closest(".mp-tday"); if (b) openDay(b.dataset.d); });

    // Search
    qInput.addEventListener("input", () => { resIdx = 0; liveList = []; showResults(); runLive(); qInput.setAttribute("aria-expanded", "true"); });
    qInput.addEventListener("focus", () => { if (qInput.value.trim()) showResults(); if (isMobile() && state.sheet < 1) setSheet(1); });
    qInput.addEventListener("blur", () => setTimeout(() => { resultsEl.classList.remove("open"); qInput.setAttribute("aria-expanded", "false"); }, 150));
    qInput.addEventListener("keydown", (e) => {
      const all = resultsEl._all || [];
      if (e.key === "ArrowDown") { resIdx = Math.min(resIdx + 1, all.length - 1); showResults(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { resIdx = Math.max(resIdx - 1, 0); showResults(); e.preventDefault(); }
      else if (e.key === "Enter") { e.preventDefault(); choose(all[resIdx]); }
      else if (e.key === "Escape") { e.stopPropagation(); qInput.value = ""; liveList = []; showResults(); qInput.blur(); }
    });
    resultsEl.addEventListener("mousedown", (e) => { const r = e.target.closest(".mp-res[data-i]"); if (!r) return; e.preventDefault(); choose((resultsEl._all || [])[+r.dataset.i]); });

    // Keyboard shortcuts (only while the map view is active)
    App.ui.shortcut("/", () => qInput.focus(), "Search the map", { view: "map" });
    App.ui.shortcut("arrowright", () => stepDay(1), "Next day", { view: "map" });
    App.ui.shortcut("arrowleft", () => stepDay(-1), "Previous day", { view: "map" });
    App.ui.shortcut("escape", () => { if (card?.isOpen()) card.remove(); else if (state.view) goBack(); else if (state.day) ACTIONS.clearDay(); }, null, { view: "map" });

    wireSheet();
    addEventListener("resize", U.debounce(() => { if (!visible) return; setSheet(state.sheet, false); map?.resize(); }, 120));

    plan = p; lastPlanId = p?.id;
    rebuild();
    renderChrome();
    render();
    initMap();
    setSheet(1, false);
  }
  function stepDay(dir) {
    if (!D.days.length) return;
    const i = state.day ? D.days.indexOf(state.day) + dir : dir > 0 ? 0 : D.days.length - 1;
    openDay(D.days[U.clamp(i, 0, D.days.length - 1)]);
  }
  function renderChrome() { renderChips(); renderTimeline(); renderEmpty(); updateZoomUi(); }

  // Validate the open panel view after the plan changed underneath it
  function validateView() {
    let v = state.view;
    const ok = (x) => !x || (x.type === "stay" ? !!stayOf(x.id) : x.type === "event" ? !!D.eventById[x.id] : x.type === "hotel" ? !!D.hotelById[x.id] : x.type === "guide" ? !!D.guideById[x.id] : x.type === "day" ? D.days.includes(x.iso) : true);
    while (v && !ok(v)) v = v.from;
    // re-link hotel views whose id changed (e.g. a synthetic pick removed)
    state.view = v || null;
    if (state.day && !D.days.includes(state.day)) state.day = null;
    if (state.selectedHotel && !D.hotelById[state.selectedHotel]) state.selectedHotel = null;
  }

  function refresh(p) {
    if (!root) return;
    const switched = (p?.id || null) !== (lastPlanId || null);
    plan = p; lastPlanId = p?.id;
    if (switched) { state.view = null; state.day = null; state.selectedHotel = null; state.tab = "trip"; card?.remove(); liveMarker?.remove(); qInput.value = ""; liveList = []; resultsEl.classList.remove("open"); }
    rebuild();
    validateView();
    pushSources(); buildMarkers();
    renderChrome();
    render(!switched);
    if (!switched) refreshCard(); else state.hiddenAuthors = state.hiddenAuthors.filter((id) => memberOf(id));
    if (switched && ready) fitPlan();
    if (switched) syncRoute();
  }
  function applyArgs(args) {
    if (!args?.length) return;
    if (args[0] === "stay" && args[1]) openStay(args[1]);
    else if (args[0] === "day" && args[1]) openDay(args[1]);
  }
  function show(args, p) {
    visible = true;
    if ((p?.id || null) !== (lastPlanId || null) || p !== plan) refresh(p);
    setSheet(state.sheet, false);
    requestAnimationFrame(() => map?.resize());
    if (!args?.length) return;
    const same = (args[0] === "stay" && state.view?.type === "stay" && state.view.id === args[1]) || (args[0] === "day" && state.view?.type === "day" && state.view.iso === args[1]);
    if (same) return;
    if (ready) applyArgs(args); else pendingArgs = args;
  }
  function hide() { visible = false; hideTip(); card?.remove(); App.ui.closePopover?.(); }

  App.views.register("map", { title: "Map", icon: "🗺️", order: 1, key: "m", mount, show, hide, refresh });

  // ───────────── Public API + bus ─────────────
  function focusEvent(id) {
    const e = D.eventById[id] || plan?.events.find((x) => x.id === id); if (!e) return;
    whenReady(() => openEvent(id));
  }
  function focusStay(id) { whenReady(() => openStay(id)); }
  function focus({ lng, lat, zoom, name } = {}) {
    if (lng == null || lat == null) return;
    whenReady(() => { if (name) openLive({ name, label: "", lat, lng, zoom }); else map.flyTo({ center: [lng, lat], zoom: zoom || 13, padding: mapPadding(), essential: true }); });
  }
  App.map = { focus, focusEvent, focusStay, get instance() { return map; } };
  App.on("focus:event", (d) => d?.eventId && root && focusEvent(d.eventId));
  App.on("focus:stay", (d) => d?.stayId && root && focusStay(d.stayId));
  App.on("focus:place", (d) => d && root && focus(d));
  // Suggest mode / acting person only change labels and "mine" states: re-render without touching the map.
  const onGroupUi = () => { if (!root || !plan) return; renderChips(); render(true); refreshCard(); };
  App.on("group:mode", onGroupUi);
  App.on("group:me", onGroupUi);
})();
