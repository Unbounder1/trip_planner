/* Tripboard: compare alternative versions of a trip side by side, and let the group pick one.
 *
 * Public API:
 *   App.compare.render(el, plan)      // self-contained; safe to call again whenever the plan changes
 *   App.compare.createVersion(planId) // "Make a version" modal → Promise<plan|null>
 *
 * A "version" is a full copy of the plan (App.group.createVariant) that points at the main plan via plan.variantOf.
 * Favorites are stored on the main (root) plan: root.versionVotes = { [memberId]: planId }.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { $, $$, esc } = U;
  const G = () => App.group;

  const MAIN_COLOR = "#3c4043";
  const DO_KINDS = new Set(["activity", "meal", "shopping", "nightlife"]);
  const HIGHLIGHT_KINDS = new Set(["activity", "nightlife", "shopping", "meal"]);
  const states = new Map(); // rootId → { sel: [planId], onlyDiff, openGaps: [iso], mIdx }
  const mounts = new Map(); // el → rootId

  const norm = (t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim();
  const plural = (n, w, pl) => `${n} ${n === 1 ? w : pl || w + "s"}`;

  // ───────────── Identity: whose version is this? ─────────────
  function who(root, p) {
    const isMain = p.id === root.id;
    const author = isMain ? null : G().member(root, p.variantAuthor) || G().member(p, p.variantAuthor);
    return { plan: p, isMain, author, color: isMain ? MAIN_COLOR : author?.color || "#5f6368" };
  }
  function avatarOf(info, size = 28) {
    if (info.isMain) return `<span class="cmp-mainav" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.55)}px" title="Main plan">🧭</span>`;
    return G().avatar(info.author, size);
  }
  function shortName(info, infos) {
    if (info.isMain) return "Main plan";
    const a = info.author;
    if (a && infos.filter((i) => i.author?.id === a.id).length === 1) return `${a.name}'s`;
    const n = info.plan.name; return n.length > 18 ? n.slice(0, 17) + "…" : n;
  }
  function ago(iso) {
    if (!iso) return "";
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    const d = Math.round(s / 86400); return d < 30 ? plural(d, "day") + " ago" : U.fmtDate(iso.slice(0, 10));
  }

  // ───────────── Metrics (cached per plan revision) ─────────────
  const mcache = new Map();
  function metrics(p) {
    const key = p.id + "|" + p.updatedAt;
    const hit = mcache.get(p.id); if (hit && hit.key === key) return hit.m;
    const days = App.q.days(p);
    let cost = null, costEst = false;
    try { const b = App.budget?.compute?.(p); if (b && isFinite(b.perPerson)) { cost = b.perPerson; costEst = (b.estimates || 0) > 0; } } catch (e) { /* fall back below */ }
    if (cost == null) {
      let t = 0;
      p.events.forEach((e) => { const usd = +e.cost?.usd; if (usd && !e.optional) t += e.cost.perPerson ? usd * p.people : usd; });
      p.stays.forEach((s) => { const h = s.hotel; if (!h) return; const tot = h.total != null ? +h.total : h.pn != null ? h.pn * App.q.nights(s) : 0; t += (tot || 0) * p.rooms; });
      cost = t / Math.max(1, p.people);
    }
    const legs = App.q.intercity(p);
    let km = 0;
    const withCoords = legs.filter((e) => e.from?.lat != null && e.to?.lat != null);
    if (withCoords.length) withCoords.forEach((e) => (km += U.km([e.from.lng, e.from.lat], [e.to.lng, e.to.lat])));
    else p.stays.forEach((s, i) => { const n = p.stays[i + 1]; if (n && s.lat != null && n.lat != null) km += U.km([s.lng, s.lat], [n.lng, n.lat]); });
    const things = p.events.filter((e) => e.date && DO_KINDS.has(e.kind));
    const busy = new Set(things.map((e) => e.date));
    const m = {
      cost, costEst, nights: Math.max(0, days.length - 1), stops: p.stays.length, stopNames: p.stays.map((s) => s.name),
      things: things.length, legs, km, open: days.filter((d) => !busy.has(d)).length, days,
      titles: new Set(things.map((e) => norm(e.title))),
    };
    mcache.set(p.id, { key, m });
    return m;
  }

  // Signature of a day, to find days that differ between versions.
  function daySig(p, iso) {
    if (!p.startDate || iso < p.startDate || iso > p.endDate) return "∅";
    const st = App.q.stayForDate(p, iso);
    return (st?.name || "") + "#" + App.q.eventsOn(p, iso).map((e) => norm(e.title) + "@" + (e.start || "")).sort().join("|");
  }

  const itemsSig = (p, iso) => App.q.eventsOn(p, iso).map((e) => norm(e.title) + "@" + (e.start || "")).sort().join("|");

  /** Plain-language "what's different" bullets for p compared with base. */
  function differences(base, p) {
    const out = [];
    const bn = new Map(base.stays.map((s) => [norm(s.name), s])), pn = new Map(p.stays.map((s) => [norm(s.name), s]));
    const removed = base.stays.filter((s) => !pn.has(norm(s.name))).map((s) => s.name);
    const added = p.stays.filter((s) => !bn.has(norm(s.name))).map((s) => s.name);
    if (removed.length) out.push({ icon: "✂️", text: `Skips ${removed.join(", ")}` });
    if (added.length) out.push({ icon: "📍", text: `Adds ${added.join(", ")}` });
    p.stays.forEach((s) => {
      const b = bn.get(norm(s.name)); if (!b) return;
      const d = App.q.nights(s) - App.q.nights(b);
      if (d) out.push({ icon: "🌙", text: `${d > 0 ? "+" : "−"}${plural(Math.abs(d), "night")} in ${s.name}` });
    });
    if (p.startDate !== base.startDate) out.push({ icon: "🛫", text: `Starts ${U.fmtDate(p.startDate)} (not ${U.fmtDate(base.startDate)})` });
    if (p.endDate !== base.endDate) out.push({ icon: "🛬", text: `Ends ${U.fmtDate(p.endDate)} (not ${U.fmtDate(base.endDate)})` });
    const mb = metrics(base), mp = metrics(p);
    const plus = [...mp.titles].filter((t) => !mb.titles.has(t)).length, minus = [...mb.titles].filter((t) => !mp.titles.has(t)).length;
    if (plus || minus) out.push({ icon: "🎟️", text: [plus ? `${plus} new` : "", minus ? `${minus} dropped` : ""].filter(Boolean).join(", ") + ((plus || minus) === 1 && !(plus && minus) ? " thing to do" : " things to do") });
    const dc = mp.cost - mb.cost;
    if (Math.abs(dc) >= 1) out.push({ icon: "💵", text: `${U.money(Math.abs(dc))} ${dc < 0 ? "cheaper" : "more"} per person`, tone: dc < 0 ? "good" : "bad" });
    return out;
  }

  // ───────────── State ─────────────
  function stateFor(root, fam) {
    let st = states.get(root.id);
    if (!st) { st = { sel: [], onlyDiff: true, openGaps: [], mIdx: 0 }; states.set(root.id, st); }
    const ids = new Set(fam.map((p) => p.id));
    st.sel = st.sel.filter((id) => ids.has(id));
    if (st.sel.length < 2 && fam.length >= 2) {
      const others = fam.slice(1).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
      const active = S.active()?.id;
      const pick = others.find((p) => p.id === active) || others[0];
      st.sel = [root.id, pick.id].filter((id, i, a) => a.indexOf(id) === i);
      if (st.sel.length < 2) st.sel.push(others.find((p) => !st.sel.includes(p.id))?.id);
      st.sel = st.sel.filter(Boolean);
    }
    // Keep the main plan first, then family order.
    const order = fam.map((p) => p.id);
    st.sel.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return st;
  }

  function votesOf(root, fam) {
    const ids = new Set(fam.map((p) => p.id)), members = G().members(root);
    const by = {}; fam.forEach((p) => (by[p.id] = []));
    Object.entries(root.versionVotes || {}).forEach(([mid, pid]) => { if (ids.has(pid) && members.some((m) => m.id === mid)) by[pid].push(mid); });
    const counts = fam.map((p) => by[p.id].length), max = Math.max(0, ...counts);
    const leaders = fam.filter((p) => max > 0 && by[p.id].length === max);
    const voted = new Set(Object.values(by).flat());
    return { by, leader: leaders.length === 1 ? leaders[0] : null, tied: leaders.length > 1 ? leaders : [], max, voted, notVoted: members.filter((m) => !voted.has(m.id)) };
  }

  // ───────────── Render ─────────────
  function render(el, plan) {
    if (!el) return;
    plan = plan || S.active();
    el.classList.add("cmp");
    if (!plan) { el.innerHTML = `<div class="cmp-empty"><div class="art">🧳</div><h3>No plan yet</h3><p>Create a plan first, then you can try different versions of it.</p></div>`; return; }
    const root = G().rootOf(plan), fam = G().family(plan);
    mounts.set(el, root.id);
    const st = stateFor(root, fam);
    const meId = G().meId(root);
    const sig = fam.map((p) => p.id + p.updatedAt + p.name).join() + "|" + S.active()?.id + "|" + meId + "|" + JSON.stringify(st);
    if (el._cmpSig === sig && el.firstElementChild) return;
    el._cmpSig = sig;

    if (fam.length < 2) { el.innerHTML = emptyState(root); wire(el, root, fam, st); return; }

    const infos = fam.map((p) => who(root, p));
    const cols = st.sel.map((id) => infos.find((i) => i.plan.id === id)).filter(Boolean);
    const base = cols.find((c) => c.isMain) || cols[0];
    const votes = votesOf(root, fam);
    const n = cols.length;

    el.innerHTML = `
      <div class="cmp-top">
        <div class="cmp-title">
          <div><h2>Compare versions</h2><p class="tb-muted">Different takes on the trip, side by side. Pick up to 3, then vote for your favorite.</p></div>
          <button class="tb-btn primary" data-act="new">＋ Make a version</button>
        </div>
        <div class="cmp-picker" role="group" aria-label="Versions to compare">
          ${infos.map((i) => chip(i, st, votes, infos)).join("")}
        </div>
        ${decisionBar(root, fam, infos, votes, meId)}
      </div>
      <div class="cmp-switch" role="tablist" aria-label="Version shown" style="--n:${n}">
        ${cols.map((c, k) => `<button role="tab" data-mi="${k}" class="${k === st.mIdx ? "on" : ""}" style="--c:${c.color}">${avatarOf(c, 20)}<span>${esc(shortName(c, infos))}</span></button>`).join("")}
      </div>
      ${summaryBoard(root, cols, base, votes, meId, infos)}
      ${routeSection(cols, base, infos)}
      ${daysSection(root, cols, base, st, infos)}`;
    wire(el, root, fam, st);
  }

  function chip(i, st, votes, infos) {
    const on = st.sel.includes(i.plan.id), nv = votes.by[i.plan.id]?.length || 0, lead = votes.leader?.id === i.plan.id;
    const same = !i.isMain && daysEqual(infos[0].plan, i.plan);
    return `<button class="cmp-chip ${on ? "on" : ""}" style="--c:${i.color}" data-pick="${esc(i.plan.id)}" aria-pressed="${on}" title="${on ? "Remove from comparison" : "Add to comparison"}">
      <span class="ck" aria-hidden="true">${on ? "✓" : ""}</span>${avatarOf(i, 22)}
      <span class="nm"><b>${esc(i.plan.name)}</b><small>${i.isMain ? "Main plan" : `by ${esc(i.author?.name || "someone")}`}${same ? " · same as main" : ""}${nv ? ` · ${plural(nv, "vote")}` : ""}</small></span>
      ${lead ? `<span class="crown" title="Most popular">👑</span>` : ""}</button>`;
  }
  function daysEqual(a, b) { return a.startDate === b.startDate && a.endDate === b.endDate && App.q.days(a).every((d) => daySig(a, d) === daySig(b, d)); }

  function decisionBar(root, fam, infos, votes, meId) {
    const total = G().members(root).length, nVoted = votes.voted.size;
    const me = G().member(root, meId), mine = root.versionVotes?.[meId];
    const mineInfo = infos.find((i) => i.plan.id === mine);
    let head;
    if (votes.leader) { const li = infos.find((i) => i.plan.id === votes.leader.id); head = `<span class="crown">👑</span><span><b style="color:${li.color}">${esc(li.plan.name)}</b> is the group's favorite so far <span class="tb-muted">(${votes.max} of ${total})</span></span>`; }
    else if (votes.tied.length) head = `<span class="crown">⚖️</span><span>It's a tie between ${votes.tied.map((p) => `<b>${esc(p.name)}</b>`).join(" and ")}</span>`;
    else head = `<span class="crown">🗳️</span><span><b>Which version should we go with?</b> <span class="tb-muted">Tap ☆ Favorite on the one you like best.</span></span>`;
    return `<div class="cmp-decide">
      <div class="cmp-decide-main">${head}</div>
      <div class="cmp-decide-side">
        ${me ? `<span class="tb-small">${G().avatar(me, 20)} ${mineInfo ? `You picked <b style="color:${mineInfo.color}">${esc(shortName(mineInfo, infos))}</b>` : `<span class="tb-muted">You haven't picked yet</span>`}</span>` : ""}
        ${votes.notVoted.length && nVoted ? `<span class="tb-small tb-muted cmp-waiting">Waiting on ${G().avatarStack(root, votes.notVoted.map((m) => m.id), 20, 4)}</span>` : ""}
      </div></div>`;
  }

  function delta(v, b, fmt, better) {
    if (v == null || b == null) return "";
    const d = v - b;
    if (Math.abs(d) < 0.5) return `<span class="cmp-d same">same</span>`;
    const cls = better === "lower" ? (d > 0 ? "bad" : "good") : "neu";
    return `<span class="cmp-d ${cls}">${d > 0 ? "▲" : "▼"} ${fmt(Math.abs(d))}</span>`;
  }

  function summaryBoard(root, cols, base, votes, meId, infos) {
    const n = cols.length, ms = cols.map((c) => metrics(c.plan)), mb = metrics(base.plan);
    const active = S.active()?.id;
    const vsLabel = base.isMain ? "vs main" : `vs ${shortName(base, infos)}`;
    const cell = (c, inner, cls = "") => `<div class="cmp-cell ${cls}" style="--c:${c.color}">${inner}</div>`;
    const lab = (icon, text, sub) => `<div class="cmp-lab"><span>${icon}</span><div><b>${text}</b>${sub ? `<small>${sub}</small>` : ""}</div></div>`;
    const mlab = (t) => `<span class="cmp-mlab">${t}</span>`;
    let h = `<div class="cmp-board sum" style="--n:${n}" data-board>`;
    // Sticky header
    h += `<div class="cmp-lab cmp-corner"></div>` + cols.map((c, k) => cell(c, `
      <div class="cmp-head">
        ${avatarOf(c, 34)}
        <div class="cmp-head-t">
          <b title="${esc(c.plan.name)}">${esc(c.plan.name)}</b>
          <small>${c.isMain ? `<span class="cmp-mainbadge">Main plan</span>` : `by ${esc(c.author?.name || "someone")} · edited ${esc(ago(c.plan.updatedAt))}`}${c.plan.id === active ? ` <span class="cmp-here">You're viewing</span>` : ""}</small>
        </div>
        ${votes.leader?.id === c.plan.id ? `<span class="crown" title="Most popular">👑</span>` : ""}
        <button class="tb-icon-btn sm" data-more="${esc(c.plan.id)}" aria-label="More actions for ${esc(c.plan.name)}" title="More">⋯</button>
      </div>
      ${c.plan.id !== active ? `<button class="cmp-open" data-open="${esc(c.plan.id)}">Open ${c.isMain ? "main plan" : "this version"} →</button>` : `<span class="cmp-open is">Currently open</span>`}`, `top k${k}`)).join("");
    // What's different
    h += lab("🔎", "What's different", vsLabel) + cols.map((c) => {
      if (c === base) return cell(c, `${mlab("What's different")}<p class="cmp-base">${c.isMain ? "The plan everyone's working from. Other versions are measured against it." : "The others are measured against this one."}</p>`);
      const d = differences(base.plan, c.plan);
      return cell(c, `${mlab("What's different")}${d.length ? `<ul class="cmp-diffs">${d.slice(0, 6).map((x) => `<li class="${x.tone || ""}"><span>${x.icon}</span>${esc(x.text)}</li>`).join("")}</ul>` : `<p class="cmp-base">No changes yet. Open it and start editing.</p>`}`);
    }).join("");
    // Metrics
    const rows = [
      { k: "cost", icon: "💵", label: "Cost per person", fmt: (v) => U.money(v), better: "lower", sub: (m) => (m.costEst ? "incl. hotel estimates" : "") },
      { k: "nights", icon: "🌙", label: "Nights", fmt: (v) => v },
      { k: "stops", icon: "📍", label: "Stops", fmt: (v) => v, sub: (m) => esc(m.stopNames.join(" → ")) },
      { k: "things", icon: "🎟️", label: "Things to do", fmt: (v) => v, sub: () => "activities, meals, outings" },
      { k: "legs", icon: "🚆", label: "Travel legs", fmt: (v) => v, better: "lower", val: (m) => m.legs.length,
        extra: (m) => `<span class="cmp-modes">${m.legs.map((e) => `<span title="${esc(e.title)}">${U.MODE_ICON[e.mode] || "🚆"}</span>`).join("")}</span>` },
      { k: "km", icon: "🧭", label: "Distance", fmt: (v) => Math.round(v).toLocaleString() + " km", better: "lower", sub: () => "between stops, as the crow flies" },
      { k: "open", icon: "☕", label: "Open days", fmt: (v) => v, sub: () => "nothing planned yet" },
    ];
    rows.forEach((r) => {
      const get = (m) => { const v = r.val ? r.val(m) : m[r.k]; return r.k === "cost" || r.k === "km" ? Math.round(v) : v; };
      const vals = ms.map(get), best = r.better === "lower" && new Set(vals).size > 1 ? Math.min(...vals) : null;
      h += lab(r.icon, r.label, r.k === "km" || r.k === "open" || r.k === "things" ? r.sub(mb) : "") + cols.map((c, k) => {
        const m = ms[k], v = get(m);
        return cell(c, `${mlab(`${r.icon} ${r.label}`)}<div class="cmp-val"><b>${r.fmt(v)}</b>${c === base ? "" : delta(v, get(mb), r.fmt, r.better)}${best != null && v === best ? `<span class="cmp-best">${r.k === "cost" ? "cheapest" : "least"}</span>` : ""}</div>${r.extra ? r.extra(m) : ""}${r.sub && r.k !== "km" && r.k !== "open" && r.k !== "things" && r.sub(m) ? `<small class="cmp-sub">${r.sub(m)}</small>` : ""}`, "metric");
      }).join("");
    });
    // Only in this version
    h += lab("✨", "Only in this version", "not in the other columns") + cols.map((c, k) => {
      const others = ms.filter((_, j) => j !== k);
      const seen = new Set();
      const uniq = c.plan.events.filter((e) => e.date && HIGHLIGHT_KINDS.has(e.kind)).sort(App.q.cmpEvents).filter((e) => { const t = norm(e.title); if (seen.has(t) || others.some((m) => m.titles.has(t))) return false; seen.add(t); return true; });
      const show = uniq.slice(0, 5);
      return cell(c, `${mlab("✨ Only in this version")}${uniq.length ? `<ul class="cmp-hl">${show.map((e) => `<li><span class="plus">+</span><span class="ic">${U.eventIcon(e)}</span><span class="t">${esc(e.title)}</span><small>${esc(U.fmtDate(e.date))}</small></li>`).join("")}${uniq.length > show.length ? `<li class="more" title="${esc(uniq.slice(5).map((e) => e.title).join(", "))}">and ${uniq.length - show.length} more</li>` : ""}</ul>` : `<p class="cmp-none">Nothing unique</p>`}`);
    }).join("");
    // Group pick
    h += lab("❤️", "Group pick", "who likes which") + cols.map((c) => {
      const ids = votes.by[c.plan.id] || [], mine = root.versionVotes?.[meId] === c.plan.id;
      const lead = votes.leader?.id === c.plan.id;
      return cell(c, `${mlab("❤️ Group pick")}<div class="cmp-vote">
        <button class="cmp-fav ${mine ? "on" : ""}" data-vote="${esc(c.plan.id)}" aria-pressed="${mine}">${mine ? "★ Your favorite" : "☆ Favorite"}</button>
        ${ids.length ? `<span class="cmp-voters" title="${esc(ids.map((id) => G().member(root, id)?.name).join(", "))}">${G().avatarStack(root, ids, 24, 5)}<small>${plural(ids.length, "vote")}</small></span>` : `<small class="tb-muted">No votes yet</small>`}
      </div>${lead && !c.isMain ? `<button class="tb-btn sm cmp-promote" data-main="${esc(c.plan.id)}">👑 Make this the main plan</button>` : ""}`, "vote");
    }).join("");
    return h + `</div>`;
  }

  function routeSection(cols, base, infos) {
    const start = cols.map((c) => c.plan.startDate).filter(Boolean).sort()[0];
    const end = cols.map((c) => c.plan.endDate).filter(Boolean).sort().at(-1);
    if (!start || !end) return "";
    const total = Math.max(1, U.daysBetween(start, end));
    const pct = (iso) => (U.daysBetween(start, iso) / total) * 100;
    const ticks = U.dateRange(start, end).filter((d, i, a) => i === 0 || i === a.length - 1 || U.dt(d).getDate() === 1 || i % Math.max(2, Math.ceil(total / 7)) === 0);
    const baseKeys = new Set(base.plan.stays.map((s) => norm(s.name) + s.checkin + s.checkout));
    const row = (c) => {
      const p = c.plan;
      const segs = p.stays.filter((s) => s.checkin && s.checkout).map((s) => {
        const nights = App.q.nights(s), changed = c !== base && !baseKeys.has(norm(s.name) + s.checkin + s.checkout);
        return `<div class="seg ${changed ? "chg" : ""}" style="left:${pct(s.checkin)}%;width:${(nights / total) * 100}%;--s:${s.color}" title="${esc(s.name)} · ${plural(nights, "night")} · ${esc(U.fmtRange(s.checkin, s.checkout))}${changed ? " · different from " + (base.isMain ? "main" : shortName(base, infos)) : ""}"><b>${esc(s.name)}</b><small>${nights}n</small></div>`;
      }).join("");
      const out = [p.startDate > start ? `<div class="off" style="left:0;width:${pct(p.startDate)}%"></div>` : "", p.endDate < end ? `<div class="off" style="left:${pct(p.endDate)}%;right:0"></div>` : ""].join("");
      return `<div class="cmp-rrow" style="--c:${c.color}"><div class="who">${avatarOf(c, 22)}<span>${esc(shortName(c, infos))}</span></div><div class="track">${out}${segs}</div></div>`;
    };
    return `<section class="cmp-sec cmp-route">
      <div class="cmp-sec-h"><h3>Route</h3><span class="tb-muted tb-small">Each bar is a stop; width = nights. Dashed outline = different from ${base.isMain ? "the main plan" : esc(shortName(base, infos))}.</span></div>
      <div class="cmp-routebox">
        <div class="cmp-rrow axis"><div class="who"></div><div class="track">${ticks.map((d) => `<span style="left:${pct(d)}%">${esc(U.fmtDate(d))}</span>`).join("")}</div></div>
        ${cols.map(row).join("")}
      </div></section>`;
  }

  function daysSection(root, cols, base, st, infos) {
    const n = cols.length;
    const start = cols.map((c) => c.plan.startDate).filter(Boolean).sort()[0];
    const end = cols.map((c) => c.plan.endDate).filter(Boolean).sort().at(-1);
    if (!start) return "";
    const dates = U.dateRange(start, end);
    const main = cols.find((c) => c.isMain);
    const sigs = dates.map((d) => cols.map((c) => daySig(c.plan, d)));
    const differs = sigs.map((s) => s.some((x) => x !== s[0]));
    const nDiff = differs.filter(Boolean).length;
    let h = `<section class="cmp-sec cmp-days">
      <div class="cmp-sec-h"><h3>Day by day</h3>
        <span class="tb-muted tb-small">${nDiff ? `${plural(nDiff, "day")} of ${dates.length} differ` : "Every day is the same"}</span>
        <label class="cmp-toggle"><input type="checkbox" data-only ${st.onlyDiff ? "checked" : ""}><span class="sw" aria-hidden="true"></span>Only days that differ</label>
      </div>
      <div class="cmp-legend tb-small"><span><i class="lg add"></i>only in this version</span><span><i class="lg miss"></i>missing vs ${base.isMain ? "main" : esc(shortName(base, infos))}</span><span><i class="lg mov"></i>different time</span></div>
      <div class="cmp-board days" style="--n:${n}" data-board>`;
    h += `<div class="cmp-lab cmp-corner"></div>` + cols.map((c) => `<div class="cmp-cell top mini" style="--c:${c.color}">${avatarOf(c, 22)}<b>${esc(shortName(c, infos))}</b></div>`).join("");
    let i = 0;
    while (i < dates.length) {
      if (st.onlyDiff && !differs[i]) {
        let j = i; while (j < dates.length && !differs[j]) j++;
        const gapKey = dates[i];
        if (!st.openGaps.includes(gapKey)) {
          h += `<div class="cmp-gap"><button data-gap="${gapKey}"><span>⋯</span> ${plural(j - i, "matching day")} <span class="tb-muted">· ${esc(U.fmtRange(dates[i], dates[j - 1]))}</span> <u>Show</u></button></div>`;
          i = j; continue;
        }
        for (let k = i; k < j; k++) h += dayRow(root, cols, base, main, dates[k], k, false);
        h += `<div class="cmp-gap"><button data-ungap="${gapKey}"><u>Hide matching days</u></button></div>`;
        i = j; continue;
      }
      h += dayRow(root, cols, base, main, dates[i], i, differs[i]);
      i++;
    }
    if (!nDiff && st.onlyDiff) h += `<div class="cmp-gap none">These versions have the same day-by-day plan. Differences will show up here as people edit.</div>`;
    return h + `</div></section>`;
  }

  function dayRow(root, cols, base, main, iso, idx, diff) {
    const baseEv = App.q.eventsOn(base.plan, iso), baseIn = daySig(base.plan, iso) !== "∅";
    const baseMap = new Map(baseEv.map((e) => [norm(e.title), e]));
    const baseStay = App.q.stayForDate(base.plan, iso);
    let h = `<div class="cmp-date ${diff ? "diff" : ""}"><div><b>${esc(U.fmtDay(iso))}</b><small>Day ${idx + 1}${diff ? ` · <em>differs</em>` : ""}</small></div></div>`;
    cols.forEach((c) => {
      const p = c.plan;
      if (daySig(p, iso) === "∅") { h += `<div class="cmp-cell day out" style="--c:${c.color}"><span>Not part of this version</span></div>`; return; }
      const evs = App.q.eventsOn(p, iso), stay = App.q.stayForDate(p, iso);
      const titles = new Set(evs.map((e) => norm(e.title)));
      const cmp = c !== base && baseIn;
      const items = evs.map((e) => {
        const b = baseMap.get(norm(e.title));
        const cls = !cmp ? "" : !b ? "add" : (b.start || "") !== (e.start || "") ? "mov" : "";
        const tip = cls === "add" ? "Only in this version" : cls === "mov" ? `Was ${b.start ? U.fmtTime(b.start) : "all day"}` : "";
        return `<li class="${cls}" ${tip ? `title="${esc(tip)}"` : ""}>${cls === "add" ? `<span class="plus">+</span>` : ""}<span class="ic">${U.eventIcon(e)}</span><span class="t">${esc(e.title)}</span>${e.start ? `<time>${esc(U.fmtTime(e.start))}</time>` : ""}</li>`;
      });
      if (cmp) baseEv.forEach((e) => { if (!titles.has(norm(e.title))) items.push(`<li class="miss" title="In ${esc(base.isMain ? "the main plan" : base.plan.name)}, not in this version"><span class="ic">${U.eventIcon(e)}</span><span class="t">${esc(e.title)}</span></li>`); });
      const stayChg = cmp && stay && (stay.name !== baseStay?.name);
      const canUse = main && !c.isMain && itemsSig(p, iso) !== itemsSig(main.plan, iso);
      h += `<div class="cmp-cell day ${diff ? "diff" : ""}" style="--c:${c.color}">
        ${stay ? `<div class="cmp-stay ${stayChg ? "chg" : ""}" style="--s:${stay.color}"><span>${esc(stay.name)}</span>${stayChg ? `<em>was ${esc(baseStay?.name || "—")}</em>` : ""}</div>` : ""}
        ${items.length ? `<ul class="cmp-items">${items.join("")}</ul>` : `<p class="cmp-none">Nothing planned</p>`}
        ${canUse ? `<button class="cmp-use" data-use="${esc(p.id)}" data-date="${iso}" title="Copy this day's plan from ${esc(p.name)} into the main plan">⤴ Use this day in the main plan</button>` : ""}
      </div>`;
    });
    return h;
  }

  function emptyState(root) {
    return `<div class="cmp-empty">
      <div class="art" aria-hidden="true">🗺️<span>🔀</span>🗺️</div>
      <h3>Try a different version of the trip</h3>
      <p>Have another idea? Make your own copy of the plan, change anything you like (skip a city, add a day, swap a hotel), then compare it side by side with the main plan.</p>
      <ol class="cmp-steps"><li><b>1</b>Make a version</li><li><b>2</b>Edit it freely</li><li><b>3</b>Compare and vote</li></ol>
      <button class="tb-btn primary" data-act="new">＋ Make a version</button>
      <p class="tb-small tb-muted">The main plan stays exactly as it is.</p>
    </div>`;
  }

  // ───────────── Interaction ─────────────
  function rerender(el) { const rootId = mounts.get(el); const p = S.get(rootId) || S.active(); el._cmpSig = null; render(el, p); }

  function wire(el, root, fam, st) {
    const byId = (id) => S.get(id);
    $$("[data-act=new]", el).forEach((b) => (b.onclick = () => createVersion(S.active() && G().rootOf(S.active())?.id === root.id ? S.active().id : root.id)));
    $$("[data-pick]", el).forEach((b) => (b.onclick = () => {
      const id = b.dataset.pick;
      if (st.sel.includes(id)) {
        if (st.sel.length <= 2) { App.ui.toast("Compare at least 2 versions: pick another one first"); b.classList.add("shake"); setTimeout(() => b.classList.remove("shake"), 400); return; }
        st.sel = st.sel.filter((x) => x !== id);
      } else {
        if (st.sel.length >= 3) { const drop = st.sel.filter((x) => x !== root.id).at(-1) || st.sel.at(-1); st.sel = st.sel.filter((x) => x !== drop); App.ui.toast(`Up to 3 at a time: swapped out “${byId(drop)?.name}”`); }
        st.sel.push(id);
      }
      st.mIdx = 0; rerender(el);
    }));
    const only = $("[data-only]", el); if (only) only.onchange = () => { st.onlyDiff = only.checked; st.openGaps = []; rerender(el); };
    $$("[data-gap]", el).forEach((b) => (b.onclick = () => { st.openGaps.push(b.dataset.gap); rerender(el); }));
    $$("[data-ungap]", el).forEach((b) => (b.onclick = () => { st.openGaps = st.openGaps.filter((x) => x !== b.dataset.ungap); rerender(el); }));
    $$("[data-open]", el).forEach((b) => (b.onclick = () => openPlan(b.dataset.open)));
    $$("[data-vote]", el).forEach((b) => (b.onclick = () => { vote(root.id, b.dataset.vote); rerender(el); }));
    $$("[data-main]", el).forEach((b) => (b.onclick = () => makeMain(root.id, b.dataset.main, el)));
    $$("[data-use]", el).forEach((b) => (b.onclick = () => useDay(root.id, b.dataset.use, b.dataset.date, el)));
    $$("[data-more]", el).forEach((b) => (b.onclick = () => moreMenu(b, root.id, b.dataset.more, el)));
    // Mobile: swipeable columns kept in sync, with a switcher.
    const boards = $$("[data-board]", el), tabs = $$("[data-mi]", el);
    const colW = (bd) => { const c = bd.querySelector(".cmp-cell"); return c ? c.getBoundingClientRect().width + 10 : bd.clientWidth; };
    const setTab = (i) => { st.mIdx = i; tabs.forEach((t, k) => t.classList.toggle("on", k === i)); };
    let syncing = false;
    boards.forEach((bd) => bd.addEventListener("scroll", () => {
      if (syncing || bd.scrollWidth <= bd.clientWidth + 2) return;
      syncing = true; boards.forEach((o) => { if (o !== bd) o.scrollLeft = bd.scrollLeft; });
      requestAnimationFrame(() => (syncing = false));
      setTab(Math.round(bd.scrollLeft / colW(bd)));
    }, { passive: true }));
    tabs.forEach((t) => (t.onclick = () => { const i = +t.dataset.mi; setTab(i); boards.forEach((bd) => bd.scrollTo({ left: i * colW(bd), behavior: "smooth" })); }));
    if (st.mIdx) requestAnimationFrame(() => boards.forEach((bd) => (bd.scrollLeft = st.mIdx * colW(bd))));
  }

  function openPlan(id) {
    const p = S.get(id); if (!p) return;
    S.setActive(id);
    App.ui.toast(`Now viewing “${p.name}”`, { action: { label: "Go to map", fn: () => App.router.go("map") } });
  }

  function vote(rootId, planId) {
    const root = S.get(rootId), me = G().meId(root), m = G().member(root, me);
    let on = false;
    S.update(rootId, (p) => {
      p.versionVotes = { ...(p.versionVotes || {}) };
      if (p.versionVotes[me] === planId) delete p.versionVotes[me]; else { p.versionVotes[me] = planId; on = true; }
    }, "vote version", { undoable: false });
    if (on) App.ui.toast(`${m?.name || "You"} picked “${S.get(planId)?.name}” as favorite`);
  }

  function logActivity(p, text, icon) {
    p.activity = p.activity || [];
    p.activity.push({ id: U.uid("act"), at: new Date().toISOString(), actorId: G().meId(p), text, icon, ref: null });
  }

  async function makeMain(rootId, planId, el) {
    const root = S.get(rootId), v = S.get(planId); if (!root || !v) return;
    const ok = await App.ui.confirm(`The main plan's stops and day-by-day schedule will be replaced with “${v.name}”. People, suggestions, votes and activity stay as they are. You can undo this.`, { title: "Make this the main plan?", ok: "Make it the main plan" });
    if (!ok) return;
    S.update(rootId, (p) => {
      p.stays = U.clone(v.stays); p.events = U.clone(v.events);
      p.startDate = v.startDate; p.endDate = v.endDate;
      logActivity(p, `made “${v.name}” the main plan`, "👑");
    }, "make version the main plan");
    if (el) rerender(el);
    App.ui.toast(`The main plan now follows “${v.name}”`, { action: { label: "Undo", fn: () => { App.store.undo(); } } });
  }

  async function useDay(rootId, planId, iso, el) {
    const root = S.get(rootId), v = S.get(planId); if (!root || !v) return;
    const inV = v.events.filter((e) => e.date === iso), inR = root.events.filter((e) => e.date === iso);
    const vs = App.q.stayForDate(v, iso), rs = App.q.stayForDate(root, iso);
    const stayNote = vs && rs && vs.name !== rs.name ? ` Stops don't change: in the main plan you'll still be in ${rs.name} that night.` : "";
    const ok = await App.ui.confirm(`${U.fmtDayLong(iso)} in the main plan will be replaced with ${G().member(root, v.variantAuthor)?.name ? G().member(root, v.variantAuthor).name + "'s" : "this version's"} day: ${plural(inV.length, "item")} in, ${plural(inR.length, "item")} out.${stayNote}`, { title: "Use this day in the main plan?", ok: "Use this day" });
    if (!ok) return;
    S.update(rootId, (p) => {
      const keep = p.events.filter((e) => e.date !== iso);
      const ids = new Set(keep.map((e) => e.id)), stayIds = new Set(p.stays.map((s) => s.id));
      const fb = App.q.stayForDate(p, iso)?.id || null;
      const add = inV.map((e) => { const c = U.clone(e); if (ids.has(c.id)) c.id = U.uid("ev"); if (c.stayId && !stayIds.has(c.stayId)) c.stayId = fb; return c; });
      p.events = keep.concat(add);
      logActivity(p, `used ${U.fmtDay(iso)} from “${v.name}” in the main plan`, "⤴");
    }, "use day from version");
    if (el) rerender(el);
    App.ui.toast(`${U.fmtDay(iso)} now matches “${v.name}”`, { action: { label: "Undo", fn: () => App.store.undo() } });
  }

  async function rename(planId) {
    const p = S.get(planId); if (!p) return;
    const name = await App.ui.prompt("Name", { title: p.variantOf ? "Rename version" : "Rename main plan", value: p.name });
    if (name && name !== p.name) { S.update(planId, (x) => (x.name = name), "rename version"); App.ui.toast("Renamed"); }
  }

  async function deleteVersion(rootId, planId, el) {
    const v = S.get(planId); if (!v || planId === rootId) return;
    if (!(await App.ui.confirm(`Delete “${v.name}”? The main plan isn't affected.`, { title: "Delete version", ok: "Delete", danger: true }))) return;
    const wasActive = S.active()?.id;
    const st = states.get(rootId);
    const r = S.remove(planId);
    if (wasActive === planId || S.active()?.id !== wasActive) S.setActive(wasActive === planId ? rootId : wasActive);
    if (st) st.sel = st.sel.filter((x) => x !== planId);
    if (el) rerender(el);
    App.ui.toast(`Deleted “${v.name}”`, { action: { label: "Undo", fn: () => {
      r.restore(); if (wasActive !== planId) S.setActive(wasActive);
      if (st && st.sel.length < 3) st.sel.push(planId);
      if (el) rerender(el);
    } } });
  }

  function moreMenu(anchor, rootId, planId, el) {
    const p = S.get(planId); if (!p) return;
    const isMain = planId === rootId;
    App.ui.menu(anchor, [
      { icon: "↗", label: isMain ? "Open main plan" : "Open this version", sub: "Edit it in Map, Calendar…", disabled: S.active()?.id === planId, onClick: () => openPlan(planId) },
      { icon: "✎", label: "Rename…", onClick: () => rename(planId) },
      { icon: "🔀", label: "Make a version from this…", onClick: () => createVersion(planId) },
      ...(isMain ? [] : [
        { icon: "👑", label: "Make this the main plan…", sub: "Replace the main plan's stops and days", onClick: () => makeMain(rootId, planId, el) },
        { divider: true },
        { icon: "🗑", label: "Delete version…", danger: true, onClick: () => deleteVersion(rootId, planId, el) },
      ]),
    ]);
  }

  // ───────────── Make a version ─────────────
  function createVersion(planId) {
    return new Promise((resolve) => {
      const plan = S.get(planId) || S.active();
      if (!plan) { resolve(null); return; }
      const root = G().rootOf(plan), fam = G().family(plan);
      const me = G().member(root, G().meId(plan)) || G().me(plan);
      const names = new Set(fam.map((p) => p.name));
      let def = `${me?.name || "My"}'s version`, k = 2;
      while (names.has(def)) def = `${me?.name || "My"}'s version ${k++}`;
      const infos = fam.map((p) => who(root, p));
      const srcDefault = fam.some((p) => p.id === plan.id) ? plan.id : root.id;
      let done = false;
      const body = U.h(`<div class="cmp-new">
        <p class="cmp-new-lead">${me ? G().avatar(me, 32) : ""}<span>A version is your own copy of the whole trip. Change anything you like; the main plan stays untouched until the group decides.</span></p>
        <label class="tb-field"><span>Name</span><input class="tb-input" data-name value="${esc(def)}" placeholder="e.g. ${esc(me?.name || "My")}'s version: skip Shenzhen" maxlength="80"></label>
        <div class="tb-field"><span>Start from</span>
          <div class="cmp-src" role="radiogroup">
            ${infos.map((i) => `<label class="cmp-src-opt" style="--c:${i.color}"><input type="radio" name="cmp-src" value="${esc(i.plan.id)}" ${i.plan.id === srcDefault ? "checked" : ""}>${avatarOf(i, 24)}<span><b>${esc(i.plan.name)}</b><small>${i.isMain ? "Main plan" : `by ${esc(i.author?.name || "someone")}`} · ${esc(U.fmtRange(i.plan.startDate, i.plan.endDate))}</small></span></label>`).join("")}
          </div>
        </div>
        <p class="tb-small tb-muted" style="margin:4px 0 0">Tip: put the idea in the name, like “skip Shenzhen” or “+2 days in Harbin”.</p>
      </div>`);
      const go = () => {
        const name = $("[data-name]", body).value.trim() || def;
        const src = $("input[name=cmp-src]:checked", body)?.value || root.id;
        const v = G().createVariant(src, { name, authorId: me?.id });
        if (!v) { App.ui.toast("Couldn't make a version"); resolve(null); return; }
        if (v.versionVotes) S.update(v.id, (p) => { delete p.versionVotes; }, "create version", { undoable: false, silent: true });
        const st = states.get(root.id);
        if (st) { st.sel = [root.id, v.id]; st.mIdx = 0; }
        else states.set(root.id, { sel: [root.id, v.id], onlyDiff: true, openGaps: [], mIdx: 0 });
        done = true;
        App.ui.toast(`You're now editing ${name}. Compare anytime from Group → Compare.`, { ms: 5000, action: { label: "Compare", fn: () => App.router.go("group", "compare") } });
        resolve(S.get(v.id));
      };
      const m = App.ui.modal({ title: "Make a version", width: 500, body, onClose: () => { if (!done) resolve(null); },
        actions: [{ label: "Cancel" }, { label: "Make version", kind: "primary", onClick: go }] });
      const inp = $("[data-name]", body);
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); go(); m.close(); } });
      requestAnimationFrame(() => { inp.focus(); inp.select(); });
    });
  }

  // Keep mounted comparisons fresh even if the host doesn't re-render (cheap: render() skips when nothing changed).
  let queued = false;
  const refreshMounted = () => {
    if (queued) return; queued = true;
    requestAnimationFrame(() => {
      queued = false;
      mounts.forEach((rootId, el) => {
        if (!el.isConnected) { mounts.delete(el); return; }
        const p = S.get(rootId) || S.active();
        try { render(el, p); } catch (e) { console.error(e); }
      });
    });
  };
  ["plan:changed", "plan:switched", "plan:deleted", "plan:created", "group:me"].forEach((ev) => App.on(ev, refreshMounted));

  App.compare = { render, createVersion };
})();
