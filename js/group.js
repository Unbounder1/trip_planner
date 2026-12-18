/* Tripboard groups: members, "acting as", suggest mode, suggestions (votes, comments, accept/decline),
 * RSVPs, plan variants (alternative versions to compare) and an activity log.
 *
 * Local-first: members are profiles inside a plan; "who am I" is remembered per plan on this device. Groups share
 * by exporting/importing the plan file; App.group.mergeImport() merges suggestions/votes/comments/RSVPs from a
 * teammate's copy into yours without overwriting your own edits.
 *
 * ── Model additions (all optional on old plans; normalized by App.group.ensure) ──────────────────────────────
 * plan.members: [{ id, name, color, emoji, role: "organizer"|"member" }]
 * plan.suggestions: [Suggestion]
 * plan.activity: [{ id, at, actorId, text, icon, ref: {suggestionId?, eventId?} }]   (newest last, capped)
 * plan.variantOf: planId | null       // this plan is an alternative version of another plan
 * plan.variantAuthor: memberId | null
 * event.rsvp: { [memberId]: "going" | "maybe" | "no" }   (missing = going)
 * event.createdBy / stay.createdBy: memberId (attribution, optional)
 *
 * Suggestion {
 *   id, authorId, createdAt, status: "open"|"accepted"|"declined"|"withdrawn", resolvedBy, resolvedAt,
 *   type: "add_event"|"edit_event"|"remove_event"|"add_stop"|"edit_stop"|"remove_stop"|"hotel"|"idea",
 *   targetId,             // event/stay id for edit/remove/hotel
 *   data,                 // add_*: full draft; edit_*: patch; hotel: hotel object or null; idea: { title }
 *   before,               // snapshot of the target when suggested (for diffs)
 *   message,              // the author's reason
 *   votes: { [memberId]: 1 | -1 }, comments: [{ id, authorId, text, at }]
 * }
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { esc } = U;
  const G = (App.group = {});

  const COLORS = ["#1a73e8", "#d93025", "#188038", "#e37400", "#9334e6", "#00897b", "#c2185b", "#3949ab", "#6d4c41", "#0097a7"];
  const EMOJI = ["🦊", "🐼", "🐯", "🦉", "🐙", "🦁", "🐨", "🐸", "🦄", "🐳", "🐝", "🦋"];
  G.COLORS = COLORS; G.EMOJI = EMOJI;

  // ───────────── Members & identity ─────────────
  /** Travelers on the trip. View-only people (member.viewer, set by the server) are not part of the group. */
  G.members = (plan) => (plan?.members || []).filter((m) => !m.viewer);
  G.allMembers = (plan) => plan?.members || [];
  G.member = (plan, id) => G.allMembers(plan).find((m) => m.id === id) || null;
  /** True when signed in to a Tripboard server: identity comes from the account, not a local picker. */
  /** …or looking at a trip through a view-only link without an account (App.sync.anon): then nobody is "me". */
  G.online = () => !!App.auth?.user || !!App.sync?.anon;
  G.meId = (plan) => {
    if (!plan) return null;
    if (G.online()) { const uid = App.auth?.user?.id; return (uid && G.allMembers(plan).find((m) => m.userId === uid)?.id) || null; }
    const id = (S.prefs()["group.me"] || {})[plan.id]; return G.member(plan, id) ? id : G.members(plan)[0]?.id || null; };
  G.me = (plan) => G.member(plan, G.meId(plan));
  G.setMe = (planId, memberId) => { if (G.online()) return;  const all = { ...(S.prefs()["group.me"] || {}) }; all[planId] = memberId; S.setPref("group.me", all); App.emit("group:me", { planId, memberId }); App.emit("plan:changed", { plan: S.get(planId), reason: "switch person" }); };
  G.initials = (name) => (name || "?").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  /** An auto-made seat from "How many people?" ("Traveler 2") that nobody has joined or named yet. */
  G.unjoined = (m) => !!m && !m.userId && !m.viewer && /^Traveler \d+$/i.test((m.name || "").trim()) && (m.placeholder === true || G.online());
  /** Name as shown in lists: online, "Traveler 2 · not joined yet" for an empty seat, else the name. Local mode has
   *  no joining (UX audit 12), so a seat there is just "Traveler 2". */
  G.displayName = (m) => (!m ? "Someone" : G.unjoined(m) && G.online() ? `${m.name} · not joined yet` : m.name);
  /** " (you)" after a name, unless the name already says it (a local trip's first member is called "You"). */
  G.youTag = (m) => (/^you$/i.test((m?.name || "").trim()) ? "" : " (you)");
  /** Online trip planned for more people than have joined (plan.expectedPeople): { want, have, missing, text }, with
   *  text = "2 haven't joined" / "1 hasn't joined" (the one phrase used by the header, Costs and People); else null. */
  G.waiting = (plan) => {
    const want = +plan?.expectedPeople || 0, have = G.members(plan).length, missing = want - have;
    if (!plan || !G.online() || App.sync?.anon || missing <= 0 || App.sync?.role?.(plan.id) === "viewer") return null;
    return { want, have, missing, text: `${missing} ${missing === 1 ? "hasn't" : "haven't"} joined` };
  };
  /** Avatar chip HTML. size: px. opts.ring adds a white ring (for stacks). Empty seats get a neutral person icon. */
  G.avatar = (m, size = 24, opts = {}) => {
    if (G.unjoined(m)) return `<span class="gp-av pending ${opts.ring ? "ring" : ""}" style="width:${size}px;height:${size}px" title="${esc(G.displayName(m))}"><svg viewBox="0 0 24 24" width="${Math.round(size * 0.62)}" height="${Math.round(size * 0.62)}" aria-hidden="true"><circle cx="12" cy="8" r="4" fill="currentColor"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7z" fill="currentColor"/></svg></span>`;
    if (!m) return `<span class="gp-av unknown" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.45)}px" title="Unknown">?</span>`;
    const inner = m.emoji ? `<span style="font-size:${Math.round(size * 0.62)}px;line-height:1">${esc(m.emoji)}</span>` : esc(G.initials(m.name));
    return `<span class="gp-av ${opts.ring ? "ring" : ""}" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px;background:${m.emoji ? m.color + "22" : m.color};color:${m.emoji ? m.color : "#fff"};${m.emoji ? `box-shadow: inset 0 0 0 2px ${m.color};` : ""}" title="${esc(m.name)}">${inner}</span>`;
  };
  G.avatarStack = (plan, ids, size = 22, max = 4) => {
    const ms = ids.map((id) => G.member(plan, id)).filter(Boolean);
    return `<span class="gp-stack">${ms.slice(0, max).map((m) => G.avatar(m, size, { ring: true })).join("")}${ms.length > max ? `<span class="gp-av more ring" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px">+${ms.length - max}</span>` : ""}</span>`;
  };
  G.nameChip = (m) => (m ? `<span class="gp-name" style="--c:${m.color}">${G.avatar(m, 18)}<b>${esc(m.name)}</b></span>` : `<span class="gp-name">Someone</span>`);

  /** An emoji nobody on this trip has yet (from `pool`, default G.EMOJI); null when all are taken. Two people with
   *  the same emoji looked identical in avatar stacks (UX audit 8). `exceptId`: ignore that member's own emoji. */
  G.freeEmoji = (plan, pool = EMOJI, exceptId = null) => {
    const used = new Set(G.allMembers(plan).filter((m) => m.id !== exceptId).map((m) => m.emoji).filter(Boolean));
    return pool.find((e) => !used.has(e)) || null;
  };
  /** True when another member of the trip already uses this emoji. */
  G.emojiTaken = (plan, emoji, exceptId = null) => !!emoji && G.allMembers(plan).some((m) => m.id !== exceptId && m.emoji === emoji);

  G.addMember = (planId, { name, color, emoji, role = "member" } = {}) => {
    let created;
    S.update(planId, (p) => {
      p.members = p.members || [];
      const used = new Set(p.members.map((m) => m.color));
      if (emoji && G.emojiTaken(p, emoji)) emoji = G.freeEmoji(p);
      created = { id: U.uid("m"), name: (name || "Guest").trim(), color: color || COLORS.find((c) => !used.has(c)) || COLORS[p.members.length % COLORS.length], emoji: emoji ?? null, role };
      p.members.push(created);
      logInto(p, created.id, `joined the group`, "👋");
    }, "add person");
    return created;
  };
  G.updateMember = (planId, id, patch) => S.update(planId, (p) => { const m = (p.members || []).find((x) => x.id === id); if (m) Object.assign(m, patch); }, "edit person");
  G.removeMember = (planId, id) => S.update(planId, (p) => {
    p.members = (p.members || []).filter((m) => m.id !== id);
    (p.events || []).forEach((e) => { if (e.rsvp) delete e.rsvp[id]; });
    (p.suggestions || []).forEach((s) => { if (s.votes) delete s.votes[id]; });
  }, "remove person");

  // ───────────── Ensure / normalize ─────────────
  G.ensure = function (plan) {
    if (!plan) return plan;
    plan.members = plan.members || [];
    plan.suggestions = plan.suggestions || [];
    plan.activity = plan.activity || [];
    if (!plan.members.length) plan.members.push({ id: "m_me", name: "Me", color: COLORS[0], emoji: null, role: "organizer" });
    plan.suggestions.forEach((s) => { s.votes = s.votes || {}; s.comments = s.comments || []; s.status = s.status || "open"; });
    return plan;
  };
  const baseNormalize = App.model.normalizePlan;
  App.model.normalizePlan = (p) => G.ensure(baseNormalize(p));

  // ───────────── Activity log ─────────────
  function logInto(p, actorId, text, icon = "•", ref = null) {
    p.activity = p.activity || [];
    p.activity.push({ id: U.uid("act"), at: new Date().toISOString(), actorId, text, icon, ref });
    if (p.activity.length > 300) p.activity.splice(0, p.activity.length - 300);
  }
  G.log = (planId, text, icon, ref) => S.update(planId, (p) => logInto(p, G.meId(p), text, icon, ref), "log", { undoable: false, silent: true });

  // ───────────── Suggest mode (Docs-style) ─────────────
  /** Organizers decide; travelers' edits become suggestions when the trip requires approval (default). */
  G.isOrganizer = (plan, memberId = G.meId(plan)) => {
    const m = G.member(plan, memberId);
    if (G.online() && plan && App.sync?.role) {
      // Online the server is the authority: its owner organizes, viewers never do, everyone else per their member role.
      const self = memberId === G.meId(plan), role = App.sync.role(plan.id);
      if (self && role === "owner") return true;
      if (self && role === "viewer") return false;
      return !!m && m.role === "organizer";
    }
    return !m || m.role === "organizer";
  };
  G.approval = (plan) => plan?.approval || "organizers";          // "organizers" | "everyone"
  G.canDecide = (plan) => G.isOrganizer(plan);
  G.suggestMode = (planId) => { const p = S.get(planId); return !!p && G.approval(p) === "organizers" && !G.isOrganizer(p) && G.members(p).length > 1; };
  G.setSuggestMode = (planId, on) => { const all = { ...(S.prefs()["group.suggest"] || {}) }; all[planId] = !!on; S.setPref("group.suggest", all); App.emit("group:mode", { planId, on: !!on }); };

  // ───────────── Suggestions ─────────────
  /** Decisions on my suggestions that I've already been told about ("Maya accepted your suggestion"), kept per trip
   *  and member in localStorage on their own key (a fast cache, merged on write so two open tabs can't undo each
   *  other) and, on a server trip, on my member in the shared trip (member.seenDecisions, the latest 200), so each
   *  decision is announced once per account, not once per browser (UX audit 11). */
  const seenKey = (plan, me) => `tb.sugSeen.v2:${plan.id}:${me}`;
  G.seenDecisions = (plan, me = G.meId(plan)) => {
    if (!plan || !me) return new Set();
    let ids = [];
    try { ids = JSON.parse(localStorage.getItem(seenKey(plan, me)) || "[]"); } catch (e) { /* bad data: start over */ }
    const old = (S.prefs().sugSeen || {})[plan.id] || [];        // before v2: one list per trip in the store prefs
    const synced = G.member(plan, me)?.seenDecisions;
    return new Set([...(Array.isArray(ids) ? ids : []), ...old, ...(Array.isArray(synced) ? synced : [])]);
  };
  G.markDecisionsSeen = (plan, ids, me = G.meId(plan)) => {
    if (!plan || !me || !ids?.length) return;
    const all = [...new Set([...G.seenDecisions(plan, me), ...ids])].slice(-300);
    try { localStorage.setItem(seenKey(plan, me), JSON.stringify(all)); } catch (e) { /* storage full: worst case the toast shows again */ }
    // The account's copy travels with the trip (sync pushes it like any edit). Not undoable: it isn't a trip change.
    const m = G.member(plan, me);
    if (!G.online() || !App.auth?.user || !m || m.viewer || App.sync?.role?.(plan.id) === "viewer") return;
    const have = new Set(Array.isArray(m.seenDecisions) ? m.seenDecisions : []);
    if (ids.every((id) => have.has(id))) return;
    setTimeout(() => S.update(plan.id, (p) => {
      const x = (p.members || []).find((y) => y.id === me); if (!x) return;
      x.seenDecisions = [...new Set([...(Array.isArray(x.seenDecisions) ? x.seenDecisions : []), ...ids])].slice(-200);
    }, "seen", { undoable: false }), 0);
  };
  /** My suggestions someone else accepted or declined that I haven't been told about yet. */
  G.unseenDecisions = (plan, me = G.meId(plan)) => {
    if (!plan || !me) return [];
    const seen = G.seenDecisions(plan, me);
    return (plan.suggestions || []).filter((s) => s.authorId === me && (s.status === "accepted" || s.status === "declined") && s.resolvedBy && s.resolvedBy !== me && !seen.has(s.id));
  };
  G.suggestions = (plan, { status } = {}) => (plan?.suggestions || []).filter((s) => !status || (Array.isArray(status) ? status.includes(status) : s.status === status));
  G.open = (plan) => G.suggestions(plan, { status: "open" });
  G.forTarget = (plan, targetId) => G.open(plan).filter((s) => s.targetId === targetId);

  /** Create a suggestion as the current person. Returns the suggestion. */
  G.suggest = function (planId, { type, targetId = null, data = null, message = "" }) {
    let sug;
    S.update(planId, (p) => {
      const me = G.meId(p);
      let before = null;
      if (targetId && /event|hotel/.test(type)) before = U.clone(p.events.find((e) => e.id === targetId) || p.stays.find((s) => s.id === targetId) || null);
      if (targetId && /stop/.test(type) || type === "hotel") before = U.clone(p.stays.find((s) => s.id === targetId) || before);
      sug = { id: U.uid("sug"), authorId: me, createdAt: new Date().toISOString(), status: "open", type, targetId, data: data ? U.clone(data) : null, before, message: message || "", votes: { [me]: 1 }, comments: [] };
      p.suggestions.push(sug);
      logInto(p, me, `suggested: ${G.describe(p, sug).title}`, "💡", { suggestionId: sug.id });
    }, "suggest");
    App.emit("group:suggested", { planId, suggestion: sug });
    return sug;
  };
  G.vote = (planId, sugId, value) => S.update(planId, (p) => {
    const s = p.suggestions.find((x) => x.id === sugId); if (!s) return;
    const me = G.meId(p);
    if (s.votes[me] === value) delete s.votes[me]; else s.votes[me] = value;
  }, "vote", { undoable: false });
  G.comment = (planId, sugId, text) => S.update(planId, (p) => {
    const s = p.suggestions.find((x) => x.id === sugId); if (!s || !text.trim()) return;
    s.comments.push({ id: U.uid("c"), authorId: G.meId(p), text: text.trim(), at: new Date().toISOString() });
    logInto(p, G.meId(p), `commented on “${G.describe(p, s).title}”`, "💬", { suggestionId: s.id });
  }, "comment");
  G.tally = (plan, s) => {
    const v = Object.values(s.votes || {});
    const up = v.filter((x) => x > 0).length, down = v.filter((x) => x < 0).length, n = Math.max(1, G.members(plan).length);
    return { up, down, voters: v.length, members: n, majority: up > n / 2, against: down >= n / 2 && down > up };
  };

  /** Accept: apply the change to the plan (one undo step) and mark accepted. */
  G.accept = function (planId, sugId) {
    let ok = true, title = "";
    S.update(planId, (p) => {
      const s = p.suggestions.find((x) => x.id === sugId);
      if (!s || s.status !== "open") { ok = false; return; }
      title = G.describe(p, s).title;
      try { applyTo(p, s); } catch (e) { console.error(e); ok = false; return; }
      s.status = "accepted"; s.resolvedBy = G.meId(p); s.resolvedAt = new Date().toISOString();
      logInto(p, G.meId(p), `accepted ${G.member(p, s.authorId)?.name || "a"}'s suggestion: ${title}`, "✅", { suggestionId: s.id });
    }, "accept suggestion");
    return ok;
  };
  G.decline = (planId, sugId) => S.update(planId, (p) => {
    const s = p.suggestions.find((x) => x.id === sugId); if (!s || s.status !== "open") return;
    s.status = "declined"; s.resolvedBy = G.meId(p); s.resolvedAt = new Date().toISOString();
    logInto(p, G.meId(p), `declined: ${G.describe(p, s).title}`, "✖︎", { suggestionId: s.id });
  }, "decline suggestion");
  G.withdraw = (planId, sugId) => S.update(planId, (p) => {
    const s = p.suggestions.find((x) => x.id === sugId); if (!s || s.status !== "open") return;
    s.status = "withdrawn"; s.resolvedBy = G.meId(p); s.resolvedAt = new Date().toISOString();
  }, "withdraw suggestion");
  G.reopen = (planId, sugId) => S.update(planId, (p) => { const s = p.suggestions.find((x) => x.id === sugId); if (s && s.status !== "accepted") { s.status = "open"; s.resolvedBy = s.resolvedAt = null; } }, "reopen suggestion");
  G.editSuggestion = (planId, sugId, patch) => S.update(planId, (p) => { const s = p.suggestions.find((x) => x.id === sugId); if (s && s.status === "open") Object.assign(s, patch); }, "edit suggestion");

  function applyTo(p, s) {
    const ev = (id) => p.events.find((e) => e.id === id);
    const st = (id) => p.stays.find((x) => x.id === id);
    switch (s.type) {
      case "add_event": p.events.push(App.model.normalizeEvent({ ...U.clone(s.data), id: U.uid("ev"), createdBy: s.authorId })); break;
      case "edit_event": { const e = ev(s.targetId); if (!e) throw new Error("That item no longer exists."); Object.assign(e, U.clone(s.data)); break; }
      case "remove_event": p.events = p.events.filter((e) => e.id !== s.targetId); break;
      case "add_stop": p.stays.push(App.model.normalizeStay({ ...U.clone(s.data), id: U.uid("stay"), createdBy: s.authorId }, p.stays.length)); break;
      case "edit_stop": { const x = st(s.targetId); if (!x) throw new Error("That stop no longer exists."); Object.assign(x, U.clone(s.data)); break; }
      case "remove_stop": p.stays = p.stays.filter((x) => x.id !== s.targetId); p.events.forEach((e) => { if (e.stayId === s.targetId) e.stayId = null; }); break;
      case "hotel": { const x = st(s.targetId); if (!x) throw new Error("That stop no longer exists."); x.hotel = s.data ? U.pickHotelFields(s.data) : null; break; }
      case "idea": p.events.push(App.model.normalizeEvent({ kind: "activity", title: s.data?.title || "Idea", date: null, status: "idea", notes: s.message, createdBy: s.authorId, ...(s.data || {}) })); break;
    }
  }

  /** Human description for UI: { icon, verb, title, detail, diff: [{label, from, to}], date, stayId, lat, lng } */
  G.describe = function (plan, s) {
    const d = s.data || {}, b = s.before || {};
    const evTitle = d.title || b.title || "item";
    const when = (x) => (x?.date ? `${U.fmtDay(x.date)}${x.start ? " · " + U.fmtTimeRange(x.start, x.end) : ""}` : "Unscheduled");
    const diff = [];
    if (s.type === "edit_event" || s.type === "edit_stop") {
      const labels = { title: "Title", date: "Date", start: "Start", end: "End", location: "Place", notes: "Notes", kind: "Type", checkin: "Check-in", checkout: "Check-out", name: "Name", status: "Status", cost: "Cost" };
      Object.keys(d).forEach((k) => {
        if (["lat", "lng", "from", "to", "links", "ref", "rsvp", "id"].includes(k)) return;
        const fmtv = (v) => (k === "date" || k === "checkin" || k === "checkout" ? U.fmtDay(v) : k === "start" || k === "end" ? U.fmtTime(v) || "All day" : k === "cost" ? (v?.usd != null ? U.money(v.usd) + (v.perPerson ? " per person" : "") : "—") : v == null || v === "" ? "—" : String(v));
        if (JSON.stringify(b[k] ?? null) !== JSON.stringify(d[k] ?? null)) diff.push({ label: labels[k] || k, from: fmtv(b[k]), to: fmtv(d[k]) });
      });
    }
    const base = { date: d.date || b.date || d.checkin || b.checkin || null, stayId: d.stayId || b.stayId || s.targetId || null, lat: d.lat ?? b.lat ?? null, lng: d.lng ?? b.lng ?? null, diff };
    switch (s.type) {
      case "add_event": return { ...base, icon: "＋", verb: "Add", title: `Add ${evTitle}`, detail: when(d) + (d.location ? ` · ${d.location}` : "") };
      case "edit_event": return { ...base, icon: "✎", verb: "Change", title: `Change ${evTitle}`, detail: diff.map((x) => `${x.label}: ${x.from} → ${x.to}`).join(" · ") || "Details" };
      case "remove_event": return { ...base, icon: "−", verb: "Remove", title: `Remove ${b.title || "item"}`, detail: when(b) };
      case "add_stop": return { ...base, icon: "📍", verb: "Add stop", title: `Add stop ${d.name || ""}`.trim(), detail: d.checkin ? `${U.fmtRange(d.checkin, d.checkout)}` : "" };
      case "edit_stop": return { ...base, icon: "✎", verb: "Change stop", title: `Change ${b.name || "stop"}`, detail: diff.map((x) => `${x.label}: ${x.from} → ${x.to}`).join(" · ") };
      case "remove_stop": return { ...base, icon: "−", verb: "Remove stop", title: `Remove stop ${b.name || ""}`.trim(), detail: b.checkin ? U.fmtRange(b.checkin, b.checkout) : "" };
      case "hotel": { const sn = (plan?.stays || []).find((x) => x.id === s.targetId)?.name || b.name || "stop"; return { ...base, icon: "🏨", verb: "Hotel", title: d?.name ? `Stay at ${d.name}` : `No hotel in ${sn}`, detail: d?.name ? `${sn}${d.pn != null ? ` · ${U.money(d.pn)}/night` : ""}` : sn, lat: d?.lat ?? null, lng: d?.lng ?? null }; }
      case "idea": return { ...base, icon: "💡", verb: "Idea", title: d.title || "Idea", detail: s.message || "" };
      default: return { ...base, icon: "•", verb: "Change", title: "Change", detail: "" };
    }
  };

  /** Ghost events for rendering open suggestions on the calendar/map/itinerary. */
  G.virtualEvents = function (plan) {
    const out = [];
    G.open(plan).forEach((s) => {
      if (s.type === "add_event" && s.data?.date) out.push({ ...App.model.normalizeEvent({ ...s.data }), id: "sug:" + s.id, _sug: s, _ghost: "add" });
      if (s.type === "edit_event" && s.before) { const merged = { ...s.before, ...s.data }; if (merged.date) out.push({ ...App.model.normalizeEvent(merged), id: "sug:" + s.id, _sug: s, _ghost: "move", _origId: s.targetId }); }
    });
    return out;
  };
  /** Map of eventId → open suggestions targeting it (for badges like "2 suggestions", strike-through for removals). */
  G.targetsIndex = function (plan) {
    const idx = {};
    G.open(plan).forEach((s) => { if (s.targetId) (idx[s.targetId] = idx[s.targetId] || []).push(s); });
    return idx;
  };

  // ───────────── RSVP ─────────────
  G.rsvpOf = (ev, memberId) => ev?.rsvp?.[memberId] || "going";
  G.attendees = (plan, ev) => G.members(plan).filter((m) => G.rsvpOf(ev, m.id) === "going").map((m) => m.id);
  G.setRsvp = (planId, eventId, memberId, status) => S.update(planId, (p) => {
    const e = p.events.find((x) => x.id === eventId); if (!e) return;
    e.rsvp = e.rsvp || {};
    if (status === "going") delete e.rsvp[memberId]; else e.rsvp[memberId] = status;
  }, "rsvp", { undoable: false });

  // ───────────── Variants (alternative versions) ─────────────
  G.rootOf = (plan) => (plan?.variantOf ? S.get(plan.variantOf) || plan : plan);
  G.family = (plan) => { const root = G.rootOf(plan); if (!root) return []; return [root, ...S.plans().filter((p) => p.variantOf === root.id)]; };
  /**
   * A private copy of a trip for the person making it (versions + Home "Duplicate"): their own member comes first as
   * the organizer (same member id, so "You" stays you), everyone else is copied as a guest who hasn't joined
   * (no userId, no organizer role), view-only people are left out, and suggestions, votes and the activity log are
   * dropped. Returns a plain doc without an id (hand it to S.create).
   */
  G.privateCopyDoc = function (src, { authorId } = {}) {
    const doc = U.clone(src);
    const me = (authorId && G.member(src, authorId)) || G.me(src) || G.members(src)[0] || null;
    const user = G.online() ? App.auth.user : null;
    let mine = me ? doc.members.find((m) => m.id === me.id) : null;
    if (!mine) mine = { id: U.uid("m"), name: user?.name || "Me", color: user?.color || COLORS[0], emoji: user?.emoji || null };
    const others = (doc.members || []).filter((m) => m !== mine && !m.viewer).map((m) => {
      const g = { ...m, role: "member" }; delete g.userId; delete g.viewer; return g;
    });
    delete mine.viewer;
    mine.role = "organizer"; mine.placeholder = false;
    if (user) mine.userId = user.id;
    doc.members = [mine, ...others];
    delete doc.id; delete doc.versionVotes; delete doc.groupSeeded;
    doc.seed = null; doc.suggestions = []; doc.activity = [];
    doc.createdAt = new Date().toISOString();
    return { doc, meId: mine.id };
  };
  /** Create the private copy in the store (it becomes the active plan). Local mode remembers who "me" is in it. */
  function createPrivateCopy(src, { authorId, fields }, logText) {
    const { doc, meId } = G.privateCopyDoc(src, { authorId });
    Object.assign(doc, fields(meId));
    doc.activity = [{ id: U.uid("act"), at: new Date().toISOString(), actorId: meId, text: logText, icon: "🔀" }];
    const copy = S.create(doc);
    if (!G.online()) { const all = { ...(S.prefs()["group.me"] || {}) }; all[copy.id] = meId; S.setPref("group.me", all); }
    return S.get(copy.id);
  }
  G.createVariant = function (planId, { name, authorId } = {}) {
    const src = S.get(planId); if (!src) return null;
    const root = G.rootOf(src);
    const me = (authorId && G.member(src, authorId)) || G.me(src) || G.members(src)[0];
    // A version is private to whoever makes it: the main trip is left untouched (no log entry there either).
    return createPrivateCopy(src, { authorId: me?.id, fields: (meId) => ({ variantOf: root.id, variantAuthor: meId, name: name || `${me?.name || "My"}'s version` }) },
      `created this version from “${src.name}”`);
  };
  /** Home "Duplicate": the same private copy, as a trip of its own. */
  G.duplicateTrip = function (planId) {
    const src = S.get(planId); if (!src) return null;
    return createPrivateCopy(src, { fields: () => ({ name: `${src.name} (copy)`, variantOf: null, variantAuthor: null }) }, `copied this trip from “${src.name}”`);
  };

  // ───────────── Sharing: merge a teammate's copy ─────────────
  /** Merge members, suggestions (+votes/comments/status), RSVPs and activity from another copy of the same plan. */
  G.mergeImport = function (planId, otherPlan) {
    let stats = { members: 0, suggestions: 0, comments: 0, votes: 0, rsvps: 0 };
    S.update(planId, (p) => {
      (otherPlan.members || []).forEach((m) => { if (!p.members.some((x) => x.id === m.id)) { p.members.push(m); stats.members++; } });
      (otherPlan.suggestions || []).forEach((os) => {
        const mine = p.suggestions.find((s) => s.id === os.id);
        if (!mine) { p.suggestions.push(U.clone(os)); stats.suggestions++; return; }
        Object.entries(os.votes || {}).forEach(([k, v]) => { if (mine.votes[k] !== v) { mine.votes[k] = v; stats.votes++; } });
        (os.comments || []).forEach((c) => { if (!mine.comments.some((x) => x.id === c.id)) { mine.comments.push(c); stats.comments++; } });
        mine.comments.sort((a, b) => a.at.localeCompare(b.at));
        if (mine.status === "open" && os.status !== "open") { if (os.status === "accepted") { try { applyTo(p, mine); } catch (e) { /* target gone */ } } Object.assign(mine, { status: os.status, resolvedBy: os.resolvedBy, resolvedAt: os.resolvedAt }); }
      });
      (otherPlan.events || []).forEach((oe) => { const e = p.events.find((x) => x.id === oe.id); if (e && oe.rsvp) { e.rsvp = e.rsvp || {}; Object.entries(oe.rsvp).forEach(([k, v]) => { if (e.rsvp[k] !== v) { e.rsvp[k] = v; stats.rsvps++; } }); } });
      const seen = new Set(p.activity.map((a) => a.id));
      (otherPlan.activity || []).forEach((a) => { if (!seen.has(a.id)) p.activity.push(a); });
      p.activity.sort((a, b) => a.at.localeCompare(b.at));
    }, "merge group updates");
    return stats;
  };

  // ───────────── Suggest-mode interception of store helpers ─────────────
  // When suggest mode is on, these helpers create suggestions instead of editing directly.
  const raw = { addEvent: S.addEvent, updateEvent: S.updateEvent, deleteEvent: S.deleteEvent, setHotel: S.setHotel, addStay: S.addStay, updateStay: S.updateStay, deleteStay: S.deleteStay };
  G.raw = raw; // modules may call App.group.raw.* to bypass (e.g. RSVP-only edits)
  let bypass = 0;
  G.direct = (fn) => { bypass++; try { return fn(); } finally { bypass--; } };
  const intercept = (planId) => !bypass && G.suggestMode(planId);
  const notify = (sug) => {
    const p = S.get(sug.planId) || S.active(), org = G.members(p).find((m) => m.role === "organizer");
    App.ui?.toast?.(`Sent to ${org?.name || "the organizer"} for approval`, { action: { label: "View", fn: () => (App.sheets ? App.sheets.open("decide") : App.router.go("group", "suggestions", sug.id)) } });
  };
  S.addEvent = (planId, ev, reason) => { if (!intercept(planId)) return raw.addEvent(planId, { ...ev, createdBy: ev.createdBy || G.meId(S.get(planId)) }, reason); const s = G.suggest(planId, { type: "add_event", data: ev }); notify(s); return { ...ev, id: "sug:" + s.id, _sug: s, _ghost: "add" }; };
  S.updateEvent = (planId, evId, patch, reason) => {
    if (String(evId).startsWith("sug:")) { const sid = evId.slice(4); return S.update(planId, (p) => { const s = p.suggestions.find((x) => x.id === sid); if (s) s.data = { ...s.data, ...U.clone(patch) }; }, "edit suggestion"); }
    if (!intercept(planId)) return raw.updateEvent(planId, evId, patch, reason);
    const s = G.suggest(planId, { type: "edit_event", targetId: evId, data: patch }); notify(s); return S.get(planId);
  };
  S.deleteEvent = (planId, evId) => {
    if (String(evId).startsWith("sug:")) return G.withdraw(planId, evId.slice(4));
    if (!intercept(planId)) return raw.deleteEvent(planId, evId);
    const s = G.suggest(planId, { type: "remove_event", targetId: evId }); notify(s); return S.get(planId);
  };
  S.setHotel = (planId, stayId, hotel) => { if (!intercept(planId)) return raw.setHotel(planId, stayId, hotel); const s = G.suggest(planId, { type: "hotel", targetId: stayId, data: hotel ? U.pickHotelFields(hotel) : null }); notify(s); return S.get(planId); };
  S.addStay = (planId, stay) => { if (!intercept(planId)) return raw.addStay(planId, stay); const s = G.suggest(planId, { type: "add_stop", data: stay }); notify(s); return { ...stay, id: "sug:" + s.id, _sug: s }; };
  S.updateStay = (planId, stayId, patch) => { if (!intercept(planId)) return raw.updateStay(planId, stayId, patch); const s = G.suggest(planId, { type: "edit_stop", targetId: stayId, data: patch }); notify(s); return S.get(planId); };
  S.deleteStay = (planId, stayId) => { if (!intercept(planId)) return raw.deleteStay(planId, stayId); const s = G.suggest(planId, { type: "remove_stop", targetId: stayId }); notify(s); return S.get(planId); };

  // ───────────── Sample group for the example trip (demo data on this branch) ─────────────
  G.seedSample = function (plan) {
    if (!plan?.seed || plan.groupSeeded) return false;
    const ids = { a: "m_alex", b: "m_bea", c: "m_chen", d: "m_dana", e: "m_eli" };
    plan.members = [
      { id: ids.a, name: "Alex", color: "#1a73e8", emoji: "🦊", role: "organizer" },
      { id: ids.b, name: "Bea", color: "#d93025", emoji: "🐼", role: "member" },
      { id: ids.c, name: "Chen", color: "#188038", emoji: "🐯", role: "member" },
      { id: ids.d, name: "Dana", color: "#9334e6", emoji: "🦉", role: "member" },
      { id: ids.e, name: "Eli", color: "#e37400", emoji: "🐙", role: "member" },
    ];
    const t = (d, h) => `${d}T${h}:00Z`;
    const find = (title) => plan.events.find((e) => e.title.startsWith(title));
    const glass = find("Grand Canyon Glass Bridge"), wotw = find("Window of the World"), canton = find("Canton Tower"), tiger = find("Siberian Tiger Park");
    const sug = (o) => ({ status: "open", comments: [], votes: {}, before: null, targetId: null, ...o });
    plan.suggestions = [
      sug({ id: "sug_s1", authorId: ids.b, createdAt: t("2026-12-15", "18:02"), type: "add_event", message: "Hotpot is the move on the coldest night. I found a place near Central Street.",
        data: { kind: "meal", title: "Hotpot dinner", date: "2027-01-07", start: "19:00", end: "21:00", stayId: "harbin", location: "Central Street, Harbin", lat: 45.7735, lng: 126.6152, cost: { usd: 18, perPerson: true } },
        votes: { [ids.b]: 1, [ids.a]: 1, [ids.e]: 1 }, comments: [{ id: "c1", authorId: ids.e, text: "Yes please 🔥", at: t("2026-12-15", "19:10") }] }),
      sug({ id: "sug_s2", authorId: ids.c, createdAt: t("2026-12-16", "09:30"), type: "edit_event", targetId: glass?.id, before: glass ? U.clone(glass) : null, message: "The glass bridge is the thing I'm most excited for. Can we make it a real plan instead of the backup?",
        data: { optional: false, start: "09:00", end: "13:00" }, votes: { [ids.c]: 1, [ids.d]: 1, [ids.b]: -1 },
        comments: [{ id: "c2", authorId: ids.b, text: "It closes a lot in winter: worried we lose the morning.", at: t("2026-12-16", "10:02") }, { id: "c3", authorId: ids.c, text: "We could keep Golden Whip Stream as the fallback.", at: t("2026-12-16", "10:15") }] }),
      sug({ id: "sug_s3", authorId: ids.d, createdAt: t("2026-12-16", "12:00"), type: "remove_event", targetId: wotw?.id, before: wotw ? U.clone(wotw) : null, message: "Let's just do Dongmen that night. Window of the World feels like a lot for one evening.",
        votes: { [ids.d]: 1, [ids.a]: 1 } }),
      sug({ id: "sug_s4", authorId: ids.e, createdAt: t("2026-12-16", "21:45"), type: "edit_event", targetId: canton?.id, before: canton ? U.clone(canton) : null, message: "Sunset slot! Tickets are timed, so let's lock 17:00.",
        data: { start: "17:00", end: "19:00" }, votes: { [ids.e]: 1 } }),
      sug({ id: "sug_s5", authorId: ids.a, createdAt: t("2026-12-17", "08:10"), type: "idea", message: "If anyone's keen we could do an early morning at the Tiger Park feeding: optional.", data: { title: "Feeding session at the Tiger Park" }, votes: { [ids.a]: 1, [ids.c]: -1 } }),
    ].filter((s) => s.type === "add_event" || s.type === "idea" || s.targetId);
    if (tiger) tiger.rsvp = { [ids.d]: "maybe" };
    if (canton) canton.rsvp = { [ids.c]: "no" };
    plan.activity = [
      { id: "a0", at: t("2026-12-15", "17:00"), actorId: ids.a, text: "created the group trip", icon: "🧭" },
      ...plan.suggestions.map((s) => ({ id: "a_" + s.id, at: s.createdAt, actorId: s.authorId, text: `suggested: ${G.describe(plan, s).title}`, icon: "💡", ref: { suggestionId: s.id } })),
    ].sort((x, y) => x.at.localeCompare(y.at));
    plan.groupSeeded = true;
    return true;
  };

  /** Sample alternative version (Dana's: skip Shenzhen, longer in Hong Kong) for the Compare view. */
  G.seedSampleVariant = function (root) {
    const id = root.id + "-dana";
    if (!root?.seed || S.get(id)) return null;
    const v = U.clone(root);
    v.id = id; v.seed = null; v.variantOf = root.id; v.variantAuthor = "m_dana"; v.name = "Dana's version: skip Shenzhen";
    v.suggestions = []; v.groupSeeded = true; v.userEdited = false;
    const hk = v.stays.find((s) => s.id === "hongkong");
    v.stays = v.stays.filter((s) => s.id !== "shenzhen");
    if (hk) hk.checkout = "2027-01-07";
    v.events = v.events.filter((e) => e.stayId !== "shenzhen" || e.intercity);
    v.events = v.events.filter((e) => !(e.intercity && e.date === "2027-01-06"));
    const fl = v.events.find((e) => e.intercity && e.date === "2027-01-07");
    if (fl) { fl.title = "Flight · Hong Kong (HKG) → Harbin (HRB)"; fl.from = App.places?.airportPoint?.("HKG", { name: hk?.name || "Hong Kong", lat: hk?.lat, lng: hk?.lng }) || { name: "Hong Kong (HKG)", lat: 22.3118, lng: 113.9149 }; fl.lat = fl.from.lat; fl.lng = fl.from.lng; fl.location = fl.from.name; fl.notes = "Dana's idea: fly straight from HKG. Check prices: may be higher than SZX."; fl.cost = { usd: 240, perPerson: true }; }
    v.events.push(App.model.normalizeEvent({ id: "dana_1", kind: "activity", title: "Lamma Island hike + seafood", date: "2027-01-06", stayId: "hongkong", location: "Lamma Island", lat: 22.2056, lng: 114.1273, notes: "Instead of Shenzhen: ferry from Central, Yung Shue Wan → Sok Kwu Wan walk.", createdBy: "m_dana", cost: { usd: 35, perPerson: true } }));
    v.activity = [{ id: "va0", at: "2026-12-16T15:00:00Z", actorId: "m_dana", text: `created this version from “${root.name}”`, icon: "🔀" }];
    return App.model.normalizePlan(v);
  };

  /** Restore the sample group (members, suggestions, Dana's version). Used by tests and "Reset sample plan". */
  G.resetSample = function () {
    const root = S.get("china-2026"); if (!root) return;
    S.update(root.id, (p) => { p.groupSeeded = false; p.events.forEach((e) => delete e.rsvp); G.seedSample(p); }, "seed", { undoable: false });
    const v = S.get(root.id + "-dana"); if (v) S.remove(v.id);
    const nv = G.seedSampleVariant(S.get(root.id)); if (nv) S.adopt(nv);
    S.setActive(root.id);
  };

  // Hook into load: add the sample group + variant once, without marking the plan as edited.
  App.on("boot", () => {
    const root = S.get("china-2026");
    if (root && !root.groupSeeded) { S.update(root.id, (p) => G.seedSample(p), "seed", { undoable: false, silent: true }); }
    const r2 = S.get("china-2026");
    if (r2 && !S.get(r2.id + "-dana")) { const v = G.seedSampleVariant(r2); if (v) S.adopt?.(v); }
  });
})();
