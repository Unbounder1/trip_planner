# Tripboard: first-time-user UX audit

Method: I used the app only in the browser (Ardia), as someone who had never seen it, with three personas. I did not read the code or docs. I made a throwaway trip, "UXTEST Tokyo with friends", and deleted it at the end through Plan menu > Delete plan. In the Example Group Trip I only looked around; I cast no votes and accepted nothing there.

All screenshots are in `/private/tmp/claude-501/s/676354305429/scratchpad/agent-n/`. Below they're shortened to `S/<file>`. That folder is scratch space and may be cleaned up.

---

## TL;DR

The pieces are good: a 3-step trip wizard, a photo itinerary, suggestion cards with diffs and votes, and a mobile itinerary with weather. The problem is that the app shows **six top-level tabs, four map-panel tabs, about 12 map filter chips and an Editing/Suggesting/identity cluster** all at once. Several core jobs then dead-end or contradict themselves:

* **Hotels.** You can't pick a hotel for a new city. Adding a "Hotel"-type event doesn't count as picking one.
* **Inviting friends.** There's no invite. "Sam joined the group" is shown when nobody joined.
* **Cost per person.** It shows $225 and $450 for the same thing, on the same screen.
* **Phone.** The six main tabs disappear entirely at 390px.

---

## Persona 1: Maya, organizer (5-day Tokyo/Kyoto trip, 4 friends)

**Goal:** create the trip, add 2 cities, add activities, pick a hotel, invite friends, see the cost per person.

| # | Step | Expected | What happened | Screenshot |
|---|------|----------|---------------|------------|
| 1 | Open app | A home screen or "Create trip" | Lands on a busy Map of someone else's 17-day China trip, with about 30 controls visible. No "New trip" button anywhere on screen. | `S/01-landing.png` |
| 2 | Look for "New trip" | A button | Found it only by opening the trip-name dropdown. It's called **"New plan…"**, while the dialog inside it says "Trip basics" and "Create trip". | `S/03-trip-switcher.png` |
| 3 | Wizard step 1: name, dates, travelers, rooms | — | Clear. Templates are a nice touch. **Surprise:** I set 4 travelers and clicked rooms + once, and ended up with **3 rooms**. Rooms seem to auto-scale silently when travelers change. | `S/04-new-plan.png`, `S/05-new-plan-filled.png` |
| 4 | Step 2: add Tokyo and Kyoto | — | Very good. Each stop gets a nights stepper, and a warning ("stops add up to 2 nights but trip is 4") offers one-click fixes. The place search mixes cities with restaurants named "Kyoto…" in Tokyo, which is a little noisy. | `S/08-after-tokyo.png`, `S/09-two-stops.png` |
| 5 | Step 3: "Head start" (travel legs, starter itinerary, open calendar) | — | "Generate a starter itinerary" was ticked by default, but **nothing was generated**. A toast blamed me: "No suggestions for these stops yet. Add some ideas, then use 'Generate itinerary' from the plan menu." That's a broken promise on the first run. The toast also uses "suggestions" in a different sense than the group-suggestion feature. | `S/10-head-start.png`, `S/11-created-calendar.png` |
| 6 | Land on Calendar | My trip | It works, but there are 5 view modes (Day/Week/Trip/Month/Agenda), a mini-month, People, Stops, an 8-chip "Show" filter, "Unscheduled ideas" and Generate. The placeholder train block is dark-striped with dark text, so it's unreadable. | `S/11-created-calendar.png` |
| 7 | Add activity "Senso-ji" with + Create | Search a place | The quick popover has a title field but **no place field**. I needed "More options" to reach Location. The quick popover offers 5 types; the full form offers 8. The full form has 13 field groups: Stop, Location, Cost pp/total, Idea/Planned/Booked, Optional, Notes, Links and more. | `S/12-create.png`, `S/14-more-options.png` |
| 8 | Map > Trip | See my trip | The map stayed zoomed out on the whole world instead of fitting Tokyo and Kyoto. Stop thumbnails are plain letters "T" and "K", where the example trip has photos. | `S/16-map-newtrip.png` |
| 9 | Pick a hotel: open Tokyo stop | Hotel list or prices | Only four **external links**: "Search Chase Travel 8x points" (bright red, reads like an ad), Booking, Google Hotels, Airbnb. Nowhere to record the hotel I chose. | `S/17-tokyo-stop.png` |
| 10 | Map > Hotels tab > Tokyo | Hotel picker | Goes back to the same stop page as step 9. Circular. | `S/18-hotels-tab.png`, `S/19-hotels-tokyo.png` |
| 11 | Search "Park Hyatt Tokyo" in the sidebar box | Results inline | Clicking the box opens a **different** full-screen "Search everything" palette, and **my first keystrokes ("Park ") were lost**. The result card offers "+ Add to plan" or "🛏 Add as a stop". The bed icon makes "Add as a stop" look like "set as hotel", but it would create a new city. | `S/20-search-palette.png`, `S/21-place-card.png` |
| 12 | "Add to plan", type Hotel, $900 total, Booked | Hotel picked | It saved as a **9–10am event on Mar 10**. The Trip panel still says **"0/2 hotels picked"**. The Itinerary shows "Park Hyatt ✓ Booked" right above "Arrive in Tokyo · no hotel picked yet · Pick a hotel". **I gave up on hotels here.** | `S/25-trip-after-hotel.png`, `S/33-itinerary-new.png` |
| 13 | Invite friends: click **Share** | Invite link or email | Share only offers Print, .ics, **Export plan file (.json)** and Copy as text. Nothing says "invite". | `S/26-share.png` |
| 14 | Group tab | — | It says "1 person planning together", while the header says "4 people" because travelers ≠ people. "+ Add people" opens a local profile form (name, emoji, colour, organizer). After saving, the toast says **"Sam joined the group"**, but Sam didn't join and nothing was sent. The real invite instructions (export a file, friend imports it, you "Merge updates from a friend…") sit at the **bottom of Group > People**. | `S/27-group-new.png`, `S/28-add-people.png`, `S/29-after-add-sam.png`, `S/30-people.png` |
| 15 | Budget: cost per person | One number | The top card says **"Per person $225, split 4 ways"**. Directly below, "Who pays what" says **Me $450, Sam $450** ("split evenly between 2"). The "Spending per day" chart puts the whole $900 on Mar 10, under a subtitle that says "Hotels are spread across their nights". The checklist says "2 stops have no hotel price yet" even though the hotel cost is counted. "Pick a hotel" in Budget leads to the same dead end as step 9. | `S/31-budget.png`, `S/32-pick-a-hotel.png` |

**Time to first success:**

* Create the trip: about 1.5 min, which is good.
* First activity: about 1 min, but only via "More options".
* Pick a hotel: **never.**
* Invite: about 3 min to find. It's a file round-trip, not an invite.
* Cost per person: found quickly, but **two contradictory answers**.

**Where Maya gives up:** picking a hotel, and trusting the per-person cost.

---

## Persona 2: Sam, invited friend

Real import uses a native file picker, which I couldn't drive. "Import plan…" opened nothing visible inside the page. So I played Sam with the "You are … ▾" switcher, on the Example trip (read only) and on my UXTEST trip (actions).

| # | Step | Observation | Screenshot |
|---|------|-------------|------------|
| 1 | First look at the shared trip | Lands on Map. Pending group decisions show up as a "5 open suggestions / Review" card, a "Suggestions 5" chip, a "Group 5" badge, a "Needs your vote 2" tab and a "Compare versions 2" count. That's five different counts in five places, and 5 vs 2 is unexplained. | `S/39-sam-landing.png` |
| 2 | Understand the plan quickly | The **Itinerary** is by far the best overview: photos, day cards, a time rail and costs. Calendar "Trip" view truncates every all-day item ("Golden W…", "Gra…"). The **mini-month showed March 2027 for a Dec–Jan trip**, a stale state bug. | `S/42-example-calendar.png`, `S/43-example-itinerary.png` |
| 3 | Group > Suggestions | Clearest screen in the app: grouped by person in each person's colour, with a before→after diff, a quote, 👍/👎 and "2 of 5 agree". **Keep this.** | `S/40-sam-group.png` |
| 4 | Become Sam | The identity menu also contains "Make my own version…", a second way to propose changes. | `S/41-identity-menu.png` |
| 5 | Can't make dinner | The "👥 Everyone" chip on the dinner card opens Going / Maybe / Can't make it. That worked, but it's hard to discover (the chip doesn't look clickable). Afterwards it says "1 going · you out", yet the day total still says **"$240 for 4"**: the RSVP doesn't change cost, and attendance counts 2 profiles while cost counts 4 travelers. | `S/46-everyone-popover.png`, `S/47-cant-make-it.png` |
| 6 | Suggest swapping Senso-ji for teamLab | Sam was in **Editing** mode by default. A guest can silently change the plan, and nothing nudges them to suggest. After switching to Suggesting, tapping the activity opened "Suggest a change" (the full 13-field form) with a comment box. It works, but swapping one place for another is "edit the title, then edit the location". | `S/48-suggesting-mode.png`, `S/50-suggest-swap-form.png` |
| 7 | Result | Nice inline "Suggested for this day" card in Sam's colour. **But Sam can press "Accept" on his own suggestion**, so a single person can bypass the vote. | `S/51-after-suggest.png` |
| 8 | Organizer view of it | The card title reads **"Change teamLab Planets"**, using the *new* name, so it's unclear what is being replaced. Voting 👍 worked and showed "Majority agrees". | `S/52-me-sees-sam-suggestion.png`, `S/53-after-vote.png` |
| 9 | Mode carry-over | After switching back to Me, **Suggesting mode stayed on** (the organizer was now suggesting to himself). | `S/60-mobile-group.png` |
| 10 | Compare versions | A second, heavier proposal system: fork the plan, "Favorite" it, crown it with 👑 "Make this the main plan", vote. Forks also appear as **separate trips** in the trip switcher ("Dana's version: skip Shenzhen"). | `S/54-compare-versions.png`, `S/62-mobile-example.png` |

**Time to first success:**

* Vote: about 20 s once on the Group tab.
* RSVP "can't make it": about 1 min to find.
* Suggest a swap: about 2 min, and only after finding the mode toggle.

**Where Sam gives up:** in real life, at "open Tripboard → Import plan → pick a JSON file → choose who you are". That's very high friction for a casual friend on a phone.

---

## Persona 3: Pat, on the trip (day 3, phone, 390×844)

I emulated a 390×844 viewport. The app's clock says Dec 17, so I couldn't test a real "today". I opened Day 3 (Wed Dec 30) by hand.

| # | Step | Observation | Screenshot |
|---|------|-------------|------------|
| 1 | Open on phone | **The six main tabs (Map, Calendar, Group, Itinerary, Guides, Budget) are invisible.** The `<nav>` collapses to 0 px wide; Search, Share and Help are also off-screen. Pat sees only the trip name, the Editing/Suggesting toggle, the avatar and Undo. | `S/60-mobile-group.png` |
| 2 | Get to the map | Tapping the 🧭 logo goes to Map; nothing hints at that. The map was still showing **Tokyo streets** from the previous trip, not this trip. About half the screen is map in the wrong place, plus ~12 filter chips (hotel price filters, "The Edit", "$250 credit", "⚡ Points Boost") that mean nothing on the road. | `S/63-mobile-logo.png` |
| 3 | Today's plan | Tapping "WED 30" in the date strip works and shows a photo and "Day 3 of 17". The schedule starts *below the fold*. Every item says "All day", so there's no order to follow. There's no "Today" button. | `S/64-mobile-day3.png`, `S/65-mobile-day3-schedule.png` |
| 4 | Directions to the next place | Tapping an item opens a place card. The primary (blue) button is **Edit**; "Directions ↗" is the 4th button, below the fold. | `S/66-mobile-item.png` |
| 5 | Today's hotel | "No hotel picked for Wulingyuan yet. Choose one" (the example trip has 0/7 hotels picked). There's no check-in address or confirmation to hand. | `S/65-mobile-day3-schedule.png` |
| 6 | Itinerary (reached by typing `#/itinerary`) | **Best phone screen**: sticky day tabs, weather ("10°/2°C"), sunrise/sunset, a cost estimate, and big transport cards. But Pat can't reach it from the UI. | `S/67-mobile-itinerary.png` |
| 7 | Calendar on phone | Usable (it collapses to a "Trip ▾" menu with a FAB), but truncated chips. | `S/68-mobile-calendar.png` |

**Time to first success:**

* Today's plan: about 30 s via the logo → date strip, with no "today" shortcut.
* Directions: about 1 min.
* Hotel: not possible.

**Where Pat gives up:** immediately. There's no way to navigate, so Pat would screenshot the itinerary beforehand instead.

---

## Duplicated information (same fact in 2+ places)

* **Stops list:** Map > Trip, Map > Hotels tab, Calendar sidebar "Stops", Itinerary left rail and "At a glance", Guides left rail, and the wizard. That's 6 places.
* **Pending suggestions count:** Map card "5 open suggestions", Map chip "Suggestions 5", nav "Group 5", Group "Needs your vote 2 / Open 5", Calendar sidebar "Review all 5 suggestions", per-person "1 open suggestion" in the identity menu, plus Compare versions "2".
* **City description (Wikipedia):** shown in both Itinerary and Guides. Guides also repeats "Your plans here", which is the itinerary again.
* **Trip stats:** "7 stops · 17 days · 34 plans · 0/7 hotels" on Map, "5 days · 2 stops · 4 travelers · ≈$900" in the Itinerary header, and Budget cards.
* **People / identity:** "You are X ▾" in the header, again on the Group page, "You are X · Switch" in the Calendar sidebar, the avatar stack in the header, and the avatar stack in the Group header.
* **"Pick a hotel":** stop page, Itinerary check-in rows, Guides, Budget breakdown, Map Hotels tab. All lead to the same link list.
* **Cost:** the Budget page plus a per-day "≈ $" in Itinerary plus "Their share" on the People page, and they disagree with each other.

## Duplicated or competing workflows

1. **Adding an activity:** Calendar "+ Create" popover, "More options" full dialog, the Create ▾ split menu, "Add to [day]" in the Itinerary, "+ Add" in the Itinerary header, "+ Add a place" on the stop page, "Add to plan" from a search result, right-click on the map, "Add something" in Guides, Budget "+ Add expense", and "Unscheduled ideas +". That's **10+ entry points**, and their defaults differ (one defaults to 9–10am, another to All day).
2. **Generating an itinerary:** "✨ Generate itinerary" (Map panel), plan menu "Generate itinerary…", Calendar sidebar, Itinerary "✨ Generate", "✨ Plan days" on the stop page, "✨ Generate ideas" per day, Guides "Generate an itinerary", and the wizard checkbox (which did nothing).
3. **Editing stops:** "+ Add stop", "Edit stops", plan menu "Edit stops…", Calendar sidebar pencil, stop-page "Edit", and the wizard.
4. **Proposing changes:** Suggesting mode, then "Suggest something", "Start suggesting", "💡 Suggest for [day]" and "Suggest instead" in the event dialog, **versus** "Make my own version" / Compare versions / Duplicate plan.
5. **Search:** sidebar "Search your trip or any place (/)" opens a *different* command palette, the header ⌕, ⌘K and "/". The location field inside events is a third search.
6. **Switching person:** header avatar menu, Group "You are X", Calendar sidebar "Switch", the "Plan as Sam" toast and People card buttons.
7. **Hotels:** Map "Hotels" tab, the map 🏨 Hotels chip with price/stars/"The Edit"/"$250 credit"/"Points Boost" filters, the stop page's external links, the Hotel event type, and the 🛏 "Add as a stop" button.
8. **Export/share:** Share menu, "Export plan file" on the People page, Budget "Export CSV", Itinerary "Copy text" and "Print", Share "Copy itinerary as text" and "Print itinerary".

## Jargon and confusing terms

* **"Plan" means three things:** the trip ("New plan", "Delete plan", "Plan settings"), an activity ("34 plans", "No plans yet", "My plans" chip) and a version ("main plan"). The same objects are also called "trip", "event", "activity", "item" and "idea".
* **"Suggestions"** means both group proposals and auto-generated guide ideas ("No suggestions for these stops yet").
* **"Stop"** (for a city you sleep in) reads like a bus stop. "Add as a stop" with a bed icon looks like "set as hotel".
* **"Idea / Planned / Booked" plus "Optional"**: four overlapping certainty flags.
* **Hotel chips "The Edit", "$250 credit", "⚡ Points Boost", "Chase Travel 8x points"**: credit-card-programme jargon.
* **"Guide picks", "My picks", "★ Favorite", "👑 Make this the main plan"**: unclear, competing ranking concepts.
* **"Head start"**, **"Merge updates from a friend"**, **"Compare versions"**, **"Organizer"**.

## Too many choices at once

* Map view at first load: 6 nav tabs, Editing/Suggesting, identity, avatars, Undo, Redo, Search, Share, Help, the sidebar search, 4 panel tabs, 4 stat tiles, 3 stop actions, the suggestion card, 14 map chips and dropdowns, the satellite toggle, 4 map buttons and a 17-day strip. Roughly **45 targets** before reading any content (`S/01-landing.png`).
* The event form has 13 field groups (`S/14-more-options.png`).
* The calendar has 5 views and 8 type-filter chips.
* The "Add a person" form has 13 emojis, 10 colours and an Organizer checkbox just to name a friend.

## Unclear icons and affordances

* Undo/Redo (↶ ↷) and Search (⌕) are tiny, low-contrast glyphs. The "?" opens keyboard shortcuts only; there's no help content.
* **Keyboard shortcut conflicts:** "c" = Create event *and* Go to Calendar; "e" = Edit event *and* Plan settings (`S/70-help.png`).
* The "👥 Everyone" chip on an event is the RSVP control but looks like a static label.
* The header avatar stack (🐼🐯🦉 +1) is clickable but looks decorative.
* Coloured dots under the date strip (••, 🚄, 🚗) are unexplained. Orange dots above some days presumably mean suggestions.
* Map price bubbles ("$64") sit next to activity pins with no label saying they're hotels.
* Stat tiles ("7 stops", "0/7 hotels picked") look like buttons but aren't.

## Empty states

* **Good:** Group "Nothing to decide right now" (3-step explainer), Compare versions explainer, Unscheduled ideas copy, Itinerary "Nothing planned yet / Generate ideas".
* **Bad:** a new trip's Map shows the whole world. The Hotels section is only outbound links. The starter itinerary silently produces nothing. New cities get letter avatars, not photos.

## Bugs found along the way

1. Mobile: primary nav collapses to 0 width, so there's no way to switch tabs (`S/60-mobile-group.png`).
2. Map keeps the previous trip's viewport after switching trips (`S/63-mobile-logo.png`, `S/64-mobile-day3.png`).
3. The calendar mini-month shows the wrong month after a trip switch (`S/42-example-calendar.png`).
4. The sidebar search drops the first keystrokes when it opens the palette.
5. Rooms change silently when travelers change (`S/10-head-start.png`).
6. The wizard's "Generate a starter itinerary" produces nothing.
7. A Hotel-type event doesn't count as the stop's hotel (`S/25-trip-after-hotel.png`).
8. Budget per-person card and "Who pays what" disagree ($225 vs $450); the per-day chart ignores nights (`S/31-budget.png`).
9. RSVP "Can't make it" doesn't change the day total ("$240 for 4").
10. The suggester can accept their own suggestion.
11. Suggesting mode persists across identity switches.
12. The placeholder train block is unreadable: dark text on a dark stripe (`S/11-created-calendar.png`).
13. Wikipedia excerpts are garbled ("46 million, making it the ninth-most…", "8%) of Kyoto…") (`S/47-cant-make-it.png`).
14. The Itinerary day summary says "1 activity" when there are 2 items.
15. The suggestion title uses the new name ("Change teamLab Planets") instead of the thing being replaced.

---

## Top 15 problems, ranked by severity × frequency

| Rank | Problem | Sev (1–5) | Freq (1–5) | Score |
|---|---|---|---|---|
| 1 | Phone: main navigation invisible at 390px. The on-trip use case is broken. | 5 | 5 | 25 |
| 2 | No way to pick or record a hotel for any new city; "Hotel" events don't count; every "Pick a hotel" leads to external links. | 5 | 4 | 20 |
| 3 | Inviting is a JSON-file export/import/merge, hidden at the bottom of Group > People. "Share" doesn't mention inviting. "Sam joined" is a false message. | 5 | 4 | 20 |
| 4 | Cost per person shows contradictory numbers (travelers count vs people profiles; RSVPs ignored). | 4 | 5 | 20 |
| 5 | First screen is overloaded (~45 targets, someone else's trip, no "New trip" button). | 4 | 5 | 20 |
| 6 | "Plan" means trip, activity and version; "suggestion" means group proposal and auto idea. | 3 | 5 | 15 |
| 7 | Two competing change-proposal systems (Suggestions vs Versions); versions also clutter the trip list. | 4 | 3 | 12 |
| 8 | 10+ ways to add an activity, with inconsistent defaults and fields; the quick-add has no place search. | 3 | 4 | 12 |
| 9 | Guests start in Editing mode and anyone can Accept (including their own suggestion), so voting is bypassable. | 4 | 3 | 12 |
| 10 | Map doesn't fit the current trip (world view; stale viewport after a switch). | 3 | 4 | 12 |
| 11 | Hotel/booking chips ("The Edit", "$250 credit", "Points Boost", red "Chase Travel") are jargon and feel like ads. | 3 | 4 | 12 |
| 12 | The wizard's "Generate starter itinerary" silently does nothing and the toast blames the user. | 3 | 3 | 9 |
| 13 | No "Today" mode: on-trip users must find the date, and Directions is the 4th button below Edit. | 4 | 2 | 8 |
| 14 | Six destinations repeat the same stops, plans and counts (Guides ≈ Itinerary; Calendar ≈ Itinerary; five suggestion counters). | 2 | 4 | 8 |
| 15 | Keyboard shortcut collisions, tiny unlabeled header icons, "?" is shortcuts-only. | 2 | 3 | 6 |

---

## Inventory of controls, with verdicts

### Global header

| Control | Verdict | Reason |
|---|---|---|
| 🧭 Tripboard logo | Keep (go to trip home) | Expected behaviour; make it go to the trip overview. |
| Trip switcher ▾ (name, dates, people) | Keep | Needed for multiple trips. |
| — "New plan…" | Keep, rename "New trip" | Terminology. Also add a visible "+ New trip" button on the Trips list. |
| — "Import plan…" | Merge into Share/Join ("Open a shared trip") | Joining is one job. |
| — "Plan settings…" | Keep, as "Trip settings" | |
| — "Edit stops…" | Remove from menu | Duplicate of Trip > Cities. |
| — "Generate itinerary…" | Remove from menu | Keep one Generate entry point, per day or per city. |
| — "Duplicate plan" | Move to Trip settings | Rare. |
| — "Reset sample plan" | Move to Trip settings (sample only) | Rare. |
| — "Delete plan…" | Move to Trip settings | Rare and destructive. |
| — Version entries ("Dana's version…") | Remove from trip list | Versions belong inside a trip, not beside it. |
| Map tab | Merge: map becomes a panel inside "Plan", not a destination | Map is a view of the plan. |
| Calendar tab | Merge into "Plan" as a view toggle (List ↔ Calendar) | Same data as Itinerary. |
| Group tab | Keep, as "Group" (people + decisions) | Distinct job: decide together. |
| Itinerary tab | Keep, as the default "Plan" view | Best screen; has photos and a timeline. |
| Guides tab | Merge into each city section of Plan ("About Tokyo" expandable), plus Essentials in a menu | Duplicates the itinerary. |
| Budget tab | Keep, as "Money" | Distinct job (cost, split, settle up). |
| Editing / Suggesting toggle | Remove as a global mode. The role decides: organizers edit; others' changes become suggestions automatically, with an "Edit directly" override for organizers. | Hidden modes cause errors (guest edits, mode carry-over). |
| "You are X ▾" | Keep, but only once (header) | Duplicated in 3 places. |
| Avatar stack | Merge into "You are X" menu | Decorative and redundant. |
| Undo / Redo | Keep Undo as a toast action; move Redo to the keyboard | Low use as permanent header buttons. |
| ⌕ Search | Keep, as one search | Today there are 3–4. |
| Share | Keep, as "Invite & share" | Should lead with invite. |
| ? Help | Replace with "Help & shortcuts", plus a 3-step first-run tour | Shortcuts-only today. |

### Map screen (`S/01-landing.png`)

| Control | Verdict | Reason |
|---|---|---|
| Sidebar search box | Merge into global search | Opens a different palette and drops keystrokes. |
| Panel tabs Trip / Places / Hotels / Getting around | Remove; the panel becomes the Plan list | Duplicates Itinerary; Hotels is a dead end. |
| Stat tiles (stops/days/plans/hotels) | Replace with one line, "5 days · 2 cities · 1 of 2 hotels booked", that is clickable | Looks clickable but isn't. |
| + Add stop / Generate itinerary / Edit stops | Merge into one "Cities" edit inside Plan | 3 buttons for one job. |
| "5 open suggestions · Review" card | Keep (one place for "needs your vote") | Good, but make it the only counter. |
| Stop rows with photos | Keep | Visually helpful. |
| Transport rows between stops | Keep | Helpful. |
| Chips: My plans, Suggestions (+ person filter), Guide picks, Hotels | Collapse into one "Show ▾" menu | Too many toggles. |
| Hotel sort/price/stars/Free cancellation/The Edit/$250 credit/Points Boost/My picks | Move into a hotel picker sheet that opens only when choosing a hotel | Jargon; irrelevant 95% of the time. |
| Satellite, locate, zoom, compass | Keep (map standard) | |
| Bottom day strip | Keep, add a "Today" pill and a legend | Good navigation. |
| Collapse-panel handle | Keep | |
| Footer hints ("Right-click the map to add a place · / to search") | Move to Help | Clutter. |

### Calendar screen (`S/11-created-calendar.png`)

| Control | Verdict | Reason |
|---|---|---|
| Day / Week / Trip / Month / Agenda | Reduce to Day / Trip | Month and Agenda duplicate the Itinerary; Week ≈ Trip for short trips. |
| Trip start, ‹ › | Keep, and add Today | |
| + Create plus split ▾ | Keep one "+ Add" with place search in the quick popover | |
| ⋮ More calendar options | Move to a settings menu | |
| Mini-month | Remove | Duplicates the strip; showed the wrong month. |
| People list and Suggestions switch | Move to Group; keep a single "Show suggestions" toggle | |
| Stops checklist | Remove (filtering by city is rare) | Duplicate. |
| "Show" 8 type chips | Move to a filter menu | Rare. |
| Unscheduled ideas | Keep, rename "Ideas (no date yet)", place inside Plan | Useful bucket. |
| Generate itinerary button | Remove (one entry point) | Duplicate. |

### Group screen (`S/40-sam-group.png`)

| Control | Verdict | Reason |
|---|---|---|
| Needs your vote / Open / Yours / Decided | Keep | Clear. |
| Group by Person / Day / Newest | Keep Person; move the others to a sort menu | |
| Suggestion card (diff, quote, votes, comments) | Keep | Best pattern in the app. |
| Accept / Not now | Keep, but only organizers can Accept, and never on your own suggestion unless majority | Integrity. |
| 📅 Calendar / 🗺 Map links on the card | Merge into "Show in plan" | |
| Compare versions | Move to the trip menu as "Try an alternative route (advanced)", or remove | Competes with suggestions. |
| People | Keep | But put invite at the top, not the bottom. |
| Activity | Keep (low priority) | |
| "+ Suggest something" / "Start suggesting" | Merge into the Plan's "+ Add" (auto-suggests for non-organizers) | |

### Itinerary (`S/33-itinerary-new.png`, `S/67-mobile-itinerary.png`)

| Control | Verdict | Reason |
|---|---|---|
| Hero photos, city photos and blurbs, day cards, time rail, weather, cost per day | Keep (core of the new "Plan") | Visually helpful. |
| Left day rail | Keep (desktop); sticky day tabs (mobile) | |
| + Add / Generate / Copy text / Print | Keep + Add; move Copy and Print into Share | |
| "Read the guide →" | Expand inline instead | Removes the Guides tab. |
| Check-in / Check-out rows with "Pick a hotel" | Keep, but make Pick a hotel actually pick (in-app search plus "I've booked: name/address/confirmation") | Fixes the dead end. |
| "👥 Everyone" chip | Keep, but label it "Going? ✓ / ✕" | It's the RSVP control. |

### Guides

| Control | Verdict | Reason |
|---|---|---|
| City overview / Plan your visit links / Your plans here | Merge into the city section of Plan | Duplicates. |
| Essentials (checklist, phrases, SOS) | Keep as a menu item in the trip menu, or the Money/Prep area | Unique content. |

### Budget (`S/31-budget.png`)

| Control | Verdict | Reason |
|---|---|---|
| Total / Per person / Per day / Nights | Keep Total and Per person only, computed one way | Remove the contradiction. |
| "4 people, 3 rooms · Change" | Remove; derive from Group members | Single source of truth. |
| Who pays what | Keep | |
| Settle up | Keep | |
| Where the money goes (donut) and Spending per day | Keep the donut; make the per-day chart collapsible | |
| Checklist | Merge into Essentials | |
| Breakdown and All costs tables | Merge into one table | Duplicate. |
| Add expense, Export CSV | Keep Add; move CSV to Share | |

---

## What the app's core jobs actually are

1. **Lay out the route:** which cities, in which order, for how many nights.
2. **Fill each day:** places to go, meals and transport, with photos and a map.
3. **Decide together:** friends propose, vote and RSVP; the organizer accepts.
4. **Know the cost:** a single total and per person, then who owes whom.
5. **Use it on the trip:** today's plan, the hotel address, directions to the next place.

## Proposed information architecture (3 destinations)

```
[Trip ▾]   Plan    Group (2)    Money          [You: Sam ▾]  [Invite & share]
```

**1. Plan** (default; replaces Map, Calendar, Itinerary and Guides)
- Desktop: a split view with the photo itinerary on the left and the map on the right, synced. The map fits the trip and follows the selected day.
- Phone: the itinerary is full-screen, with a "Map" toggle button that swaps to the map.
- A **"Today" pill** auto-selects the current day during the trip. Each item has a big **Directions** button; today's hotel card is pinned at the top with address, check-in time and confirmation number.
- City headers: photo, an expandable "About" (was Guides), dates/nights, and the **Hotel slot** (search in-app, or "I booked: name + address + price"). It counts toward "hotels picked".
- One "+ Add" per day. It opens a quick sheet with place search first, a type icon and a time, and "More" for cost and notes. Non-organizers' adds become suggestions automatically and show dashed in their colour inline.
- View toggle: **List | Calendar** (Calendar = Day or Trip grid, for people who want time-blocking).
- Hotel price filters live only inside the hotel picker sheet.

**2. Group**
- **At the top:** "Invite friends", with the honest explanation and the export/merge buttons (until there is a server). The fake "joined" message goes away.
- **Needs your vote:** the existing suggestion cards. That's the only counter, and it's mirrored once as the tab badge.
- **People:** colours and roles. Only organizers can Accept.
- **Activity.**
- "Try a different route" (versions) moves to an advanced link here, not into the trip list.

**3. Money**
- One total and one per-person number. Both derive from Group members plus RSVPs.
- Who pays what, settle up, category donut, one cost table.

**Trip menu ▾:** switch trip, New trip, Open a shared trip (import), Trip settings (dates, rooms, duplicate, delete), Essentials (checklist, phrases, SOS).

**Removed:** the global Editing/Suggesting toggle (role-based instead), the map panel tabs, the mini-month, the Stops checkbox list, duplicate Generate buttons, duplicate search, the avatar stack, Guides as a destination, the Month and Agenda views, and the separate Budget checklist.

**First run:** open on a "Your trips" screen with "+ New trip" and "Look at an example trip". Don't drop new users into someone else's 17-day China plan. After the wizard, land on Plan with the map fitted to the new cities and city photos, the same as the example.
