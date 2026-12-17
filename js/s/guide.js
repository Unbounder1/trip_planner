/* Tripboard (simple): city guide sheet, one per stop.
 *
 * App.sheets.open("guide", { stayId })
 *   Bundled guide (data/guides/<key>.json via App.data.guideFor): hero photo, tagline, 2-line summary (More),
 *   weather line, Places + Food photo cards with "＋ Add", "Good to know" (mustKnow, collapsed), sources.
 *   Any other stop: live Wikipedia summary + photo, Wikivoyage / Google links, and a pointer to the day list's add box
 *   (one add flow: the plan's "Add to <day>…" box; the guide only offers "＋ Add" on its own cards).
 * "＋ Add" puts the activity on the stop's first day with the fewest items, then shows a toast with
 * "Move…" (menu of the stop's days) and "Undo".
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, { $, $$, esc } = U;
  const enc = encodeURIComponent;
  const ui = { more: false, stayId: null };
  const wikiCache = {}; // stayName -> "loading" | null | {title, extract, image, page}
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9一-鿿]+/g, "");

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
  /** Is this guide entry already in the trip (or suggested)? */
  function inTrip(plan, stay, name) {
    const k = norm(name);
    const match = (e) => e && (norm(e.title) === k || norm(e.location) === k || norm(e.ref?.place) === k || norm(e.ref?.food) === k || (k.length > 5 && norm(e.title).includes(k)));
    if (plan.events.some((e) => (!e.stayId || e.stayId === stay.id) && match(e))) return true;
    return (App.group?.open?.(plan) || []).some((s) => s.type === "add_event" && match(s.data));
  }
  function placeImg(p) { return p.image || App.data.placeImage(p.name) || null; }
  const priceText = (p) => (p.priceUsd === 0 ? "Free" : p.priceUsd != null ? `~${U.money(p.priceUsd)}` : "");
  const firstSentence = (s) => { s = String(s || "").trim(); const m = s.match(/^(.{20,160}?[.!?])(\s|$)/); return m ? m[1] : s.length > 150 ? s.slice(0, 147) + "…" : s; };

  // ───────────── add / move ─────────────
  function addToTrip(plan, stay, draft) {
    const date = bestDay(plan, stay);
    const ev = { kind: "activity", status: "planned", stayId: stay.id, date, start: null, end: null, ...draft };
    // In approval mode, create the suggestion directly so only this screen's toast shows.
    const sug = App.group?.suggestMode?.(plan.id) ? App.group.suggest(plan.id, { type: "add_event", data: ev }) : null;
    const created = sug ? { id: "sug:" + sug.id } : App.store.addEvent(plan.id, ev, "add from guide");
    if (!created) return;
    const suggested = String(created.id || "").startsWith("sug:");
    addedToast(plan.id, stay, created.id, date, suggested, draft.title);
  }
  function addedToast(planId, stay, evId, date, suggested, title) {
    let host = $("#tb-toasts"); if (!host) { host = U.h(`<div id="tb-toasts" aria-live="polite"></div>`); document.body.appendChild(host); }
    const where = date ? U.fmtDay(date) : "Ideas";
    const msg = suggested ? `Suggested for ${where}` : `Added to ${where}`;
    const days = stopDays(stay);
    const t = U.h(`<div class="tb-toast gd-toast" data-testid="toast"><span>${esc(msg)}</span>
      ${days.length > 1 ? `<button data-testid="toast-move">Move…</button>` : ""}
      ${suggested ? "" : `<button data-testid="toast-undo">Undo</button>`}</div>`);
    let timer;
    const kill = () => { clearTimeout(timer); t.classList.remove("in"); setTimeout(() => t.remove(), 200); };
    const arm = (ms = 6500) => { clearTimeout(timer); timer = setTimeout(kill, ms); };
    $("[data-testid=toast-undo]", t)?.addEventListener("click", () => { App.store.undo(); kill(); });
    $("[data-testid=toast-move]", t)?.addEventListener("click", (e) => {
      clearTimeout(timer);
      const cur = (App.store.get(planId)?.events || []).find((x) => x.id === evId)?.date || date;
      App.ui.menu(e.currentTarget, [{ header: "Move to" }, ...days.map((d) => ({
        icon: d === cur ? "✓" : "", label: U.fmtDay(d), active: d === cur,
        onClick: () => {
          if (d !== cur) App.store.updateEvent(planId, evId, { date: d }, "move to day");
          kill();
          if (d !== cur) App.ui.toast(`Moved to ${U.fmtDay(d)}`, suggested ? {} : { action: { label: "Undo", fn: () => App.store.undo() } });
        },
      }))]);
      arm(9000);
    });
    host.appendChild(t); requestAnimationFrame(() => t.classList.add("in"));
    arm();
  }

  // ───────────── render ─────────────
  function card(p, { food, added, i, color }) {
    const img = food ? null : placeImg(p);
    const sub = food
      ? [p.cuisine, p.price, p.area ? String(p.area).replace(/\s*\(.*\)$/, "") : ""].filter(Boolean).join(" · ")
      : [p.duration, priceText(p)].filter(Boolean).join(" · ");
    const why = firstSentence(food ? p.summary : p.whyGo || p.summary);
    return `<article class="gd-card ${food ? "food" : ""}">
      <div class="gd-card-img gd-ph ${img ? "" : "noimg"}" data-ic="${food ? "🍜" : "📍"}" style="--c:${esc(color || "#1a73e8")}">${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}${food && p.localName ? `<span class="gd-local">${esc(p.localName)}</span>` : ""}</div>
      <div class="gd-card-body">
        <h4>${esc(p.name)}</h4>
        ${why ? `<p>${esc(why)}</p>` : ""}
        <div class="gd-card-foot"><small>${esc(sub)}</small>
          ${added ? `<span class="gd-in">✓ In your trip</span>` : `<button class="s-btn sm" data-testid="guide-add" data-kind="${food ? "food" : "place"}" data-i="${i}">＋ Add</button>`}</div>
      </div></article>`;
  }
  function weatherLine(w) {
    if (!w) return "";
    const t = w.highC != null ? `${w.highC > 0 ? "" : ""}${Math.round(w.highC)}° / ${Math.round(w.lowC)}°C` : "";
    const icon = w.highC != null ? (w.highC <= 0 ? "❄️" : w.highC < 15 ? "🌥" : "☀️") : "🌤";
    return `<p class="gd-weather">${icon} <b>${esc(t || "Weather")}</b>${w.daylight ? ` · daylight ${esc(w.daylight)}` : ""}</p>`;
  }

  function renderGuide(el, plan, stay, g) {
    const hero = App.data.placeImage(stay.dataKey) || App.data.placeImage(stay.name) || (g.places || []).map(placeImg).find(Boolean);
    const paras = String(g.summary || "").split(/\n\s*\n/).filter(Boolean);
    const places = (g.places || []).filter((p) => p.category !== "transit");
    const food = g.food || [];
    el.innerHTML = `<div class="gd">
      ${heroHtml(hero, stay, g.tagline)}
      <div class="gd-summary ${ui.more ? "open" : ""}">${paras.map((p) => `<p>${esc(p)}</p>`).join("")}</div>
      ${paras.join("").length > 180 ? `<button class="gd-more" data-act="more">${ui.more ? "Less" : "More"}</button>` : ""}
      ${weatherLine(g.weather)}
      ${places.length ? `<h3 class="gd-h">Places <small>${places.length}</small></h3><div class="gd-grid">${places.map((p, i) => card(p, { added: inTrip(plan, stay, p.name), i, color: stay.color })).join("")}</div>` : ""}
      ${food.length ? `<h3 class="gd-h">Food <small>${food.length}</small></h3><div class="gd-grid">${food.map((p, i) => card(p, { food: true, added: inTrip(plan, stay, p.name), i })).join("")}</div>` : ""}
      ${(g.mustKnow || []).length ? `<details class="gd-know"><summary>Good to know <small>${g.mustKnow.length}</small></summary><ul>${g.mustKnow.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></details>` : ""}
      ${sourcesHtml(g.sources || [], stay)}
    </div>`;
    $$("[data-testid=guide-add]", el).forEach((b) => b.addEventListener("click", () => {
      const food = b.dataset.kind === "food", p = (food ? g.food : places)[+b.dataset.i];
      if (!p) return;
      addToTrip(plan, stay, {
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
    const links = [...sources.map((u) => { try { return [new URL(u).hostname.replace(/^www\./, ""), u]; } catch (e) { return null; } }).filter(Boolean)];
    if (!links.length) return "";
    return `<details class="gd-sources"><summary>Sources (${links.length})</summary><ul>${links.map(([h, u]) => `<li><a href="${esc(u)}" target="_blank" rel="noopener">${esc(h)}</a></li>`).join("")}</ul></details>`;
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
    else renderFallback(el, plan, stay);
  }

  App.sheets.register("guide", {
    width: 600,
    title: (args, plan) => `${Q.stay(plan, args?.stayId)?.name || "City"} guide`,
    render,
  });
  App.guideSheet = { bestDay, stopDays, inTrip };
})();
