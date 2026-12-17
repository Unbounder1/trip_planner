# Tripboard architecture (contract for all modules)

Tripboard is a static, no-build web app: plain classic `<script>` files (no ES modules, no npm), so it works
from `file://` and from any static host. MapLibre GL 4.7 is loaded from unpkg. Data is bundled by `build.py`
into `data/bundle.js`. User data is saved in `localStorage` by `js/core.js`.

**Read `js/core.js` and `js/shell.js` fully before writing code.** They define everything below.

## Files and owners

| File | Owner | Purpose |
|---|---|---|
| `index.html` | lead | Shell markup + script/style tags. **Do not edit** (ask the lead). |
| `js/core.js` | lead | `App` namespace, `App.util` (U), bus, store, model, queries (`App.q`), router, views registry, `App.geo`. **Do not edit.** |
| `js/seed.js` | lead | Builds the sample "China Group Trip" plan from research data. |
| `js/shell.js` | lead | Top bar, plan menu, `App.ui` primitives (modal, toast, confirm, prompt, menu, popover, placeSearch, shortcut, download). **Do not edit.** |
| `css/app.css` | lead | Design tokens + shared `tb-*` components. **Do not edit**: use its variables/classes. |
| `js/map.js`, `css/map.css` | map agent | Map view. |
| `js/calendar.js`, `css/calendar.css` | calendar agent | Calendar view (Google Calendar-like) + `.ics` export. |
| `js/itinerary.js`, `js/guides.js`, `css/guides.css`, `css/print.css` | guides agent | Itinerary (document) view, Guides view, print stylesheet. |
| `js/budget.js`, `css/budget.css`, `js/palette.js` | budget agent | Budget view + ⌘K command palette (palette styles go in budget.css under a `/* palette */` section). |
| `js/editor.js`, `css/editor.css` | editor agent | New-plan wizard, plan settings, stops editor, event editor. |
| `js/scheduler.js` | scheduler agent | Itinerary generator. Uses `tb-*` components; any extra CSS is injected from JS in a `<style id="sched-css">`. |

Only edit the files you own. If you need something from another module, call its public API below;
if that API doesn't exist yet (stub file), guard with optional chaining (`App.editor?.openEvent?.(…)`) and fall back gracefully.

## Module pattern

```js
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;
  App.views.register("calendar", {
    title: "Calendar", icon: "📅", order: 2, key: "c",       // key = single-key shortcut to open this view
    mount(el, plan) { /* build DOM once inside el (a full-size <section class="tb-view">) */ },
    show(args, plan) { /* called on every navigation to #/calendar/...args */ },
    hide() {},
    refresh(plan) { /* plan changed (edit, undo, plan switch). Re-render. plan may be null (no plans). */ },
  });
  App.calendar = { exportIcs(plan) { … } };                 // public API for other modules
})();
```

View order and keys: map (1, `m`), calendar (2, `c`), itinerary (3, `i`), guides (4, `g`), budget (5, `b`).
Routes: `#/map`, `#/map/stay/<stayId>`, `#/calendar/<mode>/<YYYY-MM-DD>` (mode: day|week|month|agenda|trip), `#/itinerary`, `#/itinerary/<YYYY-MM-DD>`,
`#/guides`, `#/guides/<dataKey or stayId>`, `#/guides/essentials`, `#/budget`. Navigate with `App.router.go(view, ...args)`.

## Data model
See the header comment of `js/core.js` (Plan, Stay, Event). Always mutate through `App.store` (`update`, `addEvent`,
`updateEvent`, `deleteEvent`, `addStay`, `updateStay`, `deleteStay`, `setHotel`) so that undo/redo, saving and
`plan:changed` events work. Never mutate a plan object directly. Queries live in `App.q` (`days`, `stayForDate`, `eventsOn`, `colorOf`, ...).

Bundled research (read-only): `App.data.hotelsFor(stay)` (Chase Travel hotels with prices, coords, images, `url`),
`App.data.guideFor(stay)` (city guide, see `data/guides/SCHEMA.md`), `App.data.essentials` (`data/guides/_essentials.json`),
`App.data.placeImage(name)`, `App.data.trains/flights/activities`. Only the sample plan's stays have `dataKey`, so
user-created plans have no bundled hotels or guides; every view must work well without them (live Wikipedia/OSM where sensible, links out otherwise).

## Events (bus)
`App.on(name, fn)` / `App.emit(name, data)`:
- `plan:changed` `{plan, reason}`, `plan:switched` `plan|null`, `plan:created`, `plan:deleted`
- `view:changed` `{view, args}`, `route` `{view, args}`
- `focus:event` `{eventId}`: any module may emit; the map flies to it and the calendar/itinerary scroll to it
- `focus:stay` `{stayId}`, `focus:place` `{lng, lat, name, zoom}`

## Cross-module public APIs (implement exactly these signatures)
- `App.editor.newPlan({first?})`: wizard modal. `App.editor.editPlan(planId)`. `App.editor.editStops(planId)`.
- `App.editor.openEvent(planId, eventOrDraft, {anchor?}) → Promise<Event|null>`: event editor modal. A draft is a partial Event
  without `id` (e.g. `{date, start, end, title, lat, lng, location, kind}`). Saves via the store; resolves with the saved event, or `null` if cancelled or deleted.
- `App.editor.addStop(planId, draft?) → Promise<Stay|null>`
- `App.calendar.exportIcs(plan)`: downloads an `.ics` file.
- `App.itinerary.asText(plan) → string`: plain-text itinerary for sharing.
- `App.scheduler.open(planId, {date?, stayId?})`: generator dialog. `App.scheduler.generate(plan, opts) → Event[]` (pure function, no saving).
- `App.palette.open()`: ⌘K command palette.
- `App.map.focus({lng, lat, zoom})`, `App.map.focusEvent(eventId)`, `App.map.focusStay(stayId)`.

## UX quality bar ("consumer ready")
- Feels like Google Maps / Google Calendar / Airbnb: smooth, responsive, clear hierarchy, generous hit targets, no jank.
- Every view has a good empty state (no plan, plan with no stops, day with no events) with a clear call to action.
- Keyboard accessible (focus styles, Esc closes, arrow keys where natural); `aria-*` labels on icon buttons.
- Responsive down to 375px wide (phones): stack panels, use bottom sheets where appropriate.
- No console errors. Escape all user text with `U.esc`. No `alert()`/`confirm()`: use `App.ui`.
- Fast with large data (2,354 hotels; 100+ events): avoid re-rendering everything on every mousemove.
- Print-friendly where relevant (itinerary).

## Testing
Open `file://index.html#/<your-view>` with the `ardia` CLI (see each agent's prompt for its
private working directory; ardia tabs are keyed by cwd). Check `ardia browse console` / `ardia browse errors` for errors,
take screenshots (`ardia browse screenshot <png>` then view it with the Read tool), and exercise interactions with
`ardia browse eval "…"`/clicks. Other modules are being written at the same time: ignore errors that come from files you don't own.
To reset saved data in tests: `localStorage.removeItem("tripboard.v1")` then reload.
