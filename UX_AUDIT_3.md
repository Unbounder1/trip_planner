# UX Audit 3: first-time-user walkthrough

Method: real Chromium via Playwright. I acted as a first-time user who sees only the screen: I found things by their visible text or role and never read the source. Server mode ran on its own DATA_DIR (port 8792), with a separate browser context for each person. Local mode was opened from `file://`. "Today" was Dec 17 2026.
Screenshots: `/private/tmp/claude-501/s/676354305429/scratchpad/agent-q3/shots/NN_*.png` (numbers referenced below).

---

## 1. Maya, organizer (desktop 1440×900, server)

| Step | Actions | Expectation → Reality |
|---|---|---|
| Sign up | 4 (name, email, password, button) | Clean two-pane page (01). Landed on a friendly empty state with a single primary "+ New trip" (02). |
| Create the Lisbon + Porto trip, 5 days, 4 people | 10 (New trip, type Lisbon, pick, type Porto, pick, −1 night, date, +person ×2, Create trip) | Better than expected. Stops come with night steppers, there is a live summary ("Lisbon 2 nights → Porto 2 nights · May 14 – May 18") and the train between cities is added automatically (06, 07, 08). You set trip length by nights per stop, never as "5 days", but the summary line makes that clear. |
| Add activities | 3 each (click the "Add to Fri…" row, type, pick a suggestion), or 2 with Enter for free text | Excellent. Place autocomplete works, and "Dinner at Time Out Market 8pm" was parsed into 8pm with a food icon (09–11). Every add shows an Undo toast. |
| Put a cost on dinner | 3 (open item, type 30, close) | The header pill updated at once to "$30 per person" (12, 13). |
| Hotel for each city | 5 each (Choose a hotel, type, pick, price, Use this hotel) | Works, and the card then shows "$180/night · $720 for 2 rooms" (18). **Confusing:** the panel heading "Looking for hotels near Lisbon…" never stops "loading" (15, 16). It is really a "no catalog here, use Booking/Google" box. The section is also titled "Add the hotel you booked", but Maya only wanted to *choose* one. Hotel autocomplete isn't limited to the city: "The Yeatman" also offered Yeatman Road, Canada and La Lupa, UK (19). |
| Check cost per person | 1 (header pill) | Clear: total, each person, and where the money goes (20). |
| Invite | 2 (Invite, Copy) | Clear role dropdown ("Can suggest & vote" / "Can only view"), one sentence explaining it, and a toast saying "Paste it in a message to your friends" (21, 23). |
| Decide on suggestions | 2 (To decide → Accept / Not now) | Live without a reload: a "To decide 1" pill, Sam's presence avatar, and an inline suggestion card with Accept / Not now (44, 45). A changed stop shows a strikethrough diff of the dates (48). After accepting, Undo is offered and the panel shows "All caught up" (46). |

Maya's total to reach a useful shared plan (sign up, trip, 3 activities, 1 cost, 2 hotels, invite): **about 40 actions, with no dead ends.**

Maya's friction:
- The stuck-looking "Looking for hotels near Lisbon…" heading (16).
- The cost currency is USD for a trip in Portugal (12), and there is no visible way to change it at the point of entry.
- Jargon: "Sam wants to change the stop Lisbon", where the dates diff is the only clue that this means +1 night (48). "1 of 4 agree" counts the two placeholder travelers who haven't joined.
- Duplication: suggestions can be decided both inline in the day list and in the To decide panel. That is acceptable and consistent.

## 2. Sam, invited friend (phone 390×844, server)

| Step | Actions | Notes |
|---|---|---|
| Open invite and join | 4 | Good invite card: "Maya invited you to Lisbon & Porto … You'll be able to suggest changes and vote" (24). Sam lands straight in the plan (25). |
| Understand the plan in 10 s | 0 | Mostly passes: title, dates, the two stops with nights, hotel, day list. **But** the cost pill on mobile reads only "$460" with no "per person" label (26). The map's attribution bar ("OpenFreeMap © Open… from OpenStreetMap") floats over the bottom of the list on every mobile screen (26, 28, 47). |
| Suggest an activity | 3 | Very clear: a dashed "Suggested by you" card plus a "Sent to Maya for approval · View" toast (28). |
| Vote | 0 to 1 | Sam's own suggestion gets his 👍 automatically. Organizer edits apply directly, so there was nothing from anyone else for Sam to vote on in this flow. Voting only appears once a *third* person suggests something. |
| Mark himself out of a dinner | 2 (tap dinner, tap "You") | **Instant and clear:** the avatar greys out, the line changes to "≈ $90 for the group", a "You're out of Dinner… Undo" toast appears, the list shows a "You're out" chip, and Maya sees "Sam is out" live (30, 32, 48). The yellow note "Changes go to Maya for approval. Your RSVP is saved right away" explains the difference. Two small issues: the toast covers the avatar row he just tapped (30). The header pill then shows **$453**, the group *average*, while the Costs panel says Sam pays **$430** (31). That is misleading on a phone, where the pill has no label. |
| Make his own version | 4 (back, card ⋯, Duplicate, open) | **Not discoverable and broken.** Inside the trip, the ⋯ menu offers only Print / Calendar / Copy text / Export / Import / Leave (32). The organizer-only "Try another version" isn't available to Sam. The only route is Trips list → card ⋯ → Duplicate (35). The resulting copy is wrong (37, 38): Sam is put into *Maya's* seat (unicorn avatar, "Sam · You · Organizer"), there is a second "Sam (tiger) · Not joined yet", and Maya is gone. His pending suggestion arrives as "To decide 1". The dinner says "Sam is out" instead of "You're out". The header still says "Everything is saved and shared with your group". Nothing tells Sam that the copy is private. |
| Undo the copy | 3 | Works, but the dialog says it will be removed "for everyone on the trip" (41), which is scary and wrong for a private copy. After deleting, a spurious **"That trip isn't available"** error toast appears next to "Trip deleted · Undo" (42). |
| Feedback on declined suggestion | n/a | When Maya chose "Not now" on Sam's +1 night, the card just vanished from Sam's screen with no notice (50). |

Other: on the Trips list the non-owner card menu says "Delete trip…" but opens a correct "Leave this trip?" dialog. The label should say "Leave trip…" (35, 43). The mobile header has both a blue "+" and a big "+ New trip" tile, plus an unlabeled ⤓ icon for Import (34).

## 3. Pat, on the trip (phone, local mode, built-in example trip)

- Opens to "Your trips" with the Example Group Trip, a "5 to decide" badge and "2 versions" (60). 1 tap opens it (61).
- The date is outside the trip, so it shows "Trip starts in 11 days · Monday, December 28 · **Preview Day 1**". Pat expected a preview of what the app looks like *on* a travel day: today's next item, directions, the hotel. **Reality:** the button only scrolls to Day 1 (62, 63). Nothing explains how the app behaves during the trip. Pat can't tell whether a "Today" mode exists.
- During-trip basics are there: every item has a big **Directions** button (a Google Maps search even when there is no exact place) and a booked/not-booked toggle (64). There's a Map ↔ List toggle (66). But tapping an item always opens the full *edit* form. On the go, Pat wants a read card (address, hours, notes, Directions) with editing secondary.
- Ambiguity: the first train card shows two identical "**Book ↗**" buttons (61), so Pat can't tell which site each opens.
- No console errors in local mode.

## 4. Lee, viewer (phone, server)

- The invite card says "👁 You'll be able to view the plan", but Lee still has to create an account to look (51). **"Not now" sends Lee to the generic sign-up page** and the invite context is gone (52). Re-opening the same invite link in that tab *still* shows the generic page until a manual reload (53). That's a dead end.
- After joining, the editing affordances are hidden (no add rows, no +Stop, no night steppers), which is good. But the only sign of view-only status is a small 👁 icon at the top right. Tapping it shows the toast "You can only view this trip" (56). There is no banner.
- **Regression:** in viewer mode the city header cards (Lisbon / Porto with their date ranges) are missing completely. The Porto hotel card appears right after the train with no city heading (54, 55).
- **Broken:** tapping an activity opens the *full editable form* with the yellow note "Changes to the plan go to Maya for approval" (57). Lee typed a cost of $25 and closed the form. He then saw a "Suggested by you · The cost $25 pp…" card and a **"Sent to Maya for approval"** toast, right next to "You can only view this trip" (59). Nothing reached the server: Maya had no To decide item, and Lee's card vanished on reload. The UI tells Lee something false.

## Console / network

- On every server-mode page load: `401 (Unauthorized)` on `GET /api/me` before sign-in. It's expected, but it's logged as a console error.
- Repeated MapLibre warning: `Expected value to be of type number, but found null instead.` (all server contexts).
- WebGL "GPU stall due to ReadPixels" performance warnings (headless, harmless).
- No uncaught page errors. Local mode: clean.

---

## Overall "simple to adopt" score: **7.5 / 10**

The organizer's core loop is genuinely excellent: create a trip with stops, add activities with natural-language times, pick hotels, see cost per person, invite, approve suggestions. It works with no dead ends, has Undo everywhere, and updates live across people. A non-technical friend can join and suggest in under a minute. The score is held back by the secondary roles. The viewer flow is misleading and partly broken, "make my own version" is hidden and produces a corrupted copy, and on mobile a few labels and overlays undermine the "understand it in 10 seconds" promise.

## Top remaining problems (ranked) and concrete fixes

1. **Viewers can "edit" and get a fake "Sent to Maya for approval"** (57, 59). Fix: for a view-only role, open items as a read-only card (no inputs, no Delete, no approval note), and never create local suggestions or show the "Sent…" toast.
2. **Duplicate by a non-organizer corrupts identities** (38). The copier takes the organizer's seat, a duplicate of themselves appears as "Not joined yet", the organizer disappears, and pending suggestions carry over. Fix: in a copy, keep the copier's own traveler seat as "You · Organizer", keep the other travelers as un-joined placeholders, and drop pending suggestions. Title it "Sam's version of Lisbon & Porto" and show a one-line "Only you can see this copy" note. The delete dialog should then say "only your copy".
3. **"Make my own version" isn't discoverable for members** (32). Fix: put the same "Try another version" item in the in-trip ⋯ menu for everyone. For members it should create the private copy described in #2.
4. **Viewer onboarding dead end** (52, 53). Fix: let view-only links open the plan read-only without an account (or make "Not now" do exactly that), and make the `#/join/…` route re-render on hash change.
5. **Viewer mode hides the city headers** (54, 55). Fix: render the city hero (name and dates) for viewers and hide only the night stepper and ⋯.
6. **The mobile cost pill is unlabeled and shows the group average** (26, 31). Fix: label it on mobile ("$430 you") and show *your* share. The average belongs in the Costs panel.
7. **The map attribution bar overlaps the list on mobile** (26, 28, 47, 59). Fix: show the attribution only in map view, or collapse it to the (i) button while the list is showing.
8. **The hotel panel looks stuck** (16). Fix: replace "Looking for hotels near Lisbon…" with "Find a hotel on Booking.com or Google Hotels (dates and 4 guests filled in), then add it below". Rename "Add the hotel you booked" to "Add a hotel (booked or not)". Bias hotel autocomplete to the stop's city.
9. **A spurious "That trip isn't available" toast after deleting a trip** (42). Fix: don't navigate to or fetch the deleted plan after deletion.
10. **Silent decline**: Sam isn't told when Maya picks "Not now" (50). Fix: a brief toast or inline note for the suggester, such as "Maya kept 2 nights in Lisbon".
11. **"Preview Day 1" only scrolls** (62). Fix: open the actual on-trip "Today" view for Day 1 (next item, Directions, tonight's hotel) with a "Preview: this is what you'll see on May 14" banner.
12. **Small wording and label issues:** "Sam wants to change the stop Lisbon" should read "Sam wants 3 nights in Lisbon (+1)". "1 of 4 agree" should count only joined people. The two identical "Book ↗" buttons should be named after their sites (61). The non-owner card menu should say "Leave trip…" rather than "Delete trip…" (35). The cost currency defaults to USD for Portugal (12). The password inputs aren't exposed as labelled fields (the "Password" label isn't associated with its input).

## What's excellent

- Trip creation in one drawer: stops with night steppers, automatic travel legs, and a live summary line.
- Adding to a day: one inline row with place autocomplete and natural-language times ("8pm" is parsed, a food icon is inferred).
- Undo toasts on every change. Saved/presence indicators. Updates propagate live between people with no reload.
- Suggestions: clear dashed "Suggested by" cards, a strikethrough diff for changes, Accept / Not now both inline and in one To decide panel, and an "All caught up" state.
- "I'm out" works in one tap with instant, visible effects on group totals and per-person costs.
- Cost panel: total, each person with reasons ("Pays $30 less: skipping Dinner…"), and a breakdown of where the money goes.
- Invite: one dropdown, one Copy, and a plain-language explanation of each role. The invite landing card shows who invited you, to what, and what you'll be able to do.
