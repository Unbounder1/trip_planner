/* Tripboard (simple): the Item sheet: the only editor for an activity. Every field autosaves on change
 * (App.store.updateEvent); there is no Save button. In approval mode each change becomes a suggestion (the store
 * intercepts). Ghost ids ("sug:<id>") open a read-only view of a suggested activity with votes.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, Q = App.q, G = App.group, { $, $$, esc } = U;
  const PU = () => App.plan.util;
  const MODES = ["train", "flight", "car", "bus", "ferry"];   // shown with words; metro/walk only when already chosen
  const MODE_WORD = { train: "Train", flight: "Flight", car: "Car", bus: "Bus", ferry: "Ferry", metro: "Metro", walk: "Walk" };

  function title(args, plan) {
    if (String(args.id || "").startsWith("sug:")) return "Suggestion";
    const e = plan?.events.find((x) => x.id === args.id);
    if (!e) return "Activity";
    const k = e.kind === "travel" ? "Travel" : (U.KIND[e.kind] || U.KIND.activity).label;
    return e.date ? `${k} · ${U.fmtDay(e.date)}` : `${k} · Idea`;
  }

  function dayOptions(plan, cur) {
    const days = Q.days(plan);
    const opts = [`<option value="" ${!cur ? "selected" : ""}>💡 Idea, no day</option>`];
    days.forEach((d, i) => { const st = Q.stayForDate(plan, d); opts.push(`<option value="${d}" ${d === cur ? "selected" : ""}>Day ${i + 1} · ${esc(U.fmtDay(d))}${st ? ` · ${esc(st.name)}` : ""}</option>`); });
    if (cur && !days.includes(cur)) opts.push(`<option value="${cur}" selected>${esc(U.fmtDay(cur))} (outside the trip)</option>`);
    return opts.join("");
  }

  function wireProposals(el) {
    $$("[data-testid=proposal] [data-act]", el).forEach((b) => b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const act = b.dataset.act;
      if (["vote", "accept", "decline"].includes(act)) {
        const done = PU().proposalAction(act, b);
        if (done && act !== "vote" && String(App.sheets.current()?.args?.id || "").startsWith("sug:")) App.sheets.close();
      }
    }));
  }

  function renderGhost(el, sid, plan) {
    const s = (plan.suggestions || []).find((x) => x.id === sid);
    if (!s) { el.innerHTML = `<p class="s-muted">This suggestion was already decided.</p>`; return; }
    const d = s.data || s.before || {}, st = Q.stay(plan, d.stayId);
    const rows = [
      ["When", d.date ? `${U.fmtDayLong(d.date)}${d.start ? ` · ${U.fmtTimeRange(d.start, d.end)}` : ""}` : "No day yet"],
      ["Where", d.location || st?.name || ""],
      ["Cost", PU().costText(d.cost)],
      ["Notes", d.notes || ""],
    ].filter((r) => r[1]);
    const dir = PU().directionsUrl(d, st);
    el.innerHTML = `<div class="si" data-testid="item-sheet" data-readonly="1">
      <h3 class="si-ghost-title">${U.eventIcon(d)} ${esc(d.title || G.describe(plan, s).title)}</h3>
      ${PU().proposalHTML(plan, s)}
      <dl class="si-ro">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v).replace(/\n/g, "<br>")}</dd>`).join("")}</dl>
      ${s.comments?.length ? `<div class="si-comments"><h4>Comments</h4>${s.comments.map((c) => `<p>${G.avatar(G.member(plan, c.authorId), 20)} <span><b>${esc(G.member(plan, c.authorId)?.name || "Someone")}</b> ${esc(c.text)}</span></p>`).join("")}</div>` : ""}
      ${dir ? `<a class="s-btn si-wide" href="${esc(dir)}" target="_blank" rel="noopener">Directions</a>` : ""}
      <p class="s-muted si-note">This is a suggestion. It joins the trip when ${esc(PU().organizerName(plan))} accepts it.</p>
    </div>`;
    wireProposals(el);
  }

  /** Links worth a button: one per URL (and per label), so a leg never shows two identical "Book ↗". */
  function uniqueLinks(links) {
    const seenU = new Set(), seenL = new Set();
    return (links || []).filter((l) => {
      if (!l?.url) return false;
      const u = String(l.url).trim().replace(/\/+$/, "").toLowerCase(), lb = String(l.label || "").trim().toLowerCase();
      if (seenU.has(u) || (lb && seenL.has(lb))) return false;
      seenU.add(u); if (lb) seenL.add(lb);
      return true;
    });
  }

  /** View only ("Can view" link): a clean card to read, with Directions. No inputs, no Delete, no approval note. */
  function renderView(el, e, plan) {
    const st = Q.stay(plan, e.stayId) || (e.date ? Q.stayForDate(plan, e.date) : null);
    const days = Q.days(plan), n = e.date ? days.indexOf(e.date) + 1 : 0;
    const when = e.date ? `${n ? `Day ${n} · ` : ""}${U.fmtDayLong(e.date)}${e.start ? ` · ${U.fmtTimeRange(e.start, e.end)}` : ""}` : "Idea, no day yet";
    const dir = PU().directionsUrl(e, st), travel = e.kind === "travel";
    const members = G.members(plan);
    const place = travel ? [e.from?.name, e.to?.name].filter(Boolean).join(" → ") : e.location || "";
    const links = uniqueLinks(e.links);
    const cost = e.cost?.usd > 0 ? (e.cost.label || `${U.money(e.cost.usd)} ${e.cost.perPerson === false ? "in total" : "per person"}`) : "";
    const going = members.filter((m) => G.rsvpOf(e, m.id) !== "no");
    el.innerHTML = `<div class="si si-view" data-testid="item-sheet" data-readonly="1">
      <h3 class="si-ghost-title" data-testid="item-view-title">${U.eventIcon(e)} ${esc(e.title)}</h3>
      <p class="si-when" data-testid="item-view-when">${esc(when)}${e.status === "booked" ? ` <span class="tb-chip green">Booked</span>` : ""}</p>
      ${dir ? `<a class="s-btn primary si-wide" data-testid="item-directions" href="${esc(dir)}" target="_blank" rel="noopener">➤ Directions</a>`
        : !travel && PU().mapSearchUrl(e, st) ? `<a class="s-btn si-wide" data-testid="item-directions" href="${esc(PU().mapSearchUrl(e, st))}" target="_blank" rel="noopener">🔎 Search “${esc(e.title)}” on the map</a>` : ""}
      <dl class="si-ro">
        ${place ? `<dt>${travel ? "Route" : "Place"}</dt><dd data-testid="item-view-place">${esc(place)}</dd>` : ""}
        ${cost ? `<dt>Cost</dt><dd data-testid="item-view-cost">${esc(cost)}</dd>` : ""}
        ${e.notes ? `<dt>Notes</dt><dd data-testid="item-view-notes">${esc(e.notes).replace(/\n/g, "<br>")}</dd>` : ""}
        ${links.length ? `<dt>${travel ? "Book" : "Links"}</dt><dd class="si-links">${links.map((l) => `<a class="s-btn sm" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label || "Link")} ↗</a>`).join("")}</dd>` : ""}
      </dl>
      ${members.length > 1 ? `<div class="si-going" data-testid="item-view-going"><h4>Who's going <small class="s-muted">${going.length} of ${members.length}</small></h4>
        <div class="si-rsvp">${members.map((m) => { const g = G.rsvpOf(e, m.id) !== "no"; return `<span class="si-person ro ${g ? "" : "out"}" title="${esc(m.name)}${g ? " is going" : " is out"}">${G.avatar(m, 34)}<small>${esc(G.displayName(m))}${g ? "" : " · out"}</small></span>`; }).join("")}</div></div>` : ""}
    </div>`;
  }

  function render(el, args, plan) {
    const id = String(args.id || "");
    if (id.startsWith("sug:")) return renderGhost(el, id.slice(4), plan);
    const e = plan.events.find((x) => x.id === id);
    if (!e) { el.innerHTML = `<p class="s-muted">This activity was removed.</p>`; return; }
    if (App.readOnly?.(plan)) { flush = null; return renderView(el, e, plan); }
    const st = Q.stay(plan, e.stayId) || (e.date ? Q.stayForDate(plan, e.date) : null);
    const suggest = G.suggestMode(plan.id);
    const pending = G.forTarget(plan, e.id);
    const members = G.members(plan), me = G.meId(plan), org = G.isOrganizer(plan);
    const dir = PU().directionsUrl(e, st);
    const travel = e.kind === "travel";
    const booked = e.status === "booked";
    const confirm = (e.links || []).find((l) => /confirm/i.test(l.label || ""));
    const otherLinks = uniqueLinks((e.links || []).filter((l) => l !== confirm));
    const pp = e.cost ? e.cost.perPerson !== false : true;

    el.innerHTML = `<div class="si" data-testid="item-sheet">
      ${suggest ? `<div class="si-banner" data-testid="suggest-banner">Changes to the plan go to ${esc(PU().organizerName(plan))} for approval.${members.length > 1 ? " Whether you're going is saved right away." : ""}</div>` : ""}
      ${pending.length ? `<div class="si-pending">${pending.map((s) => PU().proposalHTML(plan, s)).join("")}</div>` : ""}
      <div class="si-title-row"><span class="si-ic">${U.eventIcon(e)}</span><textarea class="si-title" data-testid="item-title" rows="1" aria-label="Title">${esc(e.title)}</textarea></div>
      <div class="si-actions">
        ${dir ? `<a class="s-btn primary" data-testid="item-directions" href="${esc(dir)}" target="_blank" rel="noopener">➤ Directions</a>` : `<button class="s-btn" data-testid="item-add-place" title="Directions need a place">📍 Add place</button>`}
        <label class="si-switch" data-testid="item-booked-wrap"><input type="checkbox" class="si-sw" data-testid="item-booked" ${booked ? "checked" : ""}><span class="si-sw-l">${booked ? "Booked" : "Not booked"}</span></label>
      </div>
      ${e.optional ? `<div class="si-optional">This is a backup option. <button class="sp-link" data-testid="item-make-plan">Make it part of the plan</button></div>` : ""}

      <div class="si-grid">
        <label class="tb-field"><span>Day</span><select class="tb-select" data-testid="item-day">${dayOptions(plan, e.date)}</select></label>
        <div class="tb-field"><span>Time <small class="s-muted">(optional)</small></span>
          <div class="si-time"><input type="time" class="tb-input" data-testid="item-time" value="${esc(e.start || "")}" aria-label="Starts"><span>–</span><input type="time" class="tb-input" data-testid="item-time-end" value="${esc(e.end || "")}" aria-label="Ends" ${e.start ? "" : "disabled"}>
          ${e.start ? `<button class="sp-link" data-testid="item-time-clear" title="Any time">✕</button>` : ""}</div></div>
      </div>

      ${travel ? `<div class="tb-field"><span>How</span><div class="si-modes" role="group">${[...MODES, ...(e.mode && !MODES.includes(e.mode) && MODE_WORD[e.mode] ? [e.mode] : [])].map((m) => `<button type="button" class="${e.mode === m ? "on" : ""}" data-mode="${m}" data-testid="item-mode" aria-pressed="${e.mode === m}"><span aria-hidden="true">${U.MODE_ICON[m]}</span> ${MODE_WORD[m]}</button>`).join("")}</div></div>
        <div class="tb-row"><label class="tb-field"><span>From</span><input class="tb-input" data-testid="item-from" value="${esc(e.from?.name || "")}"></label>
        <label class="tb-field"><span>To</span><input class="tb-input" data-testid="item-to" value="${esc(e.to?.name || "")}"></label></div>`
      : `<div class="tb-field"><span>Place</span><div class="si-place-wrap"><input class="tb-input" data-testid="item-place" aria-label="Place" value="${esc(e.location || "")}" placeholder="Search a place${st ? ` in ${esc(st.name)}` : ""}"></div>
          ${e.lat != null ? `<small class="s-muted">📍 On the map</small>` : e.location ? `<small class="s-muted">Pick a search result to put it on the map</small>` : ""}</div>`}

      <div class="tb-field"><label class="tb-lbl" for="si-cost-${esc(e.id)}">Cost <small class="s-muted">(${esc((App.store.active()?.currency || "USD").toUpperCase())})</small></label>
        <div class="si-cost"><span class="si-dollar" aria-hidden="true">${esc(App.costs?.symbol ? App.costs.symbol(plan) : "$")}</span><input class="tb-input" id="si-cost-${esc(e.id)}" type="number" min="0" step="1" inputmode="decimal" data-testid="item-cost" value="${e.cost?.usd ?? ""}" placeholder="0">
          <div class="tb-seg"><button class="${pp ? "on" : ""}" data-pp="1" data-testid="item-cost-pp">per person</button><button class="${pp ? "" : "on"}" data-pp="0" data-testid="item-cost-total">total</button></div></div>
        ${e.cost?.usd ? `<small class="s-muted">${pp ? `≈ ${U.money(e.cost.usd * Math.max(1, G.attendees(plan, e).length || plan.people))} for the group` : `≈ ${U.money(e.cost.usd / Math.max(1, G.attendees(plan, e).length || plan.people))} per person`}</small>` : ""}
      </div>

      <label class="tb-field" data-testid="item-confirm-wrap" ${booked || confirm || e.confirmation ? "" : "hidden"}><span>Confirmation</span><input class="tb-input" data-testid="item-confirm" value="${esc(confirm?.url || e.confirmation || "")}" placeholder="Confirmation link or code"></label>
      ${otherLinks.length ? `<div class="tb-field"><span>${travel ? "Book" : "Links"}</span><div class="si-links">${otherLinks.map((l) => `<a class="s-btn sm" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label || "Link")} ↗</a>`).join("")}</div></div>` : ""}

      ${members.length > 1 ? `<div class="tb-field"><span>Who's going <small class="s-muted">(tap to say you're out)</small></span><div class="si-rsvp">${members.map((m) => {
        const going = G.rsvpOf(e, m.id) !== "no", mine = m.id === me;
        return `<button class="si-person ${going ? "" : "out"}" data-mid="${esc(m.id)}" ${mine ? `data-testid="rsvp-me"` : `data-testid="rsvp-other"`} ${mine || org ? "" : "disabled"} aria-pressed="${going}" title="${esc(m.name)}${going ? " is going" : " is out"}">${G.avatar(m, 34)}<small>${mine ? "You" : esc(G.displayName(m))}${going ? "" : " · out"}</small></button>`;
      }).join("")}</div></div>` : ""}

      <label class="tb-field"><span>Notes</span><textarea class="tb-textarea" data-testid="item-notes" rows="3" placeholder="Tickets, tips, what to bring…">${esc(e.notes || "")}</textarea></label>

      <div class="si-foot"><button class="s-btn danger" data-testid="item-delete">${suggest ? "Suggest removing" : "Delete"}</button>
      ${e.createdBy && G.member(plan, e.createdBy) && members.length > 1 ? `<small class="s-muted">Added by ${esc(G.member(plan, e.createdBy).name)}</small>` : ""}</div>
    </div>`;

    const P = () => App.store.active();
    // Saved one tick later: a change fired by blur runs before focus lands on the next field, and saving then would
    // re-render the sheet under the user's click. Deferred, the frame sees focus inside the sheet and waits.
    const save = (patch, reason = "edit activity") => {
      if (el._closed) return;
      const pid = P().id;
      setTimeout(() => App.store.updateEvent(pid, e.id, patch, reason), 0);
    };
    const q = (t) => $(`[data-testid=${t}]`, el);

    const t = q("item-title");
    const grow = () => { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; };
    requestAnimationFrame(grow);
    t.addEventListener("input", grow);
    t.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); t.blur(); } });
    t.addEventListener("change", () => { const v = t.value.replace(/\s+/g, " ").trim(); if (v && v !== e.title) save({ title: v }); else t.value = e.title; });

    q("item-day").addEventListener("change", (ev) => {
      const v = ev.target.value || null, p = P();
      const ns = v ? Q.stayForDate(p, v) : null;
      save({ date: v, stayId: ns?.id || e.stayId }, v ? "move to day" : "make idea");
    });
    const ts = q("item-time"), te = q("item-time-end");
    ts.addEventListener("change", () => save({ start: ts.value || null, ...(ts.value ? {} : { end: null }) }, "change time"));
    te.addEventListener("change", () => save({ end: te.value || null }, "change time"));
    q("item-time-clear")?.addEventListener("click", () => save({ start: null, end: null }, "change time"));
    q("item-make-plan")?.addEventListener("click", () => save({ optional: false }));

    q("item-booked").addEventListener("change", (ev) => {
      const on = ev.target.checked;
      $(".si-sw-l", el).textContent = on ? "Booked" : "Not booked";
      if (on) q("item-confirm-wrap").hidden = false;
      save({ status: on ? "booked" : "planned" }, on ? "mark booked" : "mark not booked");
    });
    const conf = q("item-confirm");
    const saveConfirm = () => {
      const v = conf.value.trim(), cur = confirm?.url || e.confirmation || "";
      if (v === cur) return;
      const links = (e.links || []).filter((l) => !/confirm/i.test(l.label || ""));
      const isUrl = /^(https?:\/\/|www\.)\S+$/i.test(v) || /^[\w-]+(\.[\w-]+)+\/\S*$/.test(v);
      if (v && isUrl) links.unshift({ label: "Confirmation", url: /^https?:/i.test(v) ? v : "https://" + v });
      save({ links, confirmation: v && !isUrl ? v : null }, "confirmation");
    };
    conf.addEventListener("change", saveConfirm);

    const place = q("item-place");
    // No place yet: "Add place" (here, or the plan's next-up row) goes straight to the place field.
    const focusPlace = () => { const f = place || q("item-to"); if (f) { f.scrollIntoView({ block: "center" }); f.focus(); } };
    q("item-add-place")?.addEventListener("click", focusPlace);
    if (args.focus === "place" && !args._focused) { args._focused = true; setTimeout(focusPlace, 60); }
    if (place) {
      let picked = null;
      // Places around this stop only (~60 km); App.geo.search reads withinKm from `near`.
      App.ui.placeSearch(place, { near: st?.lat != null ? { lng: st.lng, lat: st.lat, withinKm: 60 } : undefined, onPick: (p) => { picked = p.name; save({ location: p.label || p.name, lat: p.lat, lng: p.lng }, "set place"); } });
      place.addEventListener("change", () => {
        const v = place.value.trim();
        if (v === picked || v === (e.location || "")) return;
        save(v ? { location: v } : { location: "", lat: null, lng: null }, "set place");
      });
    }
    $$("[data-testid=item-mode]", el).forEach((b) => b.addEventListener("click", () => {
      const m = b.dataset.mode;
      // Airports/stations were found for the old mode: name the leg by its cities (the store re-snaps the ends).
      const city = (x) => x?.city?.name || x?.name, live = P().events.find((x) => x.id === e.id) || e;
      save({ mode: m, title: city(live.from) && city(live.to) ? `${MODE_WORD[m] || m} · ${city(live.from)} → ${city(live.to)}` : live.title }, "change mode");
    }));
    ["from", "to"].forEach((k) => q("item-" + k)?.addEventListener("change", (ev) => {
      const v = ev.target.value.trim(), cur = e[k] || {};
      if (v === (cur.name || "")) return;
      // A typed name replaces a found airport/station: back at its city, so "PVG" or "Pudong (PVG)" can snap again.
      const at = cur.kind && cur.city ? cur.city : cur;
      save({ [k]: v ? { name: v, lat: at.lat ?? null, lng: at.lng ?? null, ...(cur.city ? { city: cur.city } : {}) } : null });
    }));

    const cost = q("item-cost");
    const saveCost = (perPerson) => {
      const v = parseFloat(cost.value);
      save({ cost: isNaN(v) || v <= 0 ? null : { ...(e.cost || {}), usd: Math.round(v * 100) / 100, perPerson, label: null } }, "set cost");
    };
    cost.addEventListener("change", () => saveCost(cost.dataset.pp ? cost.dataset.pp === "1" : pp));
    $$("[data-pp]", el).forEach((b) => b.addEventListener("click", () => {
      const v = b.dataset.pp === "1";
      $$("[data-pp]", el).forEach((x) => x.classList.toggle("on", x === b));
      cost.dataset.pp = b.dataset.pp;
      const curCost = P().events.find((x) => x.id === e.id)?.cost; // fresh: a cost typed a moment ago is saved by now
      if (!curCost && !parseFloat(cost.value)) { cost.focus(); return; }
      if (!curCost || !!curCost.perPerson !== v) saveCost(v);
    }));

    // RSVP is personal, not a plan change: it is saved directly (never a suggestion) and shows at once. Read the live
    // event (not this render's snapshot) so repeated taps toggle instead of re-sending the same answer.
    $$(".si-person", el).forEach((b) => b.addEventListener("click", () => {
      const p = P(), mid = b.dataset.mid, live = p.events.find((x) => x.id === e.id);
      if (!live) return;
      const next = G.rsvpOf(live, mid) !== "no" ? "no" : "going";
      b.classList.toggle("out", next === "no"); b.setAttribute("aria-pressed", String(next !== "no")); // instant, before the re-render
      G.direct(() => G.setRsvp(p.id, e.id, mid, next));
      if (mid === me) {
        const t = live.title || "this";
        App.ui.toast(next === "no" ? `You're out of ${t}` : `You're going to ${t}`, { action: { label: "Undo", fn: () => G.direct(() => G.setRsvp(p.id, e.id, mid, next === "no" ? "going" : "no")) } });
      }
    }));

    const notes = q("item-notes");
    notes.addEventListener("change", () => { if (notes.value !== (e.notes || "")) save({ notes: notes.value }, "edit notes"); });

    q("item-delete").addEventListener("click", () => {
      const p = P();
      App.sheets.close();
      App.store.deleteEvent(p.id, e.id);
      if (!G.suggestMode(p.id)) App.undoToast(`Deleted ${e.title}`);
    });
    wireProposals(el);
    // Text fields save on change; if the sheet is closed while one is still focused (Esc, ✕), save it now.
    flush = () => {
      const a = document.activeElement;
      if (!a || !el.contains(a) || !/^(INPUT|TEXTAREA)$/.test(a.tagName)) return;
      a.dispatchEvent(new Event("change", { bubbles: true }));
      el._closed = true; // a late native change/blur after closing must not save twice
    };
  }
  let flush = null;

  App.sheets.register("item", { title, width: 460, render, onClose() { try { flush?.(); } finally { flush = null; } } });
})();
