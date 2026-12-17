# UX Audit 6: first-time-user walkthrough

Method: real Chromium through Playwright. I used only what is visible on screen and did not read any source. There were four personas. Three used a fresh server (port 8795, empty data dir, separate browser context and X-Forwarded-For IP per person). Pat used local file mode with the example trip. Screenshots are in `/private/tmp/claude-501/s/676354305429/scratchpad/agent-q6/` (paths below are relative to it).

> Harness note: the first Maya context sent `X-Forwarded-For` to every origin. That made Wikipedia and OpenFreeMap fail CORS (blank photos, empty map). This was a test artifact. All later contexts sent the header only to localhost, and photos and maps loaded normally. It is not counted as an app problem.

---

## 1. Maya, organizer (desktop 1440×900, server)

| Step | Actions | Notes |
|---|---|---|
| Sign up (name, email, password, button) | 4 | Lands on an empty state with **+ New trip / Explore an example trip**. Clear. |
| Create trip: Kyoto ↵, Osaka ↵, nights −/−, date, people +, Create | 8 (+2 to fix a mistake, see P1) | Live summary "Kyoto 2 nights → Osaka 1 night · Jan 2 – Jan 5, 2027" is excellent. |
| Add activity (click "Add to Sat…", type, pick/↵) | 3 each | ↵ picks the matching place ("Kinkaku-ji") but keeps free text ("Dinner in Gion"). Undo toast. Very good. |
| Set cost + time on an item (open, cost, time, close) | 4 | Header immediately shows "¥6,000 your share". |
| Hotel per stop (Choose a hotel, type, pick, price, Use this hotel) | 5 | Booking.com and Google Hotels links have dates and guest count prefilled. Rooms stepper. Correct ¥ maths. |
| Invite, editable link (Invite, Copy) | 2 | "Link copied. Paste it in a message to your friends." |
| Invite, view-only link (switch dropdown, Copy) | +2 | The explanation text changes with the role. Clear. |
| See costs (click "¥62,000 your share") | 1 | Total, per person, each person, by category, "Who paid? · Settle up". Numbers checked correct (¥186,000 / 3). |
| Decide suggestions (To decide → Accept / Not now) | 2 per decision, or 1 inline | Sam's version change is labelled "From my version 'Sam's version'". Vote tally "1 of 3 agree". Undo toast. "All caught up 🎉". |

Expectation and reality: everything Maya wanted was where she looked first. The only stumble was P1.

## 2. Sam, friend (phone 390×844, server)

| Step | Actions | Notes |
|---|---|---|
| Join via link (name, email, password, "Create account & join") | 4 | The card says "Maya invited you to Kyoto & Osaka… ✏️ You'll be able to suggest changes and vote." |
| Suggest an activity (tap Add, type, ↵) | 3 | Dashed "Suggested by you" card with 👍 1 and the toast "Sent to Maya for approval". |
| Vote | 0–1 | Your own suggestion is auto-👍. 👍/👎 appear on every suggestion card. There were no other people's suggestions to vote on in this run. |
| Mark himself out of dinner (tap item, tap "You", close) | 3 | The yellow banner "Changes go to Maya for approval. Whether you're going is saved right away" removes all doubt. "You're out" pill. His share drops from ¥62,000 to ¥56,000. |
| Make own version (⋯, Try another version, Create) | 3 | The plain-language confirm explains "Only you can see your version." A purple banner follows, with Compare, Back to main trip and Suggest these changes to Maya. |
| Edit in version | 3 | |
| Compare | 1 | Side-by-side: share, nights, "1 new activity", the days that differ. |
| Send version changes | 1 | "Sent 1 suggestion to Maya". Sending again shows "Already sent to Maya" (no duplicates). |
| Go back (close, Back to main trip) | 2 | The main trip shows his pending suggestion. |

## 3. Lee, view-only (phone, server, no account)

| Step | Actions | Notes |
|---|---|---|
| Open view-only link → "View the trip" (No account needed) | 1 | Read-only trip with the banner "You can view this trip. Only the people planning it can make changes". The bottom bar reads "View only · Save to my trips". Item sheets are read-only (Directions, Who's going). |
| Reopen the site root later | 0 | Goes straight back into the trip. |

## 4. Pat, during the trip (phone, local example trip)

- The visible way in is **Preview Day 1** ("This is what you'll see on Monday, December 28"). It shows the Today card: the 8am train with **Directions**, "Then: bus or taxi…", and "Tonight: no hotel chosen → Choose". Exit preview / See day are one tap each.
- Preview only covers Day 1, so I faked `App.today = '2027-01-04'` to check mid-trip. The trip opens on **Today · Day 8 · Hong Kong** with the first stop and Directions (opens Google Maps directions in a new tab), then "Then: Central", tonight's hotel, and "Earlier days (7)" collapsed. **Map** (1 tap) shows today's numbered route.
- Actions: open the trip (1), then Directions (1) or Map (1). This is the best part of the app.

---

## Remaining real problems (ranked)

1. **P1: a stale autocomplete list stays open in New trip, and the next click adds a stop you didn't ask for.** After typing "Osaka" and pressing Enter, the Osaka stop is added but the "Osaka / Osaka Prefecture / Osaka Castle…" list stays open under the now-empty input. It covers "When do you leave?" and "How many people?". Clicking where the date label should be picked "Osaka Prefecture" as a third stop (2 nights), which made the trip 7 nights. The user has to notice it and remove it. (`m05.png`, `m05b.png`, `m05c.png`)
2. **P2: the suggester never learns the outcome.** Maya chose "Not now" on Sam's Nishiki Market suggestion. On Sam's phone it simply disappeared, even after a reload. He gets no "Maya passed on this" and has no "To decide / recently decided" view of his own. Accepted items just appear as normal items. (`s16.png`, `s17.png`)
3. **P3: untimed items sort after timed ones.** On Day 1, "7pm Dinner in Gion" is listed above "Any time · Fushimi Inari-taisha". It reads like dinner first, shrine after. (`m17.png`)
4. **P4: the hotel price placeholder is "120" in ¥.** "Price per night (optional, per room) ¥ 120" is a dollar-scale hint in a yen trip. (`m18.png`)
5. **P5: the default intercity leg is "Drive · Kyoto → Osaka".** Most people would take the train in Japan. It is a one-tap fix, but the mode picker has emoji-only buttons with no labels (🚆/🚇/🚌 are easy to confuse). (`m40.png`)
6. **P6: small dead taps.**
   - View-only Lee's top-left "‹" does nothing: the root sends him straight back to the trip (`l05.png`).
   - Sam tapping the avatar strip does nothing (`s18.png`).
7. **P7 (low): the Compare dialog's "Suggest these changes to Maya" stays a live primary button after sending.** It is guarded by an "Already sent" toast, so no harm is done. (`s14.png`)

Cosmetic only:
- The note on the version-sourced suggestion has nested quotes: “From my version “Sam's version””.
- The floating "Map" pill covers part of a row's text on the phone.
- The version banner takes about 200px of a phone screen.

## Console

- Every server-mode page load logs one `401 (Unauthorized)`. It appears to be the session probe and is not user-visible.
- Repeated map-library warnings: "Expected value to be of type number, but found null instead".
- No uncaught page errors and no failed app requests in any persona.

## Duplication and jargon

- Duplication: none of note. On Lee's invite card, "View the trip" and "Not now" sit near each other, but the primary action is obvious.
- Jargon: none. "Version", "Suggest", "To decide", "I'm out" and "Not booked" are all plain language.

## What's excellent

- Trip creation in one panel with a live one-line summary. Smart ↵ that picks a place or keeps free text. Undo toasts everywhere.
- Per-person costs that react immediately to "I'm out". Hotel rows do the room maths. Booking links come prefilled.
- The invite links explain their own role. View-only needs zero accounts. The site root remembers the trip.
- The suggestion and approval loop is very clear: the approval banner in item sheets, vote tallies, "To decide" with "All caught up".
- Personal versions with plain-language guardrails, a side-by-side compare, and one-tap send with dedupe.
- The on-trip Today card (Directions, Then, Tonight, Earlier days collapsed) plus the day map. It answers "what now?" in one glance.

## Overall "simple to adopt" score: **8.5 / 10**

Every core job took 1–5 obvious actions on both desktop and phone, with no dead ends in the main flows and no errors. Points come off for:
- P1, the only thing that actually produced a wrong trip.
- P2, collaborators are left guessing about their suggestions.
- A handful of small paper cuts (sort order, ¥ placeholder, Drive default).
