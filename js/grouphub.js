/* Tripboard Group hub: the place where a group decides together.
 *
 * Routes: #/group (= suggestions), #/group/suggestions[/<sugId>], #/group/compare, #/group/people, #/group/activity
 *
 * Public API (App.groupHub):
 *   suggestCard(plan, s, {compact}) → HTML string of a suggestion card (wire its buttons with wire(el))
 *   wire(el)                          → attaches delegated handlers for every suggestion card inside el (idempotent)
 *   openSuggestion(sugId, {anchor})   → popover with the compact card when anchor is given, otherwise navigates + highlights
 *   compose(planId, {type, targetId, date}) → "Suggest something" composer
 *   addPerson(planId) → Promise<member|null>, editPerson(planId, memberId) → Promise<member|null>
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, G = App.group, { $, $$, esc } = U;
  const ui = () => App.ui;

  // ───────────── View state (kept across re-renders) ─────────────
  const st = {
    el: null, visible: false, section: "suggestions", focusId: null,
    filter: null,                 // "vote" | "open" | "mine" | "decided" (null = smart default)
    groupBy: "person",            // "person" | "day" | "newest"
    actFilter: null,              // activity: memberId | null
    threads: new Set(),           // suggestion ids with expanded comments
    drafts: {},                   // comment drafts by suggestion id
  };

  // ───────────── Helpers ─────────────
  const plan = () => App.store.active();
  const S_ = (p, id) => (p?.suggestions || []).find((s) => s.id === id) || null;
  const isOpen = (s) => s.status === "open";
  const nameOf = (p, id) => G.member(p, id)?.name || "Someone";
  const colorOf = (p, id) => G.member(p, id)?.color || "#80868b";
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  function ago(iso) {
    if (!iso) return "";
    const t = new Date(iso).getTime(), d = (Date.now() - t) / 1000;
    if (isNaN(t)) return "";
    if (d < 0) return U.fmtDate(new Date(t).toISOString().slice(0, 10));
    if (d < 60) return "just now";
    if (d < 3600) return `${Math.floor(d / 60)}m ago`;
    if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
    if (d < 172800) return "yesterday";
    if (d < 7 * 86400) return `${Math.floor(d / 86400)} days ago`;
    return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  const fullTime = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
  const localDay = (iso) => U.iso(new Date(iso));
  function dayLabel(isoDay) {
    const today = U.today();
    if (isoDay === today) return "Today";
    if (isoDay === U.addDays(today, -1)) return "Yesterday";
    return U.fmtDayLong(isoDay);
  }
  const needsMyVote = (p, s, me) => isOpen(s) && s.authorId !== me && !(me in (s.votes || {}));
  const typeNoun = (s) => ({ add_event: "addition", edit_event: "change", remove_event: "removal", add_stop: "new stop", edit_stop: "stop change", remove_stop: "stop removal", hotel: "hotel", idea: "idea" }[s.type] || "suggestion");
  const verbFor = (s) => ({ add_event: "suggests adding", edit_event: "suggests a change", remove_event: "suggests removing", add_stop: "suggests a new stop", edit_stop: "suggests changing a stop", remove_stop: "suggests dropping a stop", hotel: "suggests a hotel", idea: "has an idea" }[s.type] || "suggests");

  // ───────────── Suggestion card ─────────────
  function eventRow(p, e, { cls = "", style = "" } = {}) {
    if (!e) return `<div class="gh-mini muted">This item is no longer in the plan.</div>`;
    const stay = e.stayId ? App.q.stay(p, e.stayId) : null;
    const date = e.date ? U.dt(e.date) : null;
    return `<div class="gh-mini ${cls}" style="${style}">
      <span class="gh-date" aria-hidden="true">${date ? `<small>${date.toLocaleDateString("en-US", { month: "short" })}</small><b>${date.getDate()}</b>` : "<small>No</small><b>–</b>"}</span>
      <span class="gh-mini-body">
        <span class="gh-mini-title">${U.eventIcon(e)} ${esc(e.title || "Untitled")}</span>
        <span class="gh-mini-sub">${esc([e.date ? U.fmtDay(e.date) : "Unscheduled", e.date ? U.fmtTimeRange(e.start, e.end) : null, e.location || stay?.name].filter(Boolean).join(" · "))}${e.cost?.usd ? ` · ${U.money(e.cost.usd)}${e.cost.perPerson ? " pp" : ""}` : ""}</span>
      </span></div>`;
  }
  function stayRow(p, x, { cls = "" } = {}) {
    if (!x) return `<div class="gh-mini muted">This stop is no longer in the plan.</div>`;
    return `<div class="gh-mini ${cls}"><span class="gh-date" aria-hidden="true">📍</span><span class="gh-mini-body"><span class="gh-mini-title">${esc(x.name || "Stop")}</span>
      <span class="gh-mini-sub">${esc(x.checkin ? U.fmtRange(x.checkin, x.checkout) + ` · ${plural(App.q.nights(x), "night")}` : "No dates yet")}</span></span></div>`;
  }
  function changeBlock(p, s, d) {
    const data = s.data || {}, before = s.before || {};
    const author = G.member(p, s.authorId);
    const ghost = `--c:${author?.color || "#1a73e8"}`;
    switch (s.type) {
      case "add_event": return eventRow(p, data, { cls: "gp-ghost gh-ghost", style: ghost });
      case "remove_event": { const cur = p.events.find((e) => e.id === s.targetId) || (s.before?.title ? s.before : null); return eventRow(p, cur, { cls: "gh-removing" }); }
      case "edit_event": case "edit_stop": {
        const cur = s.type === "edit_event" ? p.events.find((e) => e.id === s.targetId) || before : p.stays.find((x) => x.id === s.targetId) || before;
        const head = s.type === "edit_event" ? eventRow(p, cur) : stayRow(p, cur);
        const diff = d.diff.filter((x) => x.label !== "optional");
        const rows = diff.length ? diff.map((x) => `<div class="gh-diff-row"><span class="lb">${esc(x.label)}</span><span class="from"><s>${esc(x.from)}</s></span><span class="arrow" aria-hidden="true">→</span><span class="to" style="${ghost}"><b>${esc(x.to)}</b></span></div>`).join("")
          : data.optional === false && before.optional ? "" : `<div class="gh-diff-row"><span class="lb">Details</span><span class="to">Updated details</span></div>`;
        const extra = s.type === "edit_event" && data.optional === false && before.optional ? `<div class="gh-diff-row"><span class="lb">Plan</span><span class="from"><s>Optional / backup</s></span><span class="arrow" aria-hidden="true">→</span><span class="to" style="${ghost}"><b>Definitely doing it</b></span></div>` : "";
        return `${head}<div class="gh-diff" aria-label="What changes">${rows}${extra}</div>`;
      }
      case "add_stop": return stayRow(p, data, { cls: "gp-ghost gh-ghost" });
      case "remove_stop": return stayRow(p, p.stays.find((x) => x.id === s.targetId) || before, { cls: "gh-removing" });
      case "hotel": {
        const stay = p.stays.find((x) => x.id === s.targetId) || before;
        const h = data && data.name ? data : null, img = h?.images?.[0];
        const cur = stay?.hotel?.name && stay.hotel.name !== h?.name ? stay.hotel.name : null;
        return `<div class="gh-hotel ${h ? "gp-ghost gh-ghost" : "gh-removing"}" style="${ghost}">
          ${img ? `<img src="${esc(img)}" alt="" loading="lazy" onerror="this.remove()">` : `<span class="gh-hotel-ph" aria-hidden="true">🏨</span>`}
          <span class="gh-mini-body"><span class="gh-mini-title">${esc(h ? h.name : "No hotel")}</span>
            <span class="gh-mini-sub">${esc(stay?.name || "")}${h?.pn != null ? ` · ${U.money(h.pn)}/night` : ""}${h?.total != null ? ` · ${U.money(h.total)} total` : ""}${h?.stars ? ` · ${"★".repeat(Math.round(h.stars))}` : ""}</span>
            ${cur ? `<span class="gh-mini-sub">Instead of <s>${esc(cur)}</s></span>` : ""}</span></div>`;
      }
      case "idea": return "";
      default: return "";
    }
  }
  function voteRow(p, s, me) {
    const t = G.tally(p, s);
    const ups = Object.keys(s.votes || {}).filter((k) => s.votes[k] > 0), downs = Object.keys(s.votes || {}).filter((k) => s.votes[k] < 0);
    const mine = s.votes?.[me] || 0, open = isOpen(s);
    const names = (ids) => ids.map((id) => nameOf(p, id)).join(", ");
    const pct = Math.round((t.up / t.members) * 100);
    const status = t.majority ? `<span class="tb-chip green" title="More than half the group agrees">✓ Majority agrees</span>`
      : t.against ? `<span class="tb-chip red" title="Half or more of the group disagrees">Most disagree</span>` : "";
    return `<div class="gh-votes" role="group" aria-label="Votes">
      <button class="gh-vote up ${mine > 0 ? "on" : ""}" data-act="up" aria-pressed="${mine > 0}" ${open ? "" : "disabled"} title="${ups.length ? "Agree: " + esc(names(ups)) : "Agree"}">
        <span aria-hidden="true">👍</span><b>${t.up}</b>${ups.length ? G.avatarStack(p, ups, 20, 4) : ""}<span class="sr">agree</span></button>
      <button class="gh-vote down ${mine < 0 ? "on" : ""}" data-act="down" aria-pressed="${mine < 0}" ${open ? "" : "disabled"} title="${downs.length ? "Disagree: " + esc(names(downs)) : "Disagree"}">
        <span aria-hidden="true">👎</span><b>${t.down}</b>${downs.length ? G.avatarStack(p, downs, 20, 4) : ""}<span class="sr">disagree</span></button>
      <span class="gh-progress" title="${t.up} of ${t.members} people agree${t.members - t.voters > 0 ? `; ${t.members - t.voters} haven't voted` : ""}">
        <span class="bar"><i style="width:${pct}%"></i></span>${t.up} of ${t.members} agree</span>
      ${status}
    </div>`;
  }
  function commentsBlock(p, s, me, compact) {
    const n = s.comments?.length || 0, open = st.threads.has(s.id) && !compact;
    if (compact) return n ? `<button class="gh-link" data-act="openfull">💬 ${plural(n, "comment")}</button>` : "";
    const meM = G.member(p, me);
    return `<div class="gh-comments ${open ? "open" : ""}">
      <button class="gh-link" data-act="thread" aria-expanded="${open}">💬 ${n ? plural(n, "comment") : "Comment"}${n && !open ? ` <span class="gh-last">· ${esc(nameOf(p, s.comments[n - 1].authorId))}: “${esc(trunc(s.comments[n - 1].text, 48))}”</span>` : ""}</button>
      ${open ? `<div class="gh-thread">
        ${(s.comments || []).map((c) => { const m = G.member(p, c.authorId); return `<div class="gh-cmt" style="--c:${m?.color || "#80868b"}">${G.avatar(m, 26)}<div><div class="gh-cmt-head"><b>${esc(m?.name || "Someone")}</b>${c.authorId === s.authorId ? `<span class="gh-tag">author</span>` : ""}<time title="${esc(fullTime(c.at))}">${esc(ago(c.at))}</time></div><div class="gh-cmt-text">${esc(c.text)}</div></div></div>`; }).join("")}
        <form class="gh-cmt-form" data-act-form="comment">${G.avatar(meM, 26)}<input class="tb-input" name="c" placeholder="Reply as ${esc(meM?.name || "you")}…" aria-label="Write a comment" value="${esc(st.drafts[s.id] || "")}" maxlength="500" autocomplete="off"><button class="tb-btn sm primary" type="submit">Send</button></form>
      </div>` : ""}
    </div>`;
  }
  const trunc = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);

  function suggestCard(p, s, { compact = false } = {}) {
    if (!p || !s) return "";
    const me = G.meId(p), author = G.member(p, s.authorId), d = G.describe(p, s);
    const mineS = s.authorId === me, open = isOpen(s), t = G.tally(p, s);
    const canCal = !!d.date && /event/.test(s.type), canMap = d.lat != null || (s.targetId && /event|hotel|stop/.test(s.type) && s.type !== "remove_stop");
    const needVote = needsMyVote(p, s, me);
    const resolver = G.member(p, s.resolvedBy);
    const decided = !open ? `<div class="gh-decided ${s.status}">${{ accepted: "✅ Accepted", declined: "✖︎ Not now", withdrawn: "↩︎ Withdrawn" }[s.status] || s.status}${resolver ? ` by ${resolver.id === me ? "you" : esc(resolver.name)}` : ""}${s.resolvedAt ? ` · <time title="${esc(fullTime(s.resolvedAt))}">${esc(ago(s.resolvedAt))}</time>` : ""}</div>` : "";
    const actions = [];
    if (open) {
      actions.push(`<button class="tb-btn sm ${t.majority ? "primary" : ""} gh-accept" data-act="accept" title="Apply this ${esc(typeNoun(s))} to the plan">✓ Accept</button>`);
      actions.push(`<button class="tb-btn sm" data-act="decline" title="Close this suggestion without changing the plan">Not now</button>`);
    } else if (s.status !== "accepted") actions.push(`<button class="tb-btn sm" data-act="reopen">Reopen</button>`);
    if (canCal) actions.push(`<button class="tb-btn sm ghost" data-act="cal" title="Show on calendar">📅<span class="lbl"> Calendar</span></button>`);
    if (canMap) actions.push(`<button class="tb-btn sm ghost" data-act="map" title="Show on map">🗺️<span class="lbl"> Map</span></button>`);
    if (open && mineS && !compact) {
      actions.push(`<span class="gh-gap"></span><button class="tb-btn sm ghost" data-act="edit">✎ Edit</button>`);
      actions.push(`<button class="tb-btn sm ghost gh-danger" data-act="withdraw">Withdraw</button>`);
    }
    if (compact) actions.push(`<span class="gh-gap"></span><button class="tb-btn sm ghost" data-act="openfull" title="Open in the Group view">Open ↗</button>`);
    return `<article class="gh-card ${compact ? "compact" : ""} ${open ? "" : "done " + s.status} ${needVote ? "needs" : ""}" data-sug="${esc(s.id)}" data-plan="${esc(p.id)}" style="--c:${author?.color || "#80868b"}" aria-label="${esc(nameOf(p, s.authorId) + " " + verbFor(s) + ": " + d.title)}">
      <header class="gh-card-head">
        ${G.avatar(author, compact ? 24 : 28)}
        <span class="who"><b>${esc(mineS ? "You" : author?.name || "Someone")}</b> ${esc(mineS ? verbFor(s).replace(/^suggests/, "suggested").replace(/^has an/, "had an") : verbFor(s))}</span>
        <time title="${esc(fullTime(s.createdAt))}">${esc(ago(s.createdAt))}</time>
        ${needVote ? `<span class="tb-chip amber gh-need">Needs your vote</span>` : ""}
      </header>
      <h3 class="gh-title"><span class="gh-ic" aria-hidden="true">${esc(d.icon)}</span>${esc(d.title)}</h3>
      ${(() => { const cb = changeBlock(p, s, d); return cb ? `<div class="gh-change">${cb}</div>` : ""; })()}
      ${s.message && s.type !== "idea" || (s.type === "idea" && s.message) ? `<blockquote class="gh-why">${esc(s.message)}</blockquote>` : ""}
      ${voteRow(p, s, me)}
      ${decided}
      ${commentsBlock(p, s, me, compact)}
      <footer class="gh-actions">${actions.join("")}</footer>
    </article>`;
  }

  // ───────────── Card actions (delegated) ─────────────
  function wire(root) {
    if (!root || root._ghWired) return root;
    root._ghWired = true;
    root.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]"); if (!b || !root.contains(b)) return;
      const card = b.closest("[data-sug]"); if (!card) return;
      e.preventDefault();
      act(b.dataset.act, card.dataset.plan, card.dataset.sug, b, card);
    });
    root.addEventListener("submit", (e) => {
      const f = e.target.closest("[data-act-form]"); if (!f) return;
      e.preventDefault();
      const card = f.closest("[data-sug]"), input = f.querySelector("input");
      const text = input.value.trim(); if (!text) { input.focus(); return; }
      st.drafts[card.dataset.sug] = ""; st.threads.add(card.dataset.sug); st.refocus = card.dataset.sug;
      G.comment(card.dataset.plan, card.dataset.sug, text);
    });
    root.addEventListener("input", (e) => { const f = e.target.closest("[data-act-form]"); if (f) st.drafts[f.closest("[data-sug]").dataset.sug] = e.target.value; });
    root.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && e.target.closest("[data-act-form]")) { const id = e.target.closest("[data-sug]").dataset.sug; st.threads.delete(id); rerender(); }
    });
    return root;
  }

  async function act(what, planId, sugId, btn, card) {
    const p = App.store.get(planId), s = S_(p, sugId); if (!p || !s) return;
    const d = G.describe(p, s);
    switch (what) {
      case "up": G.vote(planId, sugId, 1); break;
      case "down": G.vote(planId, sugId, -1); break;
      case "thread": st.threads.has(sugId) ? st.threads.delete(sugId) : (st.threads.add(sugId), st.refocus = sugId); rerender(); break;
      case "accept": {
        ui().closePopover?.();
        const ok = G.accept(planId, sugId);
        if (ok) ui().toast(`Accepted: ${d.title}`, { action: { label: "Undo", fn: () => App.store.undo() } });
        else ui().toast("Couldn't apply this: the item it changes is no longer in the plan.");
        break;
      }
      case "decline": G.decline(planId, sugId); ui().toast(`Not now: ${d.title}`, { action: { label: "Undo", fn: () => App.store.undo() } }); break;
      case "withdraw": G.withdraw(planId, sugId); ui().toast("Suggestion withdrawn", { action: { label: "Undo", fn: () => App.store.undo() } }); break;
      case "reopen": G.reopen(planId, sugId); ui().toast("Reopened for voting"); break;
      case "edit": ui().closePopover?.(); editSuggestion(planId, sugId); break;
      case "openfull": ui().closePopover?.(); st.threads.add(sugId); App.router.go("group", "suggestions", sugId); break;
      case "cal": {
        ui().closePopover?.();
        const evId = s.type === "add_event" || s.type === "edit_event" ? (isOpen(s) ? "sug:" + s.id : s.targetId) : s.targetId;
        App.router.go("calendar", "day", d.date);
        if (evId) setTimeout(() => App.emit("focus:event", { eventId: evId }), 60);
        break;
      }
      case "map": {
        ui().closePopover?.();
        if (s.type === "hotel" || /stop/.test(s.type)) { if (s.targetId) { App.router.go("map", "stay", s.targetId); break; } }
        App.router.go("map");
        setTimeout(() => {
          if (d.lat != null && d.lng != null) App.emit("focus:place", { lng: d.lng, lat: d.lat, name: d.title, zoom: 15 });
          else if (s.targetId) App.emit("focus:event", { eventId: s.targetId });
        }, 80);
        break;
      }
    }
  }

  /** Author edits their own open suggestion. */
  async function editSuggestion(planId, sugId) {
    const p = App.store.get(planId), s = S_(p, sugId); if (!p || !s) return;
    if ((s.type === "add_event" || s.type === "edit_event") && App.editor?.openEvent) {
      // The editor edits suggestions natively when given a "sug:<id>" (author-only; others see it read-only).
      await App.editor.openEvent(planId, "sug:" + sugId);
      return;
    }
    // Other types: edit the reason (and the title for ideas)
    const isIdea = s.type === "idea";
    const body = U.h(`<div class="gh-form">
      ${isIdea ? `<label class="tb-field"><span>Your idea</span><input class="tb-input" name="t" value="${esc(s.data?.title || "")}" maxlength="140" autofocus></label>` : ""}
      <label class="tb-field"><span>Why? <em class="tb-muted">(helps the group decide)</em></span><textarea class="tb-textarea" name="m" rows="3" maxlength="600">${esc(s.message || "")}</textarea></label></div>`);
    ui().modal({ title: "Edit your suggestion", width: 480, body, actions: [{ label: "Cancel" }, { label: "Save", kind: "primary", onClick: () => {
      const patch = { message: $("[name=m]", body).value.trim() };
      if (isIdea) { const t = $("[name=t]", body).value.trim(); if (!t) { $("[name=t]", body).focus(); return false; } patch.data = { ...(s.data || {}), title: t }; }
      G.editSuggestion(planId, sugId, patch); ui().toast("Suggestion updated");
    } }] });
  }

  // ───────────── Popover / deep link ─────────────
  function openSuggestion(sugId, { anchor } = {}) {
    const p = plan(); const s = S_(p, sugId);
    if (!s) { ui().toast("That suggestion isn't in this plan"); return null; }
    if (!(anchor instanceof Element)) { st.threads.add(sugId); App.router.go("group", "suggestions", sugId); return null; }
    const host = U.h(`<div class="gh-pop-inner"></div>`);
    const draw = () => { const pp = plan(), ss = S_(pp, sugId); if (!ss) { pop.close(); return; } host.innerHTML = suggestCard(pp, ss, { compact: true }); };
    wire(host);
    let off = null;
    const pop = ui().popover(anchor, host, { placement: "auto", className: "gh-pop", onClose: () => off?.() });
    off = App.on("plan:changed", () => draw());
    draw();
    return pop;
  }

  // ───────────── View shell ─────────────
  const SECTIONS = [
    { id: "suggestions", label: "Suggestions", icon: "💡" },
    { id: "compare", label: "Compare versions", icon: "🔀" },
    { id: "people", label: "People", icon: "👥" },
    { id: "activity", label: "Activity", icon: "🕒" },
  ];

  function mount(el) {
    st.el = el;
    el.classList.add("gh-view");
    el.innerHTML = `<div class="gh"><header class="gh-head"></header><div class="gh-body"><nav class="gh-nav" aria-label="Group sections"></nav><div class="gh-main" tabindex="-1"></div></div></div>`;
    wire($(".gh-main", el));
    $(".gh-head", el).addEventListener("click", onHeadClick);
  }
  function show(args = []) {
    st.visible = true;
    let [sec, id] = args;
    if (!sec || !SECTIONS.some((x) => x.id === sec)) sec = "suggestions";
    const changed = st.section !== sec;
    st.section = sec;
    st.focusId = sec === "suggestions" && id ? id : null;
    if (st.focusId) {
      const s = S_(plan(), st.focusId);
      if (s) { st.threads.add(s.id); const me = G.meId(plan()); if (!matchesFilter(plan(), s, me, currentFilter(plan()))) st.filter = isOpen(s) ? (s.authorId === me ? "mine" : "open") : "decided"; }
    }
    render();
    if (changed && !st.focusId) st.el.scrollTop = 0;
  }
  function hide() { st.visible = false; }
  function refresh() { if (st.visible) rerender(); else st.dirty = true; }
  function rerender() { if (!st.el) return; render({ keepScroll: true }); }

  function render({ keepScroll = false } = {}) {
    const el = st.el; if (!el) return;
    const p = plan();
    const main = $(".gh-main", el), top = el.scrollTop;
    const active = document.activeElement, activeSel = active && main.contains(active) ? selectorFor(active) : null;
    if (!p) {
      $(".gh-head", el).innerHTML = "";
      $(".gh-nav", el).innerHTML = "";
      main.innerHTML = `<div class="tb-empty"><div class="big">🧭</div><h3>No trip yet</h3><p class="tb-muted">Create a plan first. Then invite your friends, suggest things and decide together here.</p><button class="tb-btn primary" data-new>Create a plan</button></div>`;
      $("[data-new]", main).onclick = () => App.editor?.newPlan?.();
      return;
    }
    renderHead(p);
    renderNav(p);
    const sec = st.section;
    if (sec === "suggestions") main.innerHTML = suggestionsHTML(p);
    else if (sec === "people") main.innerHTML = peopleHTML(p);
    else if (sec === "activity") main.innerHTML = activityHTML(p);
    else if (sec === "compare") renderCompare(p, main);
    bindSection(p, main);
    if (keepScroll) el.scrollTop = top;
    if (activeSel) { const n = $(activeSel, main); if (n) { n.focus({ preventScroll: true }); if (n.setSelectionRange && n.value) n.setSelectionRange(n.value.length, n.value.length); } }
    if (st.refocus) { const inp = $(`[data-sug="${CSS.escape(st.refocus)}"] .gh-cmt-form input`, main); st.refocus = null; inp?.focus({ preventScroll: false }); }
    if (st.focusId) {
      const id = st.focusId; st.focusId = null;
      const card = $(`.gh-card[data-sug="${CSS.escape(id)}"]`, main);
      if (card) requestAnimationFrame(() => { card.scrollIntoView({ block: "center", behavior: "smooth" }); card.classList.remove("flash"); void card.offsetWidth; card.classList.add("flash"); card.setAttribute("tabindex", "-1"); card.focus({ preventScroll: true }); });
    }
  }
  function selectorFor(n) {
    const card = n.closest("[data-sug]");
    if (card && n.matches(".gh-cmt-form input")) return `[data-sug="${CSS.escape(card.dataset.sug)}"] .gh-cmt-form input`;
    if (card && n.dataset.act) return `[data-sug="${CSS.escape(card.dataset.sug)}"] [data-act="${n.dataset.act}"]`;
    if (n.dataset.filter) return `[data-filter="${n.dataset.filter}"]`;
    if (n.dataset.group) return `[data-group="${n.dataset.group}"]`;
    if (n.dataset.actor !== undefined) return `[data-actor="${CSS.escape(n.dataset.actor)}"]`;
    return null;
  }

  function renderHead(p) {
    const me = G.me(p), ms = G.members(p);
    $(".gh-head", st.el).innerHTML = `
      <div class="gh-head-main">
        <button class="gh-group-stack" data-h="people" title="${esc(ms.map((m) => m.name).join(", "))}" aria-label="People in this group">${G.avatarStack(p, ms.map((m) => m.id), 34, 6)}</button>
        <div class="gh-head-txt">
          <h1>${esc(p.emoji || "🧳")} ${esc(p.name)}</h1>
          <p class="tb-muted">${esc(plural(ms.length, "person", "people"))} planning together${p.variantOf ? ` · <span class="tb-chip purple">Alternative version</span>` : ""}</p>
        </div>
      </div>
      <div class="gh-head-actions">
        <button class="gh-you" data-h="me" aria-haspopup="menu" title="Switch who you're planning as" style="--c:${me?.color || "#1a73e8"}">${G.avatar(me, 26)}<span>You are <b>${esc(me?.name || "Me")}</b></span><span class="caret" aria-hidden="true">▾</span></button>
        <button class="tb-btn primary gh-suggest-btn" data-h="compose"><span aria-hidden="true">＋</span> Suggest something</button>
      </div>`;
  }
  function onHeadClick(e) {
    const b = e.target.closest("[data-h]"); if (!b) return;
    const p = plan(); if (!p) return;
    if (b.dataset.h === "people") App.router.go("group", "people");
    if (b.dataset.h === "compose") compose(p.id);
    if (b.dataset.h === "me") personMenu(b, p);
  }
  function personMenu(anchor, p) {
    const me = G.meId(p);
    const items = [{ header: "Plan as…" }];
    G.members(p).forEach((m) => items.push({ icon: G.avatar(m, 22), label: m.name, sub: m.role === "organizer" ? "Organizer" : "", active: m.id === me, onClick: () => { if (m.id !== me) { G.setMe(p.id, m.id); ui().toast(`You're now planning as ${m.name}`); } } }));
    items.push({ divider: true }, { icon: "＋", label: "Add a person…", onClick: () => addPerson(p.id) });
    ui().menu(anchor, items);
  }
  function renderNav(p) {
    const me = G.meId(p), open = G.open(p).length, need = G.open(p).filter((s) => needsMyVote(p, s, me)).length;
    const counts = { suggestions: open, people: G.members(p).length, compare: G.family(p).length > 1 ? G.family(p).length : 0, activity: 0 };
    $(".gh-nav", st.el).innerHTML = SECTIONS.map((x) => `<a href="#/group/${x.id}" class="gh-nav-item ${st.section === x.id ? "on" : ""}" ${st.section === x.id ? 'aria-current="page"' : ""}>
      <span class="ic" aria-hidden="true">${x.icon}</span><span class="lb">${x.label}</span>
      ${x.id === "suggestions" && need ? `<span class="gh-count hot" title="${need} need your vote">${need}</span>` : counts[x.id] ? `<span class="gh-count">${counts[x.id]}</span>` : ""}</a>`).join("");
  }

  // ───────────── Suggestions section ─────────────
  const FILTERS = [["vote", "Needs your vote"], ["open", "Open"], ["mine", "Yours"], ["decided", "Decided"]];
  function matchesFilter(p, s, me, f) {
    if (f === "vote") return needsMyVote(p, s, me);
    if (f === "open") return isOpen(s);
    if (f === "mine") return s.authorId === me && s.status !== "withdrawn";
    if (f === "decided") return s.status === "accepted" || s.status === "declined";
    return true;
  }
  function currentFilter(p) {
    if (st.filter) return st.filter;
    const me = G.meId(p);
    return G.open(p).some((s) => needsMyVote(p, s, me)) ? "vote" : "open";
  }
  function suggestionsHTML(p) {
    const me = G.meId(p), meM = G.me(p), all = p.suggestions || [], members = G.members(p);
    const f = currentFilter(p);
    const counts = Object.fromEntries(FILTERS.map(([k]) => [k, all.filter((s) => matchesFilter(p, s, me, k)).length]));
    const list = all.filter((s) => matchesFilter(p, s, me, f)).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    const openAll = G.open(p), ready = openAll.filter((s) => G.tally(p, s).majority);

    // A single friendly line that names the next action.
    let nudge = "";
    if (counts.vote) nudge = `<b>${esc(meM?.name || "Hi")}, ${plural(counts.vote, "suggestion")} ${counts.vote === 1 ? "is" : "are"} waiting for your vote.</b> Tap 👍 or 👎, it only takes a second.`;
    else if (ready.length) nudge = `<b>${plural(ready.length, "suggestion")} ${ready.length === 1 ? "has" : "have"} majority support.</b> Accept ${ready.length === 1 ? "it" : "them"} to add ${ready.length === 1 ? "it" : "them"} to the plan.`;
    else if (openAll.length) nudge = `<b>You're all caught up.</b> Waiting on the rest of the group to vote.`;

    const singleNudge = members.length < 2 ? `<div class="gh-callout">
        <span class="big" aria-hidden="true">👋</span><div><b>It's just you so far.</b><p class="tb-muted">Add the people you're travelling with. Everyone gets a color, so it's always clear who suggested what.</p></div>
        <button class="tb-btn primary sm" data-do="add-person">＋ Add people</button></div>` : "";

    if (!all.length) {
      return `${singleNudge}<div class="gh-empty">
        <div class="big" aria-hidden="true">🎉</div><h2>Nothing to decide right now</h2>
        <p class="tb-muted">Suggestions are how your group changes the plan together, without stepping on each other's toes.</p>
        <ol class="gh-steps">
          <li><span class="n">1</span><b>Suggest</b><small>Turn on Suggesting, then add, move or remove anything. It shows up dashed in your color.</small></li>
          <li><span class="n">2</span><b>Vote &amp; chat</b><small>Everyone votes 👍 / 👎 and comments right on the suggestion.</small></li>
          <li><span class="n">3</span><b>Decide</b><small>When the group agrees, accept it and the plan updates.</small></li>
        </ol>
        <div class="gh-empty-actions"><button class="tb-btn primary" data-do="start-suggesting">💡 Start suggesting</button><button class="tb-btn" data-do="compose">＋ Suggest something</button></div>
      </div>`;
    }

    const toolbar = `<div class="gh-toolbar">
      <div class="gh-seg" role="group" aria-label="Show">${FILTERS.map(([k, l]) => `<button data-filter="${k}" class="${f === k ? "on" : ""}" aria-pressed="${f === k}">${l}${counts[k] ? ` <span class="n ${k === "vote" ? "hot" : ""}">${counts[k]}</span>` : ""}</button>`).join("")}</div>
      <label class="gh-groupby"><span>Group by</span><span class="gh-seg small" role="group" aria-label="Group by">${[["person", "Person"], ["day", "Day"], ["newest", "Newest"]].map(([k, l]) => `<button data-group="${k}" class="${st.groupBy === k ? "on" : ""}" aria-pressed="${st.groupBy === k}">${l}</button>`).join("")}</span></label>
    </div>`;

    let body = "";
    if (!list.length) body = emptyFilter(p, f, counts);
    else if (st.groupBy === "person") body = byPerson(p, list, me, f);
    else if (st.groupBy === "day") body = byDay(p, list);
    else body = `<div class="gh-cards">${list.map((s) => suggestCard(p, s)).join("")}</div>`;

    return `${singleNudge}${nudge ? `<p class="gh-nudge">${nudge}</p>` : ""}${toolbar}${body}`;
  }
  function emptyFilter(p, f, counts) {
    const msg = {
      vote: ["🙌", "You've voted on everything", counts.open ? `There ${counts.open === 1 ? "is" : "are"} still ${plural(counts.open, "open suggestion")} waiting on others.` : "Nothing is waiting for you."],
      open: ["🎉", "Nothing to decide right now", "Every suggestion has been decided. Suggest something new whenever you like."],
      mine: ["✍️", "You haven't suggested anything yet", "Got an idea? Suggest it and the group can vote."],
      decided: ["🗳️", "Nothing decided yet", "Accepted and declined suggestions will show up here."],
    }[f];
    const btn = f === "vote" && counts.open ? `<button class="tb-btn" data-filter="open">See open suggestions</button>` : f === "mine" || f === "open" ? `<button class="tb-btn primary" data-do="compose">＋ Suggest something</button>` : "";
    return `<div class="gh-empty small"><div class="big" aria-hidden="true">${msg[0]}</div><h2>${msg[1]}</h2><p class="tb-muted">${esc(msg[2])}</p>${btn}</div>`;
  }
  function byPerson(p, list, me, f) {
    const members = [...G.members(p)].sort((a, b) => (a.id === me ? -1 : b.id === me ? 1 : 0));
    const lanes = members.map((m) => ({ m, items: list.filter((s) => s.authorId === m.id) }));
    const orphans = list.filter((s) => !G.member(p, s.authorId));
    const quiet = lanes.filter((l) => !l.items.length && l.m.id !== me && f !== "mine").map((l) => l.m);
    return lanes.filter((l) => l.items.length).map(({ m, items }) => `<section class="gh-lane" style="--c:${m.color}" aria-label="${esc(m.id === me ? "Your suggestions" : m.name + "'s suggestions")}">
        <header class="gh-lane-head">${G.avatar(m, 30)}<h2>${m.id === me ? "Your suggestions" : `${esc(m.name)}'s suggestions`}</h2>${m.role === "organizer" ? `<span class="gh-tag">organizer</span>` : ""}<span class="gh-lane-count">${items.length}</span></header>
        <div class="gh-cards">${items.map((s) => suggestCard(p, s)).join("")}</div>
      </section>`).join("")
      + (orphans.length ? `<section class="gh-lane" style="--c:#80868b"><header class="gh-lane-head">${G.avatar(null, 30)}<h2>From people no longer in the group</h2><span class="gh-lane-count">${orphans.length}</span></header><div class="gh-cards">${orphans.map((s) => suggestCard(p, s)).join("")}</div></section>` : "")
      + (quiet.length && f !== "decided" ? `<p class="gh-quiet">${G.avatarStack(p, quiet.map((m) => m.id), 20, 5)} ${esc(listNames(quiet.map((m) => m.name)))} ${quiet.length === 1 ? "has" : "have"} nothing here.</p>` : "");
  }
  const listNames = (a) => (a.length <= 1 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a.at(-1));
  function byDay(p, list) {
    const groups = {};
    list.forEach((s) => { const d = G.describe(p, s).date || "~"; (groups[d] = groups[d] || []).push(s); });
    return Object.keys(groups).sort().map((d) => {
      const stay = d !== "~" ? App.q.stayForDate(p, d) : null;
      return `<section class="gh-day"><header class="gh-day-head"><h2>${d === "~" ? "Not tied to a day" : esc(U.fmtDayLong(d))}</h2>${stay ? `<span class="tb-chip" style="background:${esc(stay.color)}1f;color:${esc(stay.color)}">${esc(stay.name)}</span>` : ""}<span class="gh-lane-count">${groups[d].length}</span></header>
        <div class="gh-cards">${groups[d].sort((a, b) => (G.describe(p, a).date ? (a.data?.start || a.before?.start || "") : "").localeCompare(G.describe(p, b).date ? (b.data?.start || b.before?.start || "") : "")).map((s) => suggestCard(p, s)).join("")}</div></section>`;
    }).join("");
  }

  // ───────────── People section ─────────────
  function splitFor(p) {
    let r = null;
    try { r = App.budget?.split?.(p); } catch (e) { r = null; }
    if (!r) return null;
    const out = {};
    const val = (v) => (typeof v === "number" ? v : v?.total ?? v?.usd ?? v?.amount ?? null);
    if (Array.isArray(r)) r.forEach((x) => { const id = x.memberId || x.id || x.member?.id; if (id) out[id] = val(x); });
    else if (r.perMember || r.members) { const src = r.perMember || r.members; (Array.isArray(src) ? src : Object.entries(src).map(([k, v]) => ({ id: k, ...((typeof v === "object" && v) || { total: v }) }))).forEach((x) => { const id = x.memberId || x.id; if (id) out[id] = val(x); }); }
    else Object.entries(r).forEach(([k, v]) => { if (G.member(p, k)) out[k] = val(v); });
    return Object.keys(out).length ? out : null;
  }
  function statsFor(p, m) {
    const sugs = (p.suggestions || []).filter((s) => s.authorId === m.id);
    return {
      made: sugs.length, accepted: sugs.filter((s) => s.status === "accepted").length, open: sugs.filter(isOpen).length,
      votes: (p.suggestions || []).filter((s) => s.authorId !== m.id && s.votes?.[m.id]).length,
      skipping: p.events.filter((e) => e.rsvp?.[m.id] === "no").length, maybe: p.events.filter((e) => e.rsvp?.[m.id] === "maybe").length,
    };
  }
  function peopleHTML(p) {
    const me = G.meId(p), ms = G.members(p), split = splitFor(p);
    const cards = ms.map((m) => {
      const x = statsFor(p, m), isMe = m.id === me;
      return `<article class="gh-person ${isMe ? "me" : ""}" style="--c:${m.color}" data-member="${esc(m.id)}">
        <div class="gh-person-top">${G.avatar(m, 56)}
          <div class="gh-person-name"><h3>${esc(m.name)}</h3><div class="gh-person-tags">${isMe ? `<span class="tb-chip blue">You</span>` : ""}${m.role === "organizer" ? `<span class="tb-chip">Organizer</span>` : `<span class="tb-muted tb-small">Member</span>`}</div></div>
          <button class="tb-icon-btn" data-do="person-menu" aria-label="More for ${esc(m.name)}" title="Edit or remove">⋯</button>
        </div>
        <dl class="gh-stats">
          <div><dt>Suggested</dt><dd>${x.made}${x.open ? `<small>(${x.open} open)</small>` : ""}</dd></div>
          <div><dt>Accepted</dt><dd>${x.accepted}</dd></div>
          <div title="Votes on other people's suggestions"><dt>Votes</dt><dd>${x.votes}</dd></div>
          <div title="Plan items they said they won't join"><dt>Skipping</dt><dd>${x.skipping}${x.maybe ? `<small>+${x.maybe} maybe</small>` : ""}</dd></div>
          ${split && split[m.id] != null ? `<div class="wide"><dt>Their share</dt><dd>${U.money(split[m.id])}</dd></div>` : ""}
        </dl>
        <div class="gh-person-actions">
          ${isMe ? `<span class="gh-you-note">✓ You're planning as ${esc(m.name)}</span>` : `<button class="tb-btn sm" data-do="plan-as">Plan as ${esc(m.name)}</button>`}
          <button class="tb-btn sm ghost" data-do="edit-person">Edit</button>
        </div>
      </article>`;
    }).join("");
    return `<div class="gh-sec-head"><div><h2>People</h2><p class="tb-muted">Everyone has their own color. Their suggestions, votes and comments always show in it.</p></div></div>
      ${ms.length < 2 ? `<div class="gh-callout"><span class="big" aria-hidden="true">👋</span><div><b>Planning with friends?</b><p class="tb-muted">Add them here, then share the plan file so they can suggest and vote.</p></div></div>` : ""}
      <div class="gh-people">${cards}
        <button class="gh-person add" data-do="add-person"><span class="plus" aria-hidden="true">＋</span><b>Add a person</b><small class="tb-muted">Friend, partner, family…</small></button>
      </div>
      ${shareHTML(p)}`;
  }
  function shareHTML(p) {
    return `<section class="gh-share">
      <h2>Plan with friends</h2>
      <p class="tb-muted">Tripboard keeps everything on this device. There's no account or server, so sharing works by passing the plan file around. It takes a minute:</p>
      <ol class="gh-share-steps">
        <li><span class="n">1</span><div><b>Send the plan</b><p class="tb-muted">Export the plan file and send it by chat or email.</p><button class="tb-btn sm" data-do="export">⤒ Export plan file</button></div></li>
        <li><span class="n">2</span><div><b>Friends join in</b><p class="tb-muted">They open Tripboard, choose <i>Import plan…</i> from the plan menu, pick who they are, then suggest, vote and comment.</p></div></li>
        <li><span class="n">3</span><div><b>Bring their updates back</b><p class="tb-muted">When they send their file back, merge it. You get their suggestions, votes, comments and RSVPs. Your own edits stay as they are.</p><button class="tb-btn sm primary" data-do="merge">⤓ Merge updates from a friend…</button></div></li>
      </ol>
    </section>`;
  }

  async function personForm(p, m) {
    const isNew = !m;
    const used = new Set(G.members(p).filter((x) => x.id !== m?.id).map((x) => x.color));
    const v = { name: m?.name || "", emoji: m ? m.emoji : G.EMOJI.find((e) => !G.members(p).some((x) => x.emoji === e)) || null, color: m?.color || G.COLORS.find((c) => !used.has(c)) || G.COLORS[0], role: m?.role || "member" };
    return new Promise((resolve) => {
      let done = false;
      const body = U.h(`<div class="gh-pform">
        <div class="gh-pform-preview"><span data-prev></span><span class="tb-muted tb-small">This is how ${isNew ? "they'll" : esc(m.name) + " will"} appear on suggestions and votes.</span></div>
        <label class="tb-field"><span>Name</span><input class="tb-input" name="name" value="${esc(v.name)}" placeholder="e.g. Sam" maxlength="40" autofocus autocomplete="off"></label>
        <div class="tb-field"><span>Avatar</span><div class="gh-emojis" role="radiogroup" aria-label="Avatar">
          <button type="button" role="radio" data-emoji="" title="Initials">Aa</button>
          ${G.EMOJI.map((e) => `<button type="button" role="radio" data-emoji="${e}" aria-label="${e}">${e}</button>`).join("")}</div></div>
        <div class="tb-field"><span>Color</span><div class="gh-colors" role="radiogroup" aria-label="Color">
          ${G.COLORS.map((c) => `<button type="button" role="radio" data-color="${c}" style="--sw:${c}" aria-label="Color ${c}" title="${used.has(c) ? "Already used by someone" : ""}">${used.has(c) ? "<i></i>" : ""}</button>`).join("")}</div></div>
        <label class="gh-switch"><input type="checkbox" name="org" ${v.role === "organizer" ? "checked" : ""}><span class="tr" aria-hidden="true"></span><span><b>Organizer</b><small class="tb-muted">Organizers usually make the final call. Anyone can still accept suggestions.</small></span></label>
        <div class="gh-err" role="alert" hidden>Add a name.</div>
      </div>`);
      const sync = () => {
        $("[data-prev]", body).innerHTML = G.avatar({ ...v, name: v.name || "?" }, 44) + `<b style="color:${v.color}">${esc(v.name || "New person")}</b>`;
        $$("[data-emoji]", body).forEach((b) => { const on = (b.dataset.emoji || null) === (v.emoji || null); b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
        $$("[data-color]", body).forEach((b) => { const on = b.dataset.color === v.color; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
      };
      body.addEventListener("click", (e) => {
        const em = e.target.closest("[data-emoji]"), co = e.target.closest("[data-color]");
        if (em) { v.emoji = em.dataset.emoji || null; sync(); }
        if (co) { v.color = co.dataset.color; sync(); }
      });
      $("[name=name]", body).addEventListener("input", (e) => { v.name = e.target.value; $(".gh-err", body).hidden = true; sync(); });
      const save = () => {
        v.name = $("[name=name]", body).value.trim();
        if (!v.name) { $(".gh-err", body).hidden = false; $("[name=name]", body).focus(); return false; }
        v.role = $("[name=org]", body).checked ? "organizer" : "member";
        done = true;
        if (isNew) { const created = G.addMember(p.id, { name: v.name, color: v.color, emoji: v.emoji, role: v.role }); ui().toast(`${created.name} joined the group`, { action: { label: "Plan as " + created.name, fn: () => G.setMe(p.id, created.id) } }); resolve(created); }
        else { G.updateMember(p.id, m.id, { name: v.name, color: v.color, emoji: v.emoji, role: v.role }); ui().toast("Saved"); resolve(G.member(App.store.get(p.id), m.id)); }
      };
      $("[name=name]", body).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (save() !== false) modal.close(); } });
      const modal = ui().modal({ title: isNew ? "Add a person" : `Edit ${m.name}`, width: 460, body, onClose: () => { if (!done) resolve(null); },
        actions: [{ label: "Cancel" }, { label: isNew ? "Add to group" : "Save", kind: "primary", onClick: save }] });
      sync();
    });
  }
  function addPerson(planId) { const p = App.store.get(planId || plan()?.id); return p ? personForm(p, null) : Promise.resolve(null); }
  function editPerson(planId, id) { const p = App.store.get(planId); const m = G.member(p, id); return m ? personForm(p, m) : Promise.resolve(null); }
  async function removePerson(p, m) {
    if (G.members(p).length <= 1) { ui().toast("A group needs at least one person"); return; }
    const n = (p.suggestions || []).filter((s) => s.authorId === m.id && isOpen(s)).length;
    const ok = await ui().confirm(`${m.name} will be removed from the group, along with their votes and RSVPs.${n ? ` Their ${plural(n, "open suggestion")} will stay so the group can still decide.` : ""}`, { title: `Remove ${m.name}?`, ok: "Remove", danger: true });
    if (!ok) return;
    const wasMe = G.meId(p) === m.id;
    G.removeMember(p.id, m.id);
    if (wasMe) { const first = G.members(App.store.get(p.id))[0]; if (first) G.setMe(p.id, first.id); }
    ui().toast(`${m.name} removed`, { action: { label: "Undo", fn: () => App.store.undo() } });
  }

  function exportPlan(p) {
    const slug = (p.name || "trip").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
    ui().download(`${slug}.tripboard.json`, App.store.export(p.id));
    ui().toast("Plan file downloaded. Send it to your friends.");
  }
  function mergeFromFile(p) {
    const inp = U.h(`<input type="file" accept=".json,application/json" hidden>`);
    inp.onchange = async () => {
      const f = inp.files[0]; inp.remove(); if (!f) return;
      try { mergeText(p.id, await f.text()); } catch (e) { ui().toast(e.message || "Couldn't read that file"); }
    };
    document.body.appendChild(inp); inp.click();
  }
  /** Merge a friend's exported plan JSON (string or object) into planId and show a summary toast. Returns stats. */
  function mergeText(planId, textOrObj) {
    let parsed = textOrObj;
    if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch (e) { throw new Error("That file isn't a Tripboard plan."); } }
    const other = parsed?.plan || parsed;
    if (!other || !Array.isArray(other.events)) throw new Error("That file isn't a Tripboard plan.");
    const p = App.store.get(planId);
    const sameTrip = other.id === p.id || other.id === p.variantOf || (other.name === p.name);
    const stats = G.mergeImport(planId, other);
    const parts = [stats.suggestions && plural(stats.suggestions, "suggestion"), stats.votes && plural(stats.votes, "vote"), stats.comments && plural(stats.comments, "comment"), stats.rsvps && plural(stats.rsvps, "RSVP"), stats.members && plural(stats.members, "new person", "new people")].filter(Boolean);
    ui().toast(parts.length ? `Merged ${listNames(parts)}` : sameTrip ? "Already up to date: nothing new in that file" : "Nothing to merge: that file looks like a different trip", { action: parts.length ? { label: "Undo", fn: () => App.store.undo() } : undefined, ms: 4500 });
    return stats;
  }

  // ───────────── Activity section ─────────────
  function activityHTML(p) {
    const ms = G.members(p);
    let items = [...(p.activity || [])].sort((a, b) => (b.at || "").localeCompare(a.at || ""));
    const filt = st.actFilter && G.member(p, st.actFilter) ? st.actFilter : null;
    if (filt) items = items.filter((a) => a.actorId === filt);
    const chips = `<div class="gh-chips" role="group" aria-label="Filter by person"><button data-actor="" class="${!filt ? "on" : ""}" aria-pressed="${!filt}">Everyone</button>${ms.map((m) => `<button data-actor="${esc(m.id)}" class="${filt === m.id ? "on" : ""}" aria-pressed="${filt === m.id}" style="--c:${m.color}">${G.avatar(m, 20)} ${esc(m.name)}</button>`).join("")}</div>`;
    const days = {};
    items.forEach((a) => { const d = localDay(a.at); (days[d] = days[d] || []).push(a); });
    const feed = Object.keys(days).sort().reverse().map((d) => `<section class="gh-act-day"><h3>${esc(dayLabel(d))}</h3><ol class="gh-feed">
      ${days[d].map((a) => { const m = G.member(p, a.actorId), sid = a.ref?.suggestionId, s = sid ? S_(p, sid) : null; return `<li style="--c:${m?.color || "#80868b"}">
        <span class="gh-feed-av">${G.avatar(m, 30)}<span class="gh-feed-ic" aria-hidden="true">${esc(a.icon || "•")}</span></span>
        <div class="gh-feed-body"><p><b>${esc(m?.name || "Someone")}</b> ${esc(a.text)}</p>
          <span class="tb-muted tb-small"><time title="${esc(fullTime(a.at))}">${esc(new Date(a.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }))}</time>${s ? ` · <a href="#/group/suggestions/${encodeURIComponent(s.id)}" class="gh-feed-link">${isOpen(s) ? "Open suggestion →" : "View →"}</a>` : ""}</span></div></li>`; }).join("")}
    </ol></section>`).join("");
    return `<div class="gh-sec-head"><div><h2>Activity</h2><p class="tb-muted">Everything the group did, newest first.</p></div></div>${chips}
      ${feed || `<div class="gh-empty small"><div class="big" aria-hidden="true">🕊️</div><h2>${filt ? `${esc(G.member(p, filt).name)} hasn't done anything yet` : "No activity yet"}</h2><p class="tb-muted">Suggestions, votes, comments and decisions will show up here.</p></div>`}`;
  }

  // ───────────── Compare section ─────────────
  function renderCompare(p, main) {
    const host = U.h(`<div class="gh-compare"></div>`);
    main.innerHTML = ""; main.appendChild(host);
    if (App.compare?.render) { try { App.compare.render(host, p); return; } catch (e) { console.error(e); } }
    const fam = G.family(p);
    host.innerHTML = `<div class="gh-empty"><div class="big" aria-hidden="true">🔀</div><h2>Compare versions</h2>
      <p class="tb-muted">Want to try something bigger, like skipping a city? Make your own version of the whole plan, then compare it side by side with the group's.</p>
      ${fam.length > 1 ? `<ul class="gh-versions">${fam.map((v) => `<li>${esc(v.emoji || "🧳")} ${esc(v.name)}${v.variantAuthor ? ` · ${G.nameChip(G.member(p, v.variantAuthor) || G.member(v, v.variantAuthor))}` : " · main plan"}</li>`).join("")}</ul>` : ""}
      <button class="tb-btn primary" data-do="make-version">＋ Make my own version</button></div>`;
  }

  // ───────────── Section bindings ─────────────
  function bindSection(p, main) {
    main.onclick = async (e) => {
      const fb = e.target.closest("[data-filter]"); if (fb) { st.filter = fb.dataset.filter; rerender(); return; }
      const gb = e.target.closest("[data-group]"); if (gb) { st.groupBy = gb.dataset.group; rerender(); return; }
      const ab = e.target.closest("[data-actor]"); if (ab) { st.actFilter = ab.dataset.actor || null; rerender(); return; }
      const b = e.target.closest("[data-do]"); if (!b) return;
      const pp = plan(); if (!pp) return;
      const mid = b.closest("[data-member]")?.dataset.member, m = mid ? G.member(pp, mid) : null;
      switch (b.dataset.do) {
        case "compose": compose(pp.id); break;
        case "start-suggesting": G.setSuggestMode(pp.id, true); ui().toast(`Suggesting as ${G.me(pp)?.name}. Add, move or remove anything and it becomes a suggestion.`); App.router.go("calendar"); break;
        case "add-person": addPerson(pp.id); break;
        case "plan-as": G.setMe(pp.id, m.id); ui().toast(`You're now planning as ${m.name}`); break;
        case "edit-person": editPerson(pp.id, m.id); break;
        case "person-menu": ui().menu(b, [
          { icon: "✎", label: "Edit…", onClick: () => editPerson(pp.id, m.id) },
          ...(G.meId(pp) !== m.id ? [{ icon: G.avatar(m, 20), label: `Plan as ${m.name}`, onClick: () => { G.setMe(pp.id, m.id); ui().toast(`You're now planning as ${m.name}`); } }] : []),
          { divider: true },
          { icon: "🗑", label: "Remove from group…", danger: true, disabled: G.members(pp).length <= 1, onClick: () => removePerson(pp, m) },
        ]); break;
        case "export": exportPlan(pp); break;
        case "merge": mergeFromFile(pp); break;
        case "make-version": {
          if (App.compare?.createVersion) { const v = await App.compare.createVersion(pp.id); if (v) App.router.go("group", "compare"); }
          else { const v = G.createVariant(pp.id); if (v) ui().toast(`Created “${v.name}”. You're now in your version.`); }
          break;
        }
      }
    };
  }

  // ───────────── Composer ─────────────
  const TILES = [
    { type: "add", icon: "➕", title: "Add an activity", sub: "A place to see, a meal, a night out…" },
    { type: "change", icon: "✏️", title: "Change something", sub: "Move a time, swap a day, edit details" },
    { type: "remove", icon: "➖", title: "Remove something", sub: "Suggest dropping an item from the plan" },
    { type: "hotel", icon: "🏨", title: "Suggest a hotel", sub: "Pick a place to stay for a stop" },
    { type: "idea", icon: "💡", title: "Share an idea", sub: "Anything else: a thought, a wish, a question" },
  ];
  const typeAlias = { add_event: "add", edit_event: "change", remove_event: "remove", idea: "idea", hotel: "hotel", add: "add", change: "change", remove: "remove" };

  function compose(planId, { type, targetId, date } = {}) {
    const p = App.store.get(planId || plan()?.id); if (!p) { ui().toast("Create a plan first"); return; }
    const me = G.me(p);
    const t = typeAlias[type];
    if (t === "add") return composeAdd(p, { date });
    if (t === "change" && targetId) return composeChange(p, targetId);
    const body = U.h(`<div class="gh-compose"></div>`);
    const modal = ui().modal({ title: "Suggest something", width: 560, body, className: "gh-compose-modal" });
    const head = (back) => `<div class="gh-compose-who" style="--c:${me?.color}">${G.avatar(me, 24)}<span>Suggesting as <b>${esc(me?.name || "you")}</b>. The group will see it in your color and can vote.</span></div>${back ? `<button class="gh-back" data-back>← Back</button>` : ""}`;

    function tiles() {
      body.innerHTML = `${head(false)}<div class="gh-tiles">${TILES.map((x) => `<button class="gh-tile" data-t="${x.type}"><span class="ic" aria-hidden="true">${x.icon}</span><b>${x.title}</b><small>${x.sub}</small></button>`).join("")}</div>`;
      $$("[data-t]", body).forEach((b) => (b.onclick = () => choose(b.dataset.t)));
      const tl = $$("[data-t]", body);
      body.onkeydown = (e) => {
        const i = tl.indexOf(document.activeElement); if (i < 0) return;
        const cols = getComputedStyle($(".gh-tiles", body)).gridTemplateColumns.split(" ").length;
        const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
        if (d) { e.preventDefault(); tl[U.clamp(i + d, 0, tl.length - 1)].focus(); }
      };
      requestAnimationFrame(() => tl[0]?.focus());
    }
    function choose(k) {
      if (k === "add") { modal.close(); composeAdd(p, { date }); }
      else if (k === "change" || k === "remove") pickItem(k);
      else if (k === "hotel") pickStay();
      else if (k === "idea") ideaForm();
    }
    function back() { body.onkeydown = null; tiles(); }

    function pickItem(kind) {
      const pp = App.store.get(p.id);
      const evs = [...pp.events].sort(App.q.cmpEvents);
      body.innerHTML = `${head(true)}<h3 class="gh-compose-q">${kind === "change" ? "What would you like to change?" : "What should the group drop?"}</h3>
        <input class="tb-input gh-search" type="search" placeholder="Search ${plural(evs.length, "item")}…" aria-label="Search the plan" autocomplete="off">
        <div class="gh-picklist" role="listbox" aria-label="Plan items"></div>`;
      const list = $(".gh-picklist", body), q = $(".gh-search", body);
      const idx = G.targetsIndex(pp);
      const draw = () => {
        const term = q.value.trim().toLowerCase();
        const hits = evs.filter((e) => !term || `${e.title} ${e.location} ${e.date ? U.fmtDay(e.date) : ""}`.toLowerCase().includes(term));
        const days = {};
        hits.forEach((e) => (days[e.date || "~"] = days[e.date || "~"] || []).push(e));
        list.innerHTML = Object.keys(days).sort().map((d) => `<div class="gh-pick-day">${d === "~" ? "Unscheduled ideas" : esc(U.fmtDayLong(d))}</div>${days[d].map((e) => `<button class="gh-pick" role="option" data-id="${esc(e.id)}"><span class="ic" aria-hidden="true">${U.eventIcon(e)}</span><span class="t"><b>${esc(e.title)}</b><small>${esc([e.start ? U.fmtTimeRange(e.start, e.end) : e.date ? "All day" : "", e.location].filter(Boolean).join(" · "))}</small></span>${idx[e.id] ? `<span class="gp-sugdot" title="Already has ${plural(idx[e.id].length, "open suggestion")}">${idx[e.id].length}</span>` : ""}</button>`).join("")}`).join("")
          || `<p class="tb-muted gh-pick-empty">${evs.length ? "No matches. Try another word." : "The plan has no items yet. Try “Add an activity” instead."}</p>`;
      };
      draw();
      q.oninput = draw;
      q.onkeydown = (e) => { if (e.key === "ArrowDown") { e.preventDefault(); $(".gh-pick", list)?.focus(); } if (e.key === "Enter") { e.preventDefault(); $(".gh-pick", list)?.click(); } };
      list.onkeydown = (e) => {
        const all = $$(".gh-pick", list), i = all.indexOf(document.activeElement);
        if (e.key === "ArrowDown") { e.preventDefault(); all[Math.min(i + 1, all.length - 1)]?.focus(); }
        if (e.key === "ArrowUp") { e.preventDefault(); i <= 0 ? q.focus() : all[i - 1].focus(); }
      };
      list.onclick = (e) => { const b = e.target.closest("[data-id]"); if (!b) return; if (kind === "change") { modal.close(); composeChange(pp, b.dataset.id); } else removeForm(b.dataset.id); };
      $("[data-back]", body).onclick = back;
      requestAnimationFrame(() => q.focus());
    }
    function removeForm(evId) {
      const pp = App.store.get(p.id), e = pp.events.find((x) => x.id === evId);
      body.innerHTML = `${head(true)}<h3 class="gh-compose-q">Suggest removing this?</h3>${eventRow(pp, e, { cls: "gh-removing" })}
        <label class="tb-field gh-mt"><span>Why? <em class="tb-muted">(optional, but it helps the group decide)</em></span><textarea class="tb-textarea" name="why" rows="3" maxlength="600" placeholder="e.g. It's a long trip across town and we'd be rushed"></textarea></label>
        <div class="gh-compose-foot"><button class="tb-btn" data-back2>Cancel</button><button class="tb-btn primary" data-send>Send suggestion</button></div>`;
      $("[data-back]", body).onclick = () => pickItem("remove");
      $("[data-back2]", body).onclick = () => modal.close();
      const send = () => { const s = G.direct(() => G.suggest(pp.id, { type: "remove_event", targetId: evId, message: $("[name=why]", body).value.trim() })); modal.close(); sent(pp.id, s); };
      $("[data-send]", body).onclick = send;
      $("[name=why]", body).onkeydown = (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); };
      requestAnimationFrame(() => $("[name=why]", body).focus());
    }
    function pickStay() {
      const pp = App.store.get(p.id);
      body.innerHTML = `${head(true)}<h3 class="gh-compose-q">Which stop is the hotel for?</h3>
        ${pp.stays.length ? `<div class="gh-picklist">${pp.stays.map((x) => `<button class="gh-pick" data-id="${esc(x.id)}"><span class="ic" aria-hidden="true" style="color:${esc(x.color)}">●</span><span class="t"><b>${esc(x.name)}</b><small>${esc(U.fmtRange(x.checkin, x.checkout))} · ${esc(x.hotel?.name ? "Now: " + x.hotel.name : "No hotel yet")}</small></span></button>`).join("")}</div>` : `<p class="tb-muted">This plan has no stops yet, so there's nowhere to stay. Add a stop first.</p>`}`;
      $("[data-back]", body).onclick = back;
      $$("[data-id]", body).forEach((b) => (b.onclick = () => { modal.close(); composeHotel(pp, b.dataset.id); }));
      requestAnimationFrame(() => $(".gh-pick", body)?.focus());
    }
    function ideaForm() {
      body.innerHTML = `${head(true)}<h3 class="gh-compose-q">What's the idea?</h3>
        <label class="tb-field"><span>In a few words</span><input class="tb-input" name="t" maxlength="140" placeholder="e.g. Rent a karaoke room in Harbin" autocomplete="off"></label>
        <label class="tb-field"><span>Why? <em class="tb-muted">(optional)</em></span><textarea class="tb-textarea" name="why" rows="3" maxlength="600" placeholder="Tell the group what you're thinking"></textarea></label>
        <div class="gh-err" role="alert" hidden>Give your idea a short title.</div>
        <div class="gh-compose-foot"><button class="tb-btn" data-back2>Cancel</button><button class="tb-btn primary" data-send>Share idea</button></div>`;
      $("[data-back]", body).onclick = back;
      $("[data-back2]", body).onclick = () => modal.close();
      const send = () => {
        const title = $("[name=t]", body).value.trim();
        if (!title) { $(".gh-err", body).hidden = false; $("[name=t]", body).focus(); return; }
        const s = G.suggest(p.id, { type: "idea", data: { title }, message: $("[name=why]", body).value.trim() });
        modal.close(); sent(p.id, s);
      };
      $("[data-send]", body).onclick = send;
      $("[name=t]", body).onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("[name=why]", body).focus(); } };
      $("[name=why]", body).onkeydown = (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); };
      requestAnimationFrame(() => $("[name=t]", body).focus());
    }

    if (t === "remove" && targetId) removeForm(targetId);
    else if (t === "change" || t === "remove") pickItem(t);
    else if (t === "hotel") targetId ? (modal.close(), composeHotel(p, targetId)) : pickStay();
    else if (t === "idea") ideaForm();
    else tiles();
    return modal;
  }

  /** While the event editor runs on behalf of a suggestion, hide its "Added …"/"Event saved" toasts (the hub explains what happened). */
  async function quietEditor(fn) {
    const real = App.ui.toast;
    App.ui.toast = (msg, o) => (/^(Added “|Event saved)/.test(String(msg)) ? undefined : real(msg, o));
    try { return await fn(); } finally { App.ui.toast = real; }
  }
  /** Run `fn` (which opens the event editor) with suggest mode on; resolves with the suggestion it created, if any. */
  async function inSuggestMode(planId, fn) {
    const prev = G.suggestMode(planId);
    let created = null;
    const off = App.on("group:suggested", (d) => { if (d.planId === planId) created = d.suggestion; });
    if (!prev) G.setSuggestMode(planId, true);
    try { await quietEditor(fn); } finally { off(); if (!prev) G.setSuggestMode(planId, false); }
    return created;
  }
  async function composeAdd(p, { date } = {}) {
    if (!App.editor?.openEvent) { ui().toast("The event editor isn't available"); return; }
    const draft = {}; if (date) draft.date = date;
    const s = await inSuggestMode(p.id, () => App.editor.openEvent(p.id, draft));
    if (s) askWhy(p.id, s);
  }
  async function composeChange(p, evId) {
    if (!App.editor?.openEvent) { ui().toast("The event editor isn't available"); return; }
    const s = await inSuggestMode(p.id, () => App.editor.openEvent(p.id, evId));
    if (!s) return;
    const pp = App.store.get(p.id), ss = S_(pp, s.id);
    if (ss && ss.type === "edit_event" && !G.describe(pp, ss).diff.length && !(ss.data && ss.data.optional !== ss.before?.optional)) {
      G.withdraw(p.id, s.id); ui().toast("Nothing changed, so no suggestion was sent"); return;
    }
    askWhy(p.id, s);
  }
  function composeHotel(p, stayId) {
    const prev = G.suggestMode(p.id);
    if (!prev) G.setSuggestMode(p.id, true);
    App.router.go("map", "stay", stayId);
    ui().toast("Pick a hotel on the map to suggest it to the group", { ms: 5000 });
    if (prev) return;
    // Restore editing mode once the hotel is suggested, or when they leave the map.
    const done = () => { offS(); offV(); if (G.suggestMode(p.id)) G.setSuggestMode(p.id, false); };
    const offS = App.on("group:suggested", (d) => { if (d.planId === p.id && d.suggestion?.type === "hotel") setTimeout(done, 0); });
    const offV = App.on("view:changed", (d) => { if (d.view !== "map") done(); });
  }
  function askWhy(planId, s) {
    const p = App.store.get(planId), d = G.describe(p, s);
    const body = U.h(`<div class="gh-why-ask"><p class="gh-sent">✓ Sent to the group: <b>${esc(d.title)}</b></p>
      <label class="tb-field"><span>Add a note so people know why <em class="tb-muted">(optional)</em></span><textarea class="tb-textarea" rows="3" maxlength="600" placeholder="e.g. It's the best-rated spot nearby and it's open late" autofocus></textarea></label></div>`);
    const save = () => { const m = $("textarea", body).value.trim(); if (m) G.editSuggestion(planId, s.id, { message: m }); };
    ui().modal({ title: "Suggestion sent 🎉", width: 460, body, actions: [{ label: "Skip" }, { label: "Add note", kind: "primary", onClick: save }] });
  }
  function sent(planId, s) {
    ui().toast("Suggestion sent to the group", { action: { label: "View", fn: () => openSuggestion(s.id) } });
  }

  // ───────────── Registration ─────────────
  App.views.register("group", { title: "Group", icon: "👥", order: 2.5, key: "u", mount, show, hide, refresh });
  App.on("group:me", () => { st.filter = null; });
  App.on("plan:switched", () => { st.filter = null; st.actFilter = null; st.threads.clear(); });

  App.groupHub = { suggestCard, wire, openSuggestion, compose, addPerson, editPerson, merge: mergeText, editSuggestion };
})();
