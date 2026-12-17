# UX audit 4: first-time-user walkthrough

Method: a real headless Chromium driven by Playwright. Elements were found by their visible text, role or placeholder. No source code or .md files were read. Server mode used a fresh data folder on port 8793. Each person had a separate browser profile and their own `X-Forwarded-For`. Local mode used `file://…/index.html`. Screenshots are in `/private/tmp/claude-501/s/676354305429/scratchpad/agent-q4/shots/` (the paths below are relative to that folder).

Test-harness note: my first run sent `X-Forwarded-For` to every host. That caused CORS errors from Wikipedia and the map tiles. Those errors came from my setup, not the app. After the header was limited to the app's own origin they went away, and they are not counted below.

---

## 1. Maya, organizer (desktop 1366×850, server)

| Step | Actions | Expectation vs reality |
|---|---|---|
| Sign up | 4 (name, email, password, submit) | The form is open on "Create account" by default, which was the right call. No surprises. `maya-01-landing.png` |
| Empty state | 0 | "Plan a trip together" with **New trip** and **Explore an example trip**. Obvious what to do. `maya-02-after-signup.png` |
| Create a 6-day Seoul + Busan trip for 3 | 6 (New trip, type Seoul + Enter, type Busan + Enter, date, + person, Create) | Very good. Each stop gets its own nights stepper, and the summary line "Seoul 3 nights → Busan 2 nights · Mar 10 – Mar 15" confirms the 6 days before you commit. Travel between stops is added for you (a Seoul→Busan train card with Rome2rio/Trip.com links). `maya-06-two-stops.png`, `maya-09-trip-full.png` |
| Add activities | 2 each (click "Add to Wed…", type + Enter or pick) | Fast and forgiving. Place search fills in the address, and free text ("Myeongdong street food dinner") gets an emoji. An Undo toast appears after each add. `maya-11-add-typed.png`, `maya-13-several.png` |
| Time + cost on an activity | 4 (open, time, cost, close) | Cost updates the header ("₩3,000 your share") straight away. **Confusion:** the field is labelled **"Cost (USD)"** but the prefix is **₩** and totals show ₩. `maya-16-cost-entered.png` |
| Hotel | 5 (Choose a hotel, type, pick, price, Use this hotel) | There is no built-in list for Seoul, but the panel says so and offers Booking.com and Google Hotels links with dates and guests filled in. Rooms defaults to 2 for 3 travelers, which is sensible. The per-night price placeholder is "120" next to ₩, which looks odd. The math was correct (₩180,000 × 3 nights × 2 rooms). `maya-19-hotel-picker.png`, `maya-22-hotel-set.png` |
| Invite | 2 (Invite, Copy); view-only link +1 (change the dropdown) | One panel holds the link, a "Can suggest & vote" / "Can only view" dropdown, a one-line explanation of each, the people list and the approval toggle. Clear. `maya-23-invite.png`, `maya-24-viewonly-link.png` |
| See costs | 1 | Trip total, per person, each person, where the money goes, a "No hotel price yet for Busan" warning, and Who paid / Settle up. Excellent. `maya-30-costs.png`, `maya-32-settle.png` |
| Decide on a suggestion | 1 (inline Accept) or 2 (To decide → Accept) | A yellow **To decide 1** chip appears in the header. The suggestion also shows inline on the day with 👍/👎, Not now and Accept. After accepting: "All caught up" and an Undo. `maya-25-maya-sees.png`, `maya-26-suggestion-inline.png`, `maya-28-accepted.png` |

About 30 actions from nothing to a costed, shared plan with a hotel. No dead ends.

## 2. Sam, friend (phone 390×844, server)

| Step | Actions | Notes |
|---|---|---|
| Join | 4 (name, email, password, "Create account & join") | The invite card says who invited him, the trip, the dates, and what he can do ("You'll be able to suggest changes and vote"). He takes over the "Traveler 2" slot automatically. `sam-01-join-link.png`, `sam-02-joined.png` |
| Suggest | 2 (tap "Add to Fri…", type + Enter) | It becomes a dashed "Suggested by you" card, auto-👍, with the toast "Sent to Maya for approval". `sam-04-after-suggest.png` |
| Vote | 0–1 | His own suggestion is auto-voted. 👍/👎 sit inline on other suggestions. |
| Mark himself out | 3 (open activity, scroll, tap "You") | The toast "You're out of Haeundae Beach · Undo" appears and the list shows "You're out" ("Sam is out" for Maya). Other people's avatars are disabled, which is correct. "Who's going" is below the fold on a phone, and the banner says "Your **RSVP** is saved right away". `sam-05-activity-sheet.png`, `sam-06-marked-out.png` |
| Own version | 3 (⋯, Try another version, Create) | The confirm dialog explains it well: "Only you can see your copy. Nothing is sent to the group." A purple banner then reads "You're looking at your version · Compare · Back to main trip". `sam-11-in-version.png` |
| Change + compare | 3 (−1 night Seoul, +1 night Busan, Compare) | The side-by-side shows nights, "What's different" (−1 Seoul, +1 Busan, ₩120,000 cheaper per person), and "Days that differ" day by day. `sam-14-compare.png` |
| Favorite + go back | 3 (Favorite, close, Back to main trip) | Works, and "Compare versions" stays in the ⋯ menu so he can get back to his version. `sam-15-favorited.png`, `sam-16-back-main.png`, `sam-17-menu-after-version.png` |

Problems seen:
- **The versions flow contradicts itself.** Creating a version says "Only you can see your copy". The Compare screen then says "Star your favorite. **An organizer picks** the one the trip will follow" and counts "1 vote". From Maya's account there is no "Compare versions" in her menu and no "versions" badge on her trip card. Sam's favorited version never reaches the organizer, and he has no "propose / share this version" action. Sam is led to believe his star matters when it cannot. (`sam-15-favorited.png` vs `maya-29-maya-menu.png` and the Trips list text.)
- The "₩120,000 cheaper" claim counts Busan's missing hotel as free: the extra Busan night costs ₩0. That is technically correct but misleading. The Costs panel shows a "No hotel price yet for Busan" warning that the Compare screen does not.
- Two "Dates updated · Undo" toasts stack on top of each other and cover the Compare content (`sam-14-compare.png`). This is cosmetic.

## 3. Lee, view-only family member (phone, server, no account)

| Step | Actions | Notes |
|---|---|---|
| Open the view-only link | 1 ("View the trip") | "No account needed." A big primary button, with sign-up offered as an option rather than a gate. `lee-01-open-link.png` |
| Read the trip | 0 | All edit controls are hidden: no steppers, no "Add to…", no "Choose a hotel" for Busan. Banner: "You can view this trip. Only the people planning it can make changes." Activities open as a clean read-only card with Directions. Costs are visible. `lee-02-viewing.png`, `lee-05-activity.png`, `lee-07-costs.png` |
| Refresh (F5) | 0 | Still works. |

Problems seen:
- **Reopening the trip later without the invite link hits a bare sign-up wall.** I closed the browser and reopened the trip URL (`/#/trip/…`, which is what history or "recently visited" gives you). The result was the generic Tripboard sign-in/create-account page, with no "you were viewing Seoul & Busan" and no hint to use the original link (`lee-03-reload.png`). The original link still works. The fix could be a message, or remembering guest access in persistent storage.
- The "view only" message appears twice: a top banner and a sticky bottom bar. This is mild duplication.
- The menu offers **Import trip** and **Export file** to an anonymous viewer, which is irrelevant for Lee.

## 4. Pat, how does it help during the trip? (phone, local mode, example trip)

| Step | Actions | Notes |
|---|---|---|
| Open the app | 0 | "Your trips" shows the example trip card with "5 to decide", "2 versions" and avatars. `pat-01-local-home.png` |
| Open the trip | 1 | The header has **To decide 5**, **You: $1,566** and people. Under the stop pills: "Trip starts in 11 days · **Preview Day 1**". `pat-02-trip.png` |
| See the in-trip view | 1 (Preview Day 1) | A "PREVIEW: this is what you'll see on Monday, December 28" card. It shows **Today**: the 8am train with a big **Directions** button, "Then: bus or taxi…", and **Tonight**: "No hotel chosen … Choose". That answers "how does it help during the trip" in one tap. `pat-03-preview.png` |
| Other help | 1–2 | "See day" scrolls to Day 1. The day ⋯ menu has "Fill this day for me" and "Clear day". The Guide lists restaurants and sights with "＋ Add" and "Good to know". Every activity has Directions. `pat-05-day-menu.png`, `pat-06-guide.png` |

Problems seen:
- Only Day 1 can be previewed. A user who wants to see what Day 8 in Hong Kong looks like "on the day" cannot. This is minor, because the normal day list holds the same information.
- The local-mode People panel says "To plan together, **run it on a Tripboard server**". That is jargon for a non-technical user, and it sits next to a "Travelers' changes need my approval" toggle that does nothing on a single device. `pat-07-people-local.png`
- The home header has an icon-only ⤓ and ＋ next to a large "＋ New trip" card. Two "New trip" entry points, and the unlabeled ⤓ (import) is cryptic.

---

## Console

- `401 (Unauthorized)` is logged on every logged-out page load (the session check). Harmless but noisy.
- No uncaught page errors in any flow.
- During Lee's session the map logged "Map: Failed to fetch" a few times (tile fetches). It still rendered.

## Jargon spotted

"Cost **(USD)**" (with ₩), "Your **RSVP**", "run it on a **Tripboard server**", "T2/T3" placeholder avatars (understandable once you see "Traveler 2" in People), and "Favorite" vs "vote" used for the same action.

---

## Overall "simple to adopt" score: **8.5 / 10**

Why: every core job took 1–6 obvious actions, and none needed the docs. That covers creating a multi-city trip with dates and headcount, adding things to days, adding a hotel with live cost math, inviting with clear edit/view choices, suggesting, voting, I'm-out, the view-only family link and the on-trip "Today" preview. Language is plain, Undo is everywhere and there were no dead ends in the main path. Points come off for the versions feature, which promises something it does not deliver, a visible currency mislabel in the cost field, and guests losing access with no explanation.

## Remaining problems, ranked

1. **Versions: the star or "organizer picks" goes nowhere.** A friend's version is private, so the organizer can never see it or the vote. Either let the friend send or propose the version to the group, or drop the "An organizer picks…" line and the vote count for private copies.
2. **The cost field says "Cost (USD)" with a ₩ prefix** on a Korea trip. The rest of the app uses ₩. The label should follow the trip currency. Related: the hotel price placeholder "120" next to ₩.
3. **View-only guests who reopen the trip URL** land on a generic sign-up wall with no context (`lee-03-reload.png`).
4. **Compare says "₩120,000 cheaper"** while a stop has no hotel price. Show the same "No hotel price yet for Busan" caveat the Costs panel shows.
5. Minor wording and duplication: "RSVP", "Tripboard server", import/export in the anonymous viewer's menu, two view-only banners, two New-trip entry points and the unlabeled ⤓ on the phone home screen, stacked duplicate toasts.

## What's excellent

- **The New trip sheet:** stops with per-stop nights, automatic travel legs, and a summary line that confirms the exact dates. It is the best trip-creation form I've seen for a multi-city trip.
- **One-line adding to a day** with place search, emoji for free text, and an Undo toast.
- **The live "your share" chip in the header** plus a Costs panel that explains itself, including missing-price warnings and Settle up.
- **Suggestions in place:** inline on the day, with votes, Accept/Not now, a "To decide" counter and "All caught up".
- **The invite panel and join card:** one link, one dropdown, plain-English permissions, and a true no-account view link.
- **The Preview Day 1 "Today" card:** next item, Directions, then what's after, and tonight's hotel. It answers "what now?" instantly.
- Role-aware UI: view-only hides every edit control, and friends cannot mark other people out.
