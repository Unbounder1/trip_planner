/* Tripboard Ops: the admin console. Vanilla JS, no build. Talks to /api/admin/* (admins only).
   CSP note: no inline handlers anywhere; everything is wired with addEventListener / delegation. */
(() => {
  "use strict";

  // ───────────────────────────── utils ─────────────────────────────
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ESC[c]);
  const nf = new Intl.NumberFormat("en");
  const num = (n) => (n == null ? "–" : nf.format(n));
  const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
  const PHOTON = "https://photon.komoot.io/api/";
  const PROVIDER_LABEL = { osm: "OpenStreetMap", amadeus: "Amadeus", liteapi: "LiteAPI", xotelo: "Xotelo (TripAdvisor)", serpapi: "Google Hotels (live)", import: "Import", build: "build.py", images: "fetch_place_images.py", backup: "Backup" };

  function fmtBytes(n) {
    if (n == null) return "–";
    const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + " " + u[i];
  }
  function fmtDur(s) {
    if (s == null || !isFinite(s)) return "–";
    s = Math.max(0, Math.round(s));
    if (s < 60) return s + " s";
    if (s < 3600) return Math.floor(s / 60) + " min " + (s % 60 ? (s % 60) + " s" : "");
    if (s < 86400) return Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
    return Math.floor(s / 86400) + " d " + Math.round((s % 86400) / 3600) + " h";
  }
  function ago(iso) {
    if (!iso) return "never";
    const t = Date.parse(iso.endsWith("Z") || /[+-]\d\d:\d\d$/.test(iso) ? iso : iso + "Z");
    if (!isFinite(t)) return iso;
    const d = (Date.now() - t) / 1000;
    if (d < 45) return "just now";
    if (d < 3600) return Math.round(d / 60) + " min ago";
    if (d < 86400) return Math.round(d / 3600) + " h ago";
    if (d < 86400 * 30) return Math.round(d / 86400) + " d ago";
    return new Date(t).toLocaleDateString();
  }
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const chip = (status, label) => `<span class="chip ${esc(status)}">${esc(label || status)}</span>`;

  async function api(method, path, body) {
    const opt = { method, credentials: "same-origin", headers: { "X-Tripboard": "1", Accept: "application/json" } };
    if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
    let res;
    try { res = await fetch(path, opt); } catch (e) { const err = new Error("Can't reach the server."); err.status = 0; throw err; }
    let data = null;
    try { data = await res.json(); } catch (e) { /* empty */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || "Request failed (" + res.status + ")");
      err.status = res.status; err.code = data && data.code;
      if (res.status === 401 && path !== "/api/me" && !path.startsWith("/api/auth")) showGate();
      throw err;
    }
    return data;
  }

  function toast(msg, kind) {
    const el = document.createElement("div");
    el.className = "toast " + (kind || "");
    el.setAttribute("role", kind === "error" ? "alert" : "status");
    el.textContent = msg;
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), kind === "error" ? 6500 : 3500);
  }
  const fail = (e) => toast(e.message || String(e), "error");

  function dialog({ title, html, ok = "OK", cancel = "Cancel", danger = false }) {
    const d = $("#dialog");
    $("#dialog-title").textContent = title;
    $("#dialog-body").innerHTML = html || "";
    $("#dialog-ok").textContent = ok;
    $("#dialog-ok").className = "btn " + (danger ? "danger" : "primary");
    $("#dialog-cancel").hidden = cancel === null;
    $("#dialog-cancel").textContent = cancel || "Cancel";
    return new Promise((resolve) => {
      const done = () => { d.removeEventListener("close", done); resolve(d.returnValue === "ok"); };
      d.addEventListener("close", done);
      d.returnValue = "cancel";
      d.showModal();
      $("#dialog-ok").focus();
    });
  }

  // ───────────────────────────── auth gate ─────────────────────────────
  const S = { me: null, view: null, timers: [], overview: null, adminSetup: false };
  const GATE_MSG = "Sign in with your Tripboard account. Admins are set by ADMIN_EMAILS on the server.";

  // /api/health says whether an ADMIN_EMAILS address still has no account (a fresh server): then the gate
  // offers "Create your admin account" (the normal sign-up API with adminSetup: true; the server checks the email).
  async function checkAdminSetup() {
    try { S.adminSetup = !!(await api("GET", "/api/health")).adminSetup; } catch (e) { S.adminSetup = false; }
    $("#setup-offer").hidden = !S.adminSetup;
  }
  function showGate(msg) {
    $("#app").hidden = true; $("#gate").hidden = false;
    $("#login-form").hidden = false; $("#not-admin").hidden = true; $("#setup-form").hidden = true;
    if (msg) $("#gate-msg").textContent = msg;
    checkAdminSetup();
    setTimeout(() => $("#login-email").focus(), 0);
  }
  function showSetup() {
    $("#login-form").hidden = true; $("#setup-form").hidden = false; $("#setup-error").textContent = "";
    $("#setup-email").value = $("#login-email").value.trim();
    $("#setup-password").value = $("#login-password").value;
    $("#login-password").value = "";
    setTimeout(() => ($("#setup-email").value ? $("#setup-name") : $("#setup-email")).focus(), 0);
  }
  $("#setup-open").addEventListener("click", showSetup);
  $("#setup-back").addEventListener("click", () => {
    $("#setup-form").hidden = true; $("#login-form").hidden = false;
    $("#login-email").value = $("#setup-email").value.trim();
    setTimeout(() => $("#login-password").focus(), 0);
  });
  $("#setup-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const err = $("#setup-error"); err.textContent = "";
    const email = $("#setup-email").value.trim(), name = $("#setup-name").value.trim(), password = $("#setup-password").value;
    if (!email) { err.textContent = "Enter your admin email."; return $("#setup-email").focus(); }
    if (!name) { err.textContent = "Enter your name."; return $("#setup-name").focus(); }
    if (password.length < 8) { err.textContent = "Passwords need at least 8 characters."; return $("#setup-password").focus(); }
    try {
      await api("POST", "/api/auth/signup", { email, name, password, adminSetup: true });
      $("#setup-password").value = "";
      S.me = (await api("GET", "/api/me")).user;
      if (!S.me.admin) return showNotAdmin();
      toast("Admin account created. You can use it in the trip app too.", "ok");
      showApp();
    } catch (e) { err.textContent = e.message; }
  });
  function showNotAdmin() {
    $("#app").hidden = true; $("#gate").hidden = false;
    $("#login-form").hidden = true; $("#not-admin").hidden = false;
    $("#na-email").textContent = S.me.email;
  }
  async function signOut() {
    try { await api("POST", "/api/auth/logout", {}); } catch (e) { /* ignore */ }
    S.me = null; showGate("Signed out. " + GATE_MSG);
  }
  $("#login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("#login-error").textContent = "";
    try {
      const r = await api("POST", "/api/auth/login", { email: $("#login-email").value.trim(), password: $("#login-password").value });
      $("#login-password").value = "";
      S.me = r.user;
      const me = await api("GET", "/api/me");
      S.me = me.user;
      if (!S.me.admin) return showNotAdmin();
      showApp();
    } catch (e) {
      if (e.code === "bad_credentials") {
        await checkAdminSetup();
        $("#login-error").textContent = S.adminSetup
          ? "That email and password don't match. If this is your admin email and you haven't made an account yet, create it below."
          : "That email and password don't match. " + GATE_MSG;
      } else $("#login-error").textContent = e.message;
    }
  });
  $("#na-signout").addEventListener("click", signOut);
  $("#signout").addEventListener("click", signOut);

  async function boot() {
    try {
      S.me = (await api("GET", "/api/me")).user;
    } catch (e) {
      return showGate(e.status === 401 ? GATE_MSG : e.message + " Is the Tripboard server running?");
    }
    if (!S.me.admin) return showNotAdmin();
    showApp();
  }

  let appStarted = false;
  function showApp() {
    $("#gate").hidden = true; $("#app").hidden = false;
    $("#me").innerHTML = `<b>${esc(S.me.name || S.me.email)}</b>${esc(S.me.email)}`;
    if (!appStarted) {
      appStarted = true;
      window.addEventListener("hashchange", route);
      setInterval(pollOverview, 5000);
    }
    pollOverview();
    route();
  }

  async function pollOverview() {
    if ($("#app").hidden) return;
    try {
      S.overview = await api("GET", "/api/admin/overview");
      const n = (S.overview.jobs.running || 0) + (S.overview.jobs.queued || 0);
      const b = $("#nav-running");
      b.hidden = !n; b.textContent = n; b.title = n + " active job" + (n === 1 ? "" : "s");
      $("#hotel-total").innerHTML = `<b>${num(S.overview.hotels)}</b> hotels in the database`;
      renderStatus(S.overview);
    } catch (e) { /* shown elsewhere */ }
  }

  // Status strip at the top of every page: are live hotel prices and live guides on?
  function renderStatus(o) {
    const live = o.live || {}, g = o.guides || {};
    const set = (el, on, text) => { el.classList.toggle("on", on); el.classList.toggle("off", !on); el.lastElementChild.textContent = text; };
    set($("#status-live"), !!live.on, live.on ? `Live hotel prices: On (${live.active})` : "Live hotel prices: Off: set LITEAPI_KEY or SERPAPI_KEY and restart");
    set($("#status-guides"), !!g.on, g.on ? `Guides: On (${(g.sources || []).join(", ")})` : "Guides: Off (GUIDES=0 or guide_providers.py missing)");
  }
  // Clicking an item of the strip opens the Server tab at its card (Live prices / Guides), not at the top of the page.
  $$(".status-item").forEach((a) => a.addEventListener("click", (e) => {
    const card = $(a.dataset.card);
    if (!card) return;
    e.preventDefault();
    const show = () => { card.scrollIntoView({ behavior: "smooth", block: "start" }); card.classList.remove("flash"); void card.offsetWidth; card.classList.add("flash"); };
    if (S.view === "server" && !$("#view-server").hidden) return show();
    window.addEventListener("hashchange", () => requestAnimationFrame(show), { once: true });
    location.hash = "#server";
  }));

  // ───────────────────────────── router ─────────────────────────────
  const views = {};
  function every(ms, fn) { S.timers.push(setInterval(fn, ms)); }
  function route() {
    const [name, arg] = (location.hash.slice(1) || "hotels").split("/");
    const v = views[name] ? name : "hotels";
    S.timers.forEach(clearInterval); S.timers = [];
    $$(".view").forEach((el) => { el.hidden = el.id !== "view-" + v; });
    $$(".nav a").forEach((a) => (a.dataset.view === v ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
    document.title = "Tripboard Ops · " + v[0].toUpperCase() + v.slice(1);
    S.view = v;
    views[v].enter(arg ? decodeURIComponent(arg) : null);
  }

  // ───────────────────────────── HOTELS view ─────────────────────────────
  const H = {
    provider: "osm", providers: [], mode: "city", center: null, centerLabel: "", radiusKm: 10, rect: null, country: null,
    area: null, estimate: null, map: null, mapReady: false, drawing: false, drawStart: null, importDoc: null, importName: "",
    coverageJob: null, focusArea: null,
  };

  views.hotels = {
    async enter(arg) {
      initMap();
      loadProviders();
      if (arg) H.coverageJob = arg;
      refreshMapData();
      every(4000, () => { if (S.overview && (S.overview.jobs.running || S.overview.jobs.queued)) refreshMapData(); });
      syncStart();
      if (H.mapReady) {
        H.map.resize();
        if (H.focusArea) { fitArea(H.focusArea); H.focusArea = null; }
      }
    },
  };

  async function loadProviders() {
    try {
      H.providers = (await api("GET", "/api/admin/providers")).providers;
    } catch (e) { return fail(e); }
    const box = $("#providers");
    // Amadeus closed to new users (July 2026): only shown to a server that already has its keys.
    const shown = H.providers.filter((p) => p.id !== "amadeus" || p.available);
    if (!shown.some((p) => p.id === H.provider)) H.provider = (shown[0] || {}).id || "osm";
    box.innerHTML = shown.map((p) => `
      <label class="prov ${p.available ? "" : "off"}">
        <input type="radio" name="provider" value="${esc(p.id)}" ${p.id === H.provider ? "checked" : ""} ${p.available ? "" : "disabled"}>
        <b>${esc(p.name)}</b>
        <span class="muted">${esc(p.detail)}</span>
      </label>`).join("");
    syncProviderUI();
  }
  $("#providers").addEventListener("change", (e) => {
    if (e.target.name === "provider") { H.provider = e.target.value; syncProviderUI(); updateArea(); }
  });
  function syncProviderUI() {
    const imp = H.provider === "import";
    $("#area-step").hidden = imp; $("#tile-step").hidden = imp; $("#import-step").hidden = !imp;
    $("#amadeus-opts").hidden = H.provider !== "amadeus";
  }

  // area modes
  $$(".seg button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  function setMode(mode) {
    H.mode = mode;
    $$(".seg button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === mode)));
    $$(".mode").forEach((p) => { p.hidden = p.dataset.pane !== mode; });
    if (mode !== "rect") stopDrawing();
    if (mode === "world" && +$("#tile-deg").value < 2) $("#tile-deg").value = "2";
    updateArea(true);
  }

  // photon search (city + country)
  async function photon(q, extra) {
    const url = new URL(PHOTON);
    url.searchParams.set("q", q); url.searchParams.set("limit", "7"); url.searchParams.set("lang", "en");
    for (const [k, v] of Object.entries(extra || {})) url.searchParams.set(k, v);
    const r = await fetch(url);
    if (!r.ok) throw new Error("Place search failed (" + r.status + ")");
    return (await r.json()).features || [];
  }
  function placeLabel(p) {
    return [...new Set([p.name, p.city !== p.name ? p.city : null, p.state, p.country].filter(Boolean))].join(", ");
  }
  function renderResults(ul, feats, onPick) {
    ul.innerHTML = feats.length ? feats.map((f, i) => `<li role="option" tabindex="0" data-i="${i}">${esc(f.properties.name || placeLabel(f.properties))}
      <small>${esc(placeLabel(f.properties))} · ${esc(f.properties.osm_value || f.properties.type || "")}</small></li>`).join("")
      : `<li class="muted" aria-disabled="true">No matches</li>`;
    ul.onpick = (i) => { onPick(feats[i]); ul.innerHTML = ""; };
  }
  function bindResults(ul) {
    const pick = (li) => { if (li && li.dataset.i != null && ul.onpick) ul.onpick(+li.dataset.i); };
    ul.addEventListener("click", (e) => pick(e.target.closest("li")));
    ul.addEventListener("keydown", (e) => { if (e.key === "Enter") pick(e.target.closest("li")); });
  }
  bindResults($("#city-results")); bindResults($("#country-results"));

  $("#city-q").addEventListener("input", debounce(async (e) => {
    const q = e.target.value.trim();
    if (q.length < 2) { $("#city-results").innerHTML = ""; return; }
    try {
      renderResults($("#city-results"), await photon(q), (f) => {
        const [lng, lat] = f.geometry.coordinates;
        H.center = { lat, lng }; H.centerLabel = f.properties.name || placeLabel(f.properties);
        $("#city-q").value = placeLabel(f.properties);
        const ex = f.properties.extent;
        if (ex && ex.length === 4) {
          const km = Math.max(1, Math.min(60, Math.round(haversineKm(ex[3], ex[0], ex[1], ex[2]) / 2)));
          H.radiusKm = km; $("#radius").value = km;
        }
        updateArea(true);
      });
    } catch (err) { fail(err); }
  }, 300));
  const refit = debounce(() => { if (H.area) fitArea(H.area); }, 500);
  $("#radius").addEventListener("input", (e) => { H.radiusKm = +e.target.value; updateArea(); refit(); });

  $("#country-q").addEventListener("input", debounce(async (e) => {
    const q = e.target.value.trim();
    if (q.length < 2) { $("#country-results").innerHTML = ""; return; }
    try {
      let feats = await photon(q, { osm_tag: "place:country" });
      if (!feats.length) feats = (await photon(q)).filter((f) => f.properties.type === "country" || f.properties.osm_value === "country");
      renderResults($("#country-results"), feats, (f) => {
        const p = f.properties; const [lng, lat] = f.geometry.coordinates;
        let bbox;
        if (p.extent && p.extent.length === 4) bbox = [p.extent[0], p.extent[3], p.extent[2], p.extent[1]];
        else bbox = [Math.max(-180, lng - 3), Math.max(-89, lat - 3), Math.min(180, lng + 3), Math.min(89, lat + 3)];
        H.country = { name: p.name, code: p.countrycode, bbox };
        $("#country-q").value = p.name;
        updateArea(true);
      });
    } catch (err) { fail(err); }
  }, 300));
  $("#world-ack").addEventListener("change", () => updateArea());
  $("#tile-deg").addEventListener("change", () => updateArea());

  function haversineKm(lat1, lng1, lat2, lng2) {
    const r = Math.PI / 180, a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lng2 - lng1) * r / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function currentArea() {
    if (H.mode === "city" && H.center) return { type: "circle", lat: +H.center.lat.toFixed(6), lng: +H.center.lng.toFixed(6), radiusKm: H.radiusKm, label: H.centerLabel || "Pinned point" };
    if (H.mode === "rect" && H.rect) return { type: "bbox", bbox: H.rect.map((x) => +x.toFixed(5)), label: "Rectangle" };
    if (H.mode === "country" && H.country) return { type: "country", bbox: H.country.bbox, name: H.country.name, label: H.country.name };
    if (H.mode === "world") return { type: "world", label: "Whole world" };
    return null;
  }

  function areaGeo(area) {
    if (!area) return { type: "FeatureCollection", features: [] };
    let ring;
    if (area.type === "circle") {
      ring = [];
      const dLat = area.radiusKm / 111.32, dLng = area.radiusKm / (111.32 * Math.max(0.01, Math.cos(area.lat * Math.PI / 180)));
      for (let i = 0; i <= 64; i++) { const t = (i / 64) * 2 * Math.PI; ring.push([area.lng + dLng * Math.cos(t), area.lat + dLat * Math.sin(t)]); }
    } else {
      let [w, s, e, n] = area.type === "world" ? [-180, -60, 180, 85] : area.bbox;
      if (w > e) e += 360;
      ring = [[w, s], [e, s], [e, n], [w, n], [w, s]];
    }
    return { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } }] };
  }

  const runEstimate = debounce(async () => {
    const area = H.area, box = $("#estimate");
    if (!area) { box.innerHTML = ""; return; }
    try {
      const r = await api("POST", "/api/admin/hotels/estimate", { area, provider: H.provider, tileDeg: +$("#tile-deg").value });
      H.estimate = r;
      box.innerHTML = `<div><b>${num(r.tiles)}</b> tile${r.tiles === 1 ? "" : "s"} · about <b>${fmtDur(r.seconds)}</b>${r.tiles > 1 ? " (more if dense tiles get split)" : ""}</div>` +
        r.warnings.map((w) => `<div class="callout warn">${esc(w)}</div>`).join("");
    } catch (e) { box.innerHTML = `<div class="callout warn">${esc(e.message)}</div>`; H.estimate = null; }
    syncStart();
  }, 250);

  function syncStart() {
    const ok = !!H.area && !!H.estimate && (H.mode !== "world" || $("#world-ack").checked);
    $("#start-job").disabled = !ok;
  }

  function updateArea(fit) {
    H.area = currentArea();
    const a = H.area, sum = $("#area-summary");
    if (!a) sum.innerHTML = { city: "Search a place or click the map.", rect: "Draw a rectangle on the map.", country: "Search a country.", world: "" }[H.mode] || "No area yet.";
    else if (a.type === "circle") sum.innerHTML = `<b>${esc(a.label)}</b> · ${a.radiusKm} km radius · ${a.lat.toFixed(4)}, ${a.lng.toFixed(4)}`;
    else if (a.type === "bbox") {
      const [w, s, e, n] = a.bbox, km = (x1, y1, x2, y2) => Math.round(haversineKm(y1, x1, y2, x2));
      sum.innerHTML = `<b>Rectangle</b> · ${w.toFixed(3)}, ${s.toFixed(3)} → ${e.toFixed(3)}, ${n.toFixed(3)} · about ${km(w, s, e, s)} × ${km(w, s, w, n)} km`;
    } else if (a.type === "country") sum.innerHTML = `<b>${esc(a.name)}</b> · bounding box ${a.bbox.map((x) => x.toFixed(2)).join(", ")}`;
    else sum.innerHTML = `<b>Whole world</b> · latitudes −60° to 85°`;
    $("#radius-val").textContent = H.radiusKm + " km";
    if (H.mapReady) {
      H.map.getSource("area").setData(areaGeo(a));
      if (fit && a) fitArea(a);
    }
    H.estimate = null; syncStart();
    runEstimate();
  }

  function fitArea(a) {
    if (!H.mapReady || !a) return;
    if (a.type === "world") return H.map.fitBounds([[-170, -55], [170, 75]], { padding: 20 });
    const ring = areaGeo(a).features[0].geometry.coordinates[0];
    const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
    H.map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, maxZoom: 14, duration: 600 });
  }

  // start job
  $("#start-job").addEventListener("click", async () => {
    const a = H.area; if (!a) return;
    if (H.estimate && H.estimate.tiles > 2000 && a.type !== "world") {
      const ok = await dialog({ title: "Queue a big job?", html: `<p>This area needs <b>${num(H.estimate.tiles)}</b> requests and will take about <b>${fmtDur(H.estimate.seconds)}</b>. You can pause it at any time.</p>`, ok: "Queue it" });
      if (!ok) return;
    }
    const body = { kind: "hotels", provider: H.provider, area: a, tileDeg: +$("#tile-deg").value };
    if (H.provider === "amadeus") { body.checkIn = $("#am-in").value || undefined; body.checkOut = $("#am-out").value || undefined; body.adults = +$("#am-adults").value || 1; }
    $("#start-job").disabled = true;
    try {
      const r = await api("POST", "/api/admin/jobs", body);
      toast("Job queued: " + r.job.title, "ok");
      pollOverview();
      location.hash = "#jobs/" + r.job.id;
    } catch (e) { fail(e); syncStart(); }
  });

  // import
  const drop = $("#drop");
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) readImport(f); });
  $("#import-file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) readImport(f); });
  async function readImport(file) {
    const prev = $("#import-preview");
    H.importDoc = null; $("#start-import").disabled = true;
    if (file.size > 90 * 1024 * 1024) { prev.textContent = "That file is too big (limit about 90 MB)."; return; }
    try {
      const doc = JSON.parse(await file.text());
      const list = Array.isArray(doc) ? doc : doc && doc.hotels;
      if (!Array.isArray(list)) throw new Error('Expected a list of hotels or an object with a "hotels" list.');
      const good = list.filter((h) => h && h.name && isFinite(+h.lat) && isFinite(+(h.lng ?? h.lon)));
      H.importDoc = doc; H.importName = file.name;
      prev.innerHTML = `<b>${esc(file.name)}</b>: ${num(good.length)} hotels with coordinates` + (list.length - good.length ? `, ${num(list.length - good.length)} will be skipped` : "") +
        (doc.city ? ` · ${esc(doc.city)}` : "") + (doc.checkin ? ` · prices for ${esc(doc.checkin)}` : "");
      $("#start-import").disabled = !good.length;
    } catch (e) { prev.textContent = "Couldn't read that file: " + e.message; }
  }
  $("#start-import").addEventListener("click", async () => {
    if (!H.importDoc) return;
    $("#start-import").disabled = true;
    try {
      const r = await api("POST", "/api/admin/jobs", { kind: "import", filename: H.importName, data: H.importDoc });
      toast("Import queued: " + r.job.title, "ok");
      location.hash = "#jobs/" + r.job.id;
    } catch (e) { fail(e); $("#start-import").disabled = false; }
  });

  // delete hotels in the drawn area
  $("#delete-view").addEventListener("click", async () => {
    const a = H.area;
    if (!a || a.type === "circle" || a.type === "world") {
      return dialog({ title: "Draw an area first", html: "<p>Switch the area to <b>Rectangle</b> (or pick a country) and draw the region whose hotels you want to delete.</p>", cancel: null });
    }
    const ok = await dialog({ title: "Delete hotels in this area?", html: `<p>Every hotel inside <b>${esc(a.label)}</b> (all sources) will be removed from the database. Jobs are kept. This can't be undone.</p>`, ok: "Delete hotels", danger: true });
    if (!ok) return;
    try {
      const r = await api("POST", "/api/admin/hotels/delete", { bbox: a.bbox });
      toast(num(r.deleted) + " hotels deleted", "ok"); refreshMapData(); pollOverview();
    } catch (e) { fail(e); }
  });

  // map
  function initMap() {
    if (H.map || H.mapFailed) return;
    if (!window.maplibregl) {
      // the script is deferred; try again shortly, then give up
      H.mapTries = (H.mapTries || 0) + 1;
      if (H.mapTries < 20) return setTimeout(initMap, 250);
      H.mapFailed = true; $("#map-error").hidden = false; return;
    }
    const map = H.map = new maplibregl.Map({ container: "map", style: STYLE_URL, center: [20, 25], zoom: 1.4, attributionControl: { compact: true }, fadeDuration: 100 });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-left");
    map.on("error", (e) => { if (!H.mapReady && e && e.error && /style/i.test(String(e.error.message))) $("#map-error").hidden = false; });
    map.once("style.load", () => {
      const empty = { type: "FeatureCollection", features: [] };
      map.addSource("tiles", { type: "geojson", data: empty });
      map.addSource("area", { type: "geojson", data: empty });
      map.addSource("clusters", { type: "geojson", data: empty });
      map.addSource("points", { type: "geojson", data: empty });
      map.addLayer({ id: "tiles-fill", type: "fill", source: "tiles", paint: {
        "fill-color": ["match", ["get", "status"], "done", "#15803d", "failed", "#b91c1c", "partial", "#0d9488", "#2563eb"],
        "fill-opacity": ["match", ["get", "status"], "done", 0.28, "failed", 0.35, "partial", 0.25, 0.12] } });
      map.addLayer({ id: "tiles-line", type: "line", source: "tiles", paint: {
        "line-color": ["match", ["get", "status"], "done", "#15803d", "failed", "#b91c1c", "#2563eb"], "line-width": 0.6, "line-opacity": 0.6 } });
      map.addLayer({ id: "area-fill", type: "fill", source: "area", paint: { "fill-color": "#2563eb", "fill-opacity": 0.08 } });
      map.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": "#2563eb", "line-width": 2, "line-dasharray": [2, 1.5] } });
      map.addLayer({ id: "clusters", type: "circle", source: "clusters", paint: {
        "circle-color": "#ea580c", "circle-opacity": 0.72, "circle-stroke-color": "#fff", "circle-stroke-width": 1,
        "circle-radius": ["interpolate", ["linear"], ["sqrt", ["get", "n"]], 1, 4, 10, 13, 50, 24, 200, 36] } });
      map.addLayer({ id: "clusters-label", type: "symbol", source: "clusters", filter: [">=", ["get", "n"], 10],
        layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Regular"], "text-size": 11, "text-allow-overlap": true },
        paint: { "text-color": "#fff" } });
      map.addLayer({ id: "points", type: "circle", source: "points", paint: {
        "circle-color": ["match", ["get", "provider"], "osm", "#ea580c", "amadeus", "#7c3aed", "import", "#0891b2", "#475569"],
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 4, 17, 8], "circle-stroke-color": "#fff", "circle-stroke-width": 1.5 } });
      H.mapReady = true;
      updateArea(); refreshMapData();
      if (H.focusArea) { fitArea(H.focusArea); H.focusArea = null; }
    });
    map.on("moveend", debounce(refreshMapData, 250));
    map.on("click", "clusters", (e) => {
      const f = e.features[0]; map.easeTo({ center: f.geometry.coordinates, zoom: Math.min(map.getZoom() + 2.5, 14) });
    });
    map.on("click", "points", (e) => {
      const p = e.features[0].properties;
      const stars = p.stars ? " · " + "★".repeat(Math.round(+p.stars)) : "";
      const price = p.price ? ` · $${Math.round(+p.price)}/night` : "";
      const link = p.url ? `<br><a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">Website ↗</a>` : "";
      new maplibregl.Popup({ offset: 8 }).setLngLat(e.lngLat)
        .setHTML(`<b>${esc(p.name)}</b><br><span style="color:#6b7280">${esc(PROVIDER_LABEL[p.provider] || p.provider)} · ${esc(p.kind || "hotel")}${stars}${price}</span>${link}`).addTo(map);
    });
    ["clusters", "points"].forEach((l) => {
      map.on("mouseenter", l, () => { if (!H.drawing) map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", l, () => { if (!H.drawing) map.getCanvas().style.cursor = ""; });
    });
    map.on("click", (e) => {
      if (H.drawing || H.mode !== "city" || H.provider === "import") return;
      if (map.queryRenderedFeatures(e.point, { layers: ["clusters", "points"] }).length) return;
      H.center = { lat: e.lngLat.lat, lng: e.lngLat.lng }; H.centerLabel = "Pinned point";
      updateArea();
    });
    // rectangle drawing
    map.on("mousedown", (e) => {
      if (!H.drawing) return;
      e.preventDefault();
      H.drawStart = e.lngLat;
    });
    map.on("mousemove", (e) => {
      if (!H.drawing || !H.drawStart) return;
      H.rect = rectFrom(H.drawStart, e.lngLat);
      map.getSource("area").setData(areaGeo({ type: "bbox", bbox: H.rect }));
    });
    map.on("mouseup", (e) => {
      if (!H.drawing || !H.drawStart) return;
      const r = rectFrom(H.drawStart, e.lngLat);
      H.drawStart = null;
      if (Math.abs(r[2] - r[0]) < 1e-4 || Math.abs(r[3] - r[1]) < 1e-4) return;
      H.rect = r; stopDrawing(); updateArea();
    });
  }
  function rectFrom(a, b) {
    const wrap = (x) => ((((x + 180) % 360) + 360) % 360) - 180;
    return [wrap(Math.min(a.lng, b.lng)), Math.max(-89.9, Math.min(a.lat, b.lat)), wrap(Math.max(a.lng, b.lng)), Math.min(89.9, Math.max(a.lat, b.lat))];
  }
  function startDrawing() {
    if (!H.mapReady) return;
    H.drawing = true; H.map.dragPan.disable(); H.map.boxZoom.disable();
    $("#map").classList.add("drawing"); $("#map-hint").hidden = false;
    $("#draw-btn").setAttribute("aria-pressed", "true"); $("#draw-btn").textContent = "Drawing… drag on the map";
  }
  function stopDrawing() {
    if (!H.drawing) return;
    H.drawing = false; H.drawStart = null;
    if (H.map) { H.map.dragPan.enable(); H.map.boxZoom.enable(); }
    $("#map").classList.remove("drawing"); $("#map-hint").hidden = true;
    $("#draw-btn").setAttribute("aria-pressed", "false"); $("#draw-btn").textContent = H.rect ? "Draw again" : "Draw a rectangle on the map";
  }
  $("#draw-btn").addEventListener("click", () => (H.drawing ? stopDrawing() : startDrawing()));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && H.drawing) { stopDrawing(); updateArea(); } });
  $("#show-tiles").addEventListener("change", (e) => { if (H.mapReady) ["tiles-fill", "tiles-line"].forEach((l) => H.map.setLayoutProperty(l, "visibility", e.target.checked ? "visible" : "none")); });
  $("#show-hotels").addEventListener("change", (e) => { if (H.mapReady) ["clusters", "clusters-label", "points"].forEach((l) => H.map.setLayoutProperty(l, "visibility", e.target.checked ? "visible" : "none")); });

  function viewBbox() {
    const b = H.map.getBounds();
    let w = b.getWest(), e = b.getEast();
    const s = Math.max(-89.99, b.getSouth()), n = Math.min(89.99, b.getNorth());
    if (e - w >= 359.9) { w = -180; e = 180; } else {
      const wrap = (x) => ((((x + 180) % 360) + 360) % 360) - 180;
      w = wrap(w); e = wrap(e); if (e === -180) e = 180;
    }
    return [w, s, e, n].map((x) => x.toFixed(5)).join(",");
  }
  $("#cov-all").addEventListener("click", () => { H.coverageJob = null; if (location.hash.startsWith("#hotels/")) history.replaceState(null, "", "#hotels"); refreshMapData(); });
  let mapBusy = false;
  async function refreshMapData() {
    $("#cov-filter").hidden = !H.coverageJob;
    if (!H.mapReady || S.view !== "hotels" || mapBusy) return;
    mapBusy = true;
    try {
      const bbox = viewBbox(), z = H.map.getZoom();
      const [cov, den] = await Promise.all([
        api("GET", "/api/admin/coverage?bbox=" + bbox + (H.coverageJob ? "&job=" + encodeURIComponent(H.coverageJob) : "")),
        api("GET", "/api/admin/hotels/density?bbox=" + bbox + "&zoom=" + z.toFixed(1)),
      ]);
      H.map.getSource("tiles").setData({ type: "FeatureCollection", features: cov.tiles.map((t) => ({
        type: "Feature", properties: { status: t[4] === "running" ? "pending" : t[4], found: t[5] },
        geometry: { type: "Polygon", coordinates: [[[t[0], t[1]], [t[2], t[1]], [t[2], t[3]], [t[0], t[3]], [t[0], t[1]]]] } })) });
      if (den.clustered) {
        H.map.getSource("clusters").setData({ type: "FeatureCollection", features: den.clusters.map((c) => ({
          type: "Feature", properties: { n: c[2], label: c[2] >= 1000 ? Math.round(c[2] / 100) / 10 + "k" : String(c[2]) },
          geometry: { type: "Point", coordinates: [c[0], c[1]] } })) });
        H.map.getSource("points").setData({ type: "FeatureCollection", features: [] });
      } else {
        H.map.getSource("clusters").setData({ type: "FeatureCollection", features: [] });
        H.map.getSource("points").setData({ type: "FeatureCollection", features: den.points.map((p) => ({
          type: "Feature", properties: p, geometry: { type: "Point", coordinates: [p.lng, p.lat] } })) });
      }
    } catch (e) { if (e.status !== 401) console.warn(e); }
    finally { mapBusy = false; }
  }

  // ───────────────────────────── JOBS view ─────────────────────────────
  const J = { jobs: [], sel: null, since: 0, selJob: null };
  views.jobs = {
    enter(arg) {
      if (arg) selectJob(arg); else if (!J.sel) renderDetailEmpty();
      loadJobs();
      every(2000, () => { loadJobs(); if (J.sel) loadDetail(); });
    },
  };
  $("#job-filter").addEventListener("change", loadJobs);

  function jobMeta(j) {
    const bits = [PROVIDER_LABEL[j.provider] || j.provider];
    if (j.kind === "hotels" || j.kind === "import") {
      if (j.kind === "hotels") bits.push(`${num(j.tiles.done + j.tiles.failed)}/${num(j.tiles.total)} tiles`);
      bits.push(`${num(j.hotels.found)} hotels`);
    }
    bits.push(ago(j.createdAt));
    return bits.map(esc).join(" · ");
  }
  const pct = (j) => (j.tiles.total ? Math.round(((j.tiles.done + j.tiles.failed) / j.tiles.total) * 100) : (j.status === "done" ? 100 : 0));

  async function loadJobs() {
    try {
      const f = $("#job-filter").value;
      J.jobs = (await api("GET", "/api/admin/jobs" + (f ? "?kind=" + f : ""))).jobs;
    } catch (e) { return; }
    const list = $("#job-list");
    if (!J.jobs.length) {
      list.innerHTML = `<div class="empty"><b>No jobs yet</b>Start one from <a href="#hotels">Hotels</a> or <a href="#scripts">Scripts</a>.</div>`;
      return;
    }
    list.innerHTML = J.jobs.map((j) => `
      <button class="job-item" role="listitem" data-id="${esc(j.id)}" ${j.id === J.sel ? 'aria-current="true"' : ""}>
        <span class="t">${esc(j.title)}</span>${chip(j.status)}
        <span class="m">${jobMeta(j)}${j.kind === "hotels" ? `<span class="mini-bar" aria-hidden="true"><i style="width:${pct(j)}%"></i></span>` : ""}</span>
      </button>`).join("");
  }
  $("#job-list").addEventListener("click", (e) => {
    const b = e.target.closest(".job-item"); if (!b) return;
    history.replaceState(null, "", "#jobs/" + b.dataset.id);
    selectJob(b.dataset.id);
    $$(".job-item").forEach((x) => (x === b ? x.setAttribute("aria-current", "true") : x.removeAttribute("aria-current")));
  });

  function renderDetailEmpty() {
    $("#job-detail").innerHTML = `<div class="empty"><b>Select a job</b>Progress, counts and the live log show up here.</div>`;
  }
  function selectJob(id) {
    J.sel = id; J.since = 0; J.selJob = null;
    $("#job-detail").innerHTML = `<div class="jd-top"></div><div><div class="row gap-sm" style="justify-content:space-between;margin-bottom:6px"><h2>Log</h2><label class="check small"><input type="checkbox" id="log-follow" checked> Follow</label></div><pre class="console" id="job-log" tabindex="0" aria-label="Job log"></pre></div>`;
    loadDetail();
  }

  function logHTML(lines) {
    return lines.map((l) => `<span class="ts">${esc((l.at || "").slice(11, 19))}</span> <span class="${esc(l.level)}">${esc(l.line)}</span>\n`).join("");
  }

  async function loadDetail() {
    const id = J.sel; if (!id) return;
    let j;
    try { j = (await api("GET", `/api/admin/jobs/${encodeURIComponent(id)}?since=${J.since}`)).job; }
    catch (e) { if (e.status === 404) { J.sel = null; $("#job-detail").innerHTML = `<div class="empty"><b>That job no longer exists</b></div>`; } return; }
    if (id !== J.sel) return;
    J.selJob = j;
    const top = $(".jd-top", $("#job-detail")); if (!top) return;
    const hot = j.kind === "hotels" || j.kind === "import";
    const p = pct(j);
    const elapsed = j.startedAt ? ((j.finishedAt ? Date.parse(j.finishedAt) : Date.now()) - Date.parse(j.startedAt)) / 1000 : null;
    const area = j.area ? (j.area.type === "circle" ? `${j.area.label} · ${j.area.radiusKm} km radius` : j.area.label || j.area.type) : "";
    const acts = [];
    if (["running", "queued"].includes(j.status) && hot) acts.push(`<button class="btn sm" data-act="pause">Pause</button>`);
    if (j.status === "paused") acts.push(`<button class="btn sm primary" data-act="resume">Resume</button>`);
    if (["running", "queued", "paused"].includes(j.status)) acts.push(`<button class="btn sm" data-act="cancel">Cancel</button>`);
    if (hot && ["done", "failed", "cancelled", "paused"].includes(j.status) && (j.tiles.failed || j.tiles.pending)) acts.push(`<button class="btn sm" data-act="retry">Retry ${j.tiles.failed ? "failed" : "unfinished"} tiles</button>`);
    if (j.kind === "hotels") acts.push(`<button class="btn sm" data-act="map">Show on map</button>`);
    if (hot && j.status !== "running") acts.push(`<button class="btn sm ghost danger-text" data-act="del-hotels">${j.kind === "import" ? "Delete hotels from this import" : "Delete this area's hotels"}</button>`);
    if (!["running", "queued"].includes(j.status)) acts.push(`<button class="btn sm ghost" data-act="remove">Remove job</button>`);
    const metrics = hot ? [
      [j.kind === "hotels" ? `${num(j.tiles.done)} / ${num(j.tiles.total)}` : (j.status === "done" ? "Done" : "–"), j.kind === "hotels" ? "Tiles done" : "File"],
      [num(j.hotels.found), "Hotels found"], [num(j.hotels.new), "New in database"], [num(j.hotels.updated), "Merged / updated"],
      [num(j.errors), "Errors"], [j.status === "running" ? fmtDur(j.etaSeconds) : "–", "ETA"], [fmtDur(elapsed), "Elapsed"],
    ] : [[fmtDur(elapsed), "Elapsed"], [num(j.errors), "Errors"]];
    top.innerHTML = `
      <div class="jd-head">
        <div><h2>${esc(j.title)}</h2><div class="muted small">${esc(PROVIDER_LABEL[j.provider] || j.provider)}${area ? " · " + esc(area) : ""} · created ${esc(ago(j.createdAt))}${j.params && j.params.tileDeg ? " · " + j.params.tileDeg + "° tiles" : ""}</div></div>
        <div>${chip(j.status)}</div>
      </div>
      ${hot ? `<div class="progress ${j.status === "running" ? "running" : ""}" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p}">
        <span class="d" style="width:${j.tiles.total ? (j.tiles.done / j.tiles.total) * 100 : (j.status === "done" ? 100 : 0)}%"></span>
        <span class="f" style="width:${j.tiles.total ? (j.tiles.failed / j.tiles.total) * 100 : 0}%"></span></div>` : ""}
      <div class="metrics">${metrics.map(([v, l]) => `<div class="metric"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("")}</div>
      ${j.current && j.status === "running" ? `<div class="muted small">Working on tile ${j.current.idx}: ${j.current.bbox.map((x) => x.toFixed(3)).join(", ")}</div>` : ""}
      ${j.message ? `<div class="callout ${j.status === "failed" ? "warn" : "info"}">${esc(j.message)}</div>` : ""}
      <div class="row gap-sm">${acts.join("")}</div>`;
    const log = $("#job-log");
    if (j.log && j.log.length) {
      if (!J.since) log.innerHTML = "";
      log.insertAdjacentHTML("beforeend", logHTML(j.log));
      J.since = j.log[j.log.length - 1].id;
      if ($("#log-follow") && $("#log-follow").checked) log.scrollTop = log.scrollHeight;
    } else if (!J.since && !log.textContent) log.textContent = "No log lines yet.";
  }

  $("#job-detail").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]"); if (!b || !J.selJob) return;
    const j = J.selJob, act = b.dataset.act, id = encodeURIComponent(j.id);
    try {
      if (["pause", "resume", "cancel", "retry"].includes(act)) {
        if (act === "cancel" && !(await dialog({ title: "Cancel this job?", html: "<p>Hotels already collected stay in the database. A cancelled job can still retry its unfinished tiles later.</p>", ok: "Cancel job", cancel: "Keep running", danger: true }))) return;
        await api("POST", `/api/admin/jobs/${id}/${act}`, {});
        toast({ pause: "Paused", resume: "Resumed", cancel: "Cancelled", retry: "Retrying" }[act], "ok");
      } else if (act === "map") {
        H.coverageJob = j.id; H.focusArea = j.area;
        location.hash = "#hotels";
        return;
      } else if (act === "del-hotels") {
        const scope = j.kind === "import" ? "job" : "area";
        const ok = await dialog({ title: scope === "job" ? "Delete this import's hotels?" : "Delete this area's hotels?",
          html: scope === "job" ? `<p>Removes the ${num(j.hotels.new)} hotels this import added. Hotels other jobs added are kept.</p>`
            : `<p>Removes <b>every hotel inside this job's area</b> (${esc(j.area && (j.area.label || j.area.type))}), from all sources. This can't be undone.</p>`,
          ok: "Delete hotels", danger: true });
        if (!ok) return;
        const r = await api("POST", `/api/admin/jobs/${id}/delete-hotels`, { scope });
        toast(num(r.deleted) + " hotels deleted", "ok"); pollOverview();
      } else if (act === "remove") {
        if (!(await dialog({ title: "Remove this job?", html: "<p>Removes the job, its tiles and its log. Hotels it collected stay in the database.</p>", ok: "Remove", danger: true }))) return;
        await api("DELETE", `/api/admin/jobs/${id}`);
        J.sel = null; history.replaceState(null, "", "#jobs"); renderDetailEmpty(); loadJobs(); return;
      }
      loadDetail(); loadJobs();
    } catch (err) { fail(err); }
  });

  // ───────────────────────────── SCRIPTS view ─────────────────────────────
  const C = { job: null, since: 0, running: false };
  views.scripts = {
    enter() {
      loadScripts(); loadBackups();
      every(1500, pollConsole);
    },
  };
  async function loadScripts() {
    let d; try { d = await api("GET", "/api/admin/scripts"); } catch (e) { return fail(e); }
    const card = (id, title, desc, last, btn, available = true) => `
      <div class="panel card">
        <div class="row gap-sm" style="justify-content:space-between"><h2>${esc(title)}</h2>${last ? chip(last.status) : `<span class="chip plain">never run</span>`}</div>
        <p>${esc(desc)}</p>
        ${last ? `<p class="small">Last run ${esc(ago(last.createdAt))}${last.message ? ": " + esc(last.message) : ""}</p>` : ""}
        <div class="row gap-sm">
          ${last ? `<button class="btn sm ghost" data-view-job="${esc(last.id)}" data-title="${esc(title)}">View output</button>` : "<span></span>"}
          <button class="btn sm primary" data-run="${esc(id)}" ${available && !(last && ["running", "queued"].includes(last.status)) ? "" : "disabled"}>${esc(btn)}</button>
        </div>
      </div>`;
    $("#script-cards").innerHTML = d.scripts.map((s) => card(s.id, s.title, s.description + (s.available ? "" : " (not found on this server)"), s.last, "Run", s.available)).join("") +
      card("backup", "Database backup", "A consistent copy of the SQLite database (users, trips, hotels) in DATA_DIR/backups.", d.lastBackup, "Back up now");
  }
  $("#script-cards").addEventListener("click", async (e) => {
    const run = e.target.closest("[data-run]"), view = e.target.closest("[data-view-job]");
    if (view) return watchJob(view.dataset.viewJob, view.dataset.title);
    if (!run) return;
    run.disabled = true;
    await startScript(run.dataset.run);
  });
  $("#backup-now").addEventListener("click", () => startScript("backup"));
  async function startScript(id) {
    try {
      const r = await api("POST", "/api/admin/jobs", id === "backup" ? { kind: "backup" } : { kind: "script", script: id });
      toast(r.job.title + " started", "ok");
      watchJob(r.job.id, r.job.title);
      loadScripts();
    } catch (e) { fail(e); loadScripts(); }
  }
  function watchJob(id, title) {
    C.job = id; C.since = 0; C.running = true;
    $("#script-console").innerHTML = "";
    $("#console-title").textContent = title || "";
    pollConsole();
  }
  async function pollConsole() {
    if (!C.job || !C.running) return;
    let j;
    try { j = (await api("GET", `/api/admin/jobs/${encodeURIComponent(C.job)}?since=${C.since}`)).job; } catch (e) { C.running = false; return; }
    const con = $("#script-console");
    if (j.log && j.log.length) {
      const atBottom = con.scrollHeight - con.scrollTop - con.clientHeight < 40;
      con.insertAdjacentHTML("beforeend", logHTML(j.log));
      C.since = j.log[j.log.length - 1].id;
      if (atBottom || C.since) con.scrollTop = con.scrollHeight;
    }
    $("#console-title").innerHTML = esc(j.title) + " " + chip(j.status);
    if (!["running", "queued"].includes(j.status)) {
      C.running = false;
      if (j.kind === "backup") { loadBackups(); if (j.status === "done") toast("Backup saved", "ok"); }
      loadScripts(); pollOverview();
    }
  }
  async function loadBackups() {
    let d; try { d = await api("GET", "/api/admin/backups"); } catch (e) { return; }
    const box = $("#backup-list");
    if (!d.backups.length) { box.innerHTML = `<div class="empty"><b>No backups yet</b>They're saved in <code>${esc(d.dir)}</code>.</div>`; return; }
    box.innerHTML = `<table><thead><tr><th>File</th><th class="num">Size</th><th>Created</th><th></th></tr></thead><tbody>${d.backups.map((b) => `
      <tr><td><code>${esc(b.name)}</code></td><td class="num">${fmtBytes(b.size)}</td><td>${esc(ago(b.createdAt))}</td>
      <td><div class="actions"><a class="btn sm" href="${esc(b.url)}" download>Download</a><button class="btn sm ghost danger-text" data-del-backup="${esc(b.name)}" aria-label="Delete ${esc(b.name)}">Delete</button></div></td></tr>`).join("")}</tbody></table>`;
  }
  $("#backup-list").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-del-backup]"); if (!b) return;
    if (!(await dialog({ title: "Delete this backup?", html: `<p><code>${esc(b.dataset.delBackup)}</code> will be deleted from the server.</p>`, ok: "Delete", danger: true }))) return;
    try { await api("DELETE", "/api/admin/backups/" + encodeURIComponent(b.dataset.delBackup)); loadBackups(); } catch (err) { fail(err); }
  });

  // ───────────────────────────── USERS view ─────────────────────────────
  const U = { users: [] };
  views.users = { enter() { loadUsers(); } };
  async function loadUsers() {
    let d; try { d = await api("GET", "/api/admin/users"); } catch (e) { return fail(e); }
    U.users = d.users;
    $("#allow-signup").checked = d.allowSignup;
    const box = $("#user-table");
    if (!d.users.length) { box.innerHTML = `<div class="empty"><b>No users</b></div>`; return; }
    box.innerHTML = `<table><thead><tr><th>User</th><th>Status</th><th>Created</th><th>Last seen</th><th class="num">Trips</th><th class="num">Sessions</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${
      d.users.map((u) => `<tr>
        <td><div class="who"><span class="avatar" style="background:${/^#[0-9a-f]{6}$/i.test(u.color || "") ? u.color : "#64748b"}" aria-hidden="true">${esc(u.emoji || (u.name || "?")[0])}</span>
          <div><b>${esc(u.name || "(no name)")}</b><small>${esc(u.email)}</small></div></div></td>
        <td><div class="row gap-sm">${u.disabled ? chip("disabled", "Disabled") : chip("done", "Active")}${u.admin ? chip("admin plain", "Admin") : ""}${u.me ? `<span class="chip plain">You</span>` : ""}</div></td>
        <td>${esc(ago(u.createdAt))}</td><td>${esc(ago(u.lastSeenAt))}</td>
        <td class="num">${num(u.trips)}${u.ownedTrips ? ` <span class="muted small">(${num(u.ownedTrips)} own)</span>` : ""}</td>
        <td class="num">${num(u.sessions)}</td>
        <td><div class="actions">${u.me ? "" : `
          <button class="btn sm" data-uact="${u.disabled ? "enable" : "disable"}" data-uid="${esc(u.id)}">${u.disabled ? "Enable" : "Disable"}</button>
          <button class="btn sm ghost" data-uact="reset" data-uid="${esc(u.id)}">Reset password</button>`}</div></td>
      </tr>`).join("")}</tbody></table>`;
  }
  $("#allow-signup").addEventListener("change", async (e) => {
    try {
      const r = await api("PATCH", "/api/admin/settings", { allowSignup: e.target.checked });
      toast(r.allowSignup ? "Anyone can sign up now" : "Sign-ups are invite-only now", "ok");
    } catch (err) { fail(err); e.target.checked = !e.target.checked; }
  });
  $("#user-table").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-uact]"); if (!b) return;
    const u = U.users.find((x) => x.id === b.dataset.uid); if (!u) return;
    try {
      if (b.dataset.uact === "disable") {
        if (!(await dialog({ title: `Disable ${u.name || u.email}?`, html: "<p>They're signed out everywhere and can't sign in until you enable the account again. Their trips stay as they are.</p>", ok: "Disable", danger: true }))) return;
        await api("PATCH", "/api/admin/users/" + encodeURIComponent(u.id), { disabled: true });
        toast("Account disabled", "ok");
      } else if (b.dataset.uact === "enable") {
        await api("PATCH", "/api/admin/users/" + encodeURIComponent(u.id), { disabled: false });
        toast("Account enabled", "ok");
      } else if (b.dataset.uact === "reset") {
        if (!(await dialog({ title: `Reset ${u.name || u.email}'s password?`, html: "<p>A new temporary password is generated and shown once. Their current password stops working and they're signed out everywhere.</p>", ok: "Reset password", danger: true }))) return;
        const r = await api("POST", `/api/admin/users/${encodeURIComponent(u.id)}/reset`, {});
        await dialog({ title: "Temporary password", cancel: null, ok: "Done",
          html: `<p>Give this to <b>${esc(r.email)}</b> through a channel you trust:</p><div class="secret" id="tmp-pw">${esc(r.password)}</div>
                 <button class="btn sm" type="button" id="copy-pw">Copy</button><p class="muted small">${esc(r.note)}</p>` });
      }
      loadUsers();
    } catch (err) { fail(err); }
  });
  document.addEventListener("click", (e) => {
    if (e.target.id === "copy-pw") {
      navigator.clipboard.writeText($("#tmp-pw").textContent).then(() => { e.target.textContent = "Copied"; }, () => { e.target.textContent = "Select and copy it"; });
    }
  });

  // ───────────────────────────── SERVER view ─────────────────────────────
  views.server = { enter() { loadServer(); loadLive(); loadGuides(); loadFlights(); every(10000, loadServer); every(10000, loadLive); every(30000, loadGuides); every(30000, loadFlights); } };
  $("#server-refresh").addEventListener("click", () => { loadServer(); loadLive(); loadGuides(); loadFlights(); });
  async function loadServer() {
    let o, hs;
    try { [o, hs] = await Promise.all([api("GET", "/api/admin/overview"), api("GET", "/api/admin/hotels/stats")]); } catch (e) { return fail(e); }
    S.overview = o;
    $("#server-sub").textContent = `Tripboard ${o.version} · Python ${o.python} · up ${fmtDur(o.uptimeSeconds)}`;
    const k = (label, val, sub) => `<div class="panel kpi"><span>${esc(label)}</span><b>${esc(val)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
    $("#server-kpis").innerHTML = [
      k("Users", num(o.users), `${num(o.activeUsers7d)} active this week${o.disabledUsers ? ` · ${num(o.disabledUsers)} disabled` : ""}`),
      k("Trips", num(o.plans), `${num(o.planVersions)} saved versions`),
      k("Hotels", num(o.hotels), `${num(o.hotelsWithPhotos || 0)} with photos · ${num(o.hotelsWithPrice)} with a stored USD price · ${num(o.hotelsLive || 0)} from live lookups`),
      k("Database", fmtBytes(o.dbBytes), o.disk ? `${fmtBytes(o.disk.free)} free on disk` : ""),
      k("Uptime", fmtDur(o.uptimeSeconds), "since " + new Date(o.startedAt).toLocaleString()),
      k("Jobs", num((o.jobs.running || 0) + (o.jobs.queued || 0)) + " active", `${num(o.jobs.done || 0)} done · ${num(o.jobs.failed || 0)} failed`),
    ].join("");
    const bars = (title, rows, label) => {
      const max = Math.max(1, ...rows.map((r) => r.n));
      return `<div class="bars"><div class="muted small">${esc(title)}</div>${rows.length ? rows.map((r) => `<div class="bar-row"><span>${esc(label(r))}</span><span class="track"><i style="width:${(r.n / max) * 100}%"></i></span><span class="n">${num(r.n)}</span></div>`).join("") : `<div class="muted small">No hotels yet.</div>`}</div>`;
    };
    renderStatus(o);
    $("#hotel-stats").innerHTML = `<dl class="kv" data-testid="hotel-price-stats"><dt>With photos</dt><dd data-testid="hotel-photo-stats">${num(hs.withPhotos || 0)} with photos of ${num(hs.total)}${hs.osmWithPhotos ? ` (${num(hs.osmWithPhotos)} OpenStreetMap hotels gained one)` : ""}</dd>` +
      `<dt>With a stored USD price</dt><dd>${num(hs.withPrice)} of ${num(hs.total)}</dd>` +
      `<dt>From live price lookups</dt><dd>${num(hs.live || 0)}${o.live && o.live.on ? ` (prices are fetched live for each trip's dates)` : ""}</dd></dl>` +
      bars("By source", hs.byProvider, (r) => PROVIDER_LABEL[r.provider] || r.provider) +
      bars("By type", hs.byKind, (r) => String(r.kind).replace("_", " ")) +
      bars("By stars", hs.byStars, (r) => (r.stars == null ? "unrated" : r.stars + "★"));
    const kv = [
      ["Data directory", o.dataDir], ["Sign-ups", o.allowSignup ? "open" : "invite-only"], ["Admins", o.admins.join(", ") || "none"],
      ...((o.live && o.live.providers) || []).map((p) => [`Live prices: ${p.name}`, p.configured ? "configured" : `not configured (${p.env.join(", ")})`]),
      ["Overpass", `${o.overpassUrl} (${o.overpassDelay} s between requests)`],
      ...(o.amadeus ? [["Amadeus", "configured · closed to new users (self-service ended July 2026)"]] : []),
      ["Backups", num(o.backups)], ["Version", o.version], ["Python", o.python],
    ];
    $("#server-config").innerHTML = kv.map(([a, b]) => `<dt>${esc(a)}</dt><dd>${esc(b)}</dd>`).join("");
  }

  // ───────────────────────────── GUIDES card (Server view) ─────────────────────────────
  async function loadGuides(clear) {
    let d; try { d = await api("GET", "/api/guide/status" + (clear ? "?clear=1" : "")); } catch (e) {
      $("#guide-summary").textContent = e.status === 404 ? "Not installed on this server" : "Unavailable"; return;
    }
    const on = d.providers.filter((p) => p.enabled).length;
    $("#guide-summary").textContent = `${on} of ${d.providers.length} sources on`;
    $("#guide-providers").innerHTML = d.providers.map((p) => `<li data-testid="guide-provider" data-id="${esc(p.id)}">
      <div class="row gap-sm" style="justify-content:space-between"><b>${esc(p.name)}</b>${p.enabled ? chip("done", p.needsKey ? "configured" : "always on") : chip("plain", "not configured")}</div>
      <small>${esc(p.gives)}${p.needsKey && !p.enabled ? `. Env: <code>${esc(p.needsKey)}</code>` : ""}</small></li>`).join("");
    const by = d.cache.byProvider || {}, entries = Object.values(by).reduce((a, x) => a + x.entries, 0), fresh = Object.values(by).reduce((a, x) => a + x.fresh, 0);
    const kv = [
      ["Cache", `${num(fresh)} fresh of ${num(entries)} entries · kept ${d.ttlDays} days · ${(d.cache.bytes / 1048576).toFixed(1)} MB`],
      ["Requests since start", num(d.requests)],
      ["Recent errors", d.recentErrors.length ? d.recentErrors.slice(-3).map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join(" · ") : "none"],
    ];
    $("#guide-stats").innerHTML = kv.map(([a2, b2]) => `<dt>${esc(a2)}</dt><dd>${esc(b2)}</dd>`).join("");
    if (clear) toast("Guide cache cleared", "ok");
  }
  $("#guide-clear").addEventListener("click", () => loadGuides(true));

  // ───────────────────────────── FLIGHTS card (Server view) ─────────────────────────────
  async function loadFlights(clear) {
    let d; try { d = await api("GET", "/api/flights/status" + (clear ? "?clear=1" : "")); } catch (e) {
      $("#flight-summary").textContent = e.status === 404 ? "Not installed on this server (FLIGHTS=0 or flight_providers.py missing)" : "Unavailable"; return;
    }
    const on = d.providers.filter((p) => p.configured && p.inOrder);
    $("#flight-summary").textContent = on.length ? "Trips use: " + on.map((p) => p.name).join(" → ") : "Off: set SERPAPI_KEY or TRAVELPAYOUTS_TOKEN and restart";
    $("#flight-providers").innerHTML = d.providers.map((p) => `<li data-testid="flight-provider" data-id="${esc(p.id)}">
      <div class="row gap-sm" style="justify-content:space-between"><b>${esc(p.name)}</b>${p.configured ? chip("done", p.inOrder ? "configured" : "configured · not in FLIGHT_PROVIDERS") : chip("plain", "not configured")}</div>
      <small>${esc(p.detail)} Env: <code>${p.env.map(esc).join(", ")}</code>.${p.configured ? "" : ` <a href="${esc(p.signup)}" target="_blank" rel="noopener">Get a key ↗</a>`}</small></li>`).join("");
    const c = d.cache;
    const kv = [
      ["Cache", `${num(c.fresh)} fresh of ${num(c.entries)} searches · ${num(c.hits)} hits · kept ${d.ttlHours} h`],
      ["Searches this hour", `${num(d.lookupsLastHour)} of ${num(d.globalLimit)} (per user: ${num(d.userLimit)})`],
      ["Provider requests since start", num(d.requests)],
      ["Airlines per route (Wikipedia, no key)", d.routes ? (d.routes.enabled ? `on · ${num(d.routes.airportsCached)} airports cached` : "off (FLIGHT_ROUTES=0)") : "–"],
      ["Recent errors", d.recentErrors.length ? d.recentErrors.slice(-3).map((e) => `${e.provider}: ${e.error}`).join(" · ") : "none"],
    ];
    $("#flight-stats").innerHTML = kv.map(([a, b]) => `<dt>${esc(a)}</dt><dd>${esc(b)}</dd>`).join("");
    const sel = $("#flight-prov"), cur = sel.value;
    sel.innerHTML = `<option value="">Normal order</option>` + d.providers.map((p) => `<option value="${esc(p.id)}" ${p.configured ? "" : "disabled"}>${esc(p.name)}</option>`).join("");
    sel.value = cur;
    if (clear) toast(`Flight cache cleared`, "ok");
  }
  $("#flight-clear").addEventListener("click", () => loadFlights(true));
  $("#flight-date").value = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  $("#flight-test").addEventListener("submit", async (e) => {
    e.preventDefault();
    const out = $("#flight-result");
    const q = { from: $("#flight-from").value.trim().toUpperCase(), to: $("#flight-to").value.trim().toUpperCase(), date: $("#flight-date").value, adults: 1, currency: "USD" };
    if ($("#flight-prov").value) q.provider = $("#flight-prov").value;
    if ($("#flight-fresh").checked) q.fresh = "1";
    $("#flight-go").disabled = true; out.innerHTML = `<p class="muted">Looking up…</p>`;
    const t0 = Date.now();
    try {
      const r = await api("GET", "/api/flights?" + new URLSearchParams(q));
      const hm = (s) => (s ? s.slice(11, 16) : "–");
      out.innerHTML = `<p data-testid="flight-test-summary"><b>${num(r.flights.length)} flights</b>${r.providerName ? ` from ${esc(r.providerName)}` : ""} · ${r.cached ? `cached ${esc(ago(r.cachedAt))}` : "fresh"} · ${num(Date.now() - t0)} ms</p>
        ${r.note ? `<p class="small muted">${esc(r.note)}</p>` : ""}
        ${Array.isArray(r.routes) ? `<p class="small" data-testid="flight-test-routes">Airlines on this route (Wikipedia): ${r.routes.length ? r.routes.map((x) => esc(x.airline + (x.seasonal ? " (seasonal)" : ""))).join(", ") : "none listed"}</p>` : r.routesNote ? `<p class="small muted">${esc(r.routesNote)}</p>` : ""}
        ${(r.errors || []).length ? `<p class="small muted">${r.errors.map((x) => `${esc(x.provider)}: ${esc(x.message)}`).join("<br>")}</p>` : ""}
        ${r.flights.length ? `<table><thead><tr><th>Flight</th><th>Times</th><th>Stops</th><th class="num">Per person</th></tr></thead><tbody>${r.flights.slice(0, 15).map((f) => `
          <tr><td><b>${esc(f.airline)}</b><br><small class="muted">${esc((f.flightNumbers || []).join(" / "))}</small></td>
          <td>${esc(hm(f.depart))}${f.arrive ? " → " + esc(hm(f.arrive)) : ""}<br><small class="muted">${f.durationMin ? Math.floor(f.durationMin / 60) + "h " + (f.durationMin % 60) + "m" : ""}</small></td>
          <td>${f.stops ? esc(f.stops + " (" + (f.stopAirports || []).join(", ") + ")") : "nonstop"}</td>
          <td class="num">${nf.format(Math.round(f.price))} ${esc(f.currency)}</td></tr>`).join("")}</tbody></table>` : ""}`;
      loadFlights();
    } catch (err) { out.innerHTML = `<p class="form-error">${esc(err.message)}</p>`; }
    finally { $("#flight-go").disabled = false; }
  });

  // ───────────────────────────── LIVE PRICES card (Server view) ─────────────────────────────
  const L = { place: null, status: null };
  async function loadLive() {
    let d; try { d = await api("GET", "/api/admin/live"); } catch (e) { return; }
    L.status = d;
    const active = d.providers.find((p) => p.id === d.active);
    $("#live-active").textContent = "Trips use: " + (active ? active.name : d.active);
    $("#live-providers").innerHTML = d.providers.map((p) => `<li data-testid="live-provider" data-id="${esc(p.id)}">
      <div class="row gap-sm" style="justify-content:space-between"><b>${esc(p.name)}</b>${p.configured ? chip("done", p.priced && !p.env.length ? "on (no key)" : p.priced ? "configured" : "always on") : chip("plain", p.env.length ? "not configured" : "off")}</div>
      <small>${esc(p.detail)}${p.env.length ? ` Env: <code>${p.env.map(esc).join(", ")}</code>.` : ""}${p.signup && !p.configured ? ` <a href="${esc(p.signup)}" target="_blank" rel="noopener">Get a key ↗</a>` : ""}</small></li>`).join("");
    const r = d.refresh;
    const kv = [
      ["Cache", `${num(d.cache.fresh)} fresh of ${num(d.cache.entries)} areas · ${num(d.cache.hits)} hits · kept ${d.ttlHours} h`],
      ["Lookups this hour", `${num(d.lookupsLastHour)} of ${num(d.globalLimit)} (per user: ${num(d.userLimit)})`],
      ["Scheduled refresh", r.enabled ? `every ${r.everyHours} h` : "off (HOTEL_LIVE_REFRESH_HOURS)"],
      ["Upcoming stops", num(r.upcomingStops)],
      ["Last refresh", r.running ? "running…" : r.lastRun ? `${ago(r.lastRun)}${r.message ? ": " + r.message : ""}` : "never"],
    ];
    const ct = d.content;
    if (ct) kv.push(["Photos & details", !ct.enabled ? "off (HOTEL_CONTENT=0)" :
      `${ct.liteapiContent ? `LiteAPI: ${num(ct.liteCells)} areas fetched (kept ${ct.ttlDays} days)` : "LiteAPI: set LITEAPI_KEY"} · Xotelo: ${num(ct.xoteloLists)} TripAdvisor locations listed`]);
    $("#live-stats").innerHTML = kv.map(([a, b]) => `<dt>${esc(a)}</dt><dd>${esc(b)}</dd>`).join("");
    $("#live-refresh").disabled = !!r.running;
    loadXotelo();
    const sel = $("#live-prov"), cur = sel.value;
    sel.innerHTML = `<option value="">Normal order</option>` + d.providers.map((p) => `<option value="${esc(p.id)}" ${p.configured ? "" : "disabled"}>${esc(p.name)}</option>`).join("");
    sel.value = cur;
  }
  (() => {
    const d0 = new Date(Date.now() + 30 * 86400000), d1 = new Date(Date.now() + 32 * 86400000);
    $("#live-in").value = d0.toISOString().slice(0, 10); $("#live-out").value = d1.toISOString().slice(0, 10);
  })();
  bindResults($("#live-city-results"));
  $("#live-city").addEventListener("input", debounce(async (e) => {
    const q = e.target.value.trim(); L.place = null;
    if (q.length < 2) { $("#live-city-results").innerHTML = ""; return; }
    try {
      renderResults($("#live-city-results"), await photon(q), (f) => {
        const [lng, lat] = f.geometry.coordinates;
        L.place = { lat, lng, name: f.properties.name || placeLabel(f.properties) };
        $("#live-city").value = placeLabel(f.properties);
      });
    } catch (err) { fail(err); }
  }, 300));
  $("#live-test").addEventListener("submit", async (e) => {
    e.preventDefault();
    const out = $("#live-result");
    if (!L.place) { out.innerHTML = `<p class="form-error">Pick a place from the list first.</p>`; return; }
    const body = { lat: L.place.lat, lng: L.place.lng, q: L.place.name, radiusKm: 5, checkin: $("#live-in").value, checkout: $("#live-out").value,
      adults: +$("#live-adults").value || 2, currency: ($("#live-cur").value || "USD").trim().toUpperCase(), provider: $("#live-prov").value || undefined,
      fresh: $("#live-fresh").checked };
    $("#live-go").disabled = true; out.innerHTML = `<p class="muted">Looking up…</p>`;
    try {
      const r = await api("POST", "/api/admin/live/test", body);
      const money = (v) => (v == null ? "–" : `${nf.format(Math.round(v))} ${esc(r.currency)}`);
      out.innerHTML = `<p data-testid="live-summary"><b>${num(r.count)} hotels</b> from ${esc(r.providerName)}${r.live ? "" : " (no prices)"} · ${r.cached ? `cached ${esc(ago(r.cachedAt))}` : "fresh"} · ${num(r.ms)} ms · ${r.nights} night${r.nights === 1 ? "" : "s"}</p>
        ${r.errors.length ? `<p class="small muted">${r.errors.map((x) => `${esc(x.provider)}: ${esc(x.message)}`).join("<br>")}</p>` : ""}
        ${r.hotels.length ? `<table><thead><tr><th></th><th>Hotel</th><th class="num">Per night</th><th class="num">Total</th></tr></thead><tbody>${r.hotels.slice(0, 25).map((h) => `
          <tr><td>${h.images[0] ? `<img src="${esc(h.images[0])}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}</td>
          <td><b>${esc(h.name)}</b><br><small class="muted">${h.stars ? esc(h.stars) + "★ · " : ""}${h.rating ? esc(h.rating) + " rating" : ""}</small></td>
          <td class="num">${money(h.perNight)}</td><td class="num">${money(h.total)}</td></tr>`).join("")}</tbody></table>` : ""}`;
      loadLive();
    } catch (err) { out.innerHTML = `<p class="form-error">${esc(err.message)}</p>`; }
    finally { $("#live-go").disabled = false; }
  });
  // ── Xotelo locations ──
  async function loadXotelo() {
    let d; try { d = await api("GET", "/api/admin/xotelo/locations"); } catch (e) { return; }
    renderXotelo(d);
  }
  function renderXotelo(d) {
    const where = (x) => `${Number(x.lat).toFixed(2)}, ${Number(x.lng).toFixed(2)}`;
    $("#xotelo-needed").innerHTML = d.needed.map((x) => `<li data-testid="xotelo-needed" data-name="${esc(x.name)}">
      <div class="row gap-sm"><span><b>${esc(x.name)}</b> needs a TripAdvisor location</span>
      <button class="btn sm ghost" type="button" data-xo-fill="${x.id}">Fill in</button></div>
      <small>Asked for near ${esc(where(x))} · not found on Wikidata</small></li>`).join("");
    $("#xotelo-locations").innerHTML = d.locations.map((x) => `<li data-testid="xotelo-location" data-key="${esc(x.locationKey)}">
      <div class="row gap-sm"><span><b>${esc(x.name)}</b> · <code>${esc(x.locationKey)}</code> · ${x.source === "admin" ? "set by an admin" : "from Wikidata"}</span>
      ${x.source === "admin" ? `<button class="btn sm ghost danger-text" type="button" data-xo-del="${x.id}">Remove</button>` : ""}</div>
      <small>${x.hotels != null ? `${num(x.hotels)} hotels listed` : x.listError ? `List failed: ${esc(x.listError)}` : "hotels not listed yet"} · near ${esc(where(x))}</small></li>`).join("");
    L.xo = d;
  }
  $("#xotelo-panel").addEventListener("click", async (e) => {
    const fill = e.target.closest("[data-xo-fill]"), del = e.target.closest("[data-xo-del]");
    if (fill) {
      const x = (L.xo.needed || []).find((n) => String(n.id) === fill.dataset.xoFill);
      L.xoFor = x || null; $("#xotelo-name").value = x ? x.name : ""; $("#xotelo-loc").focus();
    }
    if (del) {
      try { renderXotelo(await api("DELETE", `/api/admin/xotelo/locations/${del.dataset.xoDel}`)); toast("Location removed", "ok"); } catch (err) { fail(err); }
    }
  });
  $("#xotelo-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#xotelo-error"); err.hidden = true;
    const name = $("#xotelo-name").value.trim(), x = L.xoFor && L.xoFor.name === name ? L.xoFor : null;
    const body = { location: $("#xotelo-loc").value.trim(), name: name || undefined, lat: x ? x.lat : undefined, lng: x ? x.lng : undefined };
    $("#xotelo-save").disabled = true;
    try {
      renderXotelo(await api("POST", "/api/admin/xotelo/locations", body));
      $("#xotelo-loc").value = ""; $("#xotelo-name").value = ""; L.xoFor = null;
      toast("Location saved", "ok");
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    finally { $("#xotelo-save").disabled = false; }
  });
  $("#live-clear").addEventListener("click", async () => {
    if (!(await dialog({ title: "Clear the live price cache?", html: "<p>The next lookups go to the providers again (they count against your quota). Hotels already saved in the database stay.</p>", ok: "Clear cache", danger: true }))) return;
    try { const r = await api("DELETE", "/api/admin/live/cache"); toast(`Cleared ${r.deleted} cached areas`, "ok"); loadLive(); } catch (err) { fail(err); }
  });
  $("#live-refresh").addEventListener("click", async () => {
    try { await api("POST", "/api/admin/live/refresh", {}); toast("Refreshing prices for upcoming trips", "ok"); setTimeout(loadLive, 800); } catch (err) { fail(err); }
  });

  boot();
})();
