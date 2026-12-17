/* Guides view: per-stop city guides (bundled research or a live Wikipedia-based guide for user-created stops)
 * and the trip Essentials page (checklist, phrasebook, emergency numbers). Styles: css/guides.css. */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U, Q = App.q;
  const I = () => App.itinerary || {};
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : null);
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return String(u); } };
  const paras = (t) => String(t || "").split(/\n\s*\n/).filter((x) => x.trim()).map((x) => `<p>${esc(x.trim())}</p>`).join("");
  const plural = (n, w, pl = w + "s") => `${n} ${n === 1 ? w : pl}`;
  const topIn = (sc, el) => el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
  const CAT = { sight: ["🏛️", "Sight"], nature: ["🏞️", "Nature"], museum: ["🖼️", "Museum"], shopping: ["🛍️", "Shopping"], nightlife: ["🌃", "Nightlife"], food: ["🍜", "Food"], transit: ["🚉", "Transit"], experience: ["✨", "Experience"] };
  const TYPE_ICON = { activity: "📍", meal: "🍜", travel: "🚆", hotel: "🏨", free: "☕", shopping: "🛍️", nightlife: "🌃" };
  const KIND_MAP = { activity: "activity", meal: "meal", travel: "travel", hotel: "lodging", free: "free", shopping: "shopping", nightlife: "nightlife" };
  const ckKey = (task) => "ck_" + [...String(task)].reduce((h, c) => ((h << 5) - h + c.charCodeAt(0)) | 0, 0).toString(36);

  let root, current = null, sel = null, optionPick = {}, placeFilter = "all", skipRender = false, spyRaf = 0, io = null;

  // ───────────── Navigation model ─────────────
  function entries(plan) {
    const out = [{ id: "essentials", kind: "essentials", label: "Essentials", sub: "Checklist · phrases · SOS", icon: "🧭" }];
    if (plan?.seed && App.data.guides.start) {
      const g = App.data.guides.start;
      out.push({ id: "start", kind: "origin", label: g.city || plan.origin?.name || "Departure", sub: "Departure · " + U.fmtDay(plan.startDate), guide: g, img: App.data.placeImage("start") });
    }
    (plan?.stays || []).forEach((s) => out.push({ id: s.id, kind: "stay", stay: s, label: s.name, sub: `${U.fmtDate(s.checkin)} – ${U.fmtDate(s.checkout)} · ${Q.nights(s)}n`, guide: App.data.guideFor(s), img: I().stayImage?.(s) }));
    return out;
  }
  function resolve(plan, arg) {
    const list = entries(plan);
    if (!arg) return list.find((e) => e.kind === "stay") || list[0];
    return list.find((e) => e.id === arg) || list.find((e) => e.stay?.dataKey === arg) || null;
  }

  // ───────────── Rendering ─────────────
  function render(plan, { keepScroll = false } = {}) {
    current = plan;
    if (!root) return;
    const top = root.scrollTop;
    if (io) { io.disconnect(); io = null; }
    if (!plan) {
      root.innerHTML = `<div class="tb-empty"><div class="big">📖</div><h3>Guides for every stop</h3><p class="tb-muted">Create a plan and you'll get a guide for each place you stay: highlights, food, getting around and a day-by-day plan.</p><button class="tb-btn primary" data-act="new-plan">＋ New plan</button></div>`;
      return;
    }
    const list = entries(plan), entry = resolve(plan, sel);
    root.innerHTML = `<div class="gd-page">
      <aside class="gd-nav" aria-label="Guides">
        <div class="gd-nav-head">Guides</div>
        ${list.map((e) => `<a class="gd-nav-item ${entry && e.id === entry.id ? "on" : ""}" href="#/guides/${encodeURIComponent(e.id)}" ${e.stay ? `style="--c:${esc(e.stay.color)}"` : ""}>
          <span class="gd-thumb ${e.kind}">${e.img ? `<img src="${esc(e.img)}" alt="" loading="lazy" onerror="this.remove()">` : e.kind === "stay" ? `<img alt="" hidden data-lazy-wiki="${esc(e.label)}">` : ""}<span>${e.icon || (e.kind === "origin" ? "🚉" : "📍")}</span></span>
          <span class="gd-nav-txt"><b>${esc(e.label)}</b><small>${esc(e.sub)}</small></span>${e.kind === "stay" && !e.guide ? `<em title="Live guide from Wikipedia">live</em>` : ""}</a>`).join("")}
        ${!plan.stays.length ? `<button class="tb-btn sm gd-nav-add" data-act="add-stop">＋ Add a stop</button>` : ""}
      </aside>
      <main class="gd-main">${!entry ? notFound() : entry.kind === "essentials" ? essentialsHtml(plan) : entry.guide ? guideHtml(plan, entry) : liveHtml(plan, entry)}</main></div>`;
    if (entry && entry.kind === "stay" && !entry.guide) loadLive(plan, entry);
    if (entry?.kind === "essentials") $("#gd-phrase-q", root)?.addEventListener("input", filterPhrases);
    lazyImages();
    if (keepScroll) root.scrollTop = top;
    spy();
  }
  const notFound = () => `<div class="tb-empty"><div class="big">🧭</div><h3>Guide not found</h3><p class="tb-muted">That stop isn't in this plan any more.</p><a class="tb-btn" href="#/guides">Back to guides</a></div>`;
  const tabsHtml = (tabs) => `<nav class="gd-tabs" aria-label="Sections">${tabs.map(([id, label]) => `<a href="#gd-${id}" data-tab="${id}">${esc(label)}</a>`).join("")}</nav>`;

  function heroHtml({ img, wikiName, kicker, title, tagline, color }) {
    return `<header class="gd-hero ${img ? "has-img" : ""}" style="--c:${esc(color || "#1a73e8")}">
      <div class="gd-hero-img ${img ? "" : "tb-skeleton"}">${img ? `<img src="${esc(img)}" alt="" onerror="this.remove()">` : `<img alt="" hidden ${wikiName ? `data-lazy-wiki="${esc(wikiName)}"` : ""}>`}</div>
      <div class="gd-hero-txt">${kicker ? `<div class="gd-kicker">${esc(kicker)}</div>` : ""}<h1>${esc(title)}</h1>${tagline ? `<p>${esc(tagline)}</p>` : ""}</div></header>`;
  }

  // ───── Bundled guide ─────
  function guideHtml(plan, entry) {
    const g = entry.guide, s = entry.stay;
    const has = (x) => (Array.isArray(x) ? x.length : !!x);
    const tabs = [["overview", "Overview"]];
    if (has(g.schedule)) tabs.push(["plan", "Plan"]);
    if (has(g.places)) tabs.push(["places", "Places"]);
    if (has(g.food)) tabs.push(["food", "Food"]);
    if (has(g.neighborhoods)) tabs.push(["areas", "Neighborhoods"]);
    if (g.gettingAround || g.arrival) tabs.push(["around", "Getting around"]);
    if (has(g.mustKnow)) tabs.push(["know", "Must know"]);
    if (has(g.rainyDay) || has(g.budgetTips) || has(g.onboard)) tabs.push(["tips", "Tips"]);
    if (has(g.sources)) tabs.push(["sources", "Sources"]);
    const w = g.weather || {};
    const nights = s ? Q.nights(s) : 0;
    const facts = [
      w.highC != null ? `<div class="gd-fact"><span>🌡️</span><b>${Math.round(w.highC)}° / ${Math.round(w.lowC)}°C</b><small>High / low</small></div>` : "",
      w.daylight ? `<div class="gd-fact"><span>☀️</span><b>${esc(w.daylight.replace(/^(~|about )/i, ""))}</b><small>Daylight</small></div>` : "",
      s ? `<div class="gd-fact"><span>🌙</span><b>${plural(nights, "night")}</b><small>${esc(U.fmtRange(s.checkin, s.checkout))}</small></div>` : `<div class="gd-fact"><span>📅</span><b>${esc(U.fmtDay(plan.startDate))}</b><small>Departure day</small></div>`,
      s ? (s.hotel ? `<div class="gd-fact hotel"><span>🏨</span><b>${esc(s.hotel.name)}</b><small>${s.hotel.pn ? U.money(s.hotel.pn) + "/night · " : ""}<button class="gd-link" data-pick="${esc(s.id)}">Change</button></small></div>`
        : `<div class="gd-fact hotel"><span>🏨</span><b>No hotel yet</b><small><button class="gd-link" data-pick="${esc(s.id)}">Pick a hotel →</button></small></div>`) : "",
      `<div class="gd-fact"><span>📍</span><b>${plural((g.places || []).length, "place")} · ${plural((g.food || []).length, "eat")}</b><small>In this guide</small></div>`,
    ].join("");
    return `${heroHtml({ img: entry.img, wikiName: g.city, kicker: s ? `Stop ${plan.stays.indexOf(s) + 1} of ${plan.stays.length}` : "Where the trip starts", title: g.city || entry.label, tagline: g.tagline, color: s?.color })}
      <div class="gd-facts">${facts}</div>
      ${tabsHtml(tabs)}
      <div class="gd-body">
      <section class="gd-sec" id="gd-overview"><h2>Overview</h2><div class="gd-prose">${paras(g.summary)}</div>
        ${w.summary || has(w.packing) ? `<div class="gd-callout"><h4>🧥 Weather & packing</h4>${w.summary ? `<p>${esc(w.summary)}</p>` : ""}${has(w.packing) ? `<ul>${w.packing.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}</div>` : ""}
      </section>
      ${has(g.schedule) ? `<section class="gd-sec" id="gd-plan"><h2>Day-by-day plan</h2><p class="gd-lede">A realistic timed plan from the research. Use it as-is or replace a day in your itinerary with one click.</p>${scheduleHtml(plan, entry)}</section>` : ""}
      ${has(g.places) ? `<section class="gd-sec" id="gd-places"><h2>Places</h2>${placesHtml(plan, entry)}</section>` : ""}
      ${has(g.food) ? `<section class="gd-sec" id="gd-food"><h2>Food</h2><div class="gd-grid food">${g.food.map((f, i) => foodCard(plan, entry, f, i)).join("")}</div></section>` : ""}
      ${has(g.neighborhoods) ? `<section class="gd-sec" id="gd-areas"><h2>Neighborhoods</h2><div class="gd-areas">${g.neighborhoods.map((n) => `<div class="gd-area"><div><b>${esc(n.name)}</b><p>${esc(n.why || "")}</p></div>${n.lat != null ? `<button class="tb-btn sm" data-place-map="${esc(JSON.stringify({ lng: n.lng, lat: n.lat, name: n.name }))}">🗺 Map</button>` : ""}</div>`).join("")}</div></section>` : ""}
      ${g.gettingAround || g.arrival ? `<section class="gd-sec" id="gd-around"><h2>Getting around</h2><div class="gd-two">
        ${g.gettingAround ? `<div class="gd-callout plain"><h4>🚇 In the city</h4>${paras(g.gettingAround)}</div>` : ""}
        ${g.arrival ? `<div class="gd-callout plain"><h4>🛬 Arriving</h4>${paras(g.arrival)}</div>` : ""}</div></section>` : ""}
      ${has(g.mustKnow) ? `<section class="gd-sec" id="gd-know"><h2>Must know</h2><ul class="gd-know">${g.mustKnow.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>` : ""}
      ${has(g.rainyDay) || has(g.budgetTips) || has(g.onboard) ? `<section class="gd-sec" id="gd-tips"><h2>Tips</h2><div class="gd-two">
        ${has(g.rainyDay) ? `<div class="gd-callout"><h4>☔ Rainy day</h4><ul>${g.rainyDay.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
        ${has(g.budgetTips) ? `<div class="gd-callout green"><h4>💰 Save money</h4><ul>${g.budgetTips.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
        ${has(g.onboard) ? `<div class="gd-callout plain"><h4>🚄 On board</h4><ul>${g.onboard.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}</div></section>` : ""}
      ${has(g.sources) ? `<section class="gd-sec" id="gd-sources"><h2>Sources</h2>${sourcesHtml(g.sources)}${g.updatedAt ? `<p class="tb-muted tb-small">Researched ${esc(U.fmtDate(g.updatedAt.slice(0, 10), { month: "long", day: "numeric", year: "numeric" }))}. Prices and hours change: check before you go.</p>` : ""}</section>` : ""}
      </div>`;
  }
  const sourcesHtml = (list) => `<ol class="gd-sources">${list.map((x) => { const u = safeUrl(typeof x === "string" ? x : x.url); const label = typeof x === "string" ? x : x.label || x.url; return u ? `<li><a href="${esc(u)}" target="_blank" rel="noopener"><b>${esc(hostOf(u))}</b><span>${esc(u.replace(/^https?:\/\/(www\.)?/, ""))}</span></a></li>` : `<li>${esc(label)}</li>`; }).join("")}</ol>`;

  function scheduleHtml(plan, entry) {
    const g = entry.guide, byDate = {};
    g.schedule.forEach((d, i) => (byDate[d.date] = byDate[d.date] || []).push({ d, i }));
    const days = Q.days(plan);
    return Object.entries(byDate).sort(([a], [b]) => a.localeCompare(b)).map(([date, opts]) => {
      const pickIdx = Math.min(optionPick[entry.id + date] || 0, opts.length - 1), { d, i } = opts[pickIdx];
      const dayN = days.indexOf(date), inPlan = dayN >= 0;
      const items = (d.items || []).slice().sort((a, b) => (U.toMin(a.start) ?? -1) - (U.toMin(b.start) ?? -1));
      return `<article class="gd-day" data-date="${esc(date)}">
        <header><div class="gd-day-date"><b>${esc(U.fmtDate(date, { day: "numeric" }))}</b><span>${esc(U.fmtDate(date, { month: "short" }))}</span></div>
          <div class="gd-day-h"><div class="gd-kicker">${inPlan ? `Day ${dayN + 1} · ` : ""}${esc(U.fmtDate(date, { weekday: "long" }))}</div><h3>${esc(d.title || "Plan")}</h3></div>
          ${inPlan ? `<button class="tb-btn sm" data-use="${i}" data-entry="${esc(entry.id)}">Use this schedule</button>` : ""}</header>
        ${opts.length > 1 ? `<div class="tb-seg gd-opts" role="tablist">${opts.map((o, k) => `<button role="tab" class="${k === pickIdx ? "on" : ""}" data-opt="${esc(entry.id + date)}" data-k="${k}">${esc((o.d.title || "Option " + (k + 1)).split(/\s[—–-]\s/)[0])}</button>`).join("")}</div>` : ""}
        ${d.summary ? `<p class="gd-day-sum">${esc(d.summary)}</p>` : ""}
        <ol class="gd-sched">${items.map((it) => `<li class="t-${esc(it.type || "activity")}"><time>${esc(U.fmtTime(it.start))}${it.end ? `<small>${esc(U.fmtTime(it.end))}</small>` : ""}</time><span class="ic">${TYPE_ICON[it.type] || "📍"}</span>
          <div><b>${esc(it.title)}</b>${it.place && it.place !== it.title ? `<span class="gd-place">${esc(it.place)}</span>` : ""}${it.notes ? `<p>${esc(it.notes)}</p>` : ""}</div>
          ${it.cost?.amount ? `<span class="gd-cost">${esc(it.cost.amount + " " + (it.cost.currency || ""))}${it.cost.usd ? `<small>≈ ${U.money(it.cost.usd)}</small>` : ""}</span>` : ""}</li>`).join("")}</ol>
      </article>`;
    }).join("");
  }

  function inPlan(plan, name) {
    const n = String(name || "").toLowerCase();
    return !!n && plan.events.some((e) => (e.title || "").toLowerCase().includes(n) || (e.location || "").toLowerCase() === n || e.ref?.place === name);
  }

  function placesHtml(plan, entry) {
    const g = entry.guide, cats = [...new Set(g.places.map((p) => p.category || "sight"))];
    const f = cats.includes(placeFilter) ? placeFilter : "all";
    return `${cats.length > 1 ? `<div class="gd-filter" role="toolbar">${["all", ...cats].map((c) => `<button class="tb-chip ${c === f ? "blue" : ""}" data-filter="${esc(c)}">${c === "all" ? "All" : esc((CAT[c]?.[0] || "") + " " + (CAT[c]?.[1] || c))}</button>`).join("")}</div>` : ""}
      <div class="gd-grid">${g.places.map((p, i) => placeCard(plan, entry, p, i, f)).join("")}</div>`;
  }
  function placeCard(plan, entry, p, i, f) {
    const cat = p.category || "sight", img = p.image || App.data.placeImage(p.name);
    const facts = [["⏱", p.duration], ["🎟", p.ticket || (p.priceUsd ? U.money(p.priceUsd) : null)], ["🕘", p.hours], ["🌅", p.bestTime]].filter((x) => x[1]);
    const added = inPlan(plan, p.name);
    return `<article class="gd-card" data-cat="${esc(cat)}" ${f !== "all" && f !== cat ? "hidden" : ""}>
      <div class="gd-card-img">${img ? `<img src="${esc(img)}" alt="" loading="lazy" onerror="this.remove()">` : `<img alt="" hidden data-lazy-wiki="${esc(p.name)}">`}<span class="gd-cat-ic">${CAT[cat]?.[0] || "📍"}</span>
        <span class="tb-chip gd-cat">${esc(CAT[cat]?.[1] || cat)}</span>${added ? `<span class="tb-chip green gd-added">✓ In plan</span>` : ""}</div>
      <div class="gd-card-body"><h3>${esc(p.name)}</h3>${p.summary ? `<p>${esc(p.summary)}</p>` : ""}${p.whyGo ? `<p class="gd-why">${esc(p.whyGo)}</p>` : ""}
        ${facts.length ? `<dl class="gd-facts-mini">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>` : ""}
        ${p.tips ? `<details class="gd-tips"><summary>Tips</summary><p>${esc(p.tips)}</p></details>` : ""}</div>
      <footer class="gd-card-acts"><button class="tb-btn sm primary" data-add="place" data-i="${i}">＋ Add to plan</button>${p.lat != null ? `<button class="tb-btn sm" data-place-map="${esc(JSON.stringify({ lng: p.lng, lat: p.lat, name: p.name }))}">🗺 Map</button>` : ""}${safeUrl(p.url) ? `<a class="tb-btn sm ghost" href="${esc(p.url)}" target="_blank" rel="noopener">Info ↗</a>` : ""}</footer>
    </article>`;
  }
  function foodCard(plan, entry, f, i) {
    return `<article class="gd-card food">
      <div class="gd-card-body">${f.localName ? `<div class="gd-hanzi" lang="zh">${esc(f.localName)}</div>` : ""}<h3>${esc(f.name)}</h3>
        <div class="gd-food-meta">${[f.cuisine, f.price, f.area].filter(Boolean).map((x) => `<span>${esc(x)}</span>`).join("")}</div>
        ${f.summary ? `<p>${esc(f.summary)}</p>` : ""}
        ${(f.mustOrder || []).length ? `<div class="gd-must"><small>Must order</small>${f.mustOrder.map((m) => `<span class="tb-chip amber">${esc(m)}</span>`).join("")}</div>` : ""}
        ${f.hours ? `<p class="tb-small tb-muted">🕘 ${esc(f.hours)}</p>` : ""}
        ${f.tips ? `<details class="gd-tips"><summary>Tips</summary><p>${esc(f.tips)}</p></details>` : ""}</div>
      <footer class="gd-card-acts"><button class="tb-btn sm primary" data-add="food" data-i="${i}">＋ Add meal</button>${f.lat != null ? `<button class="tb-btn sm" data-place-map="${esc(JSON.stringify({ lng: f.lng, lat: f.lat, name: f.name }))}">🗺 Map</button>` : ""}${f.localName ? `<button class="tb-btn sm ghost" data-show="${esc(JSON.stringify({ zh: f.localName, en: f.name, pinyin: f.area || "" }))}" title="Show to a taxi driver">Show 字</button>` : ""}</footer>
    </article>`;
  }

  // ───── Live guide (no bundled research) ─────
  function liveHtml(plan, entry) {
    const s = entry.stay, q = encodeURIComponent(s.name);
    const evs = plan.events.filter((e) => e.stayId === s.id || (e.date && e.date >= s.checkin && e.date < s.checkout)).sort(Q.cmpEvents);
    const links = [
      ["🧳", "Wikivoyage travel guide", `https://en.wikivoyage.org/wiki/${encodeURIComponent(s.name.replace(/ /g, "_"))}`],
      ["🗺️", "Things to do on Google Maps", `https://www.google.com/maps/search/things+to+do+in+${q}`],
      ["⭐", "Tripadvisor", `https://www.tripadvisor.com/Search?q=${q}`],
      ["🍽️", "Restaurants on Google Maps", `https://www.google.com/maps/search/restaurants+in+${q}`],
      ["📖", "Wikipedia", `https://en.wikipedia.org/wiki/Special:Search?search=${q}`],
    ];
    return `${heroHtml({ img: entry.img, kicker: `Stop ${plan.stays.indexOf(s) + 1} of ${plan.stays.length} · ${U.fmtRange(s.checkin, s.checkout)}`, title: s.name, tagline: `${plural(Q.nights(s), "night")}${s.hotel ? " at " + s.hotel.name : ""}`, color: s.color })}
      <div class="gd-facts"><div class="gd-fact"><span>🌙</span><b>${plural(Q.nights(s), "night")}</b><small>${esc(U.fmtRange(s.checkin, s.checkout))}</small></div>
        <div class="gd-fact hotel"><span>🏨</span><b>${esc(s.hotel?.name || "No hotel yet")}</b><small><button class="gd-link" data-pick="${esc(s.id)}">${s.hotel ? "Change" : "Pick a hotel →"}</button></small></div>
        <div class="gd-fact"><span>🗓️</span><b>${plural(evs.length, "plan")}</b><small>In your itinerary</small></div></div>
      <div class="gd-body">
      <section class="gd-sec" id="gd-overview"><h2>About ${esc(s.name)}</h2><div class="gd-live" id="gd-live">
        <div class="tb-skeleton" style="height:14px;width:96%;margin:8px 0"></div><div class="tb-skeleton" style="height:14px;width:88%;margin:8px 0"></div><div class="tb-skeleton" style="height:14px;width:64%;margin:8px 0"></div></div></section>
      <section class="gd-sec"><h2>Plan your visit</h2><div class="gd-links">${links.map(([ic, l, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener"><span>${ic}</span><b>${esc(l)}</b><i>↗</i></a>`).join("")}</div></section>
      <section class="gd-sec"><h2>Your plans here</h2>${evs.length ? `<ul class="gd-yours">${evs.map((e) => `<li data-ev="${esc(e.id)}" tabindex="0" role="button"><span class="ic">${U.eventIcon(e)}</span><div><b>${esc(e.title)}</b><small>${esc(e.date ? U.fmtDay(e.date) : "Unscheduled")}${e.start ? " · " + U.fmtTimeRange(e.start, e.end) : ""}${e.location && e.location !== e.title ? " · " + e.location : ""}</small></div></li>`).join("")}</ul>`
        : `<p class="tb-muted">Nothing planned here yet.</p>`}
        <div class="gd-row-btns"><button class="tb-btn sm primary" data-act="add-here" data-stay="${esc(s.id)}">＋ Add something</button>${App.scheduler?.open ? `<button class="tb-btn sm" data-act="generate" data-stay="${esc(s.id)}">✨ Generate an itinerary</button>` : ""}</div></section>
      </div>`;
  }
  function loadLive(plan, entry) {
    const s = entry.stay, wiki = I().wiki || ((n) => App.geo.wiki(n));
    wiki(s.name).then((d) => {
      const box = $("#gd-live", root); if (!box) return;
      if (!d) { box.innerHTML = `<p class="tb-muted">We couldn't find an encyclopedia article for “${esc(s.name)}”. The links below are a great place to start.</p>`; return; }
      box.innerHTML = `${paras(d.extract)}${safeUrl(d.page) ? `<p class="tb-small"><a href="${esc(d.page)}" target="_blank" rel="noopener">Read more on Wikipedia ↗</a></p>` : ""}`;
      const hero = $(".gd-hero", root);
      if (d.image && hero && !hero.classList.contains("has-img")) { const img = $(".gd-hero-img img", hero); img.src = d.image; img.hidden = false; hero.classList.add("has-img"); $(".gd-hero-img", hero).classList.remove("tb-skeleton"); }
    }).catch(() => {
      const box = $("#gd-live", root); if (box) box.innerHTML = `<div class="gd-offline">📡 <div><b>You're offline</b><p>We'll load a summary of ${esc(s.name)} when you're back online.</p><button class="tb-btn sm" data-act="retry">Try again</button></div></div>`;
      $(".gd-hero-img", root)?.classList.remove("tb-skeleton");
    });
  }

  // ───── Essentials ─────
  function essentialsHtml(plan) {
    const E = App.data.essentials;
    if (!E) return `<div class="tb-empty"><div class="big">🧭</div><h3>Essentials are on the way</h3><p class="tb-muted">Visa, money, apps, phrases and emergency numbers will appear here once the research is bundled.</p></div>`;
    const tabs = [];
    if (E.checklist?.length) tabs.push(["checklist", "Checklist"]);
    if (E.emergency?.length) tabs.push(["sos", "Emergency"]);
    (E.sections || []).forEach((s) => tabs.push([`s-${s.id}`, s.title]));
    if (E.phrases?.length) tabs.push(["phrases", "Phrasebook"]);
    if (E.sources?.length) tabs.push(["sources", "Sources"]);
    return `${heroHtml({ img: null, kicker: plan.seed ? "Before you go" : "Researched for travel in China", title: "Trip essentials", tagline: "Visas, money, apps, trains, health and the phrases you'll actually use.", color: "#1a73e8" }).replace("gd-hero ", "gd-hero ess ")}
      ${tabsHtml(tabs)}<div class="gd-body">
      ${E.checklist?.length ? checklistHtml(plan, E.checklist) : ""}
      ${E.emergency?.length ? `<section class="gd-sec" id="gd-sos"><h2>🚨 Emergency numbers</h2><div class="gd-sos">${E.emergency.map((x) => `<a href="tel:${esc(String(x.number).replace(/[^\d+]/g, ""))}"><b>${esc(x.number)}</b><span>${esc(x.label)}</span></a>`).join("")}</div></section>` : ""}
      ${(E.sections || []).map((s) => `<section class="gd-sec" id="gd-s-${esc(s.id)}"><h2><span class="gd-sec-ic">${esc(s.icon || "•")}</span>${esc(s.title)}</h2>${s.summary ? `<p class="gd-lede">${esc(s.summary)}</p>` : ""}
        <div class="gd-items">${(s.items || []).map((it) => `<div class="gd-item ${it.important ? "important" : ""}"><h4>${it.important ? `<span class="tb-chip amber">Important</span>` : ""}${esc(it.title)}</h4>${paras(it.body)}
          ${(it.links || []).filter((l) => safeUrl(l.url)).length ? `<div class="gd-item-links">${it.links.filter((l) => safeUrl(l.url)).map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label || hostOf(l.url))} ↗</a>`).join("")}</div>` : ""}</div>`).join("")}</div></section>`).join("")}
      ${E.phrases?.length ? `<section class="gd-sec" id="gd-phrases"><h2>🗣️ Phrasebook</h2><p class="gd-lede">Tap <b>Show</b> to display a phrase full-screen for a driver or shopkeeper.</p>
        <input id="gd-phrase-q" class="tb-input gd-search" type="search" placeholder="Search phrases (English, pinyin or 中文)…" aria-label="Search phrases">
        <div class="gd-phrases">${E.phrases.map((p, i) => `<div class="gd-phrase" data-q="${esc((p.en + " " + p.pinyin + " " + p.zh).toLowerCase())}"><div class="gd-phrase-en">${esc(p.en)}</div><div class="gd-phrase-zh" lang="zh">${esc(p.zh)}</div><div class="gd-phrase-py">${esc(p.pinyin)}</div>
          <div class="gd-phrase-acts"><button class="tb-icon-btn" data-copy="${i}" aria-label="Copy ${esc(p.en)} in Chinese" title="Copy">⧉</button><button class="tb-btn sm" data-show="${esc(JSON.stringify(p))}">Show</button></div></div>`).join("")}</div>
        <p class="gd-nores tb-muted" hidden>No phrases match.</p></section>` : ""}
      ${E.sources?.length ? `<section class="gd-sec" id="gd-sources"><h2>Sources</h2>${sourcesHtml(E.sources)}</section>` : ""}
      </div>`;
  }
  function checklistHtml(plan, list) {
    const groups = [];
    list.forEach((c) => { let g = groups.find((x) => x.when === c.when); if (!g) groups.push((g = { when: c.when || "Anytime", items: [] })); g.items.push(c); });
    const done = list.filter((c) => plan.checklist[ckKey(c.task)]).length;
    return `<section class="gd-sec" id="gd-checklist"><h2>✅ Pre-trip checklist</h2>
      <div class="gd-progress"><div class="gd-bar"><i style="width:${Math.round((done / list.length) * 100)}%"></i></div><span id="gd-ck-count">${done} of ${list.length} done</span></div>
      ${groups.map((g) => `<div class="gd-ck-group"><h4>${esc(g.when)}</h4>${g.items.map((c) => { const k = ckKey(c.task); return `<label class="gd-ck"><input type="checkbox" data-ck="${k}" ${plan.checklist[k] ? "checked" : ""}><span>${esc(c.task)}</span></label>`; }).join("")}</div>`).join("")}
    </section>`;
  }
  function updateProgress(plan) {
    const list = App.data.essentials?.checklist || [], done = list.filter((c) => plan.checklist[ckKey(c.task)]).length;
    const bar = $(".gd-bar i", root); if (bar) bar.style.width = Math.round((done / list.length) * 100) + "%";
    const c = $("#gd-ck-count", root); if (c) c.textContent = `${done} of ${list.length} done`;
  }
  function filterPhrases(e) {
    const q = e.target.value.trim().toLowerCase(); let n = 0;
    $$(".gd-phrase", root).forEach((el) => { const hit = !q || el.dataset.q.includes(q); el.hidden = !hit; n += hit; });
    $(".gd-nores", root).hidden = n > 0;
  }
  function showBig(p) {
    const ov = U.h(`<div class="gd-big" role="dialog" aria-modal="true" aria-label="${esc(p.en)}" tabindex="-1"><button class="tb-icon-btn gd-big-x" aria-label="Close">✕</button>
      <div class="gd-big-zh" lang="zh">${esc(p.zh)}</div>${p.pinyin ? `<div class="gd-big-py">${esc(p.pinyin)}</div>` : ""}<div class="gd-big-en">${esc(p.en)}</div><div class="gd-big-hint">Tap anywhere to close</div></div>`);
    const close = () => { ov.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    ov.addEventListener("click", close); document.addEventListener("keydown", onKey, true);
    document.body.appendChild(ov); ov.focus();
  }

  // ───────────── Actions ─────────────
  function guideOf(entryId) { return resolve(current, entryId); }
  async function useSchedule(entry, idx) {
    const plan = current, day = entry.guide.schedule[idx], date = day.date;
    const existing = plan.events.filter((e) => e.date === date && !(e.kind === "travel" && e.intercity));
    const ok = await App.ui.confirm(`Replace ${existing.length ? plural(existing.length, "event") + " on" : "the plan for"} ${U.fmtDayLong(date)} with the guide's ${plural((day.items || []).length, "item")}? Intercity travel is kept. You can undo this.`, { title: "Use this schedule", ok: "Replace day" });
    if (!ok) return;
    App.store.update(plan.id, (p) => {
      const legs = p.events.filter((e) => e.date === date && e.kind === "travel" && e.intercity);
      p.events = p.events.filter((e) => e.date !== date || (e.kind === "travel" && e.intercity));
      const stayId = entry.stay?.id || Q.stayForDate(p, date)?.id || null, g = entry.guide;
      (day.items || []).forEach((it, i) => {
        if (!it.start) return;
        const kind = KIND_MAP[it.type] || "activity";
        if (kind === "travel" && legs.some((l) => l.start && l.end && it.end && Math.min(U.toMin(l.end), U.toMin(it.end)) - Math.max(U.toMin(l.start), U.toMin(it.start)) > 20)) return;
        const place = (g.places || []).find((x) => x.name === it.place) || (g.food || []).find((x) => x.name === it.place);
        p.events.push(App.model.normalizeEvent({
          id: U.uid("ev"), kind, title: it.title, date, start: it.start, end: it.end || U.toHHMM(U.toMin(it.start) + 60), stayId,
          location: it.place || "", lat: it.lat ?? place?.lat ?? null, lng: it.lng ?? place?.lng ?? null, mode: kind === "travel" ? "car" : null,
          cost: it.cost?.usd ? { usd: it.cost.usd, perPerson: true, label: it.cost.amount ? `${it.cost.amount} ${it.cost.currency || ""}`.trim() : null } : null,
          notes: it.notes || "", status: "planned", ref: { place: it.place || null, guide: entry.stay?.dataKey || entry.id },
        }));
      });
    }, "use guide schedule");
    App.ui.toast(`${U.fmtDay(date)} now follows the guide`, { action: { label: "Undo", fn: () => App.store.undo() } });
  }
  function addToPlan(entry, type, i, anchor) {
    const plan = current, g = entry.guide, s = entry.stay;
    const x = type === "food" ? g.food[i] : g.places[i];
    if (!x) return;
    const kind = type === "food" ? "meal" : x.category === "shopping" ? "shopping" : x.category === "nightlife" ? "nightlife" : x.category === "food" ? "meal" : "activity";
    const date = s?.checkin || plan.startDate;
    const draft = {
      kind, title: x.name, date, start: null, end: null, stayId: s?.id || Q.stayForDate(plan, date)?.id || null,
      location: x.localName ? `${x.name} (${x.localName})` : x.name, lat: x.lat ?? null, lng: x.lng ?? null,
      cost: x.priceUsd ? { usd: x.priceUsd, perPerson: true, label: x.ticket || null } : null,
      notes: [x.summary, x.tips, x.hours && `Hours: ${x.hours}`, (x.mustOrder || []).length && `Order: ${x.mustOrder.join(", ")}`].filter(Boolean).join("\n"),
      links: safeUrl(x.url) ? [{ label: "Info", url: x.url }] : [], status: "idea", ref: { [type === "food" ? "food" : "place"]: x.name, guide: s?.dataKey || entry.id },
    };
    if (App.editor?.openEvent) return App.editor.openEvent(plan.id, draft);
    // Fallback without the editor: pick a day from the stop's dates.
    const days = s ? U.dateRange(s.checkin, U.addDays(s.checkout, -1)) : [plan.startDate];
    App.ui.menu(anchor, [{ header: "Add to which day?" }, ...days.map((d) => ({ icon: "📅", label: U.fmtDay(d), onClick: () => {
      const ev = App.store.addEvent(plan.id, { ...draft, date: d }, "add from guide");
      App.ui.toast(`Added “${x.name}” to ${U.fmtDay(d)}`, { action: { label: "Undo", fn: () => App.store.deleteEvent(plan.id, ev.id) } });
    } }))]);
  }
  function showOnMap(p) {
    App.router.go("map");
    setTimeout(() => { App.emit("focus:place", { lng: p.lng, lat: p.lat, name: p.name, zoom: 15 }); }, 80);
  }

  function onClick(e) {
    const t = e.target, plan = current;
    if (t.closest("a[target=_blank]")) return;
    const tab = t.closest("[data-tab]");
    if (tab) { e.preventDefault(); const sec = $(`#gd-${CSS.escape(tab.dataset.tab)}`, root); if (sec) root.scrollTo({ top: topIn(root, sec) - 56, behavior: "smooth" }); return; }
    const act = t.closest("[data-act]");
    if (act) {
      const a = act.dataset.act;
      if (a === "new-plan") return App.editor?.newPlan ? App.editor.newPlan() : App.ui.toast("The plan wizard isn't available yet");
      if (!plan) return;
      if (a === "add-stop") return App.editor?.addStop ? App.editor.addStop(plan.id) : App.ui.toast("The stop editor isn't available yet");
      if (a === "retry") return render(plan, { keepScroll: true });
      const s = Q.stay(plan, act.dataset.stay);
      if (a === "generate") return App.scheduler?.open?.(plan.id, { stayId: s?.id });
      if (a === "add-here") return (I().openEditor || ((p, d) => App.editor?.openEvent?.(p.id, d)))(plan, { date: s?.checkin || plan.startDate, stayId: s?.id || null, kind: "activity", location: s?.name || "" });
      return;
    }
    const pick = t.closest("[data-pick]"); if (pick) return App.router.go("map", "stay", pick.dataset.pick);
    const pm = t.closest("[data-place-map]"); if (pm) return showOnMap(JSON.parse(pm.dataset.placeMap));
    const show = t.closest("[data-show]"); if (show) return showBig(JSON.parse(show.dataset.show));
    const cp = t.closest("[data-copy]");
    if (cp) { const p = App.data.essentials.phrases[+cp.dataset.copy]; (navigator.clipboard?.writeText(p.zh) || Promise.reject()).then(() => App.ui.toast(`Copied “${p.zh}”`), () => App.ui.toast("Couldn't access the clipboard")); return; }
    const filt = t.closest("[data-filter]");
    if (filt) { placeFilter = filt.dataset.filter; $$("[data-filter]", root).forEach((b) => b.classList.toggle("blue", b === filt)); $$(".gd-card[data-cat]", root).forEach((c) => (c.hidden = placeFilter !== "all" && c.dataset.cat !== placeFilter)); lazyImages(); return; }
    const opt = t.closest("[data-opt]");
    if (opt) { optionPick[opt.dataset.opt] = +opt.dataset.k; render(plan, { keepScroll: true }); return; }
    const use = t.closest("[data-use]"); if (use) { const en = guideOf(use.dataset.entry); if (en?.guide) useSchedule(en, +use.dataset.use); return; }
    const add = t.closest("[data-add]"); if (add) { const en = resolve(plan, sel); if (en?.guide) addToPlan(en, add.dataset.add, +add.dataset.i, add); return; }
    const ev = t.closest("[data-ev]");
    if (ev) { const evt = plan.events.find((x) => x.id === ev.dataset.ev); if (evt) (I().openEditor || ((p, d) => App.editor?.openEvent?.(p.id, d)))(plan, evt); }
  }
  function onChange(e) {
    const ck = e.target.closest("[data-ck]");
    if (!ck || !current) return;
    skipRender = true;
    App.store.update(current.id, (p) => { if (ck.checked) p.checklist[ck.dataset.ck] = true; else delete p.checklist[ck.dataset.ck]; }, "checklist");
    skipRender = false;
  }

  // Lazy Wikipedia images for cards/thumbs without bundled photos (only when scrolled into view).
  function lazyImages() {
    const els = $$("img[data-lazy-wiki]", root).filter((x) => !x.closest("[hidden]"));
    if (!els.length || !I().wiki) return;
    // Hidden <img>s never intersect, so observe their (visible) container instead.
    io = io || new IntersectionObserver((list) => list.forEach((en) => {
      if (!en.isIntersecting) return;
      io.unobserve(en.target);
      const img = $("img[data-lazy-wiki]", en.target); if (!img) return;
      const name = img.dataset.lazyWiki; img.removeAttribute("data-lazy-wiki");
      I().wiki(name).then((d) => { if (d?.image && img.isConnected) { img.onerror = () => img.remove(); img.src = d.image; img.hidden = false; img.closest(".gd-hero")?.classList.add("has-img"); } img.closest(".tb-skeleton")?.classList.remove("tb-skeleton"); })
        .catch(() => img.closest(".tb-skeleton")?.classList.remove("tb-skeleton"));
    }), { root, rootMargin: "300px" });
    els.forEach((x) => io.observe(x.parentElement));
  }
  function spy() {
    cancelAnimationFrame(spyRaf);
    spyRaf = requestAnimationFrame(() => {
      const tabs = $(".gd-tabs", root); if (!tabs) return;
      const y = root.scrollTop + 90; let cur = null;
      for (const s of $$(".gd-sec[id]", root)) { if (topIn(root, s) <= y) cur = s.id.slice(3); else break; }
      if (!cur) tabs.scrollLeft = 0;
      $$("[data-tab]", tabs).forEach((a) => {
        const on = a.dataset.tab === cur;
        if (on && !a.classList.contains("on")) { const tr = tabs.getBoundingClientRect(), ar = a.getBoundingClientRect(); if (ar.left < tr.left || ar.right > tr.right) tabs.scrollLeft += ar.left - tr.left - 24; }
        a.classList.toggle("on", on);
      });
    });
  }

  App.views.register("guides", {
    title: "Guides", icon: "📖", order: 4, key: "g",
    mount(el, plan) {
      root = el; el.classList.add("gd-view");
      el.addEventListener("click", onClick);
      el.addEventListener("change", onChange);
      el.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches("li[data-ev]")) { e.preventDefault(); e.target.click(); } });
      el.addEventListener("scroll", spy, { passive: true });
      current = plan;
    },
    show(args, plan) {
      const next = args?.[0] || null, changed = next !== sel || plan !== current;
      sel = next;
      if (changed || !root.firstElementChild) { render(plan); root.scrollTop = 0; }
    },
    hide() { $(".gd-big")?.remove(); },
    refresh(plan) {
      if (skipRender && plan && plan.id === current?.id) { current = plan; updateProgress(plan); return; }
      const switched = plan?.id !== current?.id;
      if (switched) sel = null;
      render(plan, { keepScroll: !switched });
    },
  });
})();
