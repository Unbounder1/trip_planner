/* Tripboard (simple): People sheet: invite, who's on the trip, the approval switch, your profile.
 *
 * One role vocabulary everywhere (invite dropdown, the member list, toasts, the "you joined" notice in js/sync.js):
 *   Organizer · "Traveler (suggests & votes)" (server role "editor"; "edits & votes" when approval is off) ·
 *   "Viewer (can only view)" (server role "viewer").
 *   Trip setting: one switch "Travelers' changes need my approval" (plan.approval "organizers", the default; off =
 *   "everyone"), shown to organizers only; everyone else reads one sentence.
 *
 * Online (App.sync?.online): the invite link is ready when the sheet opens. The server hands back the open invite for
 * this trip + role (same link and code every time, `reuse`) instead of minting a new one per visit. "On this trip"
 * lists the people with access from the server (GET /api/plans/:id/people). The owner changes roles or removes
 * someone (= revokes access).
 * Local (file://): "Who's coming" + a one-line note (sharing needs the server; Export file) + add a name so costs
 * split right; your profile (the only emoji picker) lives here. The header button says "People", not "Invite".
 * Roles in the trip: Organizer (decides) / Traveler. Setting plan.approval: "organizers" (default) | "everyone".
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, S = App.store, { $, esc } = U;
  const G = () => App.group;
  const QUICK_EMOJI = ["🦊", "🐼", "🐯", "🦉", "🐙", "🦁", "🐨", "🐸", "🐳", "🦋"];
  const ui = { link: null, linkRole: "editor", creating: false, err: null, editMe: false };

  const online = () => !!App.sync?.online;
  /** The words for each role: the same in every screen (App.people.roleLabel). */
  function roleLabel(kind, plan) {
    if (kind === "organizer") return "Organizer";
    if (kind === "viewer") return "Viewer (can only view)";
    return plan && G().approval(plan) === "everyone" ? "Traveler (edits & votes)" : "Traveler (suggests & votes)";
  }
  const roleOptions = (cur, plan) => ["editor", "viewer"].map((v) => `<option value="${v}" ${cur === v ? "selected" : ""}>${roleLabel(v, plan)}</option>`).join("");
  /** One line under "Create link" (servers without reusable invites). With the ready link (normal online case) there is
   *  no such line: the role dropdown says what invited people can do and the approval switch says the rest (UX audit 9). */
  function linkHelp(plan, role) {
    if (role === "viewer") return "People who open it can see the trip, but not change it or vote.";
    return "People who open it can suggest changes and vote.";
  }

  // ───────────── Online: invite links + people with access (server) ─────────────
  const links = {};    // "planId:role" → { url } | { promise } | { err }
  const access = {};   // planId → { list, at, loading, err }
  const linkOf = (res) => (typeof res === "string" ? res : res?.url || res?.link || (res?.token ? `${location.origin}${location.pathname}#/join/${res.token}` : null));
  /** The invite link for this trip + role, created on first use (returns a promise of the url). */
  function ensureLink(planId, role) {
    const k = planId + ":" + role, c = links[k];
    if (c?.url) return Promise.resolve(c.url);
    if (c?.promise) return c.promise;
    if (c?.err) return Promise.reject(new Error(c.err));         // "Try again" clears it
    const promise = App.sync.createInvite(planId, role, { reuse: true }).then((r) => {
      let url = linkOf(r); if (!url) throw new Error("The server didn't return a link.");
      // Always the short code form (/#/join/AZNSWCCM) when there is a code, also the very first time (a new invite
      // comes back with its long token link; a reused one with the code link).
      const short = String(r?.code || "").replace(/[^A-Za-z0-9]/g, "");
      if (short) url = /#\/join\//.test(url) ? url.replace(/#\/join\/.*$/, "#/join/" + short) : `${location.origin}${location.pathname}#/join/${short}`;
      links[k] = { url, code: r?.code || null }; return url;
    }).catch((e) => { links[k] = { err: e.message || "Couldn't make a link." }; throw e; })
      .finally(() => { if (App.sheets.current()?.id === "people") App.sheets.refresh(); });
    links[k] = { promise };
    return promise;
  }
  function loadAccess(planId, force) {
    const a = access[planId];
    if (!force && a && (a.loading || Date.now() - a.at < 5000)) return;
    access[planId] = { ...(a || {}), loading: true, at: Date.now() };
    App.sync.people(planId).then((list) => { access[planId] = { list, at: Date.now() }; })
      .catch((e) => { access[planId] = { ...(access[planId] || {}), loading: false, err: e.message, at: Date.now() }; })
      .finally(() => { if (App.sheets.current()?.id === "people") App.sheets.refresh(); });
  }
  App.on("sync:people", ({ planId } = {}) => { if (App.sheets.current()?.id === "people" && App.store.active()?.id === planId) loadAccess(planId, true); });

  function onlineInvite(plan) {
    const role = App.sync.role(plan.id);
    if (role === "viewer") return `<section class="pp-invite"><h3 class="sg-h">Invite people</h3><p class="s-muted">You can view this trip. Ask an organizer for an invite link.</p></section>`;
    const c = links[plan.id + ":" + ui.linkRole] || {};
    return `<section class="pp-invite">
      <h3 class="sg-h">Invite people</h3>
      <div class="pp-inv-row">
        <select data-act="role" aria-label="What invited people can do" data-testid="invite-role">${roleOptions(ui.linkRole, plan)}</select>
      </div>
      <div class="pp-link"><input readonly data-testid="invite-link" value="${esc(c.url || "")}" placeholder="${c.err ? "No link yet" : "Making a link…"}" aria-label="Invite link"><button class="s-btn primary" data-testid="copy-link" data-act="copy">Copy</button></div>
      ${c.code ? `<div class="pp-code"><span><span class="s-muted">Or share this code:</span> <b data-testid="join-code">${esc(c.code)}</b></span>
        <button class="s-btn sm" data-act="copy-code">Copy code</button>
        <small class="s-muted">Friends tap <b>Join a trip</b> on their Home screen and type it in.</small></div>` : ""}
      ${c.err ? `<p class="pp-err">${esc(c.err)} <button class="s-btn sm" data-act="retry-link">Try again</button></p>` : ""}
    </section>`;
  }

  /** Rows for "On this trip" when online: people with access (server) + people added but not joined yet. */
  function onlineRows(plan) {
    const G_ = G(), me = App.auth.user?.id, iOwn = App.sync.role(plan.id) === "owner", a = access[plan.id];
    const ms = G_.members(plan);
    if (!a?.list) return { html: a?.err ? `<li class="s-muted">${esc(a.err)}</li>` : `<li class="s-muted">Loading…</li>`, n: ms.length };
    const LABEL = { organizer: roleLabel("organizer", plan), editor: roleLabel("editor", plan), viewer: roleLabel("viewer", plan) };
    const rows = a.list.map((x) => {
      const m = (x.memberId && G_.member(plan, x.memberId)) || ms.find((y) => y.userId === x.userId);
      const kind = x.role === "owner" || (x.role !== "viewer" && m?.role === "organizer") ? "organizer" : x.role === "viewer" ? "viewer" : "editor";
      const isMe = x.userId === me;
      const controls = iOwn && !isMe && x.role !== "owner"
        ? `<select data-access="${esc(x.userId)}" data-kind="${kind}" aria-label="${esc(x.name)}'s role">${Object.entries(LABEL).map(([k, l]) => `<option value="${k}" ${k === kind ? "selected" : ""}>${l}</option>`).join("")}</select>
          <button class="s-icon" data-revoke="${esc(x.userId)}" aria-label="Remove ${esc(x.name)}" title="Remove from trip">✕</button>`
        : `<span class="pp-role">${LABEL[kind]}</span>`;
      const av = m || { name: x.name, emoji: x.emoji, color: x.color || "#5f6368" };
      return `<li class="pp-row" data-testid="person" data-user="${esc(x.userId)}">${G_.avatar(av, 36)}<span class="pp-name"><b>${esc(x.name)}</b>${isMe ? `<small>You</small>` : x.online ? `<small class="pp-here">here now</small>` : ""}</span>${controls}</li>`;
    });
    const pending = ms.filter((m) => !m.userId);
    pending.forEach((m) => rows.push(`<li class="pp-row pending" data-testid="person" data-member="${esc(m.id)}">${G_.avatar(m, 36)}<span class="pp-name"><b>${esc(m.name)}</b><small>Not joined yet</small></span>${iOwn ? `<button class="s-icon" data-remove="${esc(m.id)}" aria-label="Remove ${esc(m.name)}" title="Remove from trip">✕</button>` : ""}</li>`));
    return { html: rows.join(""), n: a.list.length + pending.length };
  }

  function inviteBlock(plan) {
    if (App.sync?.anon) {
      return `<section class="pp-invite" data-testid="anon-people-note"><h3 class="sg-h">View only</h3>
        <p class="s-muted">You opened this trip with a view-only link, no account needed. Tap “Save to my trips” to keep it in your trips.</p></section>`;
    }
    if (!online()) {
      // Local mode (UX audit 10): nobody can be invited from a device-only trip, so no "Invite" words; just who's
      // coming (costs split between them). One emoji picker only (your profile): added people get a free emoji.
      return `<section class="pp-invite local" data-testid="local-people">
        <h3 class="sg-h">Who's coming</h3>
        <p class="pp-note">Saved on this device only: sharing needs Tripboard on a server (or send the trip with ⋯ → Export file).</p>
        <form class="pp-add" data-testid="add-traveler">
          <div class="pp-add-row">
            <input name="name" placeholder="Add a name (for the cost split)" aria-label="Traveler's name" maxlength="40" required>
            <button class="s-btn primary" type="submit">Add</button>
          </div>
        </form>
      </section>`;
    }
    if (App.sync?.createInvite) return onlineInvite(plan);
    const canInvite = G().isOrganizer(plan);
    return `<section class="pp-invite">
      <h3 class="sg-h">Invite people</h3>
      ${canInvite ? `<div class="pp-inv-row">
        <select data-act="role" aria-label="What invited people can do" data-testid="invite-role">${roleOptions(ui.linkRole)}</select>
        <button class="s-btn primary" data-act="create" ${ui.creating ? "disabled" : ""}>${ui.creating ? "Creating…" : ui.link ? "New link" : "Create link"}</button>
      </div>
      ${ui.link ? `<div class="pp-link"><input readonly data-testid="invite-link" value="${esc(ui.link)}" aria-label="Invite link"><button class="s-btn" data-testid="copy-link" data-act="copy">Copy</button></div>
        <p class="s-muted pp-small">Send this to your friends. For safety it's only shown now: make a new one any time.</p>` : `<p class="s-muted pp-small">${esc(linkHelp(plan, ui.linkRole))}</p>`}
      ${ui.err ? `<p class="pp-err">${esc(ui.err)}</p>` : ""}` : `<p class="s-muted">Ask an organizer for an invite link.</p>`}
    </section>`;
  }

  /** Online, a new trip planned for more people than have joined (UX audit 11: one line instead of placeholder
   *  "Traveler 2 · not joined yet" rows): "2 travelers planned · 1 hasn't joined yet. Share the invite link." */
  function waitingLine(plan) {
    const want = +plan.expectedPeople || 0, have = G().members(plan).length, n = want - have;
    if (!online() || App.sync?.anon || n <= 0 || App.sync?.role?.(plan.id) === "viewer") return "";
    return `<p class="s-muted pp-small" data-testid="people-waiting">${want} travelers planned · ${n === 1 ? "1 hasn't" : `${n} haven't`} joined yet. ${G().isOrganizer(plan) ? "Share the invite link above." : ""}</p>`;
  }

  function render(el, args, plan) {
    const G_ = G(), me = G_.meId(plan), org = G_.isOrganizer(plan), ms = G_.members(plan);
    const meM = G_.member(plan, me);
    if (plan.variantOf) {
      // A version is private to its creator: no invites, roles or approval here, just who's on the main trip.
      const root = G_.rootOf(plan), others = G_.members(root && root !== plan ? root : plan).filter((m) => m.id !== me);
      el.innerHTML = `<div class="pp" data-testid="people-version">
        <p class="pp-note">This is your private version: only you can see it. To share ideas from it, use <b>Suggest these changes</b> on the version banner.</p>
        <ul class="pp-list">${meM ? `<li class="pp-row" data-testid="person">${G_.avatar(meM, 36)}<span class="pp-name"><b>${esc(meM.name)}</b><small>You</small></span><span class="pp-role">Only you</span></li>` : ""}</ul>
        <h3 class="pp-h">On the main trip</h3>
        <ul class="pp-list">${others.map((m) => `<li class="pp-row" data-testid="person">${G_.avatar(m, 36)}<span class="pp-name"><b>${esc(m.name)}</b>${G_.unjoined?.(m) ? `<small>Not joined yet</small>` : ""}</span><span class="pp-role">${roleLabel(m.role === "organizer" ? "organizer" : "editor", plan)}</span></li>`).join("")}</ul></div>`;
      return;
    }
    const orgCount = ms.filter((m) => m.role === "organizer").length;
    const approval = G_.approval(plan);
    // Local mode (no server): nobody can join a device-only trip, so roles, "Not joined yet" and approval mean nothing;
    // the list is just the names costs are split between (UX audit 9).
    const local = !online();
    let rows = ms.map((m) => {
      const isMe = m.id === me, role = roleLabel(m.role === "organizer" ? "organizer" : "editor", plan);
      const lastOrg = m.role === "organizer" && orgCount <= 1;
      // "You" under a name that already says "You"/"Me" would read "You / You".
      const youTag = isMe && !/^(you|me)$/i.test(String(m.name || "").trim()) ? `<small>You</small>` : "";
      if (local) {
        return `<li class="pp-row" data-testid="person" data-member="${esc(m.id)}">${G_.avatar(m, 36)}<span class="pp-name"><b>${esc(m.name)}</b>${youTag}</span>${org && !isMe ? `<button class="s-icon" data-remove="${esc(m.id)}" aria-label="Remove ${esc(m.name)}" title="Remove from trip" ${lastOrg ? "disabled" : ""}>✕</button>` : ""}</li>`;
      }
      const controls = org && !isMe ? `<select data-role="${esc(m.id)}" aria-label="${esc(m.name)}'s role"><option value="organizer" ${m.role === "organizer" ? "selected" : ""}>${roleLabel("organizer", plan)}</option><option value="member" ${m.role !== "organizer" ? "selected" : ""}>${roleLabel("editor", plan)}</option></select>
        <button class="s-icon" data-remove="${esc(m.id)}" aria-label="Remove ${esc(m.name)}" title="Remove from trip" ${lastOrg ? "disabled" : ""}>✕</button>` : `<span class="pp-role">${role}</span>`;
      return `<li class="pp-row" data-testid="person" data-member="${esc(m.id)}">${G_.avatar(m, 36)}<span class="pp-name"><b>${esc(m.name)}</b>${isMe ? youTag : G_.unjoined(m) ? `<small>Not joined yet</small>` : ""}</span>${controls}</li>`;
    }).join("");
    let count = ms.length;
    const srv = online() && !!App.sync?.people;
    if (srv) {
      loadAccess(plan.id);
      if (App.sync.role(plan.id) !== "viewer") ensureLink(plan.id, ui.linkRole).catch(() => {});
      ({ html: rows, n: count } = onlineRows(plan));
    }

    el.innerHTML = `<div class="pp">
      ${inviteBlock(plan)}
      <section><h3 class="sg-h">On this trip <span class="sg-n muted">${count}</span></h3><ul class="pp-list">${rows}</ul>${waitingLine(plan)}</section>
      ${local ? "" : org ? `<section class="pp-approval">
        <label class="pp-switch ${approval === "organizers" ? "on" : ""}" data-testid="approval-setting">
          <span class="pp-switch-t"><b>Travelers' changes need my approval</b>
            <small>${approval === "organizers" ? "On: travelers' changes arrive as suggestions you accept or skip. Votes and “I'm out” are always direct." : "Off: travelers change the trip directly."}</small></span>
          <input type="checkbox" role="switch" name="approval" aria-label="Travelers' changes need approval" ${approval === "organizers" ? "checked" : ""}><span class="sw" aria-hidden="true"></span>
        </label></section>`
      : `<section class="pp-approval"><p class="s-muted pp-approval-ro" data-testid="approval-note">${approval === "organizers"
        ? `Travelers' changes go to ${esc(orgNames(plan))} for approval. Votes and “I'm out” are always direct.`
        : "Approval is off: travelers change the trip directly."}</p></section>`}
      ${srv ? `<p class="s-muted pp-small">Your name, emoji and color: tap your avatar at the top right → Profile.</p>` : ""}
      ${meM && !srv ? `<section><h3 class="sg-h">Your profile</h3>
        <form class="pp-me" data-testid="profile">
          ${G_.avatar(meM, 44)}
          <input name="name" value="${esc(meM.name)}" aria-label="Your name" maxlength="40">
          <div class="pp-emoji" aria-label="Your emoji">${QUICK_EMOJI.map((e) => `<button type="button" class="${meM.emoji === e ? "on" : ""}" data-me-emoji="${e}" aria-pressed="${meM.emoji === e}">${e}</button>`).join("")}</div>
          <div class="pp-colors" aria-label="Your color">${G_.COLORS.map((c) => `<button type="button" class="${meM.color === c ? "on" : ""}" data-me-color="${c}" style="background:${c}" aria-label="Color ${c}" aria-pressed="${meM.color === c}"></button>`).join("")}</div>
        </form></section>` : ""}
    </div>`;
    wire(el, plan);
  }

  function orgNames(plan) {
    const o = G().members(plan).filter((m) => m.role === "organizer").map((m) => m.name.split(" ")[0]);
    return o.length ? o.slice(0, 2).join(" or ") : "an organizer";
  }

  function addTraveler(planId, name, emoji) {
    let created;
    S.update(planId, (p) => {
      const used = new Set(p.members.map((m) => m.color));
      if (emoji && G().emojiTaken(p, emoji)) emoji = null;      // never two people with the same emoji
      created = { id: U.uid("m"), name: name.trim(), color: G().COLORS.find((c) => !used.has(c)) || G().COLORS[p.members.length % G().COLORS.length], emoji: emoji || G().freeEmoji(p, QUICK_EMOJI) || G().freeEmoji(p) || null, role: "member" };
      p.members.push(created);
    }, "add traveler");
    return created;
  }

  function wire(el, plan) {
    const pid = plan.id, refresh = () => App.sheets.refresh();
    const add = $("form.pp-add", el);
    if (add) {
      add.addEventListener("submit", (e) => {
        e.preventDefault();
        const name = add.elements.name.value.trim(); if (!name) return;
        const m = addTraveler(pid, name);
        refresh();
        App.undoToast(`Added ${m.name}. Costs now split ${G().members(S.get(pid)).length} ways.`);
        setTimeout(() => $("form.pp-add input[name=name]")?.focus(), 30);
      });
    }
    $("[data-act=role]", el)?.addEventListener("change", (e) => { ui.linkRole = e.target.value; ui.link = null; refresh(); });
    $("[data-act=retry-link]", el)?.addEventListener("click", () => { delete links[pid + ":" + ui.linkRole]; refresh(); });
    $("[data-act=create]", el)?.addEventListener("click", async () => {
      ui.creating = true; ui.err = null; refresh();
      try { ui.link = linkOf(await createInvite(pid, ui.linkRole)); if (!ui.link) throw new Error("The server didn't return a link."); }
      catch (err) { ui.err = err.message || "Couldn't create a link."; }
      ui.creating = false; refresh();
    });
    $("[data-act=copy-code]", el)?.addEventListener("click", async () => {
      const code = $("[data-testid=join-code]", el)?.textContent || "";
      try { await navigator.clipboard.writeText(code); } catch (e) { /* clipboard blocked: the code is visible */ }
      App.ui.toast(`Code ${code} copied`);
    });
    $("[data-act=copy]", el)?.addEventListener("click", async () => {
      let url = $("[data-testid=invite-link]", el)?.value;
      if (!url && App.sync?.createInvite) { try { url = await ensureLink(pid, ui.linkRole); } catch (e) { App.ui.toast(e.message || "Couldn't make a link."); return; } }
      const inp = $("[data-testid=invite-link]");
      try { await navigator.clipboard.writeText(url); } catch (e) { if (inp) { inp.select(); document.execCommand?.("copy"); } }
      App.ui.toast("Link copied. Paste it in a message to your friends.");
    });
    el.querySelectorAll("select[data-role]").forEach((sel) => sel.addEventListener("change", () => {
      const m = G().member(S.get(pid), sel.dataset.role);
      const ms = G().members(S.get(pid));
      if (sel.value !== "organizer" && m.role === "organizer" && ms.filter((x) => x.role === "organizer").length <= 1) { App.ui.toast("A trip needs at least one organizer."); refresh(); return; }
      G().updateMember(pid, m.id, { role: sel.value });
      App.undoToast(`${m.name} is now: ${roleLabel(sel.value === "organizer" ? "organizer" : "editor", S.get(pid))}`);
      refresh();
    }));
    el.querySelectorAll("select[data-access]").forEach((sel) => sel.addEventListener("change", async () => {
      const uid = sel.dataset.access, from = sel.dataset.kind, to = sel.value;
      const person = access[pid]?.list?.find((x) => x.userId === uid); if (!person) return;
      const m = (person.memberId && G().member(S.get(pid), person.memberId)) || G().members(S.get(pid)).find((y) => y.userId === uid);
      try {
        if ((to === "viewer") !== (from === "viewer")) await App.sync.setAccess(pid, uid, to === "viewer" ? "viewer" : "editor");
        const memberRole = to === "organizer" ? "organizer" : "member";
        if (m && m.role !== memberRole) G().updateMember(pid, m.id, { role: memberRole });
        App.ui.toast(`${person.name} is now: ${roleLabel(to, S.get(pid))}`);
      } catch (e) { App.ui.toast(e.message); }
      loadAccess(pid, true);
    }));
    el.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => {
      const uid = b.dataset.revoke, person = access[pid]?.list?.find((x) => x.userId === uid); if (!person) return;
      const ok = await App.ui.confirm(`${person.name} won't be able to open this trip anymore. Their name stays on things they suggested.`, { title: `Remove ${person.name}?`, ok: "Remove", danger: true });
      if (!ok) return;
      try { await App.sync.setAccess(pid, uid, null); App.ui.toast(`${person.name} no longer has access`); } catch (e) { App.ui.toast(e.message); }
      loadAccess(pid, true);
    }));
    el.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", async () => {
      const m = G().member(S.get(pid), b.dataset.remove); if (!m) return;
      const ok = await App.ui.confirm(`${m.name} will be taken off this trip${online() ? " and lose access" : ""}. Their votes go too.`, { title: `Remove ${m.name}?`, ok: "Remove", danger: true });
      if (!ok) return;
      G().removeMember(pid, m.id);
      App.undoToast(`Removed ${m.name}`);
      refresh();
    }));
    $("input[name=approval]", el)?.addEventListener("change", (e) => {
      const v = e.target.checked ? "organizers" : "everyone";
      S.update(pid, (p) => { p.approval = v; }, "approval setting");
      App.undoToast(v === "everyone" ? "Approval off: travelers change the trip directly" : "Approval on: travelers' changes come to you as suggestions");
      refresh();
    });
    const meForm = $("form.pp-me", el);
    if (meForm) {
      const me = G().meId(plan);
      const nameInp = meForm.elements.name;
      const saveName = () => { const v = nameInp.value.trim(); if (v && v !== G().member(S.get(pid), me)?.name) G().updateMember(pid, me, { name: v }); };
      nameInp.addEventListener("change", saveName);
      nameInp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); nameInp.blur(); } });
      meForm.addEventListener("submit", (e) => e.preventDefault());
      meForm.querySelectorAll("[data-me-emoji]").forEach((b) => b.addEventListener("click", () => { G().updateMember(pid, me, { emoji: b.dataset.meEmoji }); refresh(); }));
      meForm.querySelectorAll("[data-me-color]").forEach((b) => b.addEventListener("click", () => { G().updateMember(pid, me, { color: b.dataset.meColor }); refresh(); }));
      if (online() && App.sync?.updateProfile) {
        // Keep the account profile in step when signed in (best effort).
        meForm.addEventListener("change", () => { const m = G().member(S.get(pid), me); try { App.sync.updateProfile({ name: m.name, emoji: m.emoji, color: m.color }); } catch (e) { /* ignore */ } });
      }
    }
  }

  App.people = { roleLabel };
  App.sheets.register("people", { title: "People", width: 460, render, onClose() { ui.link = null; ui.err = null; const p = App.store.active(); if (p) delete access[p.id]; } });
})();
