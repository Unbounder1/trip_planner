/* Tripboard shell: top bar, plan switcher, view switching, and shared UI primitives (App.ui).
 *
 * App.ui API (used by every module):
 *   App.ui.modal({ title, body: html|Element, actions: [{label, kind:"primary"|"danger"|"", onClick(close) => false to keep open}], width: 560, onClose })
 *        → { el, body, close() }
 *   App.ui.toast(msg, { action: {label, fn}, ms })
 *   App.ui.confirm(message, { title, ok: "Delete", danger: true }) → Promise<boolean>
 *   App.ui.prompt(message, { title, value, placeholder }) → Promise<string|null>
 *   App.ui.menu(anchorEl, [{label, icon, hint, onClick, danger, divider, disabled}]) → close()
 *   App.ui.popover(anchorEl | {x,y}, html|Element, { placement:"bottom"|"right"|"auto", className }) → { el, close() }
 *   App.ui.placeSearch(inputEl, { onPick(place), near:[lng,lat], local: () => [{name,label,lat,lng,icon}] })   // typeahead
 *   App.ui.shortcut(key, fn, description)   // global keyboard shortcuts (ignored while typing)
 *   App.ui.download(filename, text, mime)
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;
  const ui = (App.ui = {});

  // ───────────── Modal ─────────────
  ui.modal = function ({ title = "", body = "", actions = [], width = 560, onClose, className = "" } = {}) {
    const wrap = U.h(`<div class="tb-modal-backdrop" role="presentation"><div class="tb-modal ${className}" role="dialog" aria-modal="true" aria-label="${esc(title)}" style="max-width:${width}px">
      <div class="tb-modal-head"><h2>${esc(title)}</h2><button class="tb-icon-btn" data-close aria-label="Close">✕</button></div>
      <div class="tb-modal-body"></div>
      ${actions.length ? `<div class="tb-modal-foot"></div>` : ""}</div></div>`);
    const bodyEl = $(".tb-modal-body", wrap);
    if (typeof body === "string") bodyEl.innerHTML = body; else if (body) bodyEl.appendChild(body);
    const foot = $(".tb-modal-foot", wrap);
    let closed = false;
    const close = () => { if (closed) return; closed = true; wrap.classList.add("out"); setTimeout(() => wrap.remove(), 160); document.removeEventListener("keydown", onKey, true); onClose?.(); };
    actions.forEach((a) => {
      const b = U.h(`<button class="tb-btn ${a.kind || ""}">${esc(a.label)}</button>`);
      b.onclick = async () => { const r = await a.onClick?.(close); if (r !== false) close(); };
      foot.appendChild(b);
    });
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); close(); }
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { const p = foot?.querySelector(".primary"); if (p) { e.preventDefault(); p.click(); } }
    };
    document.addEventListener("keydown", onKey, true);
    wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close(); });
    $("[data-close]", wrap).onclick = close;
    document.body.appendChild(wrap);
    requestAnimationFrame(() => { wrap.classList.add("in"); (bodyEl.querySelector("[autofocus], input, select, textarea") || foot?.querySelector(".primary"))?.focus(); });
    return { el: wrap, body: bodyEl, close };
  };

  // ───────────── Toast ─────────────
  // Desktop (UX audit 11): a toast must never cover what the person is working on. It goes to the bottom of the pane
  // they are NOT using (the map when they act in the plan, the plan when they act in a sheet over the map), and moves
  // up if it would still overlap the control they last clicked or focused. Phones keep the centered bottom toast.
  let lastTouched = null;
  document.addEventListener("pointerdown", (e) => { lastTouched = e.target; }, true);
  document.addEventListener("focusin", (e) => { lastTouched = e.target; }, true);
  const visibleRect = (el) => { if (!el || !el.isConnected || !el.getClientRects().length) return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? r : null; };
  function placeToasts(host) {
    host.style.left = host.style.bottom = ""; host.style.removeProperty("--tmax");
    if (innerWidth <= 900) return;
    const touched = lastTouched?.isConnected ? lastTouched : document.activeElement !== document.body ? document.activeElement : null;
    const sheet = visibleRect($(".s-sheet-wrap.in .s-sheet")), map = visibleRect($(".s-map-pane")), plan = visibleRect($(".s-plan-pane"));
    // A pane's part not covered by an open sheet, as [left, right]
    const free = (r) => {
      if (!r) return null;
      let a = r.left, b = r.right;
      if (sheet && sheet.left < b && sheet.right > a) { if (sheet.left - a >= b - sheet.right) b = sheet.left; else a = sheet.right; }
      return b - a >= 320 ? { a, b } : null;
    };
    const busy = touched?.closest?.(".s-sheet, .s-plan-pane, .s-map-pane");
    const regions = [[map, $(".s-map-pane")], [plan, $(".s-plan-pane")]].filter(([r, el]) => el !== busy).map(([r]) => free(r)).filter(Boolean);
    const reg = regions[0];
    if (reg) { host.style.left = `${(reg.a + reg.b) / 2}px`; host.style.setProperty("--tmax", `${reg.b - reg.a - 48}px`); }
    // Still over the control in use (e.g. no free pane)? Lift it above that control.
    const tr = touched && visibleRect(touched.closest?.("button, a, input, select, textarea, label, [role=button]") || touched);
    const hr = host.getBoundingClientRect();
    if (tr && hr.height && tr.left < hr.right && tr.right > hr.left && tr.top < hr.bottom + 8 && tr.bottom > hr.top - 8) host.style.bottom = `${Math.max(24, innerHeight - tr.top + 12)}px`;
  }
  ui.placeToasts = placeToasts;
  ui.toast = function (msg, { action, ms = 3200 } = {}) {
    const same = [...document.querySelectorAll("#tb-toasts .tb-toast")].find((t) => t.firstElementChild?.textContent === msg);
    if (same) same.remove();
    let host = $("#tb-toasts"); if (!host) { host = U.h(`<div id="tb-toasts" aria-live="polite"></div>`); document.body.appendChild(host); }
    const t = U.h(`<div class="tb-toast" data-testid="toast"><span>${esc(msg)}</span>${action ? `<button data-testid="toast-action">${esc(action.label)}</button>` : ""}</div>`);
    const kill = () => { t.classList.remove("in"); t.classList.add("gone"); t.removeAttribute("data-testid"); setTimeout(() => t.remove(), 200); };
    if (action) $("button", t).onclick = () => { action.fn(); kill(); };
    host.appendChild(t); placeToasts(host); requestAnimationFrame(() => t.classList.add("in"));
    // Never more than 2 on screen: the newest replaces the oldest (quick consecutive adds don't pile up).
    [...host.querySelectorAll(".tb-toast:not(.gone)")].slice(0, -2).forEach((o) => o.remove());
    setTimeout(kill, action ? ms + 2500 : ms);
  };

  ui.confirm = (message, { title = "Are you sure?", ok = "OK", danger = false } = {}) => new Promise((resolve) => {
    let answered = false;
    ui.modal({ title, width: 420, body: `<p class="tb-muted" style="margin:0">${esc(message)}</p>`, onClose: () => { if (!answered) resolve(false); },
      actions: [{ label: "Cancel", onClick: () => { answered = true; resolve(false); } }, { label: ok, kind: danger ? "danger" : "primary", onClick: () => { answered = true; resolve(true); } }] });
  });
  ui.prompt = (message, { title = "", value = "", placeholder = "" } = {}) => new Promise((resolve) => {
    let answered = false;
    const m = ui.modal({ title, width: 420, body: `<label class="tb-field"><span>${esc(message)}</span><input class="tb-input" value="${esc(value)}" placeholder="${esc(placeholder)}" autofocus></label>`, onClose: () => { if (!answered) resolve(null); },
      actions: [{ label: "Cancel", onClick: () => { answered = true; resolve(null); } }, { label: "OK", kind: "primary", onClick: () => { answered = true; resolve($("input", m.body).value.trim()); } }] });
    $("input", m.body).addEventListener("keydown", (e) => { if (e.key === "Enter") { answered = true; resolve(e.target.value.trim()); m.close(); } });
  });

  // ───────────── Popover / menu ─────────────
  let openPop = null;
  ui.popover = function (anchor, content, { placement = "bottom", className = "", onClose } = {}) {
    openPop?.close();
    const el = U.h(`<div class="tb-popover ${className}" role="dialog"></div>`);
    if (typeof content === "string") el.innerHTML = content; else el.appendChild(content);
    document.body.appendChild(el);
    const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y, width: 0, height: 0 };
    const pw = el.offsetWidth, ph = el.offsetHeight, vw = innerWidth, vh = innerHeight, m = 8;
    let x, y;
    if (placement === "right" || (placement === "auto" && r.right + pw + m < vw)) { x = r.right + m; y = r.top; }
    else if (placement === "auto" && r.left - pw - m > 0) { x = r.left - pw - m; y = r.top; }
    else { x = r.left; y = r.bottom + 6; }
    if (y + ph > vh - m) y = Math.max(m, (placement === "bottom" ? r.top - ph - 6 : vh - ph - m));
    el.style.left = U.clamp(x, m, vw - pw - m) + "px"; el.style.top = U.clamp(y, m, vh - ph - m) + "px";
    requestAnimationFrame(() => el.classList.add("in"));
    const onDown = (e) => { if (!el.contains(e.target) && !(anchor instanceof Element && anchor.contains(e.target))) close(); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    setTimeout(() => { document.addEventListener("mousedown", onDown, true); document.addEventListener("keydown", onKey); });
    const close = () => { if (!el.isConnected) return; el.remove(); document.removeEventListener("mousedown", onDown, true); document.removeEventListener("keydown", onKey); if (openPop === api) openPop = null; onClose?.(); };
    const api = { el, close };
    openPop = api;
    return api;
  };
  ui.closePopover = () => openPop?.close();
  ui.menu = function (anchor, items) {
    const el = U.h(`<div class="tb-menu" role="menu"></div>`);
    items.forEach((it) => {
      if (it.divider) return el.appendChild(U.h(`<div class="tb-menu-sep"></div>`));
      if (it.header) return el.appendChild(U.h(`<div class="tb-menu-head">${esc(it.header)}</div>`));
      const b = U.h(`<button role="menuitem" class="${it.danger ? "danger" : ""} ${it.active ? "active" : ""}" ${it.disabled ? "disabled" : ""}><span class="ic">${it.icon || ""}</span><span class="lb">${esc(it.label)}${it.sub ? `<small>${esc(it.sub)}</small>` : ""}</span>${it.hint ? `<kbd>${esc(it.hint)}</kbd>` : ""}</button>`);
      b.onclick = () => { pop.close(); it.onClick?.(); };
      el.appendChild(b);
    });
    const pop = ui.popover(anchor, el, { className: "tb-menu-pop" });
    $("button:not([disabled])", el)?.focus();
    el.addEventListener("keydown", (e) => {
      const btns = $$("button:not([disabled])", el), i = btns.indexOf(document.activeElement);
      if (e.key === "ArrowDown") { e.preventDefault(); btns[(i + 1) % btns.length]?.focus(); }
      if (e.key === "ArrowUp") { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus(); }
    });
    return pop.close;
  };

  // ───────────── Place search typeahead ─────────────
  /** iconFor(row): the row's icon when it has none of its own (default 📍), e.g. 🚉 for stations in a train leg. */
  /** stops: search for a place to stay (App.geo.searchStops: cities/towns first, rows labelled "City · Guangxi, China").
   *  onText(text): with `stops`, Enter pressed before the results arrived waits for them and takes the top city/town
   *  when its name is a close spelling of the text ("Naning" → Nanning); otherwise onText gets the text as typed. */
  ui.placeSearch = function (input, { onPick, near, local, iconFor, stops, onText } = {}) {
    const list = U.h(`<div class="tb-typeahead" role="listbox"></div>`);
    input.parentElement.style.position = "relative"; input.parentElement.appendChild(list);
    input.setAttribute("autocomplete", "off");
    // `quiet`: after a pick, Enter, Esc or blur the list stays closed until the person types again
    // (a late search result or a pending debounce must never reopen a stale list under the next click).
    let items = [], idx = 0, seq = 0, quiet = false, typedN = 0, doneN = 0;
    const search = (q) => (stops ? App.geo.searchStops : App.geo.search)(q, { near: typeof near === "function" ? near() : near });
    const render = () => {
      if (quiet || document.activeElement !== input) items = [];
      list.innerHTML = items.map((p, i) => `<div class="opt ${i === idx ? "on" : ""}" data-i="${i}" role="option"><span class="ic">${p.icon || iconFor?.(p) || "📍"}</span><span><b>${esc(p.name)}</b><small>${esc(p.label || "")}</small></span></div>`).join("");
      list.classList.toggle("open", items.length > 0);
      $$(".opt", list).forEach((o) => (o.onmousedown = (e) => { e.preventDefault(); if (e.button === 0 || e.button == null) pick(items[+o.dataset.i]); }));
    };
    const close = () => { quiet = true; seq++; items = []; render(); };
    const pick = (p, how) => { if (!p) return; input.value = p.name; close(); onPick?.(p, how); };
    const run = U.debounce(async () => {
      if (quiet) return;
      const q = input.value.trim(), my = ++seq;
      // Loose match: ignore case, accents and punctuation ("Lisboa Oriente" finds "Lisboa - Oriente", "Belem" finds "Belém").
      const loose = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      const lq = loose(q);
      const loc = (local?.() || []).filter((p) => lq && loose(p.name + " " + (p.label || "")).includes(lq)).slice(0, 5);
      items = loc; idx = 0; render();
      if (q.length < 3) return;
      const n = typedN;
      try { const r = await search(q); if (n === typedN) doneN = n; if (my !== seq || quiet) return; items = [...loc, ...r.filter((x) => !loc.some((l) => l.name === x.name))].slice(0, 9); render(); }
      catch (e) { if (n === typedN) doneN = n; if (my === seq && !quiet && !items.length && document.activeElement === input) { list.innerHTML = `<div class="opt muted">Place search is offline. Type a name and press Enter.</div>`; list.classList.add("open"); } }
    }, 220);
    input.addEventListener("input", () => { quiet = false; typedN++; run(); });
    input.addEventListener("keydown", (e) => {
      const text = input.value.trim();
      if (e.key === "Enter" && !list.classList.contains("open") && stops && onText && text.length >= 3 && doneN !== typedN) {
        // Typed and pressed Enter before the suggestions came: wait for them, never silently take a village
        // when a city with almost the same name exists.
        e.preventDefault(); close();
        const lq = text.toLowerCase();
        const loc = (local?.() || []).find((p) => p.name.toLowerCase() === lq);
        if (loc) { pick(loc, { enter: true }); return; }
        search(text).then((r) => r.find((x) => ["City", "Town"].includes(x.kind) && App.geo.closeName(text, x.name)), () => null)
          .then((hit) => { if (input.value.trim() !== text && input.value.trim() !== "") return; if (hit) pick(hit, { enter: true }); else onText(text); });
        return;
      }
      if (e.key === "Enter" && !list.classList.contains("open")) { close(); return; } // the field's own Enter handler adds free text
      if (!list.classList.contains("open")) return;
      if (e.key === "ArrowDown") { idx = Math.min(idx + 1, items.length - 1); render(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { idx = Math.max(idx - 1, 0); render(); e.preventDefault(); }
      else if (e.key === "Enter") { if (items[idx]) { e.preventDefault(); pick(items[idx]); } else close(); }
      else if (e.key === "Escape") { close(); e.stopPropagation(); }
    });
    input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) close(); }, 150));
  };

  // ───────────── Shortcuts ─────────────
  const shortcuts = [];
  ui.shortcut = (key, fn, description, { view } = {}) => shortcuts.push({ key, fn, description, view });
  ui.shortcuts = () => shortcuts;
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, textarea, select, [contenteditable]") || $(".tb-modal-backdrop")) return;
    const combo = (e.metaKey || e.ctrlKey ? "mod+" : "") + (e.shiftKey && e.key.length > 1 ? "shift+" : "") + e.key.toLowerCase();
    const cur = App.shell?.current;
    const s = shortcuts.find((x) => x.key === combo && (!x.view || x.view === cur));
    if (s) { e.preventDefault(); s.fn(e); }
  });

  ui.download = (filename, text, mime = "application/json") => {
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: mime })); a.download = filename;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  };

  // ───────────── Shell ─────────────
  const shell = (App.shell = { current: null });
  const mounted = {};

  shell.start = function () {
    renderTabs();
    renderPlanButton();
    $("#tb-plan-btn").onclick = (e) => planMenu(e.currentTarget);
    $("#tb-undo").onclick = doUndo; $("#tb-redo").onclick = doRedo;
    $("#tb-share").onclick = (e) => shareMenu(e.currentTarget);
    $("#tb-help").onclick = showShortcuts;
    App.on("route", onRoute);
    App.on("plan:switched", (p) => { renderPlanButton(); refreshAll(p); });
    App.on("plan:changed", ({ plan }) => { renderPlanButton(); refreshAll(plan); updateUndo(); });
    ui.shortcut("mod+z", doUndo, "Undo"); ui.shortcut("mod+shift+z", doRedo, "Redo"); ui.shortcut("mod+y", doRedo, "Redo");
    ui.shortcut("?", showShortcuts, "Keyboard shortcuts");
    App.views.all().forEach((v, i) => v.key && ui.shortcut(v.key, () => App.router.go(v.id), `Go to ${v.title}`));
    ui.shortcut("n", () => App.editor?.newPlan?.(), "New plan");
    updateUndo();
    if (!location.hash) App.router.replace("map");
    onRoute(App.router.parse());
    if (!App.store.plans().length) App.editor?.newPlan?.({ first: true });
  };

  function renderTabs() {
    $("#tb-tabs").innerHTML = App.views.all().filter((v) => !v.hidden).map((v) => `<a class="tb-tab" href="#/${v.id}" data-view="${v.id}" title="${esc(v.title)}${v.key ? ` (${v.key})` : ""}"><span class="ic">${v.icon || ""}</span><span class="lb">${esc(v.title)}</span></a>`).join("");
  }
  function renderPlanButton() {
    const p = App.store.active();
    $("#tb-plan-btn").innerHTML = p
      ? `<span class="emoji">${esc(p.emoji || "🧳")}</span><span class="txt"><b>${esc(p.name)}</b><small>${esc(U.fmtRange(p.startDate, p.endDate))} · ${p.people} ${p.people === 1 ? "person" : "people"}</small></span><span class="caret">▾</span>`
      : `<span class="txt"><b>No plan</b><small>Create one to start</small></span><span class="caret">▾</span>`;
    document.title = p ? `${p.name} · Tripboard` : "Tripboard";
  }
  function onRoute({ view, args }) {
    if (!App.views.get(view)) view = App.views.get("map") ? "map" : App.views.all()[0]?.id;
    if (!view) return;
    if (shell.current && shell.current !== view) App.views.get(shell.current)?.hide?.();
    $$(".tb-view").forEach((el) => (el.hidden = el.dataset.view !== view));
    let host = $(`.tb-view[data-view="${view}"]`);
    if (!host) { host = U.h(`<section class="tb-view" data-view="${view}"></section>`); $("#tb-main").appendChild(host); }
    host.hidden = false;
    const v = App.views.get(view);
    if (!mounted[view]) { mounted[view] = true; try { v.mount?.(host, App.store.active()); } catch (e) { console.error(e); host.innerHTML = errorBox(e); } }
    shell.current = view;
    $$(".tb-tab").forEach((t) => t.classList.toggle("on", t.dataset.view === view));
    try { v.show?.(args, App.store.active()); } catch (e) { console.error(e); }
    App.emit("view:changed", { view, args });
  }
  function refreshAll(plan) { Object.keys(mounted).forEach((id) => { try { App.views.get(id)?.refresh?.(plan); } catch (e) { console.error(e); } }); }
  const errorBox = (e) => `<div class="tb-empty"><h3>Something went wrong</h3><p class="tb-muted">${esc(e.message)}</p></div>`;

  function doUndo() { const r = App.store.undo(); if (r) ui.toast(`Undid: ${r}`); updateUndo(); }
  function doRedo() { const r = App.store.redo(); if (r) ui.toast(`Redid: ${r}`); updateUndo(); }
  function updateUndo() { $("#tb-undo").disabled = !App.store.canUndo(); $("#tb-redo").disabled = !App.store.canRedo(); }

  function planMenu(anchor) {
    const cur = App.store.active();
    const items = [{ header: "Your plans" }];
    App.store.plans().forEach((p) => items.push({ icon: p.emoji || "🧳", label: p.name, sub: U.fmtRange(p.startDate, p.endDate), active: p.id === cur?.id, onClick: () => App.store.setActive(p.id) }));
    items.push({ divider: true });
    items.push({ icon: "＋", label: "New plan…", hint: "N", onClick: () => App.editor?.newPlan?.() });
    items.push({ icon: "⤓", label: "Import plan…", onClick: importPlan });
    if (cur) {
      items.push({ divider: true });
      items.push({ icon: "⚙︎", label: "Plan settings…", onClick: () => App.editor?.editPlan?.(cur.id) });
      items.push({ icon: "📍", label: "Edit stops…", onClick: () => App.editor?.editStops?.(cur.id) });
      items.push({ icon: "✨", label: "Generate itinerary…", onClick: () => App.scheduler?.open?.(cur.id) });
      items.push({ icon: "⧉", label: "Duplicate plan", onClick: () => { App.store.duplicate(cur.id); ui.toast("Plan duplicated"); } });
      if (cur.seed) items.push({ icon: "↺", label: "Reset sample plan", onClick: async () => { if (await ui.confirm("Reset the sample plan to the original research? Your edits to it will be lost.", { ok: "Reset", danger: true })) { App.store.resetSeed(); App.group?.resetSample?.(); ui.toast("Sample plan reset"); } } });
      items.push({ icon: "🗑", label: "Delete plan…", danger: true, onClick: async () => {
        if (!(await ui.confirm(`Delete “${cur.name}”? This removes it from this browser.`, { title: "Delete plan", ok: "Delete", danger: true }))) return;
        const r = App.store.remove(cur.id); ui.toast("Plan deleted", { action: { label: "Undo", fn: () => r.restore() } });
      } });
    }
    ui.menu(anchor, items);
  }
  function shareMenu(anchor) {
    const p = App.store.active(); if (!p) return;
    ui.menu(anchor, [
      { icon: "🖨", label: "Print itinerary", onClick: () => { App.router.go("itinerary"); setTimeout(() => window.print(), 400); } },
      { icon: "📅", label: "Export to calendar (.ics)", sub: "Google Calendar, Apple, Outlook", onClick: () => App.calendar?.exportIcs?.(p) || ui.toast("Calendar export isn't available yet") },
      { icon: "⤒", label: "Export plan file (.json)", sub: "Back up or send to a friend", onClick: () => ui.download(`${slug(p.name)}.tripboard.json`, App.store.export(p.id)) },
      { icon: "📋", label: "Copy itinerary as text", onClick: () => { const t = App.itinerary?.asText?.(p); if (t) navigator.clipboard.writeText(t).then(() => ui.toast("Itinerary copied")); else ui.toast("Not available yet"); } },
    ]);
  }
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
  function importPlan() {
    const inp = U.h(`<input type="file" accept=".json,application/json" hidden>`);
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return;
      try { const p = App.store.import(await f.text()); ui.toast(`Imported “${p.name}”`); }
      catch (e) { ui.toast(e.message || "Couldn't import that file"); }
    };
    document.body.appendChild(inp); inp.click(); setTimeout(() => inp.remove(), 60000);
  }
  function showShortcuts() {
    const rows = ui.shortcuts().filter((s) => s.description).map((s) => `<tr><td><kbd>${esc(s.key.replace("mod+", navigator.platform.includes("Mac") ? "⌘" : "Ctrl+").replace("shift+", "⇧"))}</kbd></td><td>${esc(s.description)}${s.view ? ` <span class="tb-muted">(${esc(App.views.get(s.view)?.title || s.view)})</span>` : ""}</td></tr>`).join("");
    ui.modal({ title: "Keyboard shortcuts", width: 480, body: `<table class="tb-kbd-table">${rows}</table>` });
  }
  shell.planMenu = planMenu;
})();
