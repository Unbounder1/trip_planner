/* Itinerary view: a document-style, day-by-day itinerary (cover, route strip, stop chapters, timelines,
 * travel cards, hotel check-in/out, free-time gaps, day summaries), with a scroll-spy table of contents.
 * Also exports App.itinerary.asText(plan) and small helpers shared with the Guides view. Styles: css/guides.css. */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U, Q = App.q;

  // ───────────────────────────── Shared helpers (also used by guides.js) ─────────────────────────────
  const wikiCache = new Map();
  /** Cached Wikipedia summary. Resolves null when not found; rejects when offline (not cached). */
  function wiki(name) {
    const key = String(name || "").trim().toLowerCase();
    if (!key || !App.geo?.wiki) return Promise.resolve(null);
    if (!wikiCache.has(key)) {
      const titles = [...new Set([name.trim(), name.split(/[·,(/]/)[0].trim(), name.split("·").pop().trim()].filter(Boolean))];
      const p = (async () => {
        for (const t of titles) { const d = await App.geo.wiki(t); if (d && d.extract && !/may refer to/i.test(d.extract)) { if (BAD_IMG.test(d.image || "")) d.image = null; return d; } }
        return null;
      })();
      p.catch(() => wikiCache.delete(key));
      wikiCache.set(key, p);
    }
    return wikiCache.get(key);
  }
  const BAD_IMG = /Flag_of|Coat_of_arms|Emblem|Locator|\.svg/i;
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : null);
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return u; } };
  /** Best bundled (synchronous) image for a stay, or null. */
  function stayImage(stay) {
    if (!stay) return null;
    const g = App.data.guideFor(stay);
    const ok = (u) => (u && !BAD_IMG.test(u) ? u : null);
    return ok(App.data.placeImage(stay.dataKey)) || ok(App.data.placeImage(stay.name)) || ok(g?.image) || g?.places?.find((p) => ok(p.image))?.image || null;
  }
  const hotelImage = (h) => (Array.isArray(h?.images) ? h.images[0] : null) || null;
  /** Total group cost of an event in USD (perPerson costs × people). */
  const costOf = (plan, e) => (e?.cost?.usd ? e.cost.usd * (e.cost.perPerson ? plan.people || 1 : 1) : 0);
  const costText = (plan, e) => {
    if (!e.cost?.usd) return "";
    const base = e.cost.perPerson ? `${U.money(e.cost.usd)} pp` : U.money(e.cost.usd);
    return e.cost.label && !/^\$/.test(e.cost.label) ? `${base} · ${e.cost.label}` : e.cost.label || base;
  };
  /** Guide schedule day for a date (prefers the guide of the stay you sleep at, then other stays, then the origin guide). */
  function guideDay(plan, date) {
    if (!plan) return null;
    const stay = Q.stayForDate(plan, date), keys = [];
    if (stay?.dataKey) keys.push(stay.dataKey);
    plan.stays.forEach((s) => s.dataKey && !keys.includes(s.dataKey) && keys.push(s.dataKey));
    if (plan.seed && App.data.guides.start) keys.push("start");
    for (const k of keys) {
      const g = App.data.guides[k], d = g?.schedule?.find((x) => x.date === date);
      if (d) return { key: k, guide: g, day: d };
    }
    return null;
  }
  const weatherText = (w) => {
    if (!w) return "";
    const t = w.highC != null && w.lowC != null ? `${Math.round(w.highC)}° / ${Math.round(w.lowC)}°C` : "";
    const icon = w.highC != null ? (w.highC <= 0 ? "❄️" : w.highC < 12 ? "🌥️" : "⛅") : "🌤️";
    return [t && `${icon} ${t}`, w.daylight && `☀️ ${w.daylight.replace(/^(~|about )/i, "")}`].filter(Boolean).join(" · ");
  };
  const firstSentences = (txt, n = 3, max = 360) => {
    const s = String(txt || "").split(/\n\s*\n/)[0].match(/[^.!?]+[.!?]+(\s|$)/g) || [String(txt || "")];
    let out = s.slice(0, n).join("").trim();
    if (out.length > max) out = out.slice(0, max).replace(/\s+\S*$/, "") + "…";
    return out;
  };
  /** Fill elements with data-wiki="name" (image + optional text) asynchronously. */
  function fillWiki(root) {
    $$("[data-wiki]", root).forEach((el) => {
      const name = el.dataset.wiki; el.removeAttribute("data-wiki");
      wiki(name).then((d) => {
        if (!el.isConnected) return;
        const img = el.matches("img") ? el : $("img", el);
        if (d?.image && img) { img.src = d.image; img.hidden = false; el.classList.add("has-img"); }
        const txt = $("[data-wiki-text]", el.closest("[data-wiki-scope]") || el);
        if (txt && d?.extract) txt.textContent = firstSentences(d.extract, 3);
        else if (txt) txt.textContent = "";
        el.classList.remove("tb-skeleton");
      }).catch(() => { el.classList.remove("tb-skeleton"); const txt = $("[data-wiki-text]", el.closest("[data-wiki-scope]") || el); if (txt) txt.textContent = ""; });
    });
  }
  const openEditor = (plan, evOrDraft) => {
    if (App.editor?.openEvent) return App.editor.openEvent(plan.id, evOrDraft);
    if (evOrDraft.id) { App.ui.toast("The event editor isn't available yet"); return Promise.resolve(null); }
    return App.ui.prompt("What do you want to add?", { title: `Add to ${U.fmtDay(evOrDraft.date)}`, value: evOrDraft.title || "", placeholder: "e.g. Dinner at the night market" }).then((t) => {
      if (!t) return null;
      const ev = App.store.addEvent(plan.id, { ...evOrDraft, title: t }); App.ui.toast("Added to your plan"); return ev;
    });
  };

  // ───────────────────────────── Plain-text itinerary ─────────────────────────────
  function asText(plan) {
    if (!plan) return "";
    const L = [], line = "─".repeat(40);
    L.push(`${plan.emoji ? plan.emoji + " " : ""}${plan.name}`.trim());
    L.push(`${U.fmtRange(plan.startDate, plan.endDate)} · ${plan.people} ${plan.people === 1 ? "traveler" : "travelers"}`);
    if (plan.stays.length) L.push("Route: " + [plan.origin?.name, ...plan.stays.map((s) => `${s.name} (${Q.nights(s)} night${Q.nights(s) === 1 ? "" : "s"})`)].filter(Boolean).join(" → "));
    Q.days(plan).forEach((d, i) => {
      const stay = Q.stayForDate(plan, d);
      L.push("", line, `DAY ${i + 1} · ${U.fmtDayLong(d)}${stay ? " · " + stay.name : ""}`, line);
      plan.stays.filter((s) => s.checkout === d).forEach((s) => L.push(`  Check out: ${s.hotel?.name || s.name}`));
      const evs = Q.eventsOn(plan, d);
      if (!evs.length) L.push("  (nothing planned yet)");
      evs.forEach((e) => {
        const time = e.start ? U.fmtTimeRange(e.start, e.end) : "Any time";
        let t = `  ${time.padEnd(16)} ${e.title}`;
        if (e.kind === "travel" && (e.from?.name || e.to?.name)) t += ` (${[e.from?.name, e.to?.name].filter(Boolean).join(" → ")})`;
        else if (e.location && e.location !== e.title) t += ` @ ${e.location}`;
        if (e.status === "booked") t += " [booked]"; else if (e.status === "idea") t += " [idea]";
        if (e.optional) t += " [optional]";
        L.push(t);
      });
      plan.stays.filter((s) => s.checkin === d).forEach((s) => L.push(`  Check in: ${s.hotel?.name ? `${s.hotel.name}, ${s.name}` : `${s.name} (hotel not picked yet)`}`));
    });
    const unsched = Q.unscheduled(plan);
    if (unsched.length) { L.push("", "IDEAS (not scheduled)"); unsched.forEach((e) => L.push(`  • ${e.title}${e.location ? " @ " + e.location : ""}`)); }
    L.push("", "Made with Tripboard");
    return L.join("\n");
  }

  // ───────────────────────────── Group: suggestions, removal/edit marks, RSVP ─────────────────────────────
  const G = () => App.group || null;
  const meId = (p) => G()?.meId?.(p) || null;
  const mem = (p, id) => G()?.member?.(p, id) || null;
  const av = (m, size = 20) => G()?.avatar?.(m, size) || "";
  const openSug = (id, anchor) => (App.groupHub?.openSuggestion ? App.groupHub.openSuggestion(id, { anchor })
    : App.calendar?.openSuggestion ? App.calendar.openSuggestion(id, { anchor }) : App.router.go("group", "suggestions", id));
  let tIdx = {}, sugsByDay = {};
  /** Index open event suggestions by the day they affect (computed once per render). */
  function indexSugs(plan) {
    tIdx = {}; sugsByDay = {};
    const g = G(); if (!g || !plan) return;
    tIdx = g.targetsIndex?.(plan) || {};
    g.open(plan).filter((s) => ["add_event", "edit_event", "remove_event"].includes(s.type)).forEach((s) => {
      const d = g.describe(plan, s).date; if (d) (sugsByDay[d] = sugsByDay[d] || []).push(s);
    });
  }
  function sugSentence(plan, s) {
    const mine = s.authorId === meId(plan), v = mine ? "suggest" : "suggests";
    const d = s.data || {}, b = s.before || {};
    if (s.type === "add_event") return `${v} adding <b>${esc(d.title || "something")}</b>${d.start ? ` · ${esc(U.fmtTime(d.start))}` : ""}`;
    if (s.type === "remove_event") return `${v} removing <b>${esc(b.title || "an item")}</b>`;
    const m = { ...b, ...d }, timeCh = ["date", "start", "end"].some((k) => (m[k] ?? null) !== (b[k] ?? null));
    if (timeCh) return `${v} moving <b>${esc(b.title || "an item")}</b> to ${m.date !== b.date ? esc(U.fmtDay(m.date)) + ", " : ""}${esc(m.start ? U.fmtTimeRange(m.start, m.end) : "all day")}`;
    const diff = G().describe(plan, s).diff.filter((x) => x.label !== "optional").map((x) => `${x.label.toLowerCase()} → ${x.to}`).join(", ");
    return `${v} changing <b>${esc(b.title || "an item")}</b>${diff ? ` · ${esc(diff)}` : ""}`;
  }
  function sugBlockHtml(plan, d) {
    const list = sugsByDay[d]; if (!list?.length) return "";
    const me = meId(plan);
    return `<div class="it-sugs no-print" aria-label="Suggested for this day"><div class="it-sugs-h">💡 Suggested for this day <span>${list.length}</span></div>${list.map((s) => {
      const m = mem(plan, s.authorId), mine = s.authorId === me, ups = Object.values(s.votes || {}).filter((x) => x > 0).length, my = s.votes?.[me] || 0;
      return `<div class="it-sug" data-sug-row="${esc(s.id)}" style="--c:${esc(m?.color || "#1a73e8")}">
        ${av(m, 28)}
        <div class="it-sug-txt"><div><b class="who">${esc(mine ? "You" : m?.name || "Someone")}</b> ${sugSentence(plan, s)}</div>${s.message ? `<div class="it-sug-msg">“${esc(s.message)}”</div>` : ""}</div>
        <div class="it-sug-acts">
          <button class="it-sug-vote ${my > 0 ? "on" : ""}" data-sug-act="vote" data-sug="${esc(s.id)}" aria-pressed="${my > 0}" title="${my > 0 ? "Remove your 👍" : "I'm in: add your 👍"}">👍 ${ups}</button>
          <button class="tb-btn sm ghost" data-sug-act="discuss" data-sug="${esc(s.id)}" title="Comments and details">💬${s.comments?.length ? ` ${s.comments.length}` : ""} Discuss</button>
          <button class="tb-btn sm" data-sug-act="${mine ? "withdraw" : "decline"}" data-sug="${esc(s.id)}">${mine ? "Withdraw" : "Not now"}</button>
          <button class="tb-btn sm primary" data-sug-act="accept" data-sug="${esc(s.id)}" title="Apply this to the plan">Accept</button>
        </div></div>`;
    }).join("")}</div>`;
  }
  /** Marks on a real event: strike-through + author avatar for proposed removals, count badge for pending edits. */
  function sugMarks(plan, e) {
    const list = tIdx[e.id]; if (!list?.length) return { cls: "", badge: "" };
    const rem = list.filter((s) => s.type === "remove_event"), edits = list.filter((s) => s.type !== "remove_event");
    const who = (s) => (s.authorId === meId(plan) ? "You" : mem(plan, s.authorId)?.name || "Someone");
    const tip = [...rem.map((s) => `${who(s)} suggested removing this`), ...edits.map((s) => `${who(s)} suggested a change`)].join(" · ");
    return { cls: rem.length ? "gp-removing" : "", badge: `<button class="it-sugb no-print" data-sugopen="${esc(e.id)}" title="${esc(tip)}. Click to review." aria-label="${esc(tip)}">${rem.map((s) => av(mem(plan, s.authorId), 18)).join("")}${edits.length ? `<span class="gp-sugdot">${edits.length}</span>` : ""}</button>` };
  }
  /** Compact RSVP line: "Everyone" when all are going, otherwise avatars + who's maybe / out. */
  function rsvpHtml(plan, e) {
    const ms = G()?.members?.(plan) || []; if (ms.length < 2) return "";
    const st = (m) => G().rsvpOf(e, m.id), me = meId(plan);
    const maybe = ms.filter((m) => st(m) === "maybe"), no = ms.filter((m) => st(m) === "no");
    const nm = (l) => l.map((m) => (m.id === me ? "you" : m.name)).join(", ");
    if (!maybe.length && !no.length) return `<button class="it-rsvp all no-print" data-rsvp-ev="${esc(e.id)}" title="Everyone's going. Click to change your answer">👥 Everyone</button>`;
    const avs = ms.map((m) => av(m, 20).replace('class="gp-av ', `class="gp-av ${st(m)} `)).join("");
    const going = ms.length - maybe.length - no.length;
    return `<button class="it-rsvp" data-rsvp-ev="${esc(e.id)}" title="Who's going. Click to change your answer"><span class="gp-rsvp">${avs}</span><span>${going} going${maybe.length ? ` · ${esc(nm(maybe))} maybe` : ""}${no.length ? ` · ${esc(nm(no))} out` : ""}</span></button>`;
  }
  function rsvpMenu(plan, evId, anchor) {
    const e = plan.events.find((x) => x.id === evId), me = G().me(plan); if (!e || !me) return;
    const cur = G().rsvpOf(e, me.id);
    App.ui.menu(anchor, [{ header: `Are you going? (as ${me.name})` },
      ...[["going", "✓", "Going"], ["maybe", "?", "Maybe"], ["no", "✕", "Can't make it"]].map(([k, ic, lb]) => ({ icon: ic, label: lb, active: cur === k, onClick: () => G().setRsvp(plan.id, evId, me.id, k) }))]);
  }

  // ───────────────────────────── View ─────────────────────────────
  let root, docEl, tocEl, current = null, pendingEvent = null, spyRaf = 0;
  const topIn = (scroller, el) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;

  function emptyState(plan) {
    if (!plan) return `<div class="tb-empty"><div class="big">🗒️</div><h3>No trip yet</h3><p class="tb-muted">Create a plan and your day-by-day itinerary will appear here, ready to print or share.</p><button class="tb-btn primary" data-act="new-plan">＋ New plan</button></div>`;
    return `<div class="tb-empty"><div class="big">📍</div><h3>Add your first stop</h3><p class="tb-muted">Stops are the places you sleep. Add one and Tripboard builds a day-by-day itinerary with hotels, travel and guides.</p>
      <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap"><button class="tb-btn primary" data-act="add-stop">＋ Add a stop</button><button class="tb-btn" data-act="add" data-date="${esc(plan.startDate)}">Add an event</button></div></div>`;
  }

  function render(plan, { keepScroll = true } = {}) {
    current = plan;
    if (!root) return;
    const scroller = root, top = scroller.scrollTop;
    if (!plan || (!plan.stays.length && !plan.events.length)) {
      root.innerHTML = `<div class="it-page it-empty">${emptyState(plan)}</div>`;
      return;
    }
    const days = Q.days(plan), today = U.today(), inTrip = today >= plan.startDate && today <= plan.endDate;
    indexSugs(plan);
    root.innerHTML = `<div class="it-page">
      <nav class="it-toc" aria-label="Days">${tocHtml(plan, days, today)}</nav>
      <article class="it-doc">${coverHtml(plan, days, inTrip)}${days.map((d, i) => dayHtml(plan, d, i)).join("")}${unschedHtml(plan)}
        <footer class="it-foot tb-muted">Printed from Tripboard · ${esc(plan.name)} · ${esc(U.fmtRange(plan.startDate, plan.endDate))}</footer></article></div>`;
    docEl = $(".it-doc", root); tocEl = $(".it-toc", root);
    fillWiki(root);
    if (keepScroll) scroller.scrollTop = top;
    spy();
  }

  function tocHtml(plan, days, today) {
    let lastStay = null;
    return `<div class="it-toc-head">Itinerary</div>` + days.map((d, i) => {
      const s = Q.stayForDate(plan, d), newStay = s && s !== lastStay; lastStay = s;
      const n = Q.eventsOn(plan, d).length;
      return `${newStay ? `<div class="it-toc-stay"><i style="background:${esc(s.color)}"></i>${esc(s.name)}</div>` : ""}
        <a href="#/itinerary/${d}" class="it-toc-day ${d === today ? "today" : ""}" data-day="${d}" style="--c:${esc(s?.color || "#80868b")}">
        <b>Day ${i + 1}</b><span>${esc(U.fmtDay(d))}</span>${sugsByDay[d]?.length ? `<i class="it-toc-sug" title="${sugsByDay[d].length} suggestion${sugsByDay[d].length === 1 ? "" : "s"} for this day">💡</i>` : ""}${n ? `<em>${n}</em>` : ""}</a>`;
    }).join("");
  }

  function coverHtml(plan, days, inTrip) {
    const imgs = [];
    plan.stays.forEach((s) => { const src = stayImage(s); imgs.push(src ? { src, name: s.name } : { wiki: s.name, name: s.name }); });
    const pics = imgs.slice(0, 4);
    const total = plan.events.reduce((a, e) => a + costOf(plan, e), 0) + plan.stays.reduce((a, s) => a + (s.hotel?.total || (s.hotel?.pn ? s.hotel.pn * Q.nights(s) : 0)) * (s.hotel ? plan.rooms || 1 : 0), 0);
    const stops = plan.stays.length;
    return `<header class="it-cover">
      ${pics.length ? `<div class="it-collage n${pics.length}">${pics.map((p) => p.src
        ? `<figure><img src="${esc(p.src)}" alt="${esc(p.name)}" loading="lazy" onerror="this.remove()"><figcaption>${esc(p.name)}</figcaption></figure>`
        : `<figure class="tb-skeleton" data-wiki="${esc(p.wiki)}"><img alt="${esc(p.name)}" hidden><figcaption>${esc(p.name)}</figcaption></figure>`).join("")}</div>` : ""}
      <div class="it-cover-body">
        <div class="it-cover-top">
          <div class="it-emoji" aria-hidden="true">${esc(plan.emoji || "🧳")}</div>
          <div class="it-actions no-print">
            ${inTrip ? `<button class="tb-btn sm" data-act="today">Today</button>` : ""}
            <button class="tb-btn sm" data-act="add" data-date="${esc(plan.startDate)}">＋ Add</button>
            ${App.scheduler?.open ? `<button class="tb-btn sm" data-act="generate">✨ Generate</button>` : ""}
            <button class="tb-btn sm" data-act="copy" title="Copy itinerary as text">Copy text</button>
            <button class="tb-btn sm primary" data-act="print">🖨 Print</button>
          </div>
        </div>
        <h1>${esc(plan.name)}</h1>
        <p class="it-sub">${esc(U.fmtRange(plan.startDate, plan.endDate))} · ${days.length} day${days.length === 1 ? "" : "s"} · ${stops} stop${stops === 1 ? "" : "s"} · ${plan.people} ${plan.people === 1 ? "traveler" : "travelers"}${total ? ` · ≈ ${U.money(total)} planned` : ""}</p>
        ${stops ? `<div class="it-glance"><div class="it-glance-h">At a glance</div><div class="it-route">
          ${plan.origin?.name ? `<span class="it-stop origin"><i></i>${esc(plan.origin.name)}</span><span class="it-arrow">→</span>` : ""}
          ${plan.stays.map((s, i) => `${i ? `<span class="it-arrow">→</span>` : ""}<button class="it-stop" data-jump-stay="${esc(s.id)}" style="--c:${esc(s.color)}"><i></i>${esc(s.name)}<small>${Q.nights(s)}n</small></button>`).join("")}
        </div></div>` : `<div class="it-banner no-print">No stops yet. <button class="tb-btn sm primary" data-act="add-stop">＋ Add a stop</button></div>`}
      </div></header>`;
  }

  function stopIntroHtml(plan, s) {
    const g = App.data.guideFor(s), idx = plan.stays.indexOf(s), src = stayImage(s);
    const summary = g ? firstSentences(g.summary, 3) : null;
    return `<section class="it-chapter" id="it-stay-${esc(s.id)}" data-stay="${esc(s.id)}" style="--c:${esc(s.color)}" data-wiki-scope>
      <div class="it-chapter-img ${src ? "" : "tb-skeleton"}" ${src ? "" : `data-wiki="${esc(s.name)}"`}>${src ? `<img src="${esc(src)}" alt="" loading="lazy" onerror="this.remove()">` : `<img alt="" hidden>`}</div>
      <div class="it-chapter-body">
        <div class="it-kicker">Stop ${idx + 1} of ${plan.stays.length} · ${esc(U.fmtRange(s.checkin, s.checkout))} · ${Q.nights(s)} night${Q.nights(s) === 1 ? "" : "s"}</div>
        <h2>${esc(s.name)}</h2>
        ${g?.tagline ? `<p class="it-tagline">${esc(g.tagline)}</p>` : ""}
        <p class="it-chapter-sum" ${g ? "" : "data-wiki-text"}>${g ? esc(summary) : `<span class="tb-skeleton" style="display:block;height:12px;width:90%;margin:6px 0"></span><span class="tb-skeleton" style="display:block;height:12px;width:70%"></span>`}</p>
        <a class="it-more no-print" href="#/guides/${encodeURIComponent(s.id)}">Read the guide →</a>
      </div></section>`;
  }

  function hotelMarker(plan, s, type) {
    const h = s.hotel, nights = Q.nights(s), img = hotelImage(h);
    const label = type === "in" ? "Check in" : "Check out";
    const price = h ? (h.pn ? `${U.money(h.pn)}/night` : "") + (h.total ? ` · ${U.money(h.total)} total` : "") : "";
    return `<div class="it-row it-marker ${type}">
      <div class="it-time"><b>${label}</b></div><div class="it-dot" style="--c:${esc(s.color)}">${type === "in" ? "🏨" : "🧳"}</div>
      <div class="it-card it-hotel">
        ${h ? `${img ? `<img src="${esc(img)}" alt="" loading="lazy" onerror="this.remove()">` : ""}
          <div class="it-hotel-txt"><div class="it-title">${esc(h.name)}</div>
          <div class="it-meta">${esc(s.name)}${type === "in" ? ` · ${nights} night${nights === 1 ? "" : "s"}` : ""}${price ? ` · ${esc(price.replace(/^ · /, ""))}` : ""}${h.rating ? ` · ★ ${esc(h.rating)}` : ""}</div>
          <div class="it-hotel-acts no-print">${safeUrl(h.url) ? `<a href="${esc(h.url)}" target="_blank" rel="noopener">Booking page ↗</a>` : ""}<button class="it-link" data-pick="${esc(s.id)}">Change hotel</button></div></div>`
        : `<div class="it-hotel-txt"><div class="it-title">${type === "in" ? `Arrive in ${esc(s.name)}` : `Leave ${esc(s.name)}`}</div>
          <div class="it-meta">${type === "in" ? `${nights} night${nights === 1 ? "" : "s"} · no hotel picked yet` : "Hotel not picked"}</div></div>
          ${type === "in" ? `<button class="tb-btn sm no-print" data-pick="${esc(s.id)}">Pick a hotel</button>` : ""}`}
      </div></div>`;
  }

  function evHtml(plan, e) {
    const color = Q.colorOf(plan, e), icon = U.eventIcon(e), dur = e.start && e.end ? U.duration(e.start, e.end) : "";
    const chips = [
      e.status === "booked" ? `<span class="tb-chip green">✓ Booked</span>` : "",
      e.status === "idea" ? `<span class="tb-chip amber">Idea</span>` : "",
      e.optional ? `<span class="tb-chip">Optional</span>` : "",
    ].join("");
    const links = (e.links || []).filter((l) => safeUrl(l.url)).map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label || hostOf(l.url))} ↗</a>`).join("");
    const cost = costText(plan, e);
    const hasPos = e.lat != null && e.lng != null;
    const mapBtn = hasPos ? `<button class="it-map no-print" data-map="${esc(e.id)}" aria-label="Show ${esc(e.title)} on map">🗺 Show on map</button>` : "";
    const mk = sugMarks(plan, e), rsvp = rsvpHtml(plan, e);
    const time = `<div class="it-time">${e.start ? `<b>${esc(U.fmtTime(e.start))}</b>${dur ? `<small>${esc(dur)}</small>` : ""}` : `<b class="any">Any time</b>`}</div>`;
    if (e.kind === "travel") {
      const mode = e.mode ? e.mode[0].toUpperCase() + e.mode.slice(1) : "Travel";
      return `<div class="it-row it-ev travel ${e.intercity ? "big" : ""} ${e.optional ? "opt" : ""}" data-ev="${esc(e.id)}" tabindex="0" role="button" aria-label="${esc(e.title)}">
        ${time}<div class="it-dot" style="--c:${esc(color)}">${icon}</div>
        <div class="it-card it-leg ${mk.cls}">
          <div class="it-leg-head"><span class="it-mode">${esc(mode)}</span><span class="it-title">${esc(e.title)}</span>${chips}${mk.badge}</div>
          ${e.from?.name || e.to?.name ? `<div class="it-leg-route">
            <div class="end"><b>${esc(U.fmtTime(e.start) || "")}</b><span>${esc(e.from?.name || e.location || "")}</span></div>
            <div class="line"><span>${esc(dur || "")}</span></div>
            <div class="end r"><b>${esc(U.fmtTime(e.end) || "")}</b><span>${esc(e.to?.name || "")}</span></div></div>` : e.location ? `<div class="it-meta">📍 ${esc(e.location)}</div>` : ""}
          ${cost ? `<div class="it-meta">💵 ${esc(cost)}</div>` : ""}
          ${e.notes ? `<div class="it-notes">${esc(e.notes)}</div>` : ""}
          ${links ? `<div class="it-links">${links}</div>` : ""}
          ${rsvp ? `<div class="it-rsvp-line">${rsvp}</div>` : ""}
        </div>${mapBtn}</div>`;
    }
    return `<div class="it-row it-ev kind-${esc(e.kind)} ${e.optional ? "opt" : ""}" data-ev="${esc(e.id)}" tabindex="0" role="button" aria-label="${esc(e.title)}">
      ${time}<div class="it-dot" style="--c:${esc(color)}">${icon}</div>
      <div class="it-card ${mk.cls}">
        <div class="it-title">${esc(e.title)} ${chips}${mk.badge}</div>
        ${e.location && e.location !== e.title || cost ? `<div class="it-meta">${e.location && e.location !== e.title ? `<span>📍 ${esc(e.location)}</span>` : ""}${cost ? `<span>💵 ${esc(cost)}</span>` : ""}</div>` : ""}
        ${e.notes ? `<div class="it-notes">${esc(e.notes)}</div>` : ""}
        ${links ? `<div class="it-links">${links}</div>` : ""}
        ${rsvp ? `<div class="it-rsvp-line">${rsvp}</div>` : ""}
      </div>${mapBtn}</div>`;
  }

  const fmtGap = (m) => { const h = Math.floor(m / 60), r = m % 60; return h ? (r ? `${h}h ${r}m` : `${h}h`) : `${r}m`; };

  function autoSummary(plan, evs) {
    if (!evs.length) return "";
    const c = (k) => evs.filter((e) => e.kind === k).length;
    const acts = evs.filter((e) => !["meal", "travel", "lodging", "note", "free"].includes(e.kind)).length;
    const parts = [];
    if (acts) parts.push(`${acts} ${acts === 1 ? "activity" : "activities"}`);
    if (c("meal")) parts.push(`${c("meal")} ${c("meal") === 1 ? "meal" : "meals"}`);
    const legs = evs.filter((e) => e.kind === "travel" && e.intercity);
    if (legs.length) parts.push(`travel to ${legs.map((l) => l.to?.name || l.title).join(", ")}`);
    else if (c("travel")) parts.push(`${c("travel")} transfer${c("travel") === 1 ? "" : "s"}`);
    let km = 0; const pts = evs.filter((e) => e.kind !== "travel" && e.lat != null && e.lng != null && e.start);
    for (let i = 1; i < pts.length; i++) { const d = U.km([pts[i - 1].lng, pts[i - 1].lat], [pts[i].lng, pts[i].lat]); if (d < 40) km += d; }
    let s = parts.length ? parts.join(", ").replace(/, ([^,]*)$/, " and $1") : `${evs.length} item${evs.length === 1 ? "" : "s"}`;
    s = s[0].toUpperCase() + s.slice(1);
    const timed = evs.filter((e) => e.start);
    if (timed.length) s += `, from ${U.fmtTime(timed[0].start)} to ${U.fmtTime(timed.reduce((a, e) => (U.toMin(e.end || e.start) > U.toMin(a) ? e.end || e.start : a), timed[0].start))}`;
    if (km >= 0.5) s += `. About ${km < 10 ? km.toFixed(1) : Math.round(km)} km between stops`;
    return s + ".";
  }

  function dayHtml(plan, d, i) {
    const stay = Q.stayForDate(plan, d), evs = Q.eventsOn(plan, d);
    const g = stay ? App.data.guideFor(stay) : null;
    // Only show the guide's day summary when this day actually follows the guide's schedule; otherwise the
    // auto summary describes the user's own plan (avoids contradicting a simpler, user-chosen plan).
    const usesGuide = Q.eventsOn(plan, d).some((e) => e.ref?.guide);
    const gd = usesGuide ? guideDay(plan, d) : null;
    const weather = weatherText(g?.weather);
    let chapter = "";
    plan.stays.forEach((s) => { if (s.checkin === d || (i === 0 && s.checkin < d && s.checkout > d)) chapter += stopIntroHtml(plan, s); });
    const timed = evs.filter((e) => e.start), anyTime = evs.filter((e) => !e.start);
    // Build the timeline: events + check-out before the first intercity leg, check-in after the last one.
    const rows = timed.map((e) => ({ type: "ev", e }));
    const legIdx = rows.map((r, k) => (r.e.kind === "travel" && r.e.intercity ? k : -1)).filter((k) => k >= 0);
    const outs = plan.stays.filter((s) => s.checkout === d), ins = plan.stays.filter((s) => s.checkin === d);
    const lodgingIdx = (re) => rows.findIndex((r) => r.e.kind === "lodging" && re.test(r.e.title || ""));
    let inPos = lodgingIdx(/check.?in|drop (bags|luggage)/i);
    if (inPos < 0 && legIdx.length) { inPos = legIdx.at(-1) + 1; while (rows[inPos]?.e.kind === "travel") inPos++; }
    if (inPos < 0) { const k = rows.findIndex((r) => U.toMin(r.e.start) >= 15 * 60); inPos = k < 0 ? rows.length : k; }
    let outPos = lodgingIdx(/check.?out/i);
    if (outPos >= 0) outPos++; else outPos = legIdx.length ? legIdx[0] : 0;
    if (outPos > inPos) outPos = inPos;
    ins.slice().reverse().forEach((s) => rows.splice(inPos, 0, { type: "in", s }));
    outs.slice().reverse().forEach((s) => rows.splice(Math.min(outPos, rows.length), 0, { type: "out", s }));
    let html = "", maxEnd = null;
    rows.forEach((r) => {
      if (r.type !== "ev") { html += hotelMarker(plan, r.s, r.type); return; }
      const st = U.toMin(r.e.start), en = U.toMin(r.e.end) ?? st + 60;
      if (maxEnd != null && st - maxEnd > 120) html += `<div class="it-row it-gap"><div class="it-time"></div><div class="it-dot gap">☕</div><div class="it-gap-txt">Free time · ${fmtGap(st - maxEnd)}<button class="it-link no-print" data-act="add" data-date="${d}" data-start="${U.toHHMM(maxEnd)}">＋ Fill it</button></div></div>`;
      html += evHtml(plan, r.e);
      maxEnd = Math.max(maxEnd ?? 0, en);
    });
    const total = evs.reduce((a, e) => a + costOf(plan, e), 0);
    const summary = gd?.day?.summary || autoSummary(plan, evs);
    const title = gd?.day?.title || "";
    const empty = !evs.length;
    return `${chapter}<section class="it-day" id="it-day-${d}" data-day="${d}" style="--c:${esc(stay?.color || "#80868b")}">
      <div class="it-day-head"><div class="it-day-n">Day ${i + 1}</div>
        <div class="it-day-h"><h3>${esc(U.fmtDayLong(d))}${d === U.today() ? ` <span class="tb-chip blue">Today</span>` : ""}</h3>
        <div class="it-day-meta">${stay ? `<span class="it-staytag"><i></i>${esc(stay.name)}</span>` : ""}${weather ? `<span>${esc(weather)}</span>` : ""}${total ? `<span>💵 ≈ ${U.money(total)}</span>` : ""}</div></div></div>
      ${summary || title ? `<div class="it-summary">${title ? `<b>${esc(title)}</b>` : ""}${summary ? `<p>${esc(summary)}</p>` : ""}${gd ? `<a class="no-print" href="#/guides/${encodeURIComponent(plan.stays.find((s) => s.dataKey === gd.key)?.id || gd.key)}">From the ${esc(gd.guide.city || "city")} guide</a>` : ""}</div>` : ""}
      ${anyTime.length ? `<div class="it-anytime"><div class="it-anytime-h">Any time today</div>${anyTime.map((e) => evHtml(plan, e)).join("")}</div>` : ""}
      <div class="it-timeline">${html}${empty ? `<div class="it-day-empty">Nothing planned yet.${App.scheduler?.open ? ` <button class="it-link no-print" data-act="generate" data-date="${d}">✨ Generate ideas</button>` : ""}</div>` : ""}</div>
      ${sugBlockHtml(plan, d)}
      <div class="it-day-foot no-print"><button class="it-add" data-act="add" data-date="${d}">${G()?.suggestMode?.(plan.id) ? `💡 Suggest for ${esc(U.fmtDay(d))}` : `＋ Add to ${esc(U.fmtDay(d))}`}</button>${total ? `<span class="tb-muted tb-small">Day total ≈ ${U.money(total)} for ${plan.people}</span>` : ""}</div>
    </section>`;
  }

  function unschedHtml(plan) {
    const list = Q.unscheduled(plan);
    if (!list.length) return "";
    return `<section class="it-day" id="it-ideas" style="--c:#80868b"><div class="it-day-head"><div class="it-day-n">Ideas</div><div class="it-day-h"><h3>Not scheduled yet</h3><div class="it-day-meta"><span>${list.length} idea${list.length === 1 ? "" : "s"} waiting for a day</span></div></div></div>
      <div class="it-timeline">${list.map((e) => evHtml(plan, e)).join("")}</div></section>`;
  }

  // ───────────── Scroll handling ─────────────
  function scrollToDay(d, smooth = true) {
    const el = $(`#it-day-${CSS.escape(d)}`, root);
    if (!el) return false;
    const chapter = el.previousElementSibling?.classList.contains("it-chapter") ? el.previousElementSibling : null;
    root.scrollTo({ top: topIn(root, chapter || el) - 8, behavior: smooth ? "smooth" : "auto" });
    return true;
  }
  function focusEvent(id) {
    const el = $(`[data-ev="${CSS.escape(id)}"]`, root);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
  }
  function spy() {
    cancelAnimationFrame(spyRaf);
    spyRaf = requestAnimationFrame(() => {
      if (!tocEl || !tocEl.isConnected) return;
      const y = root.scrollTop + 120; let cur = null;
      for (const s of $$(".it-day[data-day]", root)) { if (topIn(root, s) <= y) cur = s.dataset.day; else break; }
      cur = cur || $(".it-day[data-day]", root)?.dataset.day;
      const prev = $(".it-toc-day.on", tocEl);
      if (prev?.dataset.day === cur) return;
      prev?.classList.remove("on");
      const a = $(`.it-toc-day[data-day="${cur}"]`, tocEl);
      if (a) {
        a.classList.add("on");
        // keep active entry visible inside the TOC (vertical on desktop, horizontal strip on phones)
        const tr = tocEl.getBoundingClientRect(), ar = a.getBoundingClientRect();
        if (ar.top < tr.top || ar.bottom > tr.bottom) tocEl.scrollTop += ar.top - tr.top - tr.height / 2;
        if (ar.left < tr.left || ar.right > tr.right) tocEl.scrollLeft += ar.left - tr.left - tr.width / 2;
      }
    });
  }

  // ───────────── Interactions ─────────────
  function onClick(e) {
    const plan = current;
    const t = e.target;
    if (t.closest("a[target=_blank]")) return;
    const tocA = t.closest(".it-toc-day");
    if (tocA) { e.preventDefault(); App.router.replace("itinerary", tocA.dataset.day); scrollToDay(tocA.dataset.day); return; }
    const jump = t.closest("[data-jump-stay]");
    if (jump) { const el = $(`#it-stay-${CSS.escape(jump.dataset.jumpStay)}`, root); if (el) root.scrollTo({ top: topIn(root, el) - 8, behavior: "smooth" }); return; }
    const pick = t.closest("[data-pick]");
    if (pick) { App.router.go("map", "stay", pick.dataset.pick); return; }
    const mapB = t.closest("[data-map]");
    if (mapB) { const id = mapB.dataset.map; App.router.go("map"); setTimeout(() => App.emit("focus:event", { eventId: id }), 60); return; }
    const sa = t.closest("[data-sug-act]");
    if (sa && plan && G()) {
      const id = sa.dataset.sug, a = sa.dataset.sugAct, s = plan.suggestions?.find((x) => x.id === id); if (!s) return;
      const title = G().describe(plan, s).title, undo = { action: { label: "Undo", fn: () => App.store.undo() } };
      if (a === "vote") return G().vote(plan.id, id, 1);
      if (a === "discuss") return openSug(id, sa);
      if (a === "accept") return G().accept(plan.id, id) ? App.ui.toast(`Accepted: ${title}`, undo) : App.ui.toast("Couldn't apply this: the item may have been removed");
      if (a === "decline") { G().decline(plan.id, id); return App.ui.toast(`Not now: ${title}`, undo); }
      if (a === "withdraw") { G().withdraw(plan.id, id); return App.ui.toast("Suggestion withdrawn", undo); }
      return;
    }
    const so = t.closest("[data-sugopen]");
    if (so && plan && G()) {
      const list = tIdx[so.dataset.sugopen] || [];
      if (list.length === 1) return openSug(list[0].id, so);
      return App.ui.menu(so, [{ header: "Suggestions on this" }, ...list.map((s) => ({ icon: av(mem(plan, s.authorId), 20), label: G().describe(plan, s).title, sub: s.authorId === meId(plan) ? "You" : mem(plan, s.authorId)?.name, onClick: () => openSug(s.id, so) }))]);
    }
    const rv = t.closest("[data-rsvp-ev]");
    if (rv && plan && G()) return rsvpMenu(plan, rv.dataset.rsvpEv, rv);
    const act = t.closest("[data-act]");
    if (act) {
      const a = act.dataset.act;
      if (a === "new-plan") return App.editor?.newPlan ? App.editor.newPlan() : App.ui.toast("The plan wizard isn't available yet");
      if (!plan) return;
      if (a === "add-stop") return App.editor?.addStop ? App.editor.addStop(plan.id) : App.ui.toast("The stop editor isn't available yet");
      if (a === "add") { const d = act.dataset.date || plan.startDate; const st = act.dataset.start || null; return openEditor(plan, { date: d, start: st, end: st ? U.toHHMM(U.toMin(st) + 60) : null, stayId: Q.stayForDate(plan, d)?.id || null, kind: "activity" }); }
      if (a === "generate") return App.scheduler?.open?.(plan.id, { date: act.dataset.date || undefined, stayId: act.dataset.date ? Q.stayForDate(plan, act.dataset.date)?.id : undefined });
      if (a === "copy") { const txt = asText(plan); (navigator.clipboard?.writeText(txt) || Promise.reject()).then(() => App.ui.toast("Itinerary copied to clipboard"), () => App.ui.download(`${plan.name}.txt`, txt, "text/plain")); return; }
      if (a === "print") return window.print();
      if (a === "today") { scrollToDay(U.today()); return; }
      return;
    }
    const ev = t.closest("[data-ev]");
    if (ev && plan) { const evt = plan.events.find((x) => x.id === ev.dataset.ev); if (evt) openEditor(plan, evt); }
  }

  App.views.register("itinerary", {
    title: "Itinerary", icon: "🗒️", order: 3, key: "i",
    mount(el, plan) {
      root = el; el.classList.add("it-view");
      el.addEventListener("click", onClick);
      el.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-ev]")) { e.preventDefault(); e.target.click(); } });
      el.addEventListener("scroll", spy, { passive: true });
      App.on("group:mode", () => { if (current) render(App.store.active()); });
      App.on("focus:event", ({ eventId } = {}) => { if (!eventId) return; if (App.shell?.current === "itinerary") focusEvent(eventId); else pendingEvent = eventId; });
      render(plan, { keepScroll: false });
    },
    show(args, plan) {
      if (plan !== current) render(plan, { keepScroll: false });
      const d = args?.[0];
      requestAnimationFrame(() => {
        if (pendingEvent) { focusEvent(pendingEvent); pendingEvent = null; }
        else if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) scrollToDay(d, false);
        spy();
      });
    },
    hide() {},
    refresh(plan) { const switched = plan?.id !== current?.id; render(plan, { keepScroll: !switched }); if (switched && root) root.scrollTop = 0; },
  });

  App.itinerary = { asText, wiki, stayImage, hotelImage, guideDay, weatherText, firstSentences, fillWiki, costOf, safeUrl, hostOf, openEditor, topIn };
})();
