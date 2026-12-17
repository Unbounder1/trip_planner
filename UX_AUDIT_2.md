# Tripboard: first-time-user usability walkthrough (audit 2)

Method: a real Chromium browser driven by Playwright, used the way a person would (visible text and roles, a screenshot read before every step). I did not read the source code or the docs. Server mode ran on a fresh data directory (`PORT=8791`). Local mode was `file://…/index.html`. Date: 2026-12-17.
Screenshots are in `/private/tmp/claude-501/s/676354305429/scratchpad/agent-q2/shots/` (the names below are relative to that folder).

---

## Persona 1: Maya, organizer (desktop 1440×900, server mode)

| # | Step | Expected | Reality | Actions |
|---|------|----------|---------|---------|
| 1 | Landing (`m01_landing`) | Sign-up form | Clean split card with name, email and password. The photo column is taller than the viewport, so the card is cut off at the bottom. All the photos are of China (Hong Kong, Harbin and others), which looks odd for a generic product. A **401 shows as a console error** on first load. | 0 |
| 2 | Sign up (`m02_after_signup`) | Get to the app | Works first time. Empty state: "Plan a trip together", **+ New trip** and "Explore an example trip". Very clear. | 4 |
| 3 | New trip sheet (`m03_newtrip`) | Where, when, who | Excellent. Three questions, no trip-name field, the date defaults to tomorrow and the people count is a stepper. | 1 |
| 4 | Add Tokyo and Kyoto (`m04`–`m07`) | City search | The autocomplete lists **"Tokyo / Japan" and "Tōkyō / Tokyo, 東京都"** as separate rows, and the same for Kyoto (also "Kyōto" twice). That is mildly confusing. The first stop gets 3 nights by default and the second 2. Enter adds the stop, as the hint says. | 4 |
| 5 | Make it 5 days (`m08`) | Set length | You edit **nights** rather than days, so "5 days" means working out 2+2 nights. The summary line ("Tokyo 2 nights → Kyoto 2 nights · Apr 2 – Apr 6") makes this OK. | 1 |
| 6 | Date and 4 people, then Create (`m09`) | Trip page | Works. You get the trip page with a map, the stop cards, days with "Nothing planned yet", and an automatic **Train · Tokyo → Kyoto** card. The Tokyo hero and its chip are **plain blue with no photo for about a second** (`m09_trip_created`). The map first renders a crude low-detail coastline. | 4 |
| 7 | Add activity on Day 1 (`m11`–`m13`) | Type and pick | Inline "Add to Fri, Apr 2…" box with place suggestions and an Undo toast. Very fast. The suggestions include **"Riad Senso, Morocco"**. | 3 |
| 8 | Add teamLab on Day 2, then open it and set the cost and time (`m14`–`m17`) | Item editor | Side sheet with Day, Time, Place, Cost (per person or total), "Who's going" and Notes. It saves automatically, with no Save button. **Cost is fixed to USD** for a Japan trip. After closing the sheet a **"$25 per person" pill appears in the header**. Nothing showed cost before that point, so the feature can't be found until you happen to enter a price. | 7 |
| 9 | Choose a hotel (`m18`–`m21`) | Hotel list | "**No hotel list for Tokyo yet**" (same for Kyoto), yet the Price/Rating/Closest sort and the "Any price" filter are still shown over an empty list. "Add your own hotel" asks for **Name** and then **"Where is it?"**, and you type the same hotel name twice. After choosing, the card reads "**$180/night · $360 total**" while Costs counts the hotel at **$720**, because it is 2 rooms. The card's "total" is wrong or misleading. | 7 |
| 10 | Check cost per person (`m22`) | Breakdown | Excellent: trip total, per person, one row per traveler, and a "Where it goes" bar chart. | 1 |
| 11 | Invite (`m23`–`m24`) | Share link | The People sheet works: Copy gives a "Link copied. Paste it in a message…" toast. But it has **two overlapping permission controls**. One is a link dropdown, "**Can edit / Can view**". The other is "**Who can change the trip?** Organizers approve changes / Everyone can edit". With "Can edit" plus "Organizers approve", the helper text says invitees "can add ideas and vote; organizers approve changes", which contradicts "Can edit". Placeholder people show as "Traveler 2/3/4" with **T2/T3/T4** avatars. | 2 |
| 12 | See Sam's suggestion live (`m25`) | Notification | Works well. A "**To decide 1**" pill appears, Sam's frog avatar shows as online, T2 becomes Sam, and the suggestion appears inline with 👍/👎 and **Not now / Accept**. The suggestion box is **red and dashed, which reads as an error**. | 0 |
| 13 | Add a dinner (`m26`–`m27`) | Free text | Typing "Dinner at Gonpachi" suggests restaurants in **Vermont, Georgia, Vietnam and the Netherlands**. The search isn't biased to the stop's city. Enter adds it as free text with a 🍜 icon, which is good. | 3 |
| 14 | Decide (`m29`–`m32`) | Accept | You can decide from the "To decide" sheet (with the vote tally, "1 of 4 agree" and comments) **or** inline. The same decision appears in two places, with Accept in green inline and in blue in the sheet. Accept applies the change with Undo, and the cost goes to $455 pp. | 3 |
| 15 | Guide (`m33`) | "Ideas nearby" | The card says "Ideas nearby", but you get a Wikipedia blurb, three external links and **another "Add something to Tokyo" box**. That is a third way to add things, and it isn't clear which day an item lands on. | 1 |

**Maya total: about 40 actions** to sign up, create a 2-city trip, add 3 items (one with cost and time), add a hotel, invite, check cost and accept 2 suggestions. That's a good count. The friction is in the hotel step and the invite permissions.

---

## Persona 2: Sam, invited friend (phone 390×844, server mode)

| # | Step | Reality | Actions |
|---|------|---------|---------|
| 1 | Open the invite link (`s01`) | A nice card: "Maya invited you to **Tokyo & Kyoto**, Apr 2 – Apr 6, 2027 · with Maya". It says "**You'll be able to add ideas, vote and edit together**", which contradicts the approval mode. **He can't see the plan without creating an account and password.** | 0 |
| 2 | Create account and join (`s02`) | He lands straight on the plan, which is good. There's **no "You joined Maya's trip" welcome**. Understanding the plan in 10 seconds is about **70% there**: two city chips, a hero photo, the hotel, then the days. But the phone header drops the dates and traveler count, and he can't see who is coming. The people/Invite pill is **squeezed into an empty 10-px-wide sliver** (the empty rounded rectangle beside $205). That is a layout bug. The saved state is a bare "✓". The **map attribution bar floats over the content** at the bottom and collides with the Map button. | 4 |
| 3 | Suggest Shibuya Sky (`s03`–`s04`) | Inline add, then "Sam suggests adding Shibuya Sky" with an automatic 👍1 and a toast: "**Sent to Maya for approval · View**". Nothing told him beforehand that this would be a suggestion and not a direct add, but the toast explains it. Good. | 3 |
| 4 | Say he can't make the dinner (`s06`–`s12`) | He opens the meal. A yellow banner says "Your changes go to Maya for approval. **Each change … is sent as a suggestion**". Under "Who's going (tap to say you're out)" he taps **You**. **Nothing visibly changes**, so he taps again, and again. A request goes out each time, but **his own sheet keeps showing him as going** (the hidden title stays "Sam is going"). Maya's screen meanwhile showed "**Sam is out**" after the odd-numbered taps, so this was **applied directly, not as a suggestion**, which contradicts the banner. Sam only sees "**You're out**" after a page reload. **The RSVP UI doesn't refresh for the person tapping.** | 3–4 (should be 2) |
| 5 | Vote on something | The only things he can vote on are pending suggestions, and his own are auto-👍. There's no way to compare two hotel options or poll the group ("Tokyo hotel: A or B?"). He suggested a Kyoto hotel through "Add your own hotel" (`s19`–`s21`; "Suggested Hotel Kanra Kyoto. Maya will decide."). | 5 |
| 6 | Explore ⋯ menu (`s13`) | A **traveler** sees **Rename & dates**, **Try another version**, Print, Add to calendar, Copy as text, Export file, Import trip and **Delete trip**. Tapping "**Try another version**" **at once forks the trip into "Sam's version"** (`s14`). The only notice is a toast ("You're editing 'Sam's version'. The main trip is unchanged."). After that there's no banner, no way back and no "propose this version". His pending Shibuya suggestion vanished from view. Going back to the trip list (`s16`), **Sam's version isn't listed anywhere**, so it's orphaned. | 3 |
| 7 | Map (`s22`) | Works. The pending suggestion shows as a dashed "S" pin that covers the Tokyo pin. The attribution bar overlaps the "List" button. | 2 |

**Sam total: about 20 actions.** The core flow is quick (join, then suggest in 7 taps), but the RSVP bug and the fork trap are serious.

Maya then saw both suggestions live and accepted them in 2 clicks (`m30`–`m32`). That part works well.

---

## Persona 3: Pat, on the trip (phone 390×844, local mode, example trip)

| # | Step | Reality |
|---|------|---------|
| 1 | Home (`p01`) | "Example Group Trip", Dec 28 – Jan 13, 16 nights, a "**5 to decide**" badge in red, 5 travelers. It's there with no setup, which is great. There's also **New trip twice** (the dashed card and the blue + in the header). |
| 2 | Open on the real date, Dec 17, 11 days before the trip (`p02`) | **No countdown and no "next up"**: just the plan from day 1. On a phone the title is truncated to "**Exa…**" because To decide, the cost and the empty people pill crowd the header. The first train has **two identical "Book ↗" buttons**. |
| 3 | Simulated date of Jan 3 (`p05`) | (I overrode `Date`, because the app has **no way to preview "today" unless the clock falls inside the trip**.) A blue "**Today · Day 7 · Sun, Jan 3 · Hong Kong**" card appears at the top with the current item (train Guangzhou South → West Kowloon), **Directions** (opens Google Maps to the station, which works), "Then: Tsim Sha Tsui promenade" and "Tonight: No hotel chosen · Choose". This is a very good concept. |
| 4 | Below the Today card | The **whole trip from Dec 28 is still listed under it**. Past days aren't collapsed, so Pat scrolls past 6 finished days. |
| 5 | "See day" (`p06`–`p07`) | It **overshoots**: the Day 7 header (with its "Today" tag) lands **under the sticky city chips**, and Pat starts mid-day. The Hong Kong hero image is the **HK flag** and not a photo. "Any time" sits next to every item, even ones with a natural order. |
| 6 | To decide mid-trip (`p08`) | All 5 items still say "**Needs your decision**", including changes for **Dec 30 and Jan 1, which are already past**. Stale decisions should expire or collapse. "Backup plan → In the plan" is jargon. |

---

## Console and technical notes
- Every unauthenticated load logs a `401 (Unauthorized)` console error. It's expected, but noisy.
- Repeated map warnings: `Expected value to be of type number, but found null instead.` and WebGL "GPU stall due to ReadPixels".
- Hero and chip images load late, so the first frame is a flat colour.
- I saw no JS exceptions or broken requests.

---

## Overall score: **7 / 10 for "simple to adopt"**

The organizer flow is close to a 9, and costs and live suggestions are excellent. The score drops because of the invited-friend experience on a phone (broken RSVP feedback, the hidden fork trap, the crushed people pill, contradictory permission wording) and the on-trip view (no collapse of past days, stale decisions).

## Top 10 remaining problems (ranked by severity × frequency)

1. **The RSVP ("tap to say you're out") gives no feedback to the person tapping.** The state only changes after a reload, so people tap repeatedly and toggle in and out. *Fix:* update optimistically on tap (greyed avatar, "You're out" chip, toast "Maya will see you're skipping this · Undo"), and re-render the open sheet from the server echo.
2. **"Try another version" forks the trip in one tap with no way back, and the fork can't be found afterwards.** *Fix:* remove it from the travelers' menu (suggestions already cover the need), or confirm first and then show a persistent banner ("You're in Sam's version · Back to main trip · Propose to Maya"). List versions under the parent trip.
3. **The permission model is described three different ways** ("Can edit/Can view" link dropdown, "Who can change the trip?" radios, and "add ideas, vote and edit together" on the invite card), and the item banner says RSVPs are suggestions when they aren't. *Fix:* one control, "Friends can: ○ Suggest (you approve) ○ Edit directly ○ Only view". Generate all the copy from that one setting.
4. **The phone header drops the people/Invite pill** (it renders as a 10-px empty sliver) and truncates the trip name ("Exa…"). Travelers can't see who is coming. *Fix:* on narrow screens, collapse To decide, cost and people into a single row under the title, or move People into the ⋯ menu and show stacked avatars.
5. **The hotel step ends at "No hotel list for Tokyo yet"** for common cities, with sort and filter chips over an empty list, and "Add your own hotel" makes you type the name twice. *Fix:* hide sort and filter when the list is empty, and make "Where is it?" the single field (pick a place and it fills the name).
6. **The hotel card's "$360 total" disagrees with the cost sheet's $720** (the card ignores rooms). *Fix:* show "$180/night × 2 rooms · $720 total" on the card.
7. **Place search isn't biased to the stop's city** (dinner in Tokyo suggests Vermont, Georgia and Vietnam; "Senso" suggests Morocco). Cities are duplicated in the trip wizard (Tokyo / Tōkyō). *Fix:* send the stop's bounding box or near-point, de-duplicate by place, and prefer city results in the wizard.
8. **The on-trip view doesn't hide the past.** Past days stay expanded, "See day" lands under the sticky chips, decisions about past dates stay open, and there's no "today" preview or countdown outside the trip dates. *Fix:* during the trip, collapse past days to a single "Days 1–6 ✓" line, offset the scroll by the sticky header height, auto-archive suggestions whose date has passed, and before the trip show "Starts in 11 days" with the first item.
9. **Suggestions are drawn in red with a dashed border, which reads as an error.** The same decision appears both inline and in the sheet, with different button colours. *Fix:* use a neutral or amber "pending" style and keep one Accept style.
10. **There are several competing ways to add things** (the inline day box, the Guide's "Add something to Tokyo", "+ Stop", New trip in two places), and the cost feature stays hidden until a price is entered. "Guide · Ideas nearby" mostly gives external links. *Fix:* keep the inline day box as the only add box (the Guide can offer "Add to Day N" buttons), show "$0 · add prices" in the header from the start, and rename Guide to "About Tokyo" unless it gives real suggestions. Also make the cost currency selectable (it's fixed to USD on a Japan trip).

Minor: two identical "Book ↗" buttons on the train card; the HK flag used as the hero image; "Any time" on every item; T2/T3/T4 placeholder avatars; no welcome after joining; the map attribution bar overlaps the Map/List button on phones; a console 401 on every logged-out load.

## What's already excellent
- **The New trip sheet**: three questions, multi-stop with nights steppers, a live summary line, automatic train cards between stops and no trip-name field. About 10 actions to a real 2-city itinerary.
- **The inline "Add to <day>…" box**: place autocomplete, free text with category icons (🍜), and an Undo toast every time.
- **The Costs sheet**: trip total, per-person rows and a "Where it goes" breakdown. The header cost pill updates live.
- **Real-time collaboration**: presence avatar, the "To decide N" pill, inline suggestions with votes and comments, and Accept/Not now with Undo. Maya saw Sam's actions in about a second without reloading.
- **The invite card**: personalised ("Maya invited you to Tokyo & Kyoto · Apr 2 – Apr 6"), and one step lands him on the plan.
- **The Today card** (when dates match): the current item, Directions, "Then: …" and tonight's hotel. Exactly what someone needs on the trip.
- The example trip is rich and built in, and the accessible labels are excellent ("One night fewer in Tokyo", "Account: Sam", "Everything is saved and shared with your group").
