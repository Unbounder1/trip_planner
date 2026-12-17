/* Top-bar group controls: "who am I" switcher, Editing/Suggesting mode, suggest-mode banner, Group tab badge. */
(function () {
  "use strict";
  const App = window.App, U = App.util, G = App.group, { $, esc } = U;

  function render() {
    const p = App.store.active(), el = $("#tb-group");
    if (!el) return;
    if (!p) { el.innerHTML = G.online() ? `<span class="sy-slot"></span>` : ""; if (G.online()) App.sync.renderBar(el.firstChild, null); banner(null); return; }
    const me = G.me(p), open = G.open(p).length;
    const online = G.online(), ro = online && !!App.sync?.readOnly?.(p.id);
    const on = !ro && G.suggestMode(p.id);
    const others = G.members(p).filter((m) => m.id !== me?.id);
    const mode = ro ? "" : `
      <div class="gp-mode" role="group" aria-label="Editing mode">
        <button class="${on ? "" : "on"}" data-mode="edit" title="Edit the plan directly" aria-pressed="${!on}">✏️ <span>Editing</span></button>
        <button class="${on ? "on" : ""}" data-mode="suggest" title="Your changes become suggestions the group can vote on" aria-pressed="${on}" style="${on && me ? `--c:${me.color}` : ""}">💡 <span>Suggesting</span></button>
      </div>`;
    el.innerHTML = online
      ? `${mode}<span class="sy-slot"></span>`   // account, presence and save status come from js/sync.js
      : `${mode}
      <button class="gp-me" title="You're planning as ${esc(me?.name || "")}. Click to switch person." aria-haspopup="menu">
        ${G.avatar(me, 30)}<span class="gp-me-txt"><small>You are</small><b>${esc(me?.name || "Me")}</b></span><span class="caret">▾</span>
      </button>
      ${others.length ? `<span class="gp-others" title="${esc(others.map((m) => m.name).join(", "))}">${G.avatarStack(p, others.map((m) => m.id), 24, 3)}</span>` : ""}`;
    el.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => setMode(b.dataset.mode === "suggest")));
    if (online) App.sync.renderBar(el.querySelector(".sy-slot"), p);
    else {
      el.querySelector(".gp-me").onclick = (e) => personMenu(e.currentTarget);
      const st = el.querySelector(".gp-others"); if (st) st.onclick = () => App.router.go("group", "people");
    }
    banner(p);
    badge(open);
  }
  function setMode(on) {
    const p = App.store.active(); if (!p) return;
    G.setSuggestMode(p.id, on);
    App.ui.toast(on ? `Suggesting as ${G.me(p)?.name}: your changes go to the group for a vote` : "Editing directly");
    render();
  }
  function banner(p) {
    const b = $("#gp-banner");
    const on = p && G.suggestMode(p.id) && !(G.online() && App.sync?.readOnly?.(p.id));
    document.body.classList.toggle("gp-suggesting", !!on);
    b.hidden = !on;
    if (!on) return;
    const me = G.me(p);
    b.style.setProperty("--c", me?.color || "#1a73e8");
    b.innerHTML = `${G.avatar(me, 22)}<span><b>Suggesting as ${esc(me?.name || "you")}.</b> Anything you add, move or remove becomes a suggestion the group can vote on.</span>
      <button data-go>See suggestions</button><button data-off>Switch to editing</button>`;
    b.querySelector("[data-go]").onclick = () => App.router.go("group", "suggestions");
    b.querySelector("[data-off]").onclick = () => setMode(false);
  }
  function badge(n) {
    const tab = document.querySelector('.tb-tab[data-view="group"]');
    if (!tab) return;
    let bd = tab.querySelector(".gp-badge");
    if (!bd) { bd = U.h(`<span class="gp-badge"></span>`); tab.appendChild(bd); }
    bd.textContent = n > 99 ? "99+" : n; bd.hidden = !n;
    bd.title = `${n} open suggestion${n === 1 ? "" : "s"}`;
  }
  function personMenu(anchor) {
    const p = App.store.active(); if (!p) return;
    const me = G.meId(p);
    const items = [{ header: "Plan as…" }];
    G.members(p).forEach((m) => {
      const n = G.open(p).filter((s) => s.authorId === m.id).length;
      items.push({ icon: G.avatar(m, 22), label: m.name, sub: [m.role === "organizer" ? "Organizer" : null, n ? `${n} open suggestion${n > 1 ? "s" : ""}` : null].filter(Boolean).join(" · "), active: m.id === me, onClick: () => { G.setMe(p.id, m.id); App.ui.toast(`You're now planning as ${m.name}`); } });
    });
    items.push({ divider: true });
    items.push({ icon: "＋", label: "Add a person…", onClick: () => App.groupHub?.addPerson?.(p.id) || quickAdd(p.id) });
    items.push({ icon: "👥", label: "Manage group", onClick: () => App.router.go("group", "people") });
    items.push({ icon: "🔀", label: "Make my own version…", sub: "Try a different plan and compare", onClick: () => App.compare?.createVersion?.(p.id) || App.router.go("group", "compare") });
    App.ui.menu(anchor, items);
  }
  async function quickAdd(planId) {
    const name = await App.ui.prompt("Name", { title: "Add a person" });
    if (name) { const m = G.addMember(planId, { name }); App.ui.toast(`${m.name} added`); }
    return true;
  }

  App.groupBar = { render };
  App.on("plan:changed", render);
  App.on("plan:switched", render);
  App.on("group:me", render);
  App.on("group:mode", render);
  App.on("view:changed", () => badge(G.open(App.store.active())?.length || 0));
  App.on("boot", () => setTimeout(render, 0));
  App.ui.shortcut("shift+s", () => { const p = App.store.active(); if (p && !(G.online() && App.sync?.readOnly?.(p.id))) setMode(!G.suggestMode(p.id)); }, "Toggle suggesting mode");
})();
