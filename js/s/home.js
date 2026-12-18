/* Tripboard (simple): Home (your trips) + the one-screen "New trip" sheet.
 *
 *   App.home = { render(el) }                     rendered by js/s/app.js on #/
 *   App.sheets.register("new-trip", …)            opened from Home ("＋ New trip")
 *   App.newTrip = { places(), build(opts) }       local city list + the pure trip builder (used by tests)
 *
 * No inline event handlers (the server CSP blocks them): listeners are attached after rendering.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { $, $$, esc } = U;
  const G = () => App.group;

  // ───────────── Covers ─────────────
  const GRADS = [["#ffb88c", "#de6262"], ["#4facfe", "#00c6fb"], ["#43e97b", "#38a3a5"], ["#fa709a", "#fee140"], ["#a18cd1", "#fbc2eb"], ["#5ee7df", "#b490ca"], ["#f6d365", "#fda085"], ["#667eea", "#764ba2"]];
  const hash = (s) => { let h = 0; for (const c of String(s || "")) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); };
  const gradient = (key) => { const [a, b] = GRADS[hash(key) % GRADS.length]; return `linear-gradient(135deg, ${a}, ${b})`; };
  /** Best photo for a stop: bundled place image → guide photo → photo stored on the stop. */
  function stayImage(stay) {
    if (!stay) return null;
    return (stay.dataKey && App.data.placeImage(stay.dataKey)) || App.data.guideFor(stay)?.places?.find((p) => p.image)?.image || stay.image || null;
  }
  function coverOf(plan) {
    for (const s of plan.stays || []) { const img = stayImage(s); if (img) return img; }
    return plan.cover || null;
  }

  // ───────────── Home ─────────────
  const wired = new WeakSet();
  let lastEl = null;
  const isVersion = (p) => !!(p.variantOf && S.get(p.variantOf));
  const trips = () => S.plans().filter((p) => !isVersion(p));

  function render(el) {
    lastEl = el;
    const list = trips();
    const online = !!App.auth?.user;
    if (App.sync?.anon) return renderViewOnly(el, list);
    el.innerHTML = `<div class="sh" data-testid="home">
      <header class="sh-top">
        <a class="sh-logo" href="#/" aria-label="Tripboard home"><span class="sh-logo-ic">🧭</span> Tripboard</a>
        <div class="sh-top-r">
          <!-- One "New trip" entry only: the dashed card in the grid (or the hero button when there are no trips). -->
          <!-- One "Join a trip" too: here when you have trips, in the hero when you don't (never both). -->
          ${online && list.length ? `<button class="s-btn" data-act="join" data-testid="join-trip-btn" title="Join a friend's trip with a code">Join a trip</button>` : ""}
          <button class="s-btn sh-import sh-hide-sm" data-act="import" title="Import a trip file"><span aria-hidden="true">⤓</span><span class="sh-hide-sm">Import</span></button>
          <span class="sh-account"></span>
        </div>
      </header>
      <main class="sh-main">
        ${list.length ? `<h1 class="sh-h1">Your trips</h1>
        <div class="sh-grid">
          <button class="sh-card sh-new" data-act="new" data-testid="new-trip"><span class="sh-new-plus">＋</span><span class="sh-new-t">New trip</span><span class="sh-new-s">Pick places, dates and people. That's it.</span></button>
          ${list.map(card).join("")}
        </div>` : hero()}
        <!-- Import lives on Home only (UX audit 9). The header button is hidden on phones, so they get a labelled one here. -->
        <p class="sh-import-foot"><button class="s-btn sm" data-act="import" data-testid="import-sm">⤓ Import a trip file</button></p>
      </main>
    </div>`;
    if (online) { const b = App.sync?.accountButton?.(); if (b) $(".sh-account", el).appendChild(b); }
    if (!wired.has(el)) { wired.add(el); wire(el); }
  }

  /** Someone opened a view-only link without an account: just the shared trip, nothing to create or import. */
  function renderViewOnly(el, list) {
    el.innerHTML = `<div class="sh" data-testid="home">
      <header class="sh-top"><a class="sh-logo" href="#/" aria-label="Tripboard home"><span class="sh-logo-ic">🧭</span> Tripboard</a></header>
      <main class="sh-main">
        <h1 class="sh-h1">Shared with you</h1>
        <p class="sh-sub">You can look at this trip without an account. Use “Save to my trips” at the bottom to keep it.</p>
        <div class="sh-grid sh-ro">${list.map(card).join("")}</div>
      </main>
    </div>`;
    if (!wired.has(el)) { wired.add(el); wire(el); }
  }

  function hero() {
    return `<section class="sh-hero">
      <div class="sh-hero-art" aria-hidden="true"><span>🗺️</span><span>🏨</span><span>🍜</span></div>
      <h1>Plan a trip together</h1>
      <p>Where you'll stay, what you'll do each day and what it costs, in one place your friends can see.</p>
      <div class="sh-hero-actions">
        <button class="s-btn primary lg" data-act="new" data-testid="new-trip">＋ New trip</button>
        <button class="s-btn lg" data-act="example" data-testid="explore-example">Explore an example trip</button>
        ${App.auth?.user ? `<button class="s-btn lg" data-act="join" data-testid="join-trip">Join a trip with a code</button>` : ""}
      </div>
    </section>`;
  }

  /** What the versions chip says, counting only the versions this person can see (online, versions are private):
   *  one other version → whose it is ("Your version", "Dana's version"); several → "3 versions" (main trip included). */
  function versionsLabel(p) {
    const alts = S.plans().filter((x) => x.variantOf === p.id);
    if (!alts.length) return "";
    if (alts.length > 1) return `${alts.length + 1} versions`;
    const v = alts[0], me = G()?.meId?.(v);
    if (v.variantAuthor && v.variantAuthor === me) return "Your version";
    const a = G()?.member?.(v, v.variantAuthor);
    return a ? `${a.name.split(" ")[0]}'s version` : "1 other version";
  }

  function card(p) {
    const img = coverOf(p);
    const decide = App.decide?.count?.(p) || 0;
    const news = App.decide?.updates?.(p) || 0;   // my suggestions decided since I last opened the trip
    const members = G()?.members?.(p) || [];
    const stops = (p.stays || []).map((s) => s.name);
    const dates = p.startDate ? U.fmtRange(p.startDate, p.endDate) : "Dates not set";
    const nights = p.startDate && p.endDate ? U.daysBetween(p.startDate, p.endDate) : (p.stays || []).reduce((n, s) => n + (s.nights || 0), 0);
    const vers = versionsLabel(p);
    return `<article class="sh-card sh-trip" data-testid="trip-card" data-id="${esc(p.id)}" tabindex="0" role="link" aria-label="${esc(p.name)}">
      <div class="sh-cover" style="background:${gradient(p.id + p.name)}">
        <span class="sh-cover-emoji" aria-hidden="true">${esc(p.emoji || "🧳")}</span>
        ${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}
        ${decide || news ? `<span class="sh-badges">${decide ? `<span class="sh-decide" data-testid="card-decide">${decide} to decide</span>` : ""}${news ? `<span class="sh-decide sh-update" data-testid="card-updates">${news} update${news === 1 ? "" : "s"}</span>` : ""}</span>` : ""}
        <button class="sh-more" data-act="more" aria-label="More for ${esc(p.name)}">⋯</button>
      </div>
      <div class="sh-info">
        <h2 class="sh-name">${esc(p.name)}</h2>
        <div class="sh-dates">${esc(dates)}${nights ? ` · ${nights} night${nights === 1 ? "" : "s"}` : ""}</div>
        ${stops.length ? `<div class="sh-stops">${stops.slice(0, 4).map((n) => `<span>${esc(n)}</span>`).join("")}${stops.length > 4 ? `<span class="more">+${stops.length - 4}</span>` : ""}</div>` : `<div class="sh-stops"><span class="empty">No stops yet</span></div>`}
        ${vers ? `<button class="sh-versions" data-act="versions" data-testid="card-versions" title="Compare the versions of this trip">🔀 ${esc(vers)}</button>` : ""}
        ${members.length > 1 ? `<div class="sh-people">${G().avatarStack(p, members.map((m) => m.id), 26, 5)}<small>${members.length} travelers</small></div>` : ""}
      </div>
    </article>`;
  }

  function wire(el) {
    // Broken cover photos fall back to the gradient + emoji underneath.
    el.addEventListener("error", (e) => { if (e.target.tagName === "IMG" && e.target.closest(".sh-cover")) e.target.remove(); }, true);
    el.addEventListener("click", (e) => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      const cardEl = e.target.closest("[data-testid=trip-card]");
      if (act === "new") return openNew();
      if (act === "import") return App.tripTools?.importFile?.();
      if (act === "join") return joinWithCode();
      if (act === "example") return explore();
      if (act === "more" && cardEl) { e.stopPropagation(); return cardMenu(e.target.closest("[data-act]"), cardEl.dataset.id); }
      if (act === "versions" && cardEl) { e.stopPropagation(); return openVersions(cardEl.dataset.id); }
      if (cardEl) App.router.go("trip", cardEl.dataset.id);
    });
    el.addEventListener("keydown", (e) => {
      const cardEl = e.target.closest?.("[data-testid=trip-card]");
      if (cardEl && e.target === cardEl && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); App.router.go("trip", cardEl.dataset.id); }
    });
  }

  /** Home "N versions" → the trip with Compare open (the sheet survives the route change). */
  function openVersions(id) {
    if (!S.get(id)) return;
    S.setActive(id);
    App.sheets.open("compare", { keepOnRoute: true });
    App.router.go("trip", id);
  }

  function cardMenu(anchor, id) {
    const p = S.get(id); if (!p) return;
    App.ui.menu(anchor, [
      { icon: "↗", label: "Open", onClick: () => App.router.go("trip", id) },
      { icon: "⧉", label: "Duplicate", onClick: () => duplicate(id) },
      leaves(id)
        ? { icon: "🚪", label: "Leave trip…", danger: true, onClick: () => App.home.deleteTrip(id) }
        : { icon: "🗑", label: "Delete trip…", danger: true, onClick: () => App.home.deleteTrip(id) },
    ]);
  }

  /** Online, people who don't own a trip leave it instead of deleting it. */
  const leaves = (id) => !!(App.sync?.online && App.sync.role?.(id) && App.sync.role(id) !== "owner");

  /** A private copy: you're its organizer, the others are guests who haven't joined; suggestions and votes stay behind. */
  function duplicate(id) {
    const copy = G()?.duplicateTrip ? G().duplicateTrip(id) : S.duplicate(id); if (!copy) return;
    rerender();
    App.ui.toast(`Made a copy only you can see: “${copy.name}”`, { action: { label: "Open", fn: () => App.router.go("trip", copy.id) } });
  }

  /** Who else would lose the trip if it were deleted: other people who joined it (have an account linked). */
  function othersOn(p) {
    const me = App.auth?.user?.id;
    return (G()?.allMembers?.(p) || []).filter((m) => m.userId && m.userId !== me);
  }

  /** Delete a trip (and its versions) with a confirm and an Undo toast. Shared with the trip ⋯ menu. */
  async function deleteTrip(id, { goHome = false } = {}) {
    const p = S.get(id); if (!p) return false;
    const leaving = leaves(id);
    const where = App.auth?.user ? (othersOn(p).length ? " for everyone on the trip" : " from your account") : " from this device";
    const ask = leaving
      ? App.ui.confirm(`You'll stop seeing “${p.name}”. Your suggestions and votes stay with the group.`, { title: "Leave this trip?", ok: "Leave", danger: true })
      : isVersion(p)
        ? App.ui.confirm(`“${p.name}” will be deleted. Only you could see it; the main trip stays as it is.`, { title: "Delete your version?", ok: "Delete", danger: true })
        : App.ui.confirm(`“${p.name}” will be removed${where}.${othersOn(p).length ? "" : App.auth?.user ? " Only you have access to it." : ""}`, { title: "Delete this trip?", ok: "Delete", danger: true });
    if (!(await ask)) return false;
    // Leave the deleted trip's page first, so nothing tries to open it again ("That trip isn't available").
    if (goHome) App.router.replace("");
    const versions = isVersion(p) ? [] : S.plans().filter((x) => x.variantOf === id);
    const undos = [...versions, p].map((x) => S.remove(x.id)).filter(Boolean);
    if (goHome) App.router.go(""); else rerender();
    App.ui.toast(leaving ? `You left “${p.name}”` : "Trip deleted", { action: { label: "Undo", fn: () => { undos.slice().reverse().forEach((u) => u.restore()); if (App.shell.current === "home") rerender(); } } });
    return true;
  }

  async function explore() {
    // Online: the example becomes the account's own copy on the server (js/sync.js), then opens.
    if (App.sync?.online) {
      const btn = lastEl && $("[data-act=example]", lastEl);
      if (btn) { btn.disabled = true; btn.textContent = "Setting up the example…"; }
      const p = await App.sync.exploreExample();
      if (!p && btn?.isConnected) { btn.disabled = false; btn.textContent = "Explore an example trip"; }
      return;
    }
    try { S.resetSeed(); App.group?.resetSample?.(); } catch (e) { console.error(e); }
    const seed = S.get(App.seed?.id || "china-2026");
    if (seed) App.router.go("trip", seed.id); else App.ui.toast("The example trip isn't available in this build");
  }

  const rerender = () => { if (App.shell?.current === "home" && lastEl?.isConnected) render(lastEl); };
  let queued = false;
  const queue = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; rerender(); }); };
  ["plan:created", "plan:deleted", "plan:switched"].forEach((ev) => App.on(ev, queue));

  /** "Join a trip": type the code a friend shared. With nothing to choose, you're in right away ("You joined … as …");
   *  only when the trip has people to pick from does the invite landing ("Which one is you?") show. */
  function joinWithCode() {
    let busy = false;
    const m = App.ui.modal({
      title: "Join a trip", width: 420, className: "sh-join",
      body: `<label class="tb-field"><span>The code your friend shared</span><input class="tb-input" data-testid="join-code-input" placeholder="8-character code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" autofocus></label>
        <p class="sh-join-err" role="alert" data-testid="join-code-error" hidden></p>`,
      actions: [{ label: "Cancel" }, { label: "Join", kind: "primary", onClick: () => { go(); return false; } }],
    });
    const inp = $("input", m.body), err = $(".sh-join-err", m.body), btn = $(".tb-modal-foot .primary", m.el);
    const say = (t) => { err.textContent = t || ""; err.hidden = !t; };
    inp.addEventListener("input", () => say(""));
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); go(); } });
    async function go() {
      if (busy) return;
      const clean = inp.value.replace(/[\s-]/g, "").toUpperCase();
      if (!clean) { say("Type the code first."); inp.focus(); return; }
      if (!/^[2-9A-HJ-NP-Z]{8}$/.test(clean)) { say("Trip codes have 8 letters and numbers. Check it and try again."); inp.focus(); return; }
      if (!App.sync?.joinByCode) { m.close(); App.router.go("join", clean); return; }
      busy = true; btn.disabled = true; btn.textContent = "Joining…";
      const r = await App.sync.joinByCode(clean).catch((e) => ({ error: e.message }));
      busy = false; btn.disabled = false; btn.textContent = "Join";
      if (r?.error) { say(r.error); inp.focus(); return; }
      m.close();
    }
  }
  function openNew() { App.sheets.open("new-trip"); }

  // ───────────── Places (offline-friendly) ─────────────
  // [name, country, lat, lng]
  const POPULAR = [
    ["Tokyo", "Japan", 35.6812, 139.7671], ["Kyoto", "Japan", 35.0116, 135.7681], ["Osaka", "Japan", 34.6937, 135.5023], ["Hiroshima", "Japan", 34.3853, 132.4553], ["Sapporo", "Japan", 43.0618, 141.3545],
    ["Seoul", "South Korea", 37.5665, 126.978], ["Busan", "South Korea", 35.1796, 129.0756], ["Beijing", "China", 39.9042, 116.4074], ["Chengdu", "China", 30.5728, 104.0668], ["Xi'an", "China", 34.3416, 108.9398],
    ["Taipei", "Taiwan", 25.033, 121.5654], ["Bangkok", "Thailand", 13.7563, 100.5018], ["Chiang Mai", "Thailand", 18.7883, 98.9853], ["Phuket", "Thailand", 7.8804, 98.3923], ["Hanoi", "Vietnam", 21.0278, 105.8342],
    ["Ho Chi Minh City", "Vietnam", 10.8231, 106.6297], ["Singapore", "Singapore", 1.3521, 103.8198], ["Bali", "Indonesia", -8.3405, 115.092], ["Kuala Lumpur", "Malaysia", 3.139, 101.6869], ["Manila", "Philippines", 14.5995, 120.9842],
    ["Delhi", "India", 28.6139, 77.209], ["Mumbai", "India", 19.076, 72.8777], ["Dubai", "United Arab Emirates", 25.2048, 55.2708], ["Istanbul", "Türkiye", 41.0082, 28.9784], ["Cairo", "Egypt", 30.0444, 31.2357],
    ["Marrakesh", "Morocco", 31.6295, -7.9811], ["Cape Town", "South Africa", -33.9249, 18.4241], ["London", "United Kingdom", 51.5074, -0.1278], ["Edinburgh", "United Kingdom", 55.9533, -3.1883], ["Paris", "France", 48.8566, 2.3522],
    ["Nice", "France", 43.7102, 7.262], ["Amsterdam", "Netherlands", 52.3676, 4.9041], ["Berlin", "Germany", 52.52, 13.405], ["Munich", "Germany", 48.1351, 11.582], ["Prague", "Czechia", 50.0755, 14.4378],
    ["Vienna", "Austria", 48.2082, 16.3738], ["Budapest", "Hungary", 47.4979, 19.0402], ["Zurich", "Switzerland", 47.3769, 8.5417], ["Rome", "Italy", 41.9028, 12.4964], ["Florence", "Italy", 43.7696, 11.2558],
    ["Venice", "Italy", 45.4408, 12.3155], ["Milan", "Italy", 45.4642, 9.19], ["Barcelona", "Spain", 41.3874, 2.1686], ["Madrid", "Spain", 40.4168, -3.7038], ["Seville", "Spain", 37.3891, -5.9845],
    ["Lisbon", "Portugal", 38.7223, -9.1393], ["Porto", "Portugal", 41.1579, -8.6291], ["Athens", "Greece", 37.9838, 23.7275], ["Santorini", "Greece", 36.3932, 25.4615], ["Dubrovnik", "Croatia", 42.6507, 18.0944],
    ["Copenhagen", "Denmark", 55.6761, 12.5683], ["Stockholm", "Sweden", 59.3293, 18.0686], ["Reykjavik", "Iceland", 64.1466, -21.9426], ["New York", "United States", 40.7128, -74.006], ["San Francisco", "United States", 37.7749, -122.4194],
    ["Los Angeles", "United States", 34.0522, -118.2437], ["Chicago", "United States", 41.8781, -87.6298], ["Las Vegas", "United States", 36.1699, -115.1398], ["Miami", "United States", 25.7617, -80.1918], ["Honolulu", "United States", 21.3069, -157.8583],
    ["Vancouver", "Canada", 49.2827, -123.1207], ["Toronto", "Canada", 43.6532, -79.3832], ["Montreal", "Canada", 45.5019, -73.5674], ["Mexico City", "Mexico", 19.4326, -99.1332], ["Cancún", "Mexico", 21.1619, -86.8515],
    ["Havana", "Cuba", 23.1136, -82.3666], ["Lima", "Peru", -12.0464, -77.0428], ["Cusco", "Peru", -13.5319, -71.9675], ["Buenos Aires", "Argentina", -34.6037, -58.3816], ["Rio de Janeiro", "Brazil", -22.9068, -43.1729],
    ["Sydney", "Australia", -33.8688, 151.2093], ["Melbourne", "Australia", -37.8136, 144.9631], ["Auckland", "New Zealand", -36.8485, 174.7633], ["Queenstown", "New Zealand", -45.0312, 168.6626],
  ];
  let placeCache = null;
  /** Local suggestions: bundled guide cities first (they come with photos + guides), then popular cities. */
  function places() {
    if (placeCache) return placeCache;
    const out = [];
    const tripStays = App.data.trip?.stays || [];
    Object.entries(App.data.guides || {}).forEach(([key, g]) => {
      if (key === "start" || !g?.city) return;
      const ts = tripStays.find((s) => s.id === key);
      const pts = (g.places || []).filter((p) => p.lat != null);
      const lat = ts?.lat ?? (pts.length ? pts.reduce((a, p) => a + p.lat, 0) / pts.length : null);
      const lng = ts?.lng ?? (pts.length ? pts.reduce((a, p) => a + p.lng, 0) / pts.length : null);
      out.push({ name: g.city, label: "City guide available", lat, lng, dataKey: key, icon: "📖" });
    });
    POPULAR.forEach(([name, country, lat, lng]) => { if (!out.some((o) => o.name.toLowerCase() === name.toLowerCase())) out.push({ name, label: country, country, lat, lng, icon: "🏙️" }); });
    return (placeCache = out);
  }
  // ───────────── New-trip search: one row per place ─────────────
  // Photon returns "Tokyo" and "Tōkyō" (city + prefecture) for the same place. While the New trip sheet is open,
  // results whose accent-free name matches an earlier one within 30 km are dropped (local list first).
  const foldName = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9\u3040-\u9fff]+/g, " ").trim();
  function dedupePlaces(list, prior = []) {
    const kept = [...prior], out = [];
    list.forEach((p) => {
      const k = foldName(p.name);
      const dup = kept.some((q) => foldName(q.name) === k && (q.lat == null || p.lat == null || U.km([q.lng, q.lat], [p.lng, p.lat]) <= 30));
      if (!dup) { kept.push(p); out.push(p); }
    });
    return out;
  }
  let ntOpen = false;
  if (App.geo?.search && !App.geo.search.__dedupe) {
    const orig = App.geo.search;
    App.geo.search = async function (q, opts) {
      const r = await orig.call(this, q, opts);
      if (!ntOpen || !Array.isArray(r)) return r;
      const ql = String(q || "").trim().toLowerCase();
      const loc = places().filter((p) => ql && (p.name + " " + (p.label || "")).toLowerCase().includes(ql));
      return dedupePlaces(r, loc);
    };
    App.geo.search.__dedupe = true;
  }

  const findLocal = (name) => places().find((p) => p.name.toLowerCase() === String(name).trim().toLowerCase()) || null;
  /** Attach the bundled guide key when a searched place matches a guide city. */
  const withGuide = (p) => { const l = findLocal(p.name); return { ...p, dataKey: p.dataKey || l?.dataKey || null, lat: p.lat ?? l?.lat ?? null, lng: p.lng ?? l?.lng ?? null, country: p.country || l?.country || null }; };

  // ───────────── Trip builder (pure) ─────────────
  const MODE_LABEL = { car: "Car", train: "Train", flight: "Flight" };
  const modeFor = (a, b) => {
    if (a.lat == null || b.lat == null) return null;
    const k = U.km([a.lng, a.lat], [b.lng, b.lat]);
    return k < 40 ? "car" : k < 1200 ? "train" : "flight"; // Kyoto → Osaka (≈43 km) is a train ride
  };
  function autoName(names) {
    const n = [...new Set(names)];
    if (!n.length) return "New trip";
    if (n.length === 1) return n[0];
    if (n.length === 2) return `${n[0]} & ${n[1]}`;
    if (n.length === 3) return `${n[0]}, ${n[1]} & ${n[2]}`;
    return `${n[0]}, ${n[1]} & ${n.length - 2} more`;
  }
  function nextFriday(from = U.today()) { const d = U.dt(from).getDay(); return U.addDays(from, ((5 - d + 7) % 7) || 7); }

  /**
   * Build stays + intercity travel for a list of stops.
   * stops: [{ name, lat, lng, dataKey, nights }]; start: "YYYY-MM-DD" | null (undated: stays get nights but no dates).
   */
  function build({ stops, start }) {
    const stays = [], events = [];
    let d = start || null;
    stops.forEach((s, i) => {
      const nights = Math.max(1, +s.nights || 1);
      const st = {
        id: U.uid("stay"), name: s.name, lat: s.lat ?? null, lng: s.lng ?? null, dataKey: s.dataKey || null, color: U.PALETTE[i % U.PALETTE.length],
        checkin: d, checkout: d ? U.addDays(d, nights) : null, nights, notes: "", hotel: null,
      };
      if (s.image) st.image = s.image;
      stays.push(st);
      if (d) d = st.checkout;
    });
    for (let i = 1; i < stays.length; i++) {
      const a = stays[i - 1], b = stays[i], mode = modeFor(a, b);
      const from = { name: a.name, lat: a.lat, lng: a.lng }, to = { name: b.name, lat: b.lat, lng: b.lng };
      events.push({
        id: U.uid("ev"), kind: "travel", mode, intercity: true, title: `${MODE_LABEL[mode] || "Travel"} · ${a.name} → ${b.name}`,
        date: a.checkout, start: null, end: null, stayId: b.id, location: a.name, lat: a.lat, lng: a.lng, from, to, status: "idea", cost: null, notes: "",
        links: App.plan?.util?.travelLinks ? App.plan.util.travelLinks(mode, from, to, a.checkout) : [],
      });
    }
    return { stays, events, startDate: start || null, endDate: start ? d : null };
  }

  function makeMembers(n) {
    const C = G()?.COLORS || U.PALETTE, user = App.auth?.user;
    const me = { id: "m_me", name: user?.name || "You", color: user?.color || C[0], emoji: user?.emoji || null, role: "organizer" };
    if (user?.id) me.userId = user.id;
    const out = [me];
    // Signed in (UX audit 11): no "Traveler 2 · not joined yet" seats; friends join with the invite, the People sheet
    // says how many haven't yet (plan.expectedPeople), and costs split between the people actually on the trip.
    if (user?.id) return out;
    const rest = C.filter((c) => c !== me.color);
    for (let i = 2; i <= n; i++) out.push({ id: U.uid("m"), name: `Traveler ${i}`, color: rest[(i - 2) % rest.length], emoji: null, role: "member", placeholder: true });
    return out;
  }

  // ───────────── Trip currency from the first stop's country ─────────────
  // Only currencies the trip settings offer (App.costs.CURRENCIES); anything else stays USD. Editable in Rename & dates.
  const EURO = ["France", "Germany", "Italy", "Spain", "Portugal", "Netherlands", "Belgium", "Austria", "Greece", "Ireland", "Finland",
    "Croatia", "Luxembourg", "Slovenia", "Slovakia", "Estonia", "Latvia", "Lithuania", "Malta", "Cyprus", "Monaco"];
  const COUNTRY_CURRENCY = {
    ...Object.fromEntries(EURO.map((c) => [c, "EUR"])),
    "United States": "USD", "United States of America": "USD", USA: "USD", "United Kingdom": "GBP", England: "GBP", Scotland: "GBP",
    Japan: "JPY", China: "CNY", "South Korea": "KRW", Canada: "CAD", Australia: "AUD", "New Zealand": "NZD", Switzerland: "CHF",
    "Hong Kong": "HKD", Singapore: "SGD", Thailand: "THB", Mexico: "MXN", India: "INR",
  };
  /** "Portugal" → "EUR"; unknown or unsupported → null (the trip keeps USD). */
  function currencyFor(country) {
    const c = COUNTRY_CURRENCY[String(country || "").trim()];
    const ok = (App.costs?.CURRENCIES || [["USD"]]).some(([k]) => k === c);
    return c && ok ? c : null;
  }

  /** Create the trip in one store update and open it. Returns the plan. */
  function createTrip({ stops, start, people }) {
    const names = stops.map((s) => s.name);
    const b = build({ stops, start });
    const currency = currencyFor(stops[0]?.country) || "USD";
    const plan = S.create({ name: autoName(names), emoji: "🧳", startDate: b.startDate, endDate: b.endDate, people, rooms: Math.max(1, Math.ceil(people / 2)), members: makeMembers(people), currency, ...(App.auth?.user?.id && people > 1 ? { expectedPeople: people } : {}) });
    S.update(plan.id, (p) => {
      p.stays = b.stays; p.events = b.events;
      p.startDate = b.startDate; p.endDate = b.endDate;
      if (!b.startDate) p.nights = stops.reduce((n, s) => n + Math.max(1, +s.nights || 1), 0);
      p.activity = [...(p.activity || []), { id: U.uid("act"), at: new Date().toISOString(), actorId: "m_me", text: "created the trip", icon: "🧭" }];
    }, "create trip", { undoable: false });
    fetchPhotos(plan.id);
    return S.get(plan.id);
  }

  /** Online nicety: fetch a Wikipedia photo for stops that have no bundled image (silent, never blocks). */
  function fetchPhotos(planId) {
    const p = S.get(planId); if (!p || !App.geo?.wiki || navigator.onLine === false) return;
    p.stays.filter((s) => !stayImage(s)).slice(0, 6).forEach((s) => {
      App.geo.wiki(s.name).then((w) => {
        if (!w?.image) return;
        S.update(planId, (pp) => { const t = pp.stays.find((x) => x.id === s.id); if (t && !t.image) t.image = w.image; if (!pp.cover) pp.cover = w.image; }, "photo", { undoable: false, silent: App.shell?.current !== "home" });
      }).catch(() => {});
    });
  }

  // ───────────── New trip sheet ─────────────
  let st = null; // { stops, start, undated, people }
  function fresh() { return { stops: [], start: nextFriday(), undated: false, people: 2 }; }

  App.sheets.register("new-trip", {
    title: "New trip", width: 520, live: false,
    render(el) {
      st = fresh(); ntOpen = true;
      el.innerHTML = `<form class="nt" novalidate>
        <section class="nt-sec">
          <label class="nt-q" for="nt-place">Where are you going?</label>
          <ol class="nt-stops" data-testid="nt-stops"></ol>
          <div class="nt-search"><span class="nt-search-ic" aria-hidden="true">🔍</span><input id="nt-place" class="nt-input" data-testid="nt-place" placeholder="Search a city, e.g. Tokyo" autofocus enterkeyhint="done"></div>
          <p class="nt-hint" data-hint></p>
        </section>
        <section class="nt-sec">
          <label class="nt-q" for="nt-start">When do you leave?</label>
          <div class="nt-row">
            <input id="nt-start" type="date" class="nt-input nt-date" data-testid="nt-start" value="${st.start}">
            <label class="nt-check"><input type="checkbox" data-testid="nt-undated"> We don't have dates yet</label>
          </div>
        </section>
        <section class="nt-sec">
          <span class="nt-q" id="nt-people-l">How many people?</span>
          <div class="nt-row">
            <div class="nt-step big" role="group" aria-labelledby="nt-people-l">
              <button type="button" data-act="ppl-" aria-label="Fewer people">−</button>
              <input type="number" min="1" max="30" value="${st.people}" data-testid="nt-people" aria-labelledby="nt-people-l">
              <button type="button" data-act="ppl+" aria-label="More people">＋</button>
            </div>
            <span class="nt-muted" data-ppl-hint></span>
          </div>
        </section>
        <div class="nt-foot">
          <p class="nt-summary" data-testid="nt-summary"></p>
          <button type="submit" class="s-btn primary nt-create" data-testid="nt-create">Create trip</button>
        </div>
      </form>`;
      wireSheet(el);
      paint(el);
    },
    onClose() { st = null; ntOpen = false; },
  });

  function addStop(p) {
    if (!p?.name?.trim()) return;
    const g = withGuide(p);
    st.stops.push({ key: U.uid("s"), name: g.name.trim(), lat: g.lat ?? null, lng: g.lng ?? null, dataKey: g.dataKey || null, country: g.country || null, nights: st.stops.length ? 2 : 3 });
  }

  function wireSheet(el) {
    const form = $("form", el), input = $("[data-testid=nt-place]", el);
    App.ui.placeSearch(input, { local: places, stops: true, onPick: (p) => { addStop(p); input.value = ""; paint(el); input.focus(); },
      onText: (v) => { addStop(findLocal(v) || { name: v }); input.value = ""; paint(el); } });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.defaultPrevented) return; // handled by the suggestion list
      e.preventDefault();
      const v = input.value.trim(); if (!v) return;
      addStop(findLocal(v) || { name: v });
      input.value = ""; paint(el);
    });
    // Free text left in the box when the person clicks Create still counts.
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = input.value.trim(); if (v) { addStop(findLocal(v) || { name: v }); input.value = ""; }
      if (!st.stops.length) { paint(el); $("[data-hint]", el).textContent = "Type a city and press Enter to add it."; $("[data-hint]", el).classList.add("warn"); input.focus(); return; }
      const people = U.clamp(Math.round(+st.people || 2), 1, 30);
      const plan = createTrip({ stops: st.stops, start: st.undated ? null : st.start || nextFriday(), people });
      App.sheets.close();
      App.router.go("trip", plan.id);
    });
    const date = $("[data-testid=nt-start]", el), und = $("[data-testid=nt-undated]", el);
    date.addEventListener("change", () => { st.start = date.value || null; if (st.start) { st.undated = false; und.checked = false; } paint(el); });
    und.addEventListener("change", () => { st.undated = und.checked; date.disabled = und.checked; paint(el); });
    const ppl = $("[data-testid=nt-people]", el);
    ppl.addEventListener("input", () => { st.people = U.clamp(Math.round(+ppl.value || 1), 1, 30); paint(el, { keepPeople: true }); });
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]"); if (!b) return;
      const act = b.dataset.act, row = b.closest("[data-key]"), i = row ? st.stops.findIndex((s) => s.key === row.dataset.key) : -1;
      if (act === "ppl-" || act === "ppl+") { st.people = U.clamp(st.people + (act === "ppl+" ? 1 : -1), 1, 30); ppl.value = st.people; }
      else if (i < 0) return;
      else if (act === "n-") st.stops[i].nights = Math.max(1, st.stops[i].nights - 1);
      else if (act === "n+") st.stops[i].nights = Math.min(60, st.stops[i].nights + 1);
      else if (act === "rm") st.stops.splice(i, 1);
      else if (act === "up" && i > 0) st.stops.splice(i - 1, 0, st.stops.splice(i, 1)[0]);
      else if (act === "down" && i < st.stops.length - 1) st.stops.splice(i + 1, 0, st.stops.splice(i, 1)[0]);
      paint(el);
    });
    // Drag to reorder (desktop); ↑/↓ buttons cover touch and keyboard.
    const list = $(".nt-stops", el);
    let dragKey = null;
    list.addEventListener("dragstart", (e) => { const r = e.target.closest("[data-key]"); if (!r) return; dragKey = r.dataset.key; r.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", dragKey); } catch (_) {} });
    list.addEventListener("dragover", (e) => {
      if (!dragKey) return; e.preventDefault();
      const over = e.target.closest("[data-key]"); if (!over || over.dataset.key === dragKey) return;
      const from = st.stops.findIndex((s) => s.key === dragKey), to = st.stops.findIndex((s) => s.key === over.dataset.key);
      const r = over.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
      const [m] = st.stops.splice(from, 1); let idx = st.stops.findIndex((s) => s.key === over.dataset.key); if (after) idx++;
      if (idx === from && to === from) { st.stops.splice(from, 0, m); return; }
      st.stops.splice(idx, 0, m); paint(el); $(`[data-key="${dragKey}"]`, el)?.classList.add("dragging");
    });
    list.addEventListener("dragend", () => { dragKey = null; $$(".dragging", el).forEach((r) => r.classList.remove("dragging")); });
  }

  function paint(el, { keepPeople } = {}) {
    const list = $(".nt-stops", el), multi = st.stops.length > 1;
    list.innerHTML = st.stops.map((s, i) => {
      const img = (s.dataKey && App.data.placeImage(s.dataKey)) || null;
      return `<li class="nt-stop" data-testid="nt-stop" data-key="${s.key}" draggable="true">
        <span class="nt-grip" title="Drag to reorder" aria-hidden="true">⋮⋮</span>
        <span class="nt-thumb" style="background:${gradient(s.name)}">${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : `<b>${esc(s.name[0] || "?")}</b>`}</span>
        <span class="nt-stop-name"><b>${esc(s.name)}</b>${s.lat == null ? `<small>No map location yet</small>` : ""}</span>
        <span class="nt-step" role="group" aria-label="Nights in ${esc(s.name)}">
          <button type="button" data-act="n-" data-testid="nt-nights-minus" aria-label="One night less" ${s.nights <= 1 ? "disabled" : ""}>−</button>
          <span class="nt-n" data-testid="nt-nights"><b>${s.nights}</b> night${s.nights === 1 ? "" : "s"}</span>
          <button type="button" data-act="n+" data-testid="nt-nights-plus" aria-label="One more night">＋</button>
        </span>
        ${multi ? `<span class="nt-order"><button type="button" data-act="up" aria-label="Move up" ${i === 0 ? "disabled" : ""}>↑</button><button type="button" data-act="down" aria-label="Move down" ${i === st.stops.length - 1 ? "disabled" : ""}>↓</button></span>` : ""}
        <button type="button" class="nt-rm" data-act="rm" data-testid="nt-stop-remove" aria-label="Remove ${esc(s.name)}">✕</button>
      </li>`;
    }).join("");
    $$(".nt-thumb img", list).forEach((im) => im.addEventListener("error", () => im.remove()));
    const input = $("[data-testid=nt-place]", el);
    input.placeholder = st.stops.length ? "Add another stop (optional)" : "Search a city, e.g. Tokyo";
    const hint = $("[data-hint]", el); hint.classList.remove("warn");
    hint.textContent = st.stops.length ? (multi ? "Travel between stops is added for you. Drag or use ↑ ↓ to reorder." : "Going somewhere else too? Add it above.") : "Type a city and press Enter. Add more stops if you like.";
    $("[data-ppl-hint]", el).textContent = st.people === 1 ? "Just you" : `You + ${st.people - 1} other${st.people === 2 ? "" : "s"}. Invite them later.`;
    if (!keepPeople) $("[data-testid=nt-people]", el).value = st.people;
    $("[data-testid=nt-summary]", el).innerHTML = summary();
  }

  function summary() {
    if (!st.stops.length) return `<span class="nt-muted">Your trip will appear here.</span>`;
    const total = st.stops.reduce((n, s) => n + s.nights, 0);
    const route = st.stops.map((s) => `<b>${esc(s.name)}</b> ${s.nights} night${s.nights === 1 ? "" : "s"}`).join(" → ");
    const when = st.undated || !st.start ? `${total} night${total === 1 ? "" : "s"}, dates later` : U.fmtRange(st.start, U.addDays(st.start, total));
    return `${route} · ${esc(when)}`;
  }

  App.home = { render, deleteTrip, coverOf, stayImage, gradient };
  App.newTrip = { places, build, createTrip, autoName, nextFriday, modeFor, dedupePlaces, currencyFor };
})();
