# Groups branch: contract for the group features

Branch `groups`. Read `ARCHITECTURE.md` first (module pattern, store, App.ui, testing), then **read `js/group.js`, `js/groupbar.js`
and `css/group.css` fully**. They define the group model and API every module uses.

## Product goals
A group of friends plans one trip together. People can suggest changes (add/move/remove activities, pick hotels, add stops, ideas),
vote and comment, the group accepts or declines, and people can make alternative versions of the whole plan and compare them.
**UX is the priority**: simple, calm, obviously clear about *who* suggested *what*, and never cluttered. It should be fully featured but
not look complicated: progressive disclosure, strong defaults, plain language ("Bea suggests adding Hotpot dinner"), and one obvious next action.

Visual language (use it everywhere, consistently):
- **Every person has a color + emoji avatar**: `App.group.avatar(member, size)`, `avatarStack`, `nameChip`. The author's color is the accent of anything they suggested.
- **Open suggestions render as "ghosts"**: dashed outline in the author's color, light tint, author avatar, and a small "Suggested" tag. Use the `.gp-ghost` class with `style="--c:<author color>"`.
- **Proposed removals**: the real item gets `.gp-removing` (strike-through) plus the author's avatar.
- **Pending changes on an item**: `.gp-sugdot` count badge ("2") that opens the suggestion(s).
- **RSVP**: `.gp-rsvp` avatar row (`.gp-av.no` / `.gp-av.maybe` classes dim people not going).
- **Suggest mode** (top bar "Editing | Suggesting", ⇧S) is handled centrally: in suggest mode `App.store.addEvent/updateEvent/deleteEvent/setHotel/addStay/updateStay/deleteStay`
  automatically create suggestions instead of editing (see interception in group.js). Use `App.group.direct(fn)` to bypass (e.g. RSVP-only changes go through `App.group.setRsvp`, which already bypasses since it uses `store.update`).
- Plain language, no jargon ("Accept", "Not now", "Suggest instead"). Toasts with Undo after every accept/decline.

## Key API (js/group.js)
`App.group.members(plan)`, `member(plan,id)`, `me(plan)`, `meId(plan)`, `setMe(planId,id)`, `addMember`, `updateMember`, `removeMember`,
`suggestMode(planId)`, `setSuggestMode(planId,on)`, `suggest(planId,{type,targetId,data,message})`, `open(plan)`, `suggestions(plan,{status})`,
`forTarget(plan,targetId)`, `vote(planId,sugId,±1)` (toggle), `comment(planId,sugId,text)`, `tally(plan,s)` → `{up,down,voters,members,majority,against}`,
`accept(planId,sugId)` (applies change, one undo step), `decline`, `withdraw`, `reopen`, `editSuggestion`, `describe(plan,s)` → `{icon,verb,title,detail,diff:[{label,from,to}],date,stayId,lat,lng}`,
`virtualEvents(plan)` (ghost events with `_sug`, `_ghost:"add"|"move"`, `_origId`), `targetsIndex(plan)` (`{targetId: [suggestion]}`),
`rsvpOf(ev,memberId)`, `attendees(plan,ev)`, `setRsvp(planId,eventId,memberId,"going"|"maybe"|"no")`,
`family(plan)` (root + its alternative versions), `rootOf(plan)`, `createVariant(planId,{name,authorId})`, `mergeImport(planId, otherPlanJson)`,
`log(planId,text,icon,ref)`, `resetSample()`. Bus events: `group:me`, `group:mode`, `group:suggested`, plus normal `plan:changed`.

## Files and owners (only edit your own files)
| Files | Owner |
|---|---|
| `js/group.js`, `js/groupbar.js`, `css/group.css`, `index.html`, core/shell | lead (ask if you need an API change; don't edit) |
| `js/grouphub.js`, `css/grouphub.css` | hub agent: the **Group** view (`#/group/...`), suggestion cards, people, activity, sharing |
| `js/compare.js`, `css/compare.css` | compare agent: version comparison (`App.compare`) |
| `js/calendar.js`, `css/calendar.css`, `js/itinerary.js`, `css/guides.css` | timeline agent: group integration in Calendar + Itinerary |
| `js/map.js`, `css/map.css`, `js/editor.js`, `css/editor.css` | map/editor agent: group integration in Map + event/stop editors |
| `js/budget.js`, `css/budget.css`, `js/palette.js` | budget agent: per-person split + palette commands |

## Cross-module APIs to implement
- `App.groupHub.openSuggestion(sugId, {anchor?})`: opens the suggestion card (popover when `anchor` is an element, otherwise navigates to `#/group/suggestions/<id>` and highlights it).
- `App.groupHub.addPerson(planId)` → Promise<member|null>, `App.groupHub.suggestCard(plan, s, {compact})` → HTML string for reuse (wire buttons with `App.groupHub.wire(el)`).
- `App.groupHub.compose(planId, {type?, targetId?, date?})`: "Suggest something" composer.
- `App.compare.render(el, plan)` (the hub's Compare section calls it), `App.compare.createVersion(planId)` → modal, resolves new plan.
- `App.budget.split(plan)` → per-member totals (the hub's People section may show them).

## Sample data
The example trip comes with 5 people (Alex organizer, Bea, Chen, Dana, Eli), 5 open suggestions with votes/comments, two RSVPs,
and an alternative version "Dana's version: skip Shenzhen" (`china-2026-dana`). **Testing shares one browser storage**: after testing, call
`App.group.resetSample()`, set yourself back to Alex (`App.group.setMe("china-2026","m_alex")`), turn suggest mode off, and delete any plans you created.
