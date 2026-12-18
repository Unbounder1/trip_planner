/* Tripboard (simple): "To decide" sheet + "Compare versions" sheet.
 *
 *   App.decide   = { count(plan), needsMe(plan, s), sentence(plan, s), isPast(plan, s) }
 *   Suggestions about a date that has passed (relative to App.today?.() || U.today()) sink to a "Past dates" group at the
 *   bottom of To decide, aren't counted in the header pill, and can be dismissed (organizers: declined for everyone;
 *   travelers: hidden on this device).
 *   App.versions = { create(planId), isVersion(plan), root(plan), family(plan), use(versionId) }
 *   Sheets: "decide" (open suggestions, Needs you first) and "compare" (versions side by side).
 *
 * Words (SIMPLE.md): Trip, Stop, Day, Activity, Idea, Suggestion. Organizers accept; travelers vote.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { $, $$, esc } = U;
  const G = () => App.group;

  // ───────────── Helpers ─────────────
  const plural = (n, w, pl) => `${n} ${n === 1 ? w : pl || w + "s"}`;
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const firstName = (m) => (m?.name || "Someone").split(" ")[0];
  const isSolo = (plan) => G().members(plan).length <= 1;
  function ago(iso) {
    if (!iso) return "";
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    const d = Math.round(s / 86400);
    return d < 14 ? plural(d, "day") + " ago" : U.fmtDate(iso.slice(0, 10));
  }

  /** Does this open suggestion need something from me? Organizers: every open one (they decide).
   *  Travelers: ones they didn't write and haven't voted on. */
  function needsMe(plan, s) {
    if (App.readOnly?.(plan)) return false;            // viewers can't vote or decide
    const me = G().meId(plan);
    if (G().isOrganizer(plan)) return true;
    return s.authorId !== me && (s.votes || {})[me] == null;
  }
  const todayIso = () => (App.today?.() || U.today());
  /** The open suggestion is about a day that is already over. */
  function isPast(plan, s) {
    const d = sentence(plan, s).date;
    return !!d && d < todayIso();
  }
  const hiddenKey = "decide.dismissed";
  const hidden = (plan) => new Set((S.prefs()[hiddenKey] || {})[plan.id] || []);
  function hideForMe(planId, sid) {
    const all = { ...(S.prefs()[hiddenKey] || {}) };
    all[planId] = [...new Set([...(all[planId] || []), sid])].slice(-200);
    S.setPref(hiddenKey, all);
  }
  /** The open suggestions the "To decide" pill counts (they need me and their day isn't over). */
  function pending(plan) {
    if (!plan) return [];
    return G().open(plan).filter((s) => needsMe(plan, s) && !isPast(plan, s));
  }
  const count = (plan) => pending(plan).length;
  /** My suggestions the author should hear about: still waiting (travelers), or decided by someone else in the last
   *  14 days. Newest first. Organizers' own open ones are in "Needs your decision" instead. */
  const RECENT_MS = 14 * 86400000;
  function mine(plan) {
    if (!plan || App.readOnly?.(plan)) return [];
    const me = G().meId(plan), org = G().isOrganizer(plan); if (!me) return [];
    const recent = (s) => s.resolvedAt && Date.now() - new Date(s.resolvedAt) < RECENT_MS;
    return G().suggestions(plan).filter((s) => s.authorId === me && ((s.status === "open" && !org) || ((s.status === "accepted" || s.status === "declined") && s.resolvedBy && s.resolvedBy !== me && recent(s))))
      .sort((a, b) => (b.resolvedAt || b.createdAt || "").localeCompare(a.resolvedAt || a.createdAt || ""));
  }
  /** How many of my suggestions were decided since I last opened the trip (Home: "1 update"). */
  function updates(plan) {
    if (!plan || App.readOnly?.(plan)) return 0;
    return G().unseenDecisions(plan).length;
  }

  const whenText = (x) => (x?.date ? U.fmtDay(x.date) + (x.start ? " · " + U.fmtTimeRange(x.start, x.end) : "") : "No day yet");

  /** One natural sentence, the same words as the cards in the trip ("Sam suggests changing Lisbon's dates to Apr 2–5",
   *  "Sam suggests adding Fado night · Fri 9pm"); "You suggest …" for your own. HTML-escaped. */
  function naturalText(plan, s, author, me, opts) {
    const full = App.plan?.util?.sentence?.(plan, s, opts);
    if (!full) return null;
    const name = author?.name || "Someone";
    let t = full;
    if (me && t.startsWith(name + " suggests ")) t = "You suggest " + t.slice(name.length + 10);
    else if (me && t.startsWith(name + " has an idea")) t = "You have an idea" + t.slice(name.length + 12);
    return esc(t);
  }

  /** Plain sentence + before/after rows for one suggestion. `inDay`: the day is shown next to it (the To decide card's
   *  "Sat, Dec 19 · Lisbon" line), so the sentence leaves the day name out (UX audit 9: "· Sat" above "Sat, Dec 19"). */
  function sentence(plan, s, { inDay = false } = {}) {
    const G_ = G(), d = s.data || {}, b = s.before || {};
    const author = G_.member(plan, s.authorId), who = firstName(author);
    const me = G_.meId(plan) === s.authorId;
    const subj = me ? "You suggest" : `${esc(who)} suggests`;
    const stayName = (id) => plan.stays.find((x) => x.id === id)?.name;
    const rows = []; // { label, from, to }
    let text = "", where = null, date = null;
    switch (s.type) {
      case "add_event":
        text = `${subj} adding <b>${esc(d.title || "an activity")}</b>${d.date && !(inDay && !d.start) ? ` · ${esc(inDay ? U.fmtTime(d.start) : whenText(d))}` : ""}`;
        if (d.location && d.location !== d.title) rows.push({ label: "Place", from: null, to: d.location });
        if (d.cost?.usd) rows.push({ label: "Cost", from: null, to: U.money(d.cost.usd) + (d.cost.perPerson ? " each" : " total") });
        date = d.date; where = stayName(d.stayId);
        break;
      case "edit_event": {
        text = `${subj} changing <b>${esc(b.title || d.title || "an activity")}</b>`;
        const fmt = {
          date: (v) => (v ? U.fmtDay(v) : "No day yet"), start: (v) => U.fmtTime(v) || "Any time", end: (v) => U.fmtTime(v) || "—",
          optional: (v) => (v ? "Backup plan" : "In the plan"), cost: (v) => (v?.usd != null ? U.money(v.usd) + (v.perPerson ? " each" : " total") : "No cost"),
          status: (v) => ({ idea: "Idea", planned: "Planned", booked: "Booked" }[v] || v || "—"),
        };
        const labels = { title: "Name", date: "Day", start: "Starts", end: "Ends", location: "Place", notes: "Notes", optional: "Status", cost: "Cost", status: "Status", kind: "Type" };
        const keys = Object.keys(d).filter((k) => !["lat", "lng", "from", "to", "links", "ref", "rsvp", "id", "stayId", "createdBy"].includes(k));
        // Merge start/end into one "Time" row for readability
        if (keys.includes("start") || keys.includes("end")) {
          const from = U.fmtTimeRange(b.start, b.end), to = U.fmtTimeRange(d.start ?? b.start, d.end ?? b.end);
          if (from !== to) rows.push({ label: "Time", from, to });
        }
        keys.filter((k) => k !== "start" && k !== "end").forEach((k) => {
          const f = fmt[k] || ((v) => (v == null || v === "" ? "—" : String(v)));
          if (JSON.stringify(b[k] ?? null) !== JSON.stringify(d[k] ?? null)) rows.push({ label: labels[k] || k, from: f(b[k]), to: f(d[k]) });
        });
        date = d.date || b.date; where = stayName(b.stayId);
        break;
      }
      case "remove_event":
        text = `${subj} removing <b>${esc(b.title || "an activity")}</b>`;
        rows.push({ label: "Now", from: whenText(b), to: "Removed" });
        date = b.date; where = stayName(b.stayId);
        break;
      case "idea":
        text = `${me ? "You have" : `${esc(who)} has`} an idea: <b>${esc(d.title || "Idea")}</b>`;
        break;
      case "hotel": {
        const sn = stayName(s.targetId) || b.name || "this stop";
        const cur = plan.stays.find((x) => x.id === s.targetId)?.hotel?.name || b.hotel?.name || "No hotel yet";
        text = d.name ? `${subj} staying at <b>${esc(d.name)}</b> in ${esc(sn)}` : `${subj} no hotel in ${esc(sn)}`;
        rows.push({ label: "Hotel", from: cur, to: (d.name || "No hotel") + (d.pn != null ? ` · ${U.money(d.pn)}/night` : "") });
        where = sn; date = b.checkin;
        break;
      }
      case "add_stop":
        text = `${subj} adding a stop: <b>${esc(d.name || "new stop")}</b>`;
        if (d.checkin) rows.push({ label: "Dates", from: null, to: U.fmtRange(d.checkin, d.checkout) });
        date = d.checkin;
        break;
      case "edit_stop":
        text = d.checkin || d.checkout ? `${subj} changing <b>${esc(b.name || "this stop")}</b>'s dates to ${esc(U.fmtRange(d.checkin || b.checkin, d.checkout || b.checkout))}` : `${subj} changing <b>${esc(b.name || "this stop")}</b>`;
        if (d.checkin || d.checkout) rows.push({ label: "Dates", from: U.fmtRange(b.checkin, b.checkout), to: U.fmtRange(d.checkin || b.checkin, d.checkout || b.checkout) });
        if (d.name && d.name !== b.name) rows.push({ label: "Name", from: b.name, to: d.name });
        date = d.checkin || b.checkin;
        break;
      case "remove_stop":
        text = `${subj} removing <b>${esc(b.name || "this stop")}</b> from the trip`;
        rows.push({ label: "Dates", from: b.checkin ? U.fmtRange(b.checkin, b.checkout) : "—", to: "Removed (its activities become ideas)" });
        date = b.checkin;
        break;
      default:
        text = `${subj} a change`;
    }
    // Same words as the suggestion cards in the trip, when the plan module provides them.
    text = naturalText(plan, s, author, me, { inDay }) || text;
    return { author, text, rows, date, where };
  }

  // ───────────── To decide sheet ─────────────
  const ui = { openRecent: false };

  function card(plan, s, solo) {
    const G_ = G(), me = G_.meId(plan), ro = !!App.readOnly?.(plan), org = !ro && G_.isOrganizer(plan);
    const info = sentence(plan, s, { inDay: true }), a = info.author;
    const votes = s.votes || {}, mine = votes[me];
    const up = Object.keys(votes).filter((k) => votes[k] > 0), down = Object.keys(votes).filter((k) => votes[k] < 0);
    const names = (ids) => ids.map((id) => (id === me ? "You" : esc(firstName(G_.member(plan, id))))).join(", ");
    const ctx = [info.date ? U.fmtDay(info.date) : null, info.where].filter(Boolean).join(" · ");
    const n = G_.members(plan).length;
    const status = up.length > n / 2 ? `<span class="sg-agree good">Most people agree</span>` : down.length >= n / 2 && down.length > up.length ? `<span class="sg-agree bad">Most people are against</span>` : `<span class="sg-agree">${up.length} of ${n} agree</span>`;
    return `<article class="sg-card" data-testid="proposal" data-sid="${esc(s.id)}" style="--c:${esc(a?.color || "#5f6368")}">
      <div class="sg-top">${G_.avatar(a, 36)}<div class="sg-say">
        <p class="sg-text">${info.text}</p>
        <p class="sg-meta">${ctx ? `<button class="sg-link" data-act="show" ${info.date ? `data-date="${esc(info.date)}"` : ""}>${esc(ctx)}</button> · ` : ""}${esc(ago(s.createdAt))}</p>
      </div></div>
      ${info.rows.length ? `<div class="sg-diff">${info.rows.map((r) => `<div class="sg-row"><span class="sg-lbl">${esc(r.label)}</span>${r.from != null ? `<span class="sg-from">${esc(r.from)}</span><span class="sg-arrow" aria-hidden="true">→</span>` : ""}<span class="sg-to">${esc(r.to)}</span></div>`).join("")}</div>` : ""}
      ${s.message ? `<blockquote class="sg-why">“${esc(s.message)}”</blockquote>` : ""}
      ${solo ? "" : `<div class="sg-votes">
        ${ro ? "" : `<button class="sg-vote ${mine > 0 ? "on" : ""}" data-testid="vote-up" data-act="up" aria-pressed="${mine > 0}" aria-label="Vote for">👍 <b>${up.length}</b></button>
        <button class="sg-vote down ${mine < 0 ? "on" : ""}" data-testid="vote-down" data-act="down" aria-pressed="${mine < 0}" aria-label="Vote against">👎 <b>${down.length}</b></button>`}
        <span class="sg-who">${status}${up.length ? `<span>👍 ${names(up)}</span>` : ""}${down.length ? `<span>👎 ${names(down)}</span>` : ""}</span>
      </div>`}
      ${s.comments?.length ? `<ul class="sg-comments">${s.comments.map((c) => { const m = G_.member(plan, c.authorId); return `<li>${G_.avatar(m, 22)}<span><b style="color:${esc(m?.color || "inherit")}">${c.authorId === me ? "You" : esc(firstName(m))}</b> ${esc(c.text)}</span></li>`; }).join("")}</ul>` : ""}
      ${solo || ro ? "" : `<form class="sg-comment" data-act="comment"><input type="text" placeholder="Add a comment…" aria-label="Add a comment" maxlength="300"><button type="submit" class="s-btn sm" hidden>Send</button></form>`}
      ${ro ? "" : org || s.authorId === me ? `<div class="sg-actions">
        ${org ? `<button class="s-btn primary gp-accept" data-testid="accept" data-act="accept">Accept</button><button class="s-btn gp-decline" data-testid="decline" data-act="decline">Not now</button>` : ""}
        ${s.authorId === me ? `<button class="s-btn ${org ? "sg-quiet" : ""}" data-testid="withdraw" data-act="withdraw">Withdraw</button>` : ""}
      </div>` : !solo ? `<p class="sg-waiting">${esc(organizerNames(plan))} will decide.</p>` : ""}
    </article>`;
  }
  /** "Maya", "Maya or Alex", else "the organizer" (for "Suggest these changes to …"). */
  function organizerLabel(plan) { const n = organizerNames(plan); return n === "An organizer" ? "the organizer" : n; }
  function organizerNames(plan) {
    const orgs = G().members(plan).filter((m) => m.role === "organizer").map(firstName);
    return orgs.length ? (orgs.length > 2 ? "An organizer" : orgs.join(" or ")) : "An organizer";
  }

  /** "Your suggestions": each with where it stands: Waiting for Maya · Accepted by Maya · Not now by Maya, and when. */
  function yoursHTML(plan, list, solo) {
    const G_ = G(), wait = organizerNames(plan);
    const rows = list.map((s) => {
      if (s.status === "open") return `<div class="sg-yours-open"><p class="sg-status wait" data-testid="your-status">⏳ Waiting for ${esc(wait === "An organizer" ? "an organizer" : wait)} · sent ${esc(ago(s.createdAt))}</p>${card(plan, s, solo)}</div>`;
      const info = sentence(plan, s), by = G_.member(plan, s.resolvedBy), who = by ? firstName(by) : "the organizer";
      const [ic, word, cls] = s.status === "accepted" ? ["✅", "Accepted", "good"] : ["⏸", "Not now", "bad"];
      return `<div class="sg-yours-row" data-sid="${esc(s.id)}" data-testid="your-suggestion"><span class="ic" aria-hidden="true">${ic}</span><span class="tx">${info.text.replace(/<\/?b>/g, "")}<small class="sg-status ${cls}" data-testid="your-status">${word} by ${esc(who)} · ${esc(ago(s.resolvedAt))}</small></span></div>`;
    }).join("");
    return `<section class="sg-yours" data-testid="your-suggestions"><h3 class="sg-h">Your suggestions <span class="sg-n muted">${list.length}</span></h3>${rows}</section>`;
  }

  function renderDecide(el, args, plan) {
    const G_ = G(), me = G_.meId(plan), org = G_.isOrganizer(plan), solo = isSolo(plan);
    const gone = hidden(plan);
    const all = G_.open(plan).filter((s) => !gone.has(s.id));
    const past = all.filter((s) => isPast(plan, s));
    const open = all.filter((s) => !isPast(plan, s));
    const tallyScore = (s) => Object.values(s.votes || {}).reduce((a, v) => a + v, 0);
    // Ones I haven't weighed in on come first, then the most-supported
    const meId = G_.meId(plan), notVoted = (x) => (x.votes?.[meId] ? 1 : 0);
    const mineFirst = [...open].sort((a, b) => notVoted(a) - notVoted(b) || tallyScore(b) - tallyScore(a) || (a.createdAt || "").localeCompare(b.createdAt || ""));
    const need = mineFirst.filter((s) => needsMe(plan, s)), rest = mineFirst.filter((s) => !needsMe(plan, s) && (org || s.authorId !== me));
    const yours = mine(plan).filter((s) => !(s.status === "open" && isPast(plan, s)));
    const fam = G_.family(plan);
    const yourIds = new Set(mine(plan).map((s) => s.id));
    const resolved = G_.suggestions(plan).filter((s) => s.status !== "open" && !yourIds.has(s.id)).sort((a, b) => (b.resolvedAt || "").localeCompare(a.resolvedAt || "")).slice(0, 12);

    let html = "";
    if (!open.length && !past.length && !yours.length) {
      html += `<div class="sg-done" data-testid="decide-empty"><div class="sg-done-emoji">🎉</div><h3>All caught up</h3><p class="s-muted">${solo ? "Nothing waiting. When friends join, their suggestions show up here." : "Nothing is waiting for a decision."}</p></div>`;
    } else {
      if (!open.length && past.length) html += `<div class="sg-done sm" data-testid="decide-empty"><h3>Nothing to decide for the days ahead</h3></div>`;
      // No count here: the sheet's title ("To decide · 2") already says how many (UX audit 9).
      if (need.length) html += `<h3 class="sg-h" data-testid="decide-need-h">${org ? "Needs your decision" : "Needs your vote"}</h3>${need.map((s) => card(plan, s, solo)).join("")}`;
      // Mine right after what needs me: where each stands is what an author opens this for.
      if (yours.length) html += yoursHTML(plan, yours, solo);
      if (rest.length) html += `<h3 class="sg-h">${need.length ? "Waiting for others" : "You've voted on everything"} <span class="sg-n muted">${rest.length}</span></h3><p class="s-muted sg-sub">${esc(organizerNames(plan))} will accept or skip these.</p>${rest.map((s) => card(plan, s, solo)).join("")}`;
    }
    if (past.length) {
      html += `<section class="sg-past" data-testid="decide-past"><h3 class="sg-h">Past dates <span class="sg-n muted">${past.length}</span></h3>
        <p class="s-muted sg-sub">These days are over, so there's nothing left to decide.</p>
        ${past.map((s) => { const info = sentence(plan, s); return `<div class="sg-past-row" data-sid="${esc(s.id)}" data-testid="past-proposal">${G_.avatar(info.author, 24)}<span class="sg-past-t"><span>${info.text}</span><small>${info.date ? esc(U.fmtDay(info.date)) : ""}</small></span><button class="s-btn sm" data-act="dismiss" data-testid="decide-dismiss">Dismiss</button></div>`; }).join("")}
        ${past.length > 1 ? `<button class="sg-link" data-act="dismiss-all">Dismiss all</button>` : ""}
      </section>`;
    }
    if (fam.length > 1) {
      html += `<button class="sg-versions" data-act="compare" data-testid="compare-versions"><span class="ic">🔀</span><span><b>Compare versions</b><small>${plural(fam.length, "version")} of this trip · pick a favorite</small></span><span class="chev">›</span></button>`;
    }
    if (resolved.length) {
      html += `<details class="sg-recent" ${ui.openRecent ? "open" : ""}><summary>Recently decided <span class="s-muted">(${resolved.length})</span></summary><ul>${resolved.map((s) => {
        const info = sentence(plan, s), by = G_.member(plan, s.resolvedBy);
        const lbl = { accepted: ["✅", "Accepted"], declined: ["⏸", "Not now"], withdrawn: ["↩︎", "Withdrawn"] }[s.status] || ["•", s.status];
        return `<li data-sid="${esc(s.id)}"><span class="ic" aria-hidden="true">${lbl[0]}</span><span class="tx">${info.text.replace(/<\/?b>/g, "")}<small>${lbl[1]}${by && s.status !== "withdrawn" ? ` by ${s.resolvedBy === me ? "you" : esc(firstName(by))}` : ""} · ${esc(ago(s.resolvedAt))}</small></span>${org && s.status !== "accepted" ? `<button class="s-btn sm" data-act="reopen">Reopen</button>` : ""}</li>`;
      }).join("")}</ul></details>`;
    }
    el.innerHTML = `<div class="sg-sheet">${html}</div>`;
    wireDecide(el.firstElementChild, plan); // the body element persists across renders: bind to the fresh root
    // Opened for one suggestion (a map pin): bring it into view once and mark it.
    if (args?.focus) {
      const c = el.querySelector(`[data-sid="${CSS.escape(args.focus)}"]`);
      if (c) {
        c.classList.add("sg-focus");
        if (!args._scrolled) { args._scrolled = true; requestAnimationFrame(() => c.scrollIntoView({ block: "center" })); }
      }
    }

  }

  function wireDecide(el, plan) {
    const pid = plan.id;
    const sidOf = (t) => t.closest("[data-sid]")?.dataset.sid;
    $(".sg-recent", el)?.addEventListener("toggle", (e) => { ui.openRecent = e.currentTarget.open; });
    el.querySelectorAll("form.sg-comment").forEach((f) => {
      const inp = $("input", f), btn = $("button", f);
      inp.addEventListener("input", () => { btn.hidden = !inp.value.trim(); });
      f.addEventListener("submit", (e) => {
        e.preventDefault();
        const v = inp.value.trim(); if (!v) return;
        const sid = sidOf(f); inp.value = ""; inp.blur();
        G().comment(pid, sid, v);
        App.sheets.refresh();
      });
    });
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]"); if (!b || b.tagName === "FORM") return;
      const act = b.dataset.act, sid = sidOf(b), p = S.get(pid);
      const s = sid && p.suggestions.find((x) => x.id === sid);
      const title = s ? sentence(p, s).text.replace(/<[^>]+>/g, "") : "";
      switch (act) {
        case "up": G().vote(pid, sid, 1); break;
        case "down": G().vote(pid, sid, -1); break;
        case "accept": {
          const ok = G().direct(() => G().accept(pid, sid));
          if (ok) App.undoToast(`Accepted: ${shortTitle(p, s)}`); else App.ui.toast("Couldn't apply this: the activity or stop it changes is gone.");
          break;
        }
        case "decline": G().decline(pid, sid); App.undoToast(`Not now: ${shortTitle(p, s)}`); break;
        case "withdraw": G().withdraw(pid, sid); App.undoToast("Suggestion withdrawn"); break;
        case "reopen": G().reopen(pid, sid); App.ui.toast("Back on the list"); break;
        case "dismiss": dismiss(pid, [sid]); break;
        case "dismiss-all": dismiss(pid, G().open(S.get(pid)).filter((x) => isPast(S.get(pid), x)).map((x) => x.id)); break;
        case "compare": App.sheets.open("compare"); break;
        case "show": {
          const iso = b.dataset.date; App.sheets.close();
          if (iso) { App.plan?.scrollTo?.(iso); App.emit("select:day", { iso }); }
          break;
        }
      }
      void title;
      if (App.sheets.current()?.id === "decide") App.sheets.refresh();
    });
  }
  /** Past-date suggestions: organizers close them for everyone (as "Not now"), travelers hide them for themselves. */
  function dismiss(pid, ids) {
    const p = S.get(pid); if (!p || !ids.length) return;
    if (G().isOrganizer(p) && !App.readOnly?.(p)) {
      S.update(pid, (x) => { const at = new Date().toISOString(), by = G().meId(x); x.suggestions.forEach((s) => { if (ids.includes(s.id) && s.status === "open") Object.assign(s, { status: "declined", resolvedBy: by, resolvedAt: at }); }); }, "dismiss past suggestions");
      App.undoToast(ids.length === 1 ? "Dismissed" : `Dismissed ${ids.length}`);
    } else {
      ids.forEach((id) => hideForMe(pid, id));
      App.ui.toast(ids.length === 1 ? "Dismissed" : `Dismissed ${ids.length}`);
      App.emit("plan:changed", { plan: p, reason: "dismiss" });
    }
  }
  function shortTitle(p, s) {
    const d = s.data || {}, b = s.before || {};
    return d.title || b.title || d.name || b.name || "suggestion";
  }

  App.sheets.register("decide", {
    title: (args, plan) => {
      const n = plan ? G().open(plan).filter((s) => !isPast(plan, s)).length : 0;
      const word = plan && G().isOrganizer(plan) && !App.readOnly?.(plan) ? "To decide" : "Suggestions";
      return n ? `${word} · ${n}` : word;
    },
    width: 480,
    render: renderDecide,
  });

  // ───────────── Versions ─────────────
  const norm = (t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim();
  const isVersion = (plan) => !!plan?.variantOf && !!S.get(plan.variantOf);
  App.versions = {
    isVersion,
    root: (plan) => G().rootOf(plan),
    family: (plan) => G().family(plan),
    /** "Make a private version to try changes": copy the trip (as a version of its main trip), switch to it. */
    create(planId) {
      const src = S.get(planId); if (!src) return null;
      const v = G().createVariant(planId);
      if (!v) return null;
      // createVariant makes the copy active; move to its route.
      App.router.go("trip", v.id);
      App.ui.toast(`You're editing “${v.name}”. Only you can see it; the main trip is unchanged.`);
      return v;
    },
    /** Can the person looking at this version send its changes to the main trip as suggestions? Its creator, when they
     *  don't organize the main trip themselves (organizers have "Use this version" instead). */
    canSuggest(v) {
      if (!v?.variantOf) return false;
      const root = G().rootOf(v);
      if (!root || root.id === v.id || App.readOnly?.(root)) return false;
      const me = G().meId(root);
      return !!me && v.variantAuthor === me && G().meId(v) === me && !G().isOrganizer(root);
    },
    /** What sending a version would create on the main trip: add/remove activities + one idea for stop/night changes. */
    proposal(v) {
      const root = G().rootOf(v); if (!root || root === v) return { adds: [], removes: [], idea: null };
      const isThing = (e) => !e.intercity && e.kind !== "travel" && e.kind !== "lodging";
      const rt = new Set(root.events.filter(isThing).map((e) => norm(e.title))), vt = new Set(v.events.filter(isThing).map((e) => norm(e.title)));
      const adds = v.events.filter((e) => isThing(e) && !rt.has(norm(e.title)));
      const removes = root.events.filter((e) => isThing(e) && !vt.has(norm(e.title)));
      const parts = stopChanges(root, v);
      const who = firstName(G().member(root, v.variantAuthor) || G().me(root));
      const idea = parts.length ? `${who}'s version: ${parts.join(", ")}` : null;
      return { adds, removes, idea };
    },
    /** The differences not sent yet: [{ type, data?, targetId? }]. A difference counts as sent while my suggestion for it
     *  is open or was declined (the outcome is in To decide); an edit to the version makes new ones. */
    unsent(v) {
      if (!App.versions.canSuggest(v)) return [];
      const root = G().rootOf(v), me = G().meId(root);
      const { adds, removes, idea } = App.versions.proposal(v);
      const mine = G().suggestions(root).filter((x) => x.authorId === me && (x.status === "open" || x.status === "declined"));
      const already = (type, key) => mine.some((x) => x.type === type && (type === "remove_event" ? x.targetId === key : norm(x.data?.title) === key));
      const out = [];
      adds.forEach((e) => {
        if (already("add_event", norm(e.title))) return;
        const data = U.clone(e); delete data.id; delete data.rsvp; delete data.createdBy; delete data.paidBy;
        if (data.stayId && !root.stays.some((x) => x.id === data.stayId)) data.stayId = null;
        out.push({ type: "add_event", data });
      });
      removes.forEach((e) => { if (!already("remove_event", e.id)) out.push({ type: "remove_event", targetId: e.id }); });
      if (idea && !already("idea", norm(idea))) out.push({ type: "idea", data: { title: idea } });
      return out;
    },
    /** Everything in this version is already with the organizer: the button reads "Sent to Maya ✓" (disabled). */
    sent(v) {
      if (!App.versions.canSuggest(v)) return false;
      const { adds, removes, idea } = App.versions.proposal(v);
      return !!(adds.length || removes.length || idea) && !App.versions.unsent(v).length;
    },
    /** "Suggest these changes to Maya": one suggestion per difference, on the main trip; nothing changes until accepted. */
    suggestChanges(versionId) {
      const v = S.get(versionId); if (!v || !App.versions.canSuggest(v)) return 0;
      const root = G().rootOf(v), org = organizerLabel(root);
      const todo = App.versions.unsent(v);
      // The note on each suggestion: no nested quotes ("From my version: Sam's version").
      const from = `From my version: ${v.name}`;
      todo.forEach((x) => G().suggest(root.id, { ...x, message: from }));
      const n = todo.length;
      App.shell?.renderHeader?.();   // the version banner's button turns into "Sent to Maya ✓"
      if (App.sheets.current()?.id === "compare") App.sheets.refresh();
      if (!n) { App.ui.toast(App.versions.sent(v) ? `Already sent to ${org}` : "Your version is the same as the main trip: nothing to send"); return 0; }
      App.ui.toast(`Sent ${plural(n, "suggestion")} to ${org}`, { ms: 6000, action: { label: "View", fn: () => openDecideOn(root.id) } });
      return n;
    },
    /** Make the main trip follow this version (stops + days); keeps people, suggestions, votes. One undo step. */
    use(versionId) {
      const v = S.get(versionId); if (!v) return false;
      const root = G().rootOf(v); if (!root || root.id === v.id) return false;
      if (S.active()?.id !== root.id) { S.setActive(root.id); App.router.go("trip", root.id); }
      S.update(root.id, (p) => {
        p.stays = U.clone(v.stays); p.events = U.clone(v.events);
        p.startDate = v.startDate; p.endDate = v.endDate;
        p.activity = p.activity || [];
        p.activity.push({ id: U.uid("act"), at: new Date().toISOString(), actorId: G().meId(p), text: `switched the trip to “${v.name}”`, icon: "🔀", ref: null });
      }, "use version");
      App.undoToast(`The trip now follows “${v.name}”`);
      return true;
    },
  };

  /** Go to a trip and open its To decide sheet once the trip is showing. */
  function openDecideOn(planId) {
    if (S.active()?.id === planId && App.shell?.current === "trip") { App.sheets.open("decide"); return; }
    const off = App.on("route", () => { off(); setTimeout(() => { if (S.active()?.id === planId) App.sheets.open("decide"); }, 0); });
    App.router.go("trip", planId);
  }

  // ───────────── Compare sheet ─────────────
  const cmp = { sel: null };
  function metrics(p) {
    // Cost per person is computed with the main trip's travelers so every version is compared on the same group.
    const root = G().rootOf(p), same = root && root !== p ? { ...p, members: root.members } : p;
    const pp = App.costs?.perPerson?.(same);
    // The viewer's own share in this version (same definition as the header's "your share").
    const me = G().meId(root || p), row = me ? App.costs?.model?.(same)?.people?.find((r) => r.member.id === me) : null;
    const mine = row && row.total > 0 ? Math.round(row.total) : null;
    const things = p.events.filter((e) => e.date && ["activity", "meal", "shopping", "nightlife"].includes(e.kind));
    return { pp, mine, nights: p.stays.map((s) => ({ name: s.name, n: App.q.nights(s) })), titles: new Set(things.map((e) => norm(e.title))), days: App.q.days(p) };
  }
  /** Stop and date changes in plain words: ["skip Shenzhen", "+1 night in Hong Kong", "starts Jan 3"]. */
  function stopChanges(base, p) {
    const out = [];
    const bn = new Map(base.stays.map((s) => [norm(s.name), s])), pn = new Map(p.stays.map((s) => [norm(s.name), s]));
    const removed = base.stays.filter((s) => !pn.has(norm(s.name))).map((s) => s.name);
    const added = p.stays.filter((s) => !bn.has(norm(s.name))).map((s) => s.name);
    if (removed.length) out.push(`skip ${removed.join(", ")}`);
    if (added.length) out.push(`add ${added.join(", ")}`);
    p.stays.forEach((s) => { const b = bn.get(norm(s.name)); if (!b) return; const d = App.q.nights(s) - App.q.nights(b); if (d) out.push(`${d > 0 ? "+" : "−"}${plural(Math.abs(d), "night")} in ${s.name}`); });
    if (p.startDate !== base.startDate) out.push(`starts ${U.fmtDate(p.startDate)}`);
    if (p.endDate !== base.endDate) out.push(`ends ${U.fmtDate(p.endDate)}`);
    return out;
  }
  function differences(base, p) {
    // "skip Shenzhen" → "Skips Shenzhen", "add Macau" → "Adds Macau", "starts Jan 3" → "Starts Jan 3"
    const out = stopChanges(base, p).map((t) => t.replace(/^(skip|add) /, "$1s ").replace(/^./, (c) => c.toUpperCase()));
    const mb = metrics(base), mp = metrics(p);
    const plus = [...mp.titles].filter((t) => !mb.titles.has(t)).length, minus = [...mb.titles].filter((t) => !mp.titles.has(t)).length;
    if (plus) out.push(`${plural(plus, "new activity", "new activities")}`);
    if (minus) out.push(`${plural(minus, "activity", "activities")} dropped`);
    if (mp.pp != null && mb.pp != null && Math.abs(mp.pp - mb.pp) >= 1) {
      // A stop with no hotel price makes a version look cheaper than it is: say so instead of overstating it
      const unpriced = (x) => x.stays.filter((st) => !st.hotel?.pn && !st.hotel?.total && !App.data.hotelsFor(st).length).map((st) => st.name);
      const gap = [...new Set([...unpriced(p), ...unpriced(base)])];
      out.push(`${U.money(Math.abs(mp.pp - mb.pp))} ${mp.pp < mb.pp ? "cheaper" : "more"} on average per person${gap.length ? ` (no hotel price yet for ${gap.join(", ")})` : ""}`);
    }
    return out;
  }
  const daySig = (p, iso) => {
    if (!p.startDate || iso < p.startDate || iso > p.endDate) return "∅";
    return (App.q.stayForDate(p, iso)?.name || "") + "#" + App.q.eventsOn(p, iso).map((e) => norm(e.title)).sort().join("|");
  };

  function renderCompare(el, args, plan) {
    const G_ = G(), root = G_.rootOf(plan), fam = G_.family(plan);
    if (fam.length < 2) {
      const can = !App.readOnly?.(plan);
      el.innerHTML = `<div class="sg-done"><div class="sg-done-emoji">🔀</div><h3>Only one version</h3><p class="s-muted">${can ? "Want to try a different route or schedule without changing the trip? Make your own version and compare." : "People on the trip can make their own version to try changes."}</p>${can ? `<button class="s-btn primary" data-act="new">Make a private version to try changes</button>` : ""}</div>`;
      $("[data-act=new]", el)?.addEventListener("click", () => App.sheets.open("version-new"));
      return;
    }
    const ids = fam.map((p) => p.id);
    if (fam.length <= 3) cmp.sel = ids.slice();
    else if (!cmp.sel || cmp.sel.some((id) => !ids.includes(id)) || cmp.sel.length < 2) {
      cmp.sel = [root.id, ...(plan.id !== root.id ? [plan.id] : []), ...fam.slice(1).map((p) => p.id).filter((id) => id !== plan.id)].slice(0, 3);
    }
    const cols = cmp.sel.map((id) => S.get(id)).filter(Boolean);
    const me = G_.meId(root), org = !App.readOnly?.(root) && G_.isOrganizer(root), solo = isSolo(root);
    const showShare = !solo && !App.readOnly?.(root) && !!G_.members(root).find((x) => x.id === me);
    const privateVersions = !!App.sync?.online; // online, a version is only visible to its creator
    const votes = root.versionVotes || {};
    const label = (p) => (p.id === root.id ? "Main trip" : p.name);
    const author = (p) => (p.id === root.id ? null : G_.member(root, p.variantAuthor));
    const base = root, mb = metrics(base);

    // Say exactly what this person can do here: organizers "Use this version"; a version's creator sends its changes.
    const orgName = organizerLabel(root), mineShown = cols.some((p) => App.versions.canSuggest(p));
    const intro = solo ? "Pick the version you like best. “Use this version” makes the trip follow it."
      : org ? `${privateVersions ? "Versions are private: only their creator sees them. " : "Star your favorite. "}“Use this version” makes the main trip follow it.`
      : mineShown ? `${privateVersions ? "Only you can see your version. " : "Star your favorite. "}Like it? “Suggest these changes to ${orgName}” sends each difference to ${orgName} for approval.`
      : privateVersions ? `Versions are private: only their creator sees them. ${cap(orgName)} decides what the trip follows.`
      : `Star your favorite. ${cap(orgName)} picks the one the trip will follow.`;

    const allDays = [...new Set(cols.flatMap((p) => App.q.days(p)))].sort();
    const diffDays = allDays.filter((iso) => new Set(cols.map((p) => daySig(p, iso))).size > 1);

    const pick = fam.length > 3 ? `<div class="cv-pick" role="group" aria-label="Versions to compare">${fam.map((p) => `<button class="cv-chip ${cmp.sel.includes(p.id) ? "on" : ""}" data-pick="${esc(p.id)}" aria-pressed="${cmp.sel.includes(p.id)}">${esc(label(p))}</button>`).join("")}<small class="s-muted">Up to 3</small></div>` : "";

    const head = cols.map((p) => {
      const m = metrics(p), a = author(p), voters = Object.keys(votes).filter((k) => votes[k] === p.id && G_.member(root, k));
      // Each person sees their own share ("your share", like the header); the group average is labelled as one.
      const share = showShare && m.mine != null, big = share ? m.mine : m.pp, bigBase = share ? mb.mine : mb.pp;
      const dpp = big != null && bigBase != null && p.id !== root.id ? big - bigBase : 0;
      const diffs = p.id === root.id ? [] : differences(base, p);
      const nights = m.nights.map((x) => `<li><span>${esc(x.name)}</span><b>${x.n}</b></li>`).join("");
      return `<section class="cv-col ${p.id === plan.id ? "viewing" : ""}" data-pid="${esc(p.id)}" style="--c:${esc(a?.color || "#3c4043")}">
        <header class="cv-h">${a ? G_.avatar(a, 28) : `<span class="cv-main" aria-hidden="true">🧭</span>`}<div><b>${esc(label(p))}</b>${p.id === plan.id ? `<small>You're viewing this</small>` : ""}</div></header>
        <div class="cv-cost" data-testid="version-cost"><b>${big != null ? U.money(big) : "—"}</b><small>${share ? "your share" : "average per person"}${Math.abs(dpp) >= 1 ? ` · <span class="${dpp < 0 ? "good" : "bad"}">${dpp < 0 ? "−" : "+"}${U.money(Math.abs(dpp))}</span>` : ""}</small>${share && m.pp != null ? `<small class="cv-avg">${U.money(m.pp)} average per person</small>` : ""}</div>
        <div class="cv-sec"><h4>Nights</h4><ul class="cv-nights">${nights || `<li class="s-muted">No stops</li>`}</ul></div>
        <div class="cv-sec"><h4>What's different</h4>${p.id === root.id ? `<p class="s-muted">The trip as it is now.</p>` : diffs.length ? `<ul class="cv-diff">${diffs.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : `<p class="s-muted">Same as the main trip.</p>`}</div>
        <div class="cv-act">
          ${solo || privateVersions ? "" : `<button class="cv-fav ${votes[me] === p.id ? "on" : ""}" data-act="fav" aria-pressed="${votes[me] === p.id}" data-testid="version-vote">${votes[me] === p.id ? "★ Your favorite" : "☆ Favorite"}</button>
          <div class="cv-voters">${voters.length ? G_.avatarStack(root, voters, 22, 5) + `<small>${plural(voters.length, "vote")}</small>` : `<small class="s-muted">No votes yet</small>`}</div>`}
          ${p.id !== plan.id ? `<button class="s-btn sm" data-act="open">Open</button>` : ""}
          ${org && p.id !== root.id ? `<button class="s-btn primary" data-act="use" data-testid="use-version">Use this version</button>` : ""}
          ${!org && App.versions.canSuggest(p) ? (App.versions.sent(p) ? `<button class="s-btn sent" data-testid="suggest-version" disabled>Sent to ${esc(orgName)} ✓</button>` : `<button class="s-btn primary" data-act="suggest" data-testid="suggest-version">Suggest these changes to ${esc(orgName)}</button>`) : ""}
        </div>
      </section>`;
    }).join("");

    const days = diffDays.length ? diffDays.map((iso) => `<div class="cv-day"><div class="cv-dayh">${esc(U.fmtDay(iso))}</div><div class="cv-row" style="--n:${cols.length}">${cols.map((p) => {
      if (!p.startDate || iso < p.startDate || iso > p.endDate) return `<div class="cv-cell s-muted">Not on this trip</div>`;
      const st = App.q.stayForDate(p, iso), evs = App.q.eventsOn(p, iso);
      return `<div class="cv-cell"><div class="cv-stay">${esc(st?.name || "")}</div>${evs.length ? `<ul>${evs.map((e) => `<li>${U.eventIcon(e)} ${esc(e.title)}</li>`).join("")}</ul>` : `<p class="s-muted">Free day</p>`}</div>`;
    }).join("")}</div></div>`).join("") : `<p class="s-muted">The day-by-day plans are the same.</p>`;

    el.innerHTML = `<div class="cv">${pick}
      <p class="s-muted cv-intro" data-testid="compare-intro">${esc(intro)}</p>
      <div class="cv-cols" style="--n:${cols.length}">${head}</div>
      <h3 class="sg-h">Days that differ <span class="sg-n muted">${diffDays.length}</span></h3>
      <div class="cv-days">${days}</div></div>`;

    el.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.pick;
      if (cmp.sel.includes(id)) { if (cmp.sel.length > 2) cmp.sel = cmp.sel.filter((x) => x !== id); }
      else { cmp.sel = [...cmp.sel, id]; if (cmp.sel.length > 3) cmp.sel.splice(1, 1); }
      cmp.sel.sort((a, b2) => ids.indexOf(a) - ids.indexOf(b2));
      App.sheets.refresh();
    }));
    el.querySelectorAll(".cv-col [data-act]").forEach((b) => b.addEventListener("click", () => {
      const pid = b.closest("[data-pid]").dataset.pid;
      if (b.dataset.act === "fav") {
        S.update(root.id, (p) => { p.versionVotes = { ...(p.versionVotes || {}) }; if (p.versionVotes[me] === pid) delete p.versionVotes[me]; else p.versionVotes[me] = pid; }, "vote version", { undoable: false });
        App.sheets.refresh();
      } else if (b.dataset.act === "open") {
        App.sheets.close(); App.router.go("trip", pid);
      } else if (b.dataset.act === "suggest") {
        App.versions.suggestChanges(pid);
      } else if (b.dataset.act === "use") {
        App.sheets.close(); App.versions.use(pid);
      }
    }));
  }

  App.sheets.register("compare", { title: "Compare versions", width: 760, render: renderCompare });

  App.decide = { count, pending, needsMe, sentence, isPast, organizerLabel, mine, updates };
})();
