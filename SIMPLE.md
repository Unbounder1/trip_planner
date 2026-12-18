# Tripboard "simple": product + UI spec

Branch `simple` (off `multiuser`). Source of truth for scenarios: `USE_CASES.md`. First-time-user findings: `UX_AUDIT.md`.
Principle: **one obvious place for each thing, the fewest clicks, nothing shown twice.** Photos, the map and the day-by-day
timeline stay, since they're what make the plan understandable at a glance. Everything else earns its place or goes.

## What goes away (vs `feature-full`)
| Removed | Replaced by |
|---|---|
| 6 top tabs (Map, Calendar, Group, Itinerary, Guides, Budget) | One **Trip** screen (plan list + map side by side) and a few sheets |
| Calendar view | Plan list (times shown inline) + "Add to calendar" export |
| Separate itinerary view | The plan list *is* the itinerary (printable) |
| Guides tab | "Guide" sheet from each stop (photo cards → Add to day) |
| Budget tab | "Costs" sheet, opened from the cost figure in the trip header |
| Group tab | "To decide (n)" sheet + "People" sheet (invite) |
| Editing/Suggesting toggle + "Suggest instead" + person switcher | Trip setting **Who can change the plan?**: "Everyone" (default) or "Only organizers: others' changes become proposals". Identity = account. |
| Map side panel with 4 tabs, 10 filter chips | Map pane shows the selected day/stop; hotel chooser has 2 controls (sort, max price) |
| ⌘K palette, undo/redo buttons, Share menu | Undo in toasts (+ ⌘Z), trip "⋯" menu (Print, Add to calendar, Copy text, Export file) |
| Itinerary generator dialog with 6 options | Day "⋯ → Fill this day for me" (one click, previews as proposals/ideas, undo) |
| Plan wizard (3 steps) | One "New trip" sheet |

## Screens
### 1. Home `#/`
- Header: logo "Tripboard", account avatar (menu: Profile, Sign out). In local mode: no avatar.
- Trip cards (cover photo from first stop, name, dates, stop chips, people avatars, red "N to decide" if any). Click = open trip.
- "＋ New trip" card/button. Empty state: hero "Plan a trip together" + "＋ New trip" + "Explore an example".
- Invitations are links; no separate inbox.

### 2. New trip (sheet over Home): one screen, 3 fields, 1 button
1. **Where are you going?** Place search; each pick adds a stop row "Tokyo · [–] 3 nights [+]" (drag to reorder, ✕ remove). Add more.
2. **When?** Start date (end shown automatically from nights; "Dates not set yet" checkbox allowed → undated trip).
3. **How many people?** stepper (default 2).
→ **Create trip** (name auto "Tokyo & Kyoto", editable later in the header). Travel between stops is added automatically as "to book" items. Lands on the Trip screen.

### 3. Trip `#/trip/<id>[/day/<iso>]`
Header (one row): ← Trips · **Trip name** (click to rename) · dates · avatars **+ Invite** · **"To decide 3"** pill (only if >0) · **cost "$1,566 pp"** (opens Costs) · ⋯ menu.
Body (desktop ≥ 900px): left = **Plan** (scrolls), right = **Map** (sticky, ~45%). Phone: Plan full width, floating **Map** button toggles a full-screen map with a "List" button.
**Plan** contents, top to bottom:
- **Route strip**: stop chips with photo + nights; "＋ Stop". Click a chip = scroll to that stop.
- If the trip is happening now: **Today card** (next item, time, "Directions" button, tonight's hotel + address) pinned at top.
- For each stop: **Stop header** (big photo, name, dates, nights) with two actions: **Hotel** row ("Choose a hotel" → Hotel sheet, or chosen hotel thumbnail/name/price/"Booked ✓"), **Guide** link (→ Guide sheet). Travel to the next stop appears as a **connector card** between stops (mode icon, from → to, date, time or "Not booked", Book ↗ links).
- **Days** under their stop: header "Day 3 · Tue, Jan 5" (+ day "⋯": Fill this day for me, Print day). Items in order: time (or "Any time"), icon, title, place, small photo if known, cost, badges (Booked, "Chen is out"). Proposals from others render inline as dashed cards in the author's color with 👍/👎 and (organizers) Accept / Not now.
- **Add to day**: an inline input at the end of each day: "Add something to Tue…". Typing shows place results (+ guide suggestions for that stop); Enter adds it (time empty). That's the whole add flow; details later in the item sheet.
- **Ideas (no day yet)** per stop: collapsible list; drag or "Move to day…".
Map pane: pins of the stop/day in view (numbered in day order), route lines between stops, hotel pin; hover an item in the list highlights its pin; clicking a pin scrolls the list to it. No filters.

### 4. Sheets (right-side panel on desktop, bottom sheet on phone; one at a time; Esc closes)
- **Item**: title, day (select incl. "Idea, no day"), time (optional, with end), place (search), cost (per person / total), booked toggle + confirmation link/note, notes, "Who's going" (avatar toggles, your own is one tap), Delete (undo toast). Autosave: no Save button. In approval mode for non-organizers: shows "Your changes will be sent to Maya for approval" and creates a proposal on close.
- **Hotel** (per stop): list with photo, name, stars, price/night, total; sort (Price/Rating) + max price; map pins; **Choose** → done; booking links in the chosen card. Other users' picks show as proposals when approval mode is on.
  The hotel sheet is **non-modal**: on desktop it covers the plan pane (left) and the map stays usable on the right; on
  phones the map fills the top ~45% and the list the rest. Options are price pills on the map (exactly the filtered
  list; your hotel green). Hover a card ↔ its pin lights up; click/tap a pin → the list scrolls to its card.
  The list is the map view: every known hotel (bundled, server `/api/hotels?bbox=` for the view, live prices for a
  circle ≤ 50 km covering it) inside the visible area, following pans and zooms ("212 hotels in this area"); opening
  fits the stop's area. Nothing in view: "No hotels in this map area. Zoom out, or Fix location if “X” is in the wrong
  place" (Fix location = the stop's place search, prefilled; picking returns to the hotels). Empty server answers are
  asked again on reopen after a minute. Every card: "Prices ↗" (Booking.com, 1 click), "Google ↗", "Website ↗" when
  known; no price → "No price yet · check ↗"; no photo → placeholder with the initial; live offers "Agoda $124 ·
  Booking.com $135 · +2". Bundled Chase research: one line "Prices from Chase Travel, checked Dec 17 for Jan 6–7
  (· may have changed for your dates)", a small "Chase" marker per card and "or 9,800 pts". Day pins and suggestion
  pins step aside while it's open. Test IDs: `hotel-count`, `hotel-none-here`, `hotel-fix-location`, `hotel-zoom-out`,
  `hotel-prices`, `hotel-prices-google`, `hotel-website`, `hotel-no-price`, `hotel-offers`, `hotel-snapshot`,
  `hotel-snap-mark`, `hotel-points`.
- **Stop search** (new trip, "+ Stop", renaming a stop): the normal Photon search plus a cities/towns-only one
  (`osm_tag=place:city/place:town`) in parallel; close-spelled cities/towns first ("Naning" → Nanning, not the village
  Naning); rows "City · Guangxi, China"; Enter before the suggestions arrive waits and takes the close-spelled city.
- **Guide** (per stop): hero photo, 2-line summary, **Places** and **Food** photo cards with **＋ Add** (adds to the first free day of that stop, toast with "Move to…"), "Good to know" (collapsed must-knows), sources link.
- **To decide**: proposals needing my vote first, then others; each = author avatar, plain sentence, before/after, 👍/👎, comment line, Accept/Not now (organizers). "Compare plan versions" entry if copies exist.
- **People / Invite**: copy invite link (role: can edit / can view), people with roles (organizer can change/remove), "Who can change the plan?" setting.
- **Costs**: total + per person (avatars) + by category; per-person differences explained; "Who paid" + "Settle up" collapsed.
- **Before you go** (from ⋯, only when guides/essentials exist): checklist with progress, phrases.
- **Compare** (from ⋯ "Try a different version" / To decide): side-by-side summary + differing days only, vote, "Use this version".
- ⋯ menu: Rename & dates (inline in header already), Make a copy to try something, Compare versions, Before you go, Print, Add to calendar (.ics), Copy as text, Export file, Delete trip.

## Test IDs (stable selectors for Playwright)
`home`, `new-trip`, `trip-card`, `nt-place`, `nt-stop`, `nt-nights-plus`, `nt-start`, `nt-people`, `nt-create`,
`trip`, `trip-name`, `invite-btn`, `decide-pill`, `cost-pill`, `trip-menu`, `route-chip`, `stop`, `hotel-row`, `guide-link`,
`travel-card`, `day`, `day-add-input`, `item`, `proposal`, `vote-up`, `vote-down`, `accept`, `decline`,
`sheet`, `sheet-close`, `item-title`, `item-day`, `item-time`, `item-cost`, `item-delete`, `rsvp-me`,
`hotel-option`, `hotel-choose`, `guide-add`, `map`, `map-toggle`, `costs-total`, `costs-person`, `invite-link`, `copy-link`,
`approval-setting`, `today-card`, `auth-email`, `auth-password`, `auth-name`, `auth-submit`, `join-accept`, `toast`, `toast-undo`.

## Decisions from the first-time-user audit (UX_AUDIT.md)
1. **Words**: *Trip* (never "plan"), *Stop* (a place you sleep), *Day*, *Activity* (anything on a day), *Idea* (activity with no day),
   *Suggestion* (a change someone proposed for the group). Auto-fill creates activities, never "suggestions".
2. **Roles**: Organizer(s) and Travelers. Travelers' changes become suggestions automatically when the trip setting
   "Who can change the trip?" = "Organizers approve changes" (**default**). Other option: "Everyone can edit". Only organizers Accept.
   No mode toggles, no person switcher. Local (file://) mode = solo; you are the organizer.
3. **People count** = travelers on the trip (members). One per-person number everywhere = total of what each person pays ÷ (respecting "I'm out").
4. **Hotels** always pickable: bundled hotels, server hotels (`/api/hotels?bbox=`), or "Add your own" (name, place search, price/night).
   Choosing sets the stop's hotel; "Booked" is a separate toggle on that card. Card-perk jargon (The Edit, credits, Points Boost) hidden by default.
5. **One add flow**: the inline "Add to <day>" box (place search + guide suggestions). Item sheet is the only editor. Default time = none.
6. **Versions** ("Make a private version to try changes") live inside a trip (⋯ menu + To decide), never as separate cards on Home.
7. **Phone**: no tabs; list with floating Map button; Today card first during the trip; "Directions" is the primary action on an activity.
8. Shortcuts: only Esc and ⌘Z/⌘⇧Z.
