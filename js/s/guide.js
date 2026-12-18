/* Tripboard (simple): city guide sheet, one per stop.
 *
 * App.sheets.open("guide", { stayId })
 *   Bundled guide (data/guides/<key>.json via App.data.guideFor): hero photo, tagline, 2-line summary (More),
 *   weather line, Places + Food photo cards with "＋ Add", "Good to know" (mustKnow, collapsed), sources.
 *   Any other stop, signed in to a server with live guides: GET /api/guide (App.geo.guide; Wikivoyage, Wikipedia,
 *   Wikidata/Commons, OpenStreetMap, optional keyed providers) rendered in the same layout, with photo credits and
 *   sources. Skeleton while loading (~6 s timeout; on timeout the Wikipedia fallback shows and it retries once).
 *   Local/offline mode, or no live result: live Wikipedia summary + photo, Wikivoyage / Google links, and a pointer to
 *   the day list's add box (one add flow: the plan's "Add to <day>…" box; the guide only offers "＋ Add" on its own cards).
 * "＋ Add ▾" opens a tiny day picker (the stop's days, with how much is planned on each, + "Idea, no day"): picking a
 * day adds it there (2 clicks), then a toast "Added to <day> · Undo". A stop without dates adds an idea in one click.
 * Cards already in the trip (same name, accents ignored, or the same spot on the map) show "✓ In your trip"; cards
 * with an open suggestion to add them show "Suggested".
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, { $, $$, esc } = U;
  const enc = encodeURIComponent;
  const ui = { more: false, stayId: null };
  const wikiCache = {}; // stayName -> "loading" | null | {title, extract, image, page}
  const liveState = {}; // stay key -> { status: "loading" | "done" | "none" | "timeout", g, retried }
  // Accents don't matter ("Belém Tower" = "Belem Tower").
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9一-鿿]+/g, "");

  /** Days you can do things at this stop: check-in day through the day before check-out (at least one). */
  function stopDays(stay) {
    if (!stay?.checkin) return [];
    const last = stay.checkout && stay.checkout > stay.checkin ? U.addDays(stay.checkout, -1) : stay.checkin;
    return U.dateRange(stay.checkin, last);
  }
  function bestDay(plan, stay) {
    const days = stopDays(stay);
    if (!days.length) return null;
    let best = days[0], min = Infinity;
    days.forEach((d) => { const n = Q.eventsOn(plan, d).filter((e) => e.kind !== "note").length; if (n < min) { min = n; best = d; } });
    return best;
  }
  const near = (a, b) => a && b && a.lat != null && a.lng != null && b.lat != null && b.lng != null && U.km([+a.lng, +a.lat], [+b.lng, +b.lat]) < 0.08;
  /** "in" (already in the trip), "suggested" (an open suggestion adds it) or null. `p` = a guide entry or a name. */
  function tripStatus(plan, stay, p) {
    const name = typeof p === "string" ? p : p?.name, k = norm(name);
    if (!k) return null;
    const match = (e) => e && (norm(e.title) === k || norm(e.location) === k || norm(e.ref?.place) === k || norm(e.ref?.food) === k
      || (k.length > 5 && norm(e.title).includes(k)) || (typeof p === "object" && near(e, p)));
    if (plan.events.some((e) => (!e.stayId || e.stayId === stay.id) && match(e))) return "in";
    return (App.group?.open?.(plan) || []).some((s) => s.type === "add_event" && match(s.data)) ? "suggested" : null;
  }
  /** Is this guide entry already in the trip (or suggested)? */
  const inTrip = (plan, stay, p) => !!tripStatus(plan, stay, p);
  function placeImg(p) { return p.image || App.data.placeImage(p.name) || null; }
  const priceText = (p) => (p.priceUsd === 0 ? "Free" : p.priceUsd != null ? `~${U.money(p.priceUsd)}` : "");
  /** The intro's paragraphs without repeats (UX audit 9: two sources both saying "Lisbon is the capital of Portugal",
   *  glued as "Tagus.Lisbon"): a sentence is dropped when its words are mostly the subtitle's or an earlier sentence's. */
  const STOP = new Set("a an and the of in on at to is are was were it its this that with for by from as or be has have".split(" "));
  const words = (t) => new Set(String(t || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)));
  /** Most of sentence `a`'s words are already in `b`. */
  const repeats = (a, b) => { if (a.size < 3 || !b.size) return false; let n = 0; a.forEach((w) => b.has(w) && n++); return n / a.size >= 0.65; };
  function introParas(summary, tagline) {
    const seen = tagline ? [words(tagline)] : [];
    return String(summary || "").split(/\n\s*\n/).map((p) => {
      // "…the Tagus.Lisbon is…": a missing space between sentences
      const sents = p.trim().replace(/([a-z\u00e0-\u00ff)][.!?])(?=[A-Z])/g, "$1 ").split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/);
      const keep = sents.filter((t) => { const w = words(t), dup = seen.some((x) => repeats(w, x)); seen.push(w); return !dup; });
      return keep.join(" ").trim();
    }).filter(Boolean);
  }
  const firstSentence = (s) => { s = String(s || "").trim(); const m = s.match(/^(.{20,160}?[.!?])(\s|$)/); return m ? m[1] : s.length > 150 ? s.slice(0, 147) + "…" : s; };

  // ───────────── add ─────────────
  /** The day picker: the stop's days (how full each is) + "Idea, no day". One click adds. */
  function pickDay(anchor, plan, stay, draft) {
    const days = stopDays(stay);
    if (!days.length) { addToTrip(plan, stay, draft, null); return; }
    const cur = App.store.get(plan.id) || plan;
    const busy = (d) => Q.eventsOn(cur, d).filter((e) => e.kind !== "note").length;
    App.ui.menu(anchor, [{ header: "Add to which day?" },
      ...days.map((d) => { const n = busy(d); return { icon: "📅", label: U.fmtDay(d), sub: n ? `${n} planned` : "Nothing planned yet", onClick: () => addToTrip(plan, stay, draft, d) }; }),
      { divider: true },
      { icon: "💡", label: "Idea, no day", sub: "Decide later", onClick: () => addToTrip(plan, stay, draft, null) }]);
  }
  function addToTrip(plan, stay, draft, date) {
    const ev = { kind: "activity", status: "planned", stayId: stay.id, date, start: null, end: null, ...draft };
    // In approval mode, create the suggestion directly so only this screen's toast shows.
    const sug = App.group?.suggestMode?.(plan.id) ? App.group.suggest(plan.id, { type: "add_event", data: ev }) : null;
    const created = sug ? { id: "sug:" + sug.id } : App.store.addEvent(plan.id, ev, "add from guide");
    if (!created) return;
    const suggested = String(created.id || "").startsWith("sug:");
    const where = date ? U.fmtDay(date) : "Ideas";
    // The day was the person's choice, so no "Move…" here: just Undo (a suggestion is withdrawn from "To decide").
    if (suggested) App.ui.toast(`Suggested for ${where}`, { ms: 4000 });
    else App.ui.toast(`Added to ${where}`, { action: { label: "Undo", fn: () => App.store.undo() }, ms: 4000 });
    App.sheets.refresh?.();
  }

  // ───────────── render ─────────────
  function card(p, { food, status, i, color }) {
    const img = food ? null : placeImg(p);
    const rating = p.rating ? `★ ${(+p.rating).toFixed(1)}` : "";
    const sub = food
      ? [p.cuisine, p.price, p.area ? String(p.area).replace(/\s*\(.*\)$/, "") : "", rating].filter(Boolean).join(" · ")
      : [p.duration, priceText(p), rating].filter(Boolean).join(" · ");
    const credit = creditText(p.imageCredit);
    const why = firstSentence(food ? p.summary : p.whyGo || p.summary);
    return `<article class="gd-card ${food ? "food" : ""}">
      <div class="gd-card-img gd-ph ${img ? "" : "noimg"}" data-ic="${food ? "🍜" : "📍"}" style="--c:${esc(color || "#1a73e8")}">${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer"${credit ? ` title="${esc(credit)}"` : ""}>` : ""}${food && p.localName ? `<span class="gd-local">${esc(p.localName)}</span>` : ""}</div>
      <div class="gd-card-body">
        <h4>${esc(p.name)}</h4>
        ${why ? `<p>${esc(why)}</p>` : ""}
        <div class="gd-card-foot"><small>${esc(sub)}</small>
          ${status === "in" ? `<span class="gd-in" data-testid="guide-in-trip">✓ In your trip</span>`
            : status === "suggested" ? `<span class="gd-sug" data-testid="guide-suggested" title="Someone suggested adding this: see To decide">💡 Suggested</span>`
            : `<button class="s-btn sm gd-add" data-testid="guide-add" data-kind="${food ? "food" : "place"}" data-i="${i}" aria-haspopup="menu" aria-label="Add ${esc(p.name)} to a day">＋ Add<span class="gd-caret" aria-hidden="true">▾</span></button>`}</div>
      </div></article>`;
  }
  function weatherLine(w) {
    if (!w) return "";
    if (w.highC == null && w.summary) return `<p class="gd-weather">🌤 ${esc(firstSentence(w.summary))}</p>`;
    const t = w.highC != null ? `${w.highC > 0 ? "" : ""}${Math.round(w.highC)}° / ${Math.round(w.lowC)}°C` : "";
    const icon = w.highC != null ? (w.highC <= 0 ? "❄️" : w.highC < 15 ? "🌥" : "☀️") : "🌤";
    return `<p class="gd-weather">${icon} <b>${esc(t || "Weather")}</b>${w.daylight ? ` · daylight ${esc(w.daylight)}` : ""}</p>`;
  }

  function renderGuide(el, plan, stay, g) {
    const bundledHero = App.data.placeImage(stay.dataKey) || App.data.placeImage(stay.name);
    const hero = bundledHero || g.image || (g.places || []).map(placeImg).find(Boolean);
    const heroCredit = !bundledHero && g.image ? g.imageCredit : null;
    const know = [...(g.live && g.gettingAround ? [`Getting around: ${firstSentence(g.gettingAround)}`] : []), ...(g.mustKnow || [])];
    const paras = introParas(g.summary, g.tagline);
    const places = (g.places || []).filter((p) => p.category !== "transit");
    const food = g.food || [];
    el.innerHTML = `<div class="gd">
      ${heroHtml(hero, stay, g.tagline)}
      ${heroCredit ? `<p class="gd-credit gd-photo-credit" data-testid="guide-photo-credit">${creditHtml(heroCredit)}</p>` : ""}
      <div class="gd-summary ${ui.more ? "open" : ""}" data-testid="guide-intro">${paras.map((p) => `<p>${esc(p)}</p>`).join(" ")}</div>
      ${paras.join("").length > 180 ? `<button class="gd-more" data-act="more">${ui.more ? "Less" : "More"}</button>` : ""}
      ${weatherLine(g.weather)}
      ${places.length ? `<h3 class="gd-h">Places <small>${places.length}</small></h3><div class="gd-grid">${places.map((p, i) => card(p, { status: tripStatus(plan, stay, p), i, color: stay.color })).join("")}</div>` : ""}
      ${food.length ? `<h3 class="gd-h">Food <small>${food.length}</small></h3><div class="gd-grid">${food.map((p, i) => card(p, { food: true, status: tripStatus(plan, stay, p), i })).join("")}</div>` : ""}
      ${know.length ? `<details class="gd-know"><summary>Good to know <small>${know.length}</small></summary><ul>${know.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></details>` : ""}
      ${g.live ? `<p class="gd-credit" data-testid="guide-live-credit">${esc(liveCredit(g))}</p>` : ""}
      ${sourcesHtml(g.sources || [], stay)}
    </div>`;
    $$("[data-testid=guide-add]", el).forEach((b) => b.addEventListener("click", () => {
      const food = b.dataset.kind === "food", p = (food ? g.food : places)[+b.dataset.i];
      if (!p) return;
      pickDay(b, plan, stay, {
        kind: food ? "meal" : "activity", title: p.name, location: p.localName ? `${p.name} (${p.localName})` : p.name,
        lat: p.lat ?? null, lng: p.lng ?? null, ref: food ? { food: p.name } : { place: p.name },
        cost: !food && p.priceUsd ? { usd: p.priceUsd, perPerson: true } : null,
        notes: [food ? p.summary : p.whyGo || p.summary, p.tips, food && p.mustOrder?.length ? `Order: ${p.mustOrder.join(", ")}` : ""].filter(Boolean).join("\n"),
        links: p.url ? [{ label: "Info", url: p.url }] : [],
      });
    }));
    $("[data-act=more]", el)?.addEventListener("click", () => { ui.more = !ui.more; renderGuide(el, plan, stay, g); });
  }

  function heroHtml(src, stay, tagline) {
    return `<div class="gd-hero gd-ph" data-ic="🏙" style="--c:${esc(stay.color || "#1a73e8")}">
      ${src ? `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer">` : ""}
      <div class="gd-hero-txt"><h2>${esc(stay.name)}</h2>${tagline ? `<p>${esc(tagline)}</p>` : ""}</div></div>`;
  }
  function sourcesHtml(sources, stay) {
    const links = [...sources.map((u) => {
      const url = typeof u === "string" ? u : u?.url;
      try { const h = new URL(url).hostname.replace(/^www\./, ""); return [typeof u === "string" ? h : u.name || h, url, u?.license || ""]; } catch (e) { return null; }
    }).filter(Boolean)];
    if (!links.length) return "";
    return `<details class="gd-sources"><summary>Sources (${links.length})</summary><ul>${links.map(([h, u, lic]) => `<li><a href="${esc(u)}" target="_blank" rel="noopener">${esc(h)}</a>${lic ? ` <small>${esc(lic)}</small>` : ""}</li>`).join("")}</ul></details>`;
  }
  function creditText(c) {
    if (!c) return "";
    return "Photo: " + [c.author, c.license, c.source].filter(Boolean).join(" · ");
  }
  function creditHtml(c) {
    const t = creditText(c);
    return c?.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(t)}</a>` : esc(t);
  }
  function liveCredit(g) {
    const names = [...new Set((g.sources || []).map((s) => (typeof s === "string" ? "" : String(s.name || "").split(":")[0].replace(/^Photos?$/, "Wikimedia Commons").replace(/^Restaurants$/, "OpenStreetMap"))).filter(Boolean))];
    return `Gathered automatically from ${names.length ? names.join(", ") : "open data"}. Check hours and prices before you go.`;
  }
  function extLinks(stay) {
    const n = stay.name.split(/[·,]/)[0].trim();
    return [["Wikivoyage", `https://en.wikivoyage.org/wiki/Special:Search?search=${enc(n)}`], ["Things to do (Google)", `https://www.google.com/search?q=${enc("things to do in " + n)}`], ["Wikipedia", wikiCache[stay.name]?.page || `https://en.wikipedia.org/wiki/Special:Search?search=${enc(n)}`]];
  }
  /** No guide for this stop: point to the one add flow, the day list's "Add to <day>…" box. */
  function addPointer(stay) {
    return `<button class="gd-addptr" data-act="goto-add" data-testid="guide-goto-add"><span aria-hidden="true">＋</span><span><b>Add things from your day list</b><small>Type in “Add to ${esc(stopDays(stay)[0] ? U.fmtDay(stopDays(stay)[0]) : "a day")}…” under ${esc(stay.name.split(/[·,]/)[0].trim())}</small></span><span class="sp-chev">›</span></button>`;
  }
  function wireAddPointer(el, stay) {
    $("[data-act=goto-add]", el)?.addEventListener("click", () => {
      App.sheets.close();
      const sel = `[data-testid=stop][data-stay="${CSS.escape(stay.id)}"] [data-testid=day-add-input]`;
      const day = stopDays(stay)[0];
      if (day) App.plan.scrollTo(day); else App.plan.scrollTo(stay.id);
      setTimeout(() => document.querySelector(sel)?.focus({ preventScroll: true }), 350);
    });
  }

  function renderFallback(el, plan, stay) {
    const key = stay.name;
    if (wikiCache[key] === undefined) {
      wikiCache[key] = "loading";
      const q = stay.name.split(/[·,]/)[0].trim();
      App.geo.wiki(q).catch(() => null).then((w) => {
        wikiCache[key] = w && w.extract && !/may refer to/i.test(w.extract) ? w : null;
        const c = App.sheets.current();
        if (c?.id === "guide" && c.args?.stayId === stay.id) App.sheets.refresh();
      });
    }
    const w = wikiCache[key];
    el.innerHTML = `<div class="gd">
      ${heroHtml(w && w !== "loading" ? w.image : App.data.placeImage(stay.name), stay, null)}
      ${w === "loading" ? `<p class="gd-loading">Looking up ${esc(stay.name)}…</p>` : w ? `<div class="gd-summary ${ui.more ? "open" : ""}"><p>${esc(w.extract)}</p></div>${w.extract.length > 180 ? `<button class="gd-more" data-act="more">${ui.more ? "Less" : "More"}</button>` : ""}<p class="gd-credit">From Wikipedia</p>` : `<p class="s-muted">We don't have a guide for ${esc(stay.name)} yet.</p>`}
      <div class="gd-ext">${extLinks(stay).map(([l, u]) => `<a class="s-btn sm" href="${esc(u)}" target="_blank" rel="noopener">${esc(l)} ↗</a>`).join("")}</div>
      ${App.readOnly?.(plan) ? "" : addPointer(stay)}
    </div>`;
    $("[data-act=more]", el)?.addEventListener("click", () => { ui.more = !ui.more; renderFallback(el, plan, stay); });
    wireAddPointer(el, stay);
  }

  function render(el, { stayId }, plan) {
    const stay = Q.stay(plan, stayId);
    if (!stay) { el.innerHTML = `<p class="s-muted">This stop no longer exists.</p>`; return; }
    if (ui.stayId !== stayId) { ui.stayId = stayId; ui.more = false; }
    if (!el.dataset.gdImgGuard) {
      el.dataset.gdImgGuard = 1;
      el.addEventListener("error", (e) => { if (e.target.tagName === "IMG" && e.target.closest(".gd-ph")) { e.target.closest(".gd-ph").classList.add("noimg"); e.target.remove(); } }, true);
    }
    const g = App.data.guideFor(stay);
    if (g && ((g.places || []).length || (g.food || []).length || g.summary)) renderGuide(el, plan, stay, g);
    else if (App.geo.live?.() && stay.name) renderLive(el, plan, stay);
    else renderFallback(el, plan, stay);
  }

  // ───────────── live guide (server) ─────────────
  const liveKey = (stay) => `${stay.id}|${stay.name}|${stay.lat}|${stay.lng}`;
  function refreshIfOpen(stay) {
    const c = App.sheets.current();
    if (c?.id === "guide" && c.args?.stayId === stay.id) App.sheets.refresh();
  }
  function fetchLive(stay) {
    const k = liveKey(stay), st = (liveState[k] = liveState[k] || {});
    st.status = "loading";
    App.geo.guide(stay).then((g) => { st.status = g ? "done" : "none"; st.g = g; })
      .catch((e) => {
        st.status = e?.timeout ? "timeout" : "none";
        // The server keeps building after a timeout and caches it: try once more shortly.
        if (e?.timeout && !st.retried) { st.retried = true; setTimeout(() => { fetchLive(stay); refreshIfOpen(stay); }, 8000); }
      })
      .finally(() => refreshIfOpen(stay));
  }
  function renderLive(el, plan, stay) {
    const st = liveState[liveKey(stay)];
    if (!st) { fetchLive(stay); return renderLive(el, plan, stay); }
    if (st.status === "done" && st.g) { renderGuide(el, plan, stay, st.g); return; }
    if (st.status === "loading") {
      const sk = `<article class="gd-card gd-sk"><div class="gd-card-img tb-skeleton"></div><div class="gd-card-body"><div class="tb-skeleton" style="height:14px;width:70%"></div><div class="tb-skeleton" style="height:10px;width:90%"></div></div></article>`;
      el.innerHTML = `<div class="gd" data-testid="guide-loading" aria-busy="true">
        ${heroHtml(App.geo.photoCached?.(stay.name, stay)?.url || null, stay, null)}
        <p class="gd-loading">Finding places and food in ${esc(stay.name.split(/[·,]/)[0].trim())}…</p>
        <div class="gd-grid">${sk.repeat(4)}</div></div>`;
      return;
    }
    renderFallback(el, plan, stay);
    if (st.status === "timeout" && st.retried) el.querySelector(".gd")?.insertAdjacentHTML("afterbegin", `<p class="gd-loading" data-testid="guide-still-loading">Still gathering places for ${esc(stay.name)}… this can take a few seconds the first time.</p>`);
  }

  App.sheets.register("guide", {
    width: 600,
    title: (args, plan) => `${Q.stay(plan, args?.stayId)?.name || "City"} guide`,
    render,
  });
  App.guideSheet = { bestDay, stopDays, inTrip, tripStatus };
})();
