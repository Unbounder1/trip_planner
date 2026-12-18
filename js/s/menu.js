/* Tripboard (simple): the trip ⋯ menu and its sheets.
 *
 *   App.tripMenu.add(...) items: Rename & dates*, Make a private version to try changes (everyone but viewers: a private copy), Compare versions,
 *                                Before you go, Print, Add to calendar, Copy as text, Export file (Import is on Home only),
 *                                Delete trip* | Leave trip (online, not owner)   (* organizers only; travelers suggest changes instead)
 *   Sheets: "trip-settings" (name, start date, currency, delete), "version-new" (confirm a copy), "essentials" (checklist,
 *           phrases, emergency numbers)
 *   App.tripTools = { buildIcs(plan) → {text,count}, asText(plan), exportFile(plan), importFile(), downloadIcs(plan),
 *                     copyText(plan), shiftTrip(planId, newStart), print() }
 *
 * No inline event handlers (the server CSP blocks them).
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, Q = App.q, { $, $$, esc } = U;

  const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";

  // ───────────── .ics (RFC 5545) ─────────────
  const icsEsc = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
  const enc = new TextEncoder();
  /** Fold content lines at 75 octets (continuation lines start with one space); never splits a UTF-8 character. */
  function fold(line) {
    if (enc.encode(line).length <= 75) return line;
    const out = []; let cur = "", bytes = 0;
    for (const ch of line) {
      const b = enc.encode(ch).length;
      if (bytes + b > 75) { out.push(cur); cur = " "; bytes = 1; }
      cur += ch; bytes += b;
    }
    out.push(cur);
    return out.join("\r\n");
  }
  const icsDate = (d) => d.replace(/-/g, "");
  const icsDT = (d, t) => `${icsDate(d)}T${t.replace(":", "")}00`;
  const uidSafe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, "-");
  const costTotal = (p, e) => (e.cost?.usd ? (e.cost.perPerson ? e.cost.usd * (App.group?.members?.(p)?.length || p.people || 1) : e.cost.usd) : 0);

  function buildIcs(p) {
    const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Tripboard//Trip Planner//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", `X-WR-CALNAME:${icsEsc(p.name)}`];
    let count = 0;
    (p.stays || []).forEach((s) => {
      if (!s.checkin || !s.checkout) return;
      count++;
      // All-day span covering check-in through check-out day (DTEND is exclusive).
      L.push("BEGIN:VEVENT", `UID:stay-${uidSafe(s.id)}@${uidSafe(p.id)}.tripboard`, `DTSTAMP:${now}`,
        `DTSTART;VALUE=DATE:${icsDate(s.checkin)}`, `DTEND;VALUE=DATE:${icsDate(U.addDays(s.checkout, 1))}`,
        `SUMMARY:${icsEsc(`🏨 ${s.name}${s.hotel?.name ? ` · ${s.hotel.name}` : ""}`)}`,
        `LOCATION:${icsEsc(s.hotel?.name ? `${s.hotel.name}, ${s.name}` : s.name)}`,
        `DESCRIPTION:${icsEsc([`Stay in ${s.name}: ${Q.nights(s)} night(s), check in ${s.checkin}, check out ${s.checkout}.`, s.hotel?.url && `Hotel: ${s.hotel.url}`, s.notes].filter(Boolean).join("\n"))}`);
      const lat = s.hotel?.lat ?? s.lat, lng = s.hotel?.lng ?? s.lng;
      if (lat != null && lng != null) L.push(`GEO:${(+lat).toFixed(6)};${(+lng).toFixed(6)}`);
      L.push("TRANSP:TRANSPARENT", "CATEGORIES:Lodging", "END:VEVENT");
    });
    (p.events || []).filter((e) => e.date).sort(Q.cmpEvents).forEach((e) => {
      count++;
      const multi = e.endDate && e.endDate > e.date;
      L.push("BEGIN:VEVENT", `UID:${uidSafe(e.id)}@${uidSafe(p.id)}.tripboard`, `DTSTAMP:${now}`);
      if (!e.start) {
        L.push(`DTSTART;VALUE=DATE:${icsDate(e.date)}`, `DTEND;VALUE=DATE:${icsDate(U.addDays(multi ? e.endDate : e.date, 1))}`, "TRANSP:TRANSPARENT");
      } else {
        const endT = e.end || U.toHHMM(U.toMin(e.start) + 60);
        let endD = multi ? e.endDate : e.date;
        if (!multi && U.toMin(endT) <= U.toMin(e.start)) endD = U.addDays(e.date, 1); // overnight
        L.push(`DTSTART:${icsDT(e.date, e.start)}`, `DTEND:${icsDT(endD, endT)}`);
      }
      L.push(`SUMMARY:${icsEsc(`${U.eventIcon(e)} ${e.title}`)}`);
      const loc = e.kind === "travel" && e.from?.name && e.to?.name ? `${e.from.name} → ${e.to.name}` : e.location;
      if (loc) L.push(`LOCATION:${icsEsc(loc)}`);
      const c = costTotal(p, e);
      const desc = [e.notes, c && `Cost: ${U.money(c)}${e.cost.perPerson ? ` (${U.money(e.cost.usd)} per person)` : ""}`, ...(e.links || []).map((l) => `${l.label || "Link"}: ${l.url}`), e.status === "booked" ? "Booked" : e.status === "idea" ? "Not booked yet" : ""].filter(Boolean).join("\n");
      if (desc) L.push(`DESCRIPTION:${icsEsc(desc)}`);
      if (e.lat != null && e.lng != null) L.push(`GEO:${(+e.lat).toFixed(6)};${(+e.lng).toFixed(6)}`);
      if (e.links?.[0]?.url && /^https?:/i.test(e.links[0].url)) L.push(`URL:${e.links[0].url}`);
      L.push(`STATUS:${e.status === "idea" ? "TENTATIVE" : "CONFIRMED"}`, `CATEGORIES:${icsEsc(U.KIND[e.kind]?.label || e.kind)}`, "END:VEVENT");
    });
    L.push("END:VCALENDAR");
    return { text: L.map(fold).join("\r\n") + "\r\n", count };
  }
  function downloadIcs(p) {
    if (!p.startDate) { App.ui.toast("Set the trip dates first (⋯ → Rename & dates)"); return false; }
    const { text, count } = buildIcs(p);
    App.ui.download(`${slug(p.name)}.ics`, text, "text/calendar;charset=utf-8");
    App.ui.toast(`Downloaded ${count} calendar entr${count === 1 ? "y" : "ies"}. Open the file to add them to your calendar.`);
    return true;
  }

  // ───────────── Plain text ─────────────
  function asText(plan) {
    if (!plan) return "";
    const L = [], line = "─".repeat(32), ppl = App.group?.members?.(plan)?.length || plan.people || 1;
    const nights = (s) => Q.nights(s) || s.nights || 0;
    L.push(`${plan.emoji ? plan.emoji + " " : ""}${plan.name}`.trim());
    L.push(`${plan.startDate ? U.fmtRange(plan.startDate, plan.endDate) : "Dates not set yet"} · ${ppl} ${ppl === 1 ? "traveler" : "travelers"}`);
    if (plan.stays.length) L.push("Route: " + plan.stays.map((s) => `${s.name} (${nights(s)} night${nights(s) === 1 ? "" : "s"})`).join(" → "));
    const line1 = (e) => {
      const time = e.start ? U.fmtTimeRange(e.start, e.end) : "Any time";
      let t = `  ${time.padEnd(14)} ${e.title}`;
      if (e.kind !== "travel" && e.location && e.location !== e.title) t += ` @ ${e.location}`;
      if (e.status === "booked") t += " ✓ booked"; else if (e.kind === "travel" && e.status === "idea") t += " (not booked)";
      return t;
    };
    Q.days(plan).forEach((d, i) => {
      const stay = Q.stayForDate(plan, d);
      L.push("", line, `Day ${i + 1} · ${U.fmtDayLong(d)}${stay ? " · " + stay.name : ""}`, line);
      const evs = Q.eventsOn(plan, d);
      if (!evs.length) L.push("  (nothing planned yet)");
      evs.forEach((e) => L.push(line1(e)));
      plan.stays.filter((s) => s.checkin === d).forEach((s) => L.push(`  Sleep: ${s.hotel?.name ? `${s.hotel.name}, ${s.name}` : `${s.name} (hotel not chosen yet)`}`));
    });
    const unsched = Q.unscheduled(plan);
    if (unsched.length) { L.push("", "Ideas (no day yet)"); unsched.forEach((e) => L.push(`  • ${e.title}${e.location && e.location !== e.title ? " @ " + e.location : ""}`)); }
    L.push("", "Made with Tripboard");
    return L.join("\n");
  }
  function copyText(p) {
    const txt = asText(p);
    const fallback = () => { App.ui.download(`${slug(p.name)}.txt`, txt, "text/plain;charset=utf-8"); App.ui.toast("Couldn't reach the clipboard, so the text was downloaded"); };
    if (!navigator.clipboard?.writeText) return fallback();
    navigator.clipboard.writeText(txt).then(() => App.ui.toast("Trip copied. Paste it into any chat."), fallback);
  }

  // ───────────── Files ─────────────
  function exportFile(p) {
    App.ui.download(`${slug(p.name)}.tripboard.json`, S.export(p.id));
    App.ui.toast("Trip file downloaded");
  }
  function importFile() {
    const inp = U.h(`<input type="file" accept=".json,application/json" hidden data-testid="import-file">`);
    inp.addEventListener("change", async () => {
      const f = inp.files[0]; inp.remove(); if (!f) return;
      try { const p = S.import(await f.text()); if (p.variantOf) S.update(p.id, (x) => { delete x.variantOf; }, "import", { undoable: false, silent: true }); App.ui.toast(`Imported “${p.name}”`); App.router.go("trip", p.id); }
      catch (e) { App.ui.toast(e instanceof SyntaxError ? "That file isn't a Tripboard trip." : e.message || "Couldn't import that file"); }
    });
    document.body.appendChild(inp); inp.click();
    setTimeout(() => inp.isConnected && inp.remove(), 120000);
  }

  // ───────────── Dates ─────────────
  /** Move a dated trip so it starts on newStart (everything shifts), or give an undated trip its dates. */
  function shiftTrip(planId, newStart) {
    const p0 = S.get(planId); if (!p0 || !newStart) return null;
    if (!p0.startDate) {
      return S.update(planId, (p) => {
        let d = newStart;
        p.stays.forEach((s) => { const n = Math.max(1, s.nights || Q.nights(s) || 1); s.checkin = d; s.checkout = U.addDays(d, n); d = s.checkout; });
        p.events.forEach((e) => { if (e.kind === "travel" && e.intercity && !e.date) { const s = p.stays.find((x) => x.id === e.stayId); if (s) e.date = s.checkin; } });
        p.startDate = newStart; p.endDate = p.stays.length ? d : U.addDays(newStart, Math.max(1, p.nights || 4));
      }, "set dates");
    }
    const delta = U.daysBetween(p0.startDate, newStart); if (!delta) return p0;
    const sh = (d) => (d ? U.addDays(d, delta) : d);
    return S.update(planId, (p) => {
      p.startDate = sh(p.startDate); p.endDate = sh(p.endDate);
      p.stays.forEach((s) => { s.checkin = sh(s.checkin); s.checkout = sh(s.checkout); });
      p.events.forEach((e) => { e.date = sh(e.date); e.endDate = sh(e.endDate); });
      (p.suggestions || []).forEach((s) => { if (s.data?.date) s.data.date = sh(s.data.date); });
    }, "move trip dates");
  }

  // ───────────── Sheet: Rename & dates ─────────────
  App.sheets.register("trip-settings", {
    title: "Rename & dates", width: 440,
    render(el, args, plan) {
      if (!plan) { el.innerHTML = ""; return; }
      const n = plan.startDate && plan.endDate ? U.daysBetween(plan.startDate, plan.endDate) : plan.stays.reduce((a, s) => a + (s.nights || 0), 0);
      el.innerHTML = `<div class="sm-form">
        <label class="sm-field"><span>Trip name</span><input class="nt-input" data-testid="ts-name" value="${esc(plan.name)}" maxlength="80"></label>
        <label class="sm-field"><span>${plan.startDate ? "Starts on" : "When do you leave?"}</span><input type="date" class="nt-input" data-testid="ts-start" value="${esc(plan.startDate || "")}"></label>
        <p class="sm-note" data-testid="ts-end">${plan.startDate ? `Ends ${esc(U.fmtDayLong(plan.endDate))} · ${n} night${n === 1 ? "" : "s"}. Change the nights of each stop on the trip itself.` : `No dates yet${n ? ` (${n} nights planned)` : ""}. Pick a start date and every stop gets its dates.`}</p>
        <label class="sm-field"><span>Currency</span><select class="nt-input" data-testid="ts-currency">${(App.costs?.CURRENCIES || [["USD", "US dollar"]]).map(([c, l]) => `<option value="${c}" ${(plan.currency || "USD") === c ? "selected" : ""}>${c} · ${esc(l)}</option>`).join("")}</select></label>
        <p class="sm-note">Enter prices in this currency. It's only how amounts are shown: nothing is converted.</p>
        ${canDelete(plan) ? `<hr class="sm-hr">
        <button class="s-btn danger sm-del" data-testid="ts-delete">🗑 Delete trip…</button>` : ""}
      </div>`;
      const name = $("[data-testid=ts-name]", el), start = $("[data-testid=ts-start]", el);
      const saveName = () => { const v = name.value.trim(); if (v && v !== S.get(plan.id)?.name) S.update(plan.id, (p) => { p.name = v; }, "rename trip"); };
      name.addEventListener("change", saveName);
      name.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); name.blur(); } });
      let asking = false;
      start.addEventListener("change", async () => {
        if (asking) return;
        const cur = S.get(plan.id), v = start.value;
        if (!v) { start.value = cur.startDate || ""; return; }
        if (cur.startDate) {
          const delta = U.daysBetween(cur.startDate, v); if (!delta) return;
          asking = true;
          const ok = await App.ui.confirm(`Every stop, travel and activity moves ${Math.abs(delta)} day${Math.abs(delta) === 1 ? "" : "s"} ${delta > 0 ? "later" : "earlier"}. Times stay the same.`, { title: `Start on ${U.fmtDayLong(v)}?`, ok: "Move trip" });
          asking = false;
          if (!ok) { start.value = cur.startDate; return; }
          shiftTrip(plan.id, v); (App.undoToast || App.ui.toast)("Trip dates moved");
        } else { shiftTrip(plan.id, v); (App.undoToast || App.ui.toast)("Dates set"); }
        App.sheets.refresh();
      });
      $("[data-testid=ts-currency]", el).addEventListener("change", (e) => {
        const v = e.target.value;
        S.update(plan.id, (p) => { p.currency = v; }, "trip currency");
        (App.undoToast || App.ui.toast)(`Amounts now show in ${v}`);
      });
      $("[data-testid=ts-delete]", el)?.addEventListener("click", () => deleteTrip(plan));
    },
  });

  async function deleteTrip(plan) {
    if (App.home?.deleteTrip) return App.home.deleteTrip(plan.id, { goHome: true });
    if (!(await App.ui.confirm(`“${plan.name}” will be removed.`, { title: "Delete this trip?", ok: "Delete", danger: true }))) return;
    const r = S.remove(plan.id); App.router.go("");
    App.ui.toast("Trip deleted", { action: { label: "Undo", fn: () => r.restore() } });
  }

  // ───────────── Sheet: Before you go ─────────────
  const taskKey = (t) => { let h = 0; for (const c of t) h = (h * 31 + c.charCodeAt(0)) | 0; return "t" + (h >>> 0).toString(36); };
  App.sheets.register("essentials", {
    title: "Before you go", width: 520,
    render(el, args, plan) {
      const E = App.data.essentials; if (!E || !plan) { el.innerHTML = `<p class="s-muted">Nothing here yet.</p>`; return; }
      const tasks = E.checklist || [], done = tasks.filter((t) => plan.checklist?.[taskKey(t.task)]).length;
      const groups = [...new Set(tasks.map((t) => t.when || "Anytime"))];
      const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
      el.innerHTML = `<div class="ess">
        <section class="ess-sec">
          <div class="ess-prog" data-testid="ess-progress"><div class="ess-prog-t"><b>${done} of ${tasks.length}</b> done</div><div class="ess-bar"><i style="width:${pct}%"></i></div></div>
          ${groups.map((g) => `<h3 class="ess-h">${esc(g)}</h3><ul class="ess-list">${tasks.filter((t) => (t.when || "Anytime") === g).map((t) => { const k = taskKey(t.task), on = !!plan.checklist?.[k]; return `<li><label class="ess-task ${on ? "on" : ""}"><input type="checkbox" data-testid="ess-task" data-k="${k}" ${on ? "checked" : ""}><span>${esc(t.task)}</span></label></li>`; }).join("")}</ul>`).join("")}
        </section>
        ${(E.phrases || []).length ? `<section class="ess-sec"><h3 class="ess-h2">Phrases</h3><p class="sm-note">Tap <b>Show</b> to hold your phone up to a driver or waiter.</p>
          <ul class="ess-phrases">${E.phrases.map((p, i) => `<li data-testid="ess-phrase"><div class="ess-ph-t"><span class="en">${esc(p.en)}</span><span class="zh" lang="zh">${esc(p.zh || p.local || "")}</span><small>${esc(p.pinyin || p.say || "")}</small></div>
            <div class="ess-ph-a"><button class="s-btn sm" data-copy="${i}">Copy</button><button class="s-btn sm" data-show="${i}" data-testid="ess-show">Show</button></div></li>`).join("")}</ul></section>` : ""}
        ${(E.emergency || []).length ? `<section class="ess-sec"><h3 class="ess-h2">Emergency numbers</h3><ul class="ess-sos">${E.emergency.map((x) => `<li><span>${esc(x.label)}</span><a href="tel:${esc(String(x.number).replace(/[^\d+]/g, ""))}">${esc(x.number)}</a></li>`).join("")}</ul></section>` : ""}
        ${(E.sections || []).length ? `<section class="ess-sec"><h3 class="ess-h2">Good to know</h3>${E.sections.map((s) => `<details class="ess-more"><summary>${esc(s.icon || "")} ${esc(s.title)}</summary><p>${esc(s.summary || "")}</p>${(s.items || []).map((it) => `<p><b>${esc(it.title)}</b><br>${esc(it.body)}</p>`).join("")}</details>`).join("")}</section>` : ""}
      </div>`;
      $$("[data-testid=ess-task]", el).forEach((cb) => cb.addEventListener("change", () => {
        const k = cb.dataset.k, on = cb.checked;
        cb.closest(".ess-task").classList.toggle("on", on);
        const n = $$("[data-testid=ess-task]:checked", el).length, tot = tasks.length;
        $(".ess-prog-t", el).innerHTML = `<b>${n} of ${tot}</b> done`; $(".ess-bar i", el).style.width = (tot ? Math.round((n / tot) * 100) : 0) + "%";
        S.update(plan.id, (p) => { p.checklist = p.checklist || {}; if (on) p.checklist[k] = true; else delete p.checklist[k]; }, "checklist", { undoable: false });
      }));
      $$("[data-copy]", el).forEach((b) => b.addEventListener("click", () => { const p = E.phrases[+b.dataset.copy]; navigator.clipboard?.writeText(p.zh || p.local || p.en).then(() => App.ui.toast("Copied"), () => App.ui.toast("Couldn't copy")); }));
      $$("[data-show]", el).forEach((b) => b.addEventListener("click", () => showPhrase(E.phrases[+b.dataset.show])));
    },
  });

  function showPhrase(p) {
    const ov = U.h(`<div class="ess-show" role="dialog" aria-modal="true" data-testid="ess-show-overlay" tabindex="-1">
      <div class="ess-show-zh" lang="zh">${esc(p.zh || p.local || "")}</div><div class="ess-show-py">${esc(p.pinyin || "")}</div><div class="ess-show-en">${esc(p.en)}</div>
      <button class="s-btn">Close</button></div>`);
    const close = () => { ov.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); } };
    ov.addEventListener("click", close);
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(ov); ov.focus();
  }

  // ───────────── Versions ─────────────
  /** Says what it does (UX audit 9: "Try another version" didn't): a version only you see ("version", never "copy": audit 5), to try changes in, which you
   *  can compare with the trip and send as suggestions (docs/PROJECT_CONTEXT.md: Versions). */
  const VERSION_LABEL = "Make a private version to try changes";
  /** Never forks in one tap: a short confirm sheet first. */
  function tryVersion() { App.sheets.open("version-new"); }
  function createVersion(plan) {
    // No explicit close: the route change to the version closes this sheet at once (no fade-out next to the next sheet).
    if (App.versions?.create) return App.versions.create(plan.id);
    const v = App.group?.createVariant?.(plan.id); if (!v) return;
    App.router.go("trip", v.id);
    App.ui.toast(`You're now in “${v.name}”. The main trip is unchanged.`, { action: { label: "Back to main trip", fn: () => App.router.go("trip", App.group.rootOf(v).id) } });
  }
  App.sheets.register("version-new", {
    title: VERSION_LABEL, width: 420, live: false,
    render(el, args, plan) {
      if (!plan) { el.innerHTML = ""; return; }
      const n = App.group.family(plan).length;
      const shared = App.group.members(plan).length > 1 || !!App.sync?.online;
      el.innerHTML = `<div class="sm-form sm-version" data-testid="version-confirm">
        <p class="sm-lead">Make your own version to try changes without touching the main trip? You can compare and switch back anytime.</p>
        ${shared ? `<p class="sm-note" data-testid="version-private">Only you can see your version. Nothing is sent to the group until you choose to suggest its changes.</p>` : ""}
        ${n > 1 ? `<p class="sm-note">This trip already has ${n} versions. Find them all in ⋯ → Compare versions.</p>` : ""}
        <div class="sm-actions"><button class="s-btn" data-act="cancel">Cancel</button><button class="s-btn primary" data-testid="version-create" data-act="create" autofocus>Create</button></div>
      </div>`;
      $("[data-act=cancel]", el).addEventListener("click", () => App.sheets.close());
      $("[data-act=create]", el).addEventListener("click", () => createVersion(plan));
    },
  });

  // ───────────── Who sees what ─────────────
  const ro = (plan) => !!App.readOnly?.(plan);
  const isOrg = (plan) => !ro(plan) && !!App.group?.isOrganizer?.(plan);
  const onlineRole = (plan) => (App.sync?.online && plan ? App.sync.role?.(plan.id) || null : null);
  /** Delete is for organizers; online only the owner deletes (other people leave instead). */
  const canDelete = (plan) => isOrg(plan) && (!onlineRole(plan) || onlineRole(plan) === "owner");
  const canLeave = (plan) => !!onlineRole(plan) && onlineRole(plan) !== "owner";

  // ───────────── Menu ─────────────
  const print = () => { App.sheets.close(); App.ui.closePopover?.(); setTimeout(() => window.print(), 50); };
  const M = App.tripMenu;
  M.add({ id: "settings", icon: "✏️", label: "Rename & dates", order: 10, when: isOrg, onClick: () => App.sheets.open("trip-settings") });
  M.add({ id: "version", icon: "🔀", label: VERSION_LABEL, order: 20, when: (plan) => !!plan && !ro(plan), onClick: tryVersion });
  M.add({ id: "compare", icon: "⚖️", label: "Compare versions", order: 22, when: (plan) => App.group.family(plan).length > 1, onClick: () => App.sheets.open("compare") });
  M.add({ id: "essentials", icon: "🧾", label: "Before you go", order: 30, when: (plan) => !!App.data.essentials && (plan?.stays || []).some((s) => s.dataKey), onClick: () => App.sheets.open("essentials") });
  M.add({ id: "print", icon: "🖨", label: "Print", order: 40, onClick: print });
  M.add({ id: "ics", icon: "📅", label: "Add to calendar", order: 50, onClick: downloadIcs });
  M.add({ id: "text", icon: "📋", label: "Copy as text", order: 60, onClick: copyText });
  M.add({ id: "export", icon: "⤒", label: "Export file", order: 70, onClick: exportFile });
  M.add({ id: "delete", icon: "🗑", label: "Delete trip", order: 99, danger: true, when: canDelete, onClick: deleteTrip });
  M.add({ id: "leave", icon: "🚪", label: "Leave trip", order: 99, danger: true, when: canLeave, onClick: deleteTrip });

  App.tripTools = { canDelete, canLeave, tryVersion, buildIcs, fold, icsEsc, downloadIcs, asText, copyText, exportFile, importFile, shiftTrip, print };
})();
