# UX Audit 5: first-time-user walkthrough

Date: 2026-12-17. Method: real Chromium driven by Playwright, acting only on what was visible (visible text and roles, no source code). Server mode ran on port 8794 with a fresh data dir. Each person had their own browser context. Local mode used `index.html` from `file://`.
Screenshots: `/private/tmp/claude-501/s/676354305429/scratchpad/agent-q5/shots/`. Filenames start with `m` for Maya, `s` for Sam, `l` for Lee and `p` for Pat.

Harness note: forcing `X-Forwarded-For` on every request at first caused CORS errors for Wikipedia and map tiles. These came from the test setup, not the app, and went away once the header was sent only to the app server.

---

## 1) Maya, organizer (desktop 1440×900, server)

| Step | Actions | Expectation vs reality |
|---|---|---|
| Sign up | 4 (name, email, password, Create account) | Clear. The landing page explains the product in one line. |
| New trip: Rome 2n + Florence 2n, Apr 10, 3 people | 7 (New trip, type Rome+Enter, type Florence+Enter, −1 night, date, +1 person, Create trip) | Excellent. The summary line updates live ("Rome 2 nights → Florence 2 nights · Apr 10 – Apr 14"), and the train between stops is added automatically. |
| Add activity from search (Colosseum) | 3 (tap "Add to Sat…", type, pick suggestion) | Place autocomplete works well. A toast with Undo appears. |
| Add free-text activity (Dinner in Trastevere) | 3 (tap, type, Enter) | "Press Enter to add" is shown in the dropdown. |
| Cost + time on an activity | 4 (open, cost, time, close) | The label reads **Cost (EUR)** with a € prefix, which matches an Italy trip. The header becomes "€18 your share". |
| Hotel per city | 5 each (Choose a hotel, type name, pick, price, Use this hotel) | "We don't have a hotel list for Rome" is honest. Booking.com and Google links come prefilled with dates and guests. Rooms default to 2 for 3 travelers, with the cost shown. |
| Invite: editable link | 2 (Invite, Copy) | "Can suggest & vote: their changes wait for your approval" |
| Invite: view-only link | 2 (dropdown → Can only view, Copy) | Explained in one line. The "Link copied. Paste it in a message…" toast is helpful. |
| See costs | 1 | Trip total, each person and where it goes. Clear. |
| Decide on Sam's suggestion | 2 (To decide, Accept), or 1 inline | The "To decide 1" chip appears in the header. Accepting gives "All caught up" plus "Recently decided". |

Total for the full plan: about 47 actions. None were wasted except the duplicated "New trip" on desktop Home (see problems).

Confusion and notes:
- Opening the trip link while signed out shows the **Create account** tab by default. A returning user has to switch to "Sign in" (1 extra tap). `m09_reopen_signedout.png`
- After two quick adds, two toasts stack ("Added Ponte Vecchio walk", "Added Aperitivo"). They are different messages, not duplicates, but they pile up. `m38_two_toasts.png`
- Desktop Home shows **two** "New trip" entries: a header button and a big dashed card. `m37_home.png`
- Unjoined seats show as "T2 / T3 · Traveler 2 / Traveler 3 · Not joined yet" in avatars, costs and "Who's going". It works, but it reads as placeholder jargon.
- "€18 pp" uses an abbreviation. The detail panel says "per person", but the list shows "pp".

## 2) Sam, friend (phone 390×844, server)

| Step | Actions | Notes |
|---|---|---|
| Join from editable link | 4 (name, email, password, "Create account & join") | The join card says who invited him, the dates, and "You'll be able to suggest changes and vote". Clear. `s01_join.png` |
| Suggest an activity | 3 (tap Add, type, Enter) | Toast "Sent to Maya for approval · View". A dashed "Suggested by you" card appears with 👍 1 auto-voted. `s05_after_enter.png` |
| Vote | 1 (👍/👎 on a suggestion card) | Easy to find. |
| Mark himself out | 2 (open activity, tap "You") | The panel banner reads "Changes to the plan go to Maya for approval. Whether you're going is saved right away." Very honest. The toast "You're out of Colosseum · Undo" appears, and the header drops to "You: €520". `s06_colosseum.png`, `s07_out.png` |
| Make own version | 3 (⋯, Try another version, Create) | Dialog: "Only you can see your copy. Nothing is sent to the group." Toast: "Only you can see it; the main trip is unchanged." A purple banner reads "You're looking at your version · Compare · Back to main trip". `s09_version.png`, `s10_in_version.png` |
| Edit version | 3 | Fine. |
| Compare | 1 | "Versions are private: only their creator sees them." Side by side, with "Days that differ". `s12_compare.png` |
| Back to main | 2 (close sheet, Back to main trip) | Works. |

Privacy honesty: consistent everywhere ("only you can see"). Maya's menu has no "Compare versions" and her Home card shows no versions, so the claim holds.

Problems seen:
- **Dead end in Compare:** the text says "Like yours? Suggest its changes to the group from the main trip." There is no button for this in Compare, in the version banner, or in the main trip's ⋯ menu. Sam would have to retype every change by hand. `s15b_compare_from_main_scrolled.png`, `s14_menu_main.png`
- **Conflicting "per person" numbers:** Compare shows **€532 per person** for both main and version. Sam's header says **You: €520** and Maya's says **€538 your share**. €532 is the average after Sam opted out, but nothing says "average". `s12_compare.png` vs `s13_back_main.png`
- The dialog mixes "version" and "copy" ("Try another version" / "Make a copy" / "your copy").
- Sam's Home card says "🔀 2 versions" when he made one, because the main trip is counted. That reads as if he made two. `s18_home.png`
- Phone Home has exactly one clear "+ New trip" card. ✓

## 3) Lee, view-only (phone, server, no account)

| Step | Actions | Notes |
|---|---|---|
| Open view-only link → "View the trip" | 1 | "No account needed." A banner says "You can view this trip. Only the people planning it can make changes." A bottom bar shows "View only · Save to my trips". All edit controls are hidden. `l01_view_link.png`, `l02b_viewing_later.png` |
| Costs | 1 | Breakdown includes "Sam · Pays €18 less: skipping Colosseum", which is excellent. `l04_back.png` |
| Close tab, open **site root** in a new tab | 0 | The site root opens straight back to the trip. "‹" (All trips) shows a "Shared with you" home that explains how to keep it. `l03_root_return.png`, `l05_back_home.png` |

Minor:
- The join card has both "View the trip" and a "Not now" at the bottom. "Not now" is ambiguous on a view-only invite.
- The view-only notice appears twice (inline banner plus bottom bar). Mild duplication.

## 4) Pat, during the trip (phone, local example trip)

- The app opens directly to the last trip, with no taps. "Trip starts in 11 days · Preview Day 1" (1 tap) shows exactly what you'll see that day. `p04_preview_day1.png`
- With the clock set to Dec 30 (Day 3), the top shows a **Today** card with the next item and a big **Directions** button, plus "Then: Huangshi Village" and "Tonight: No hotel chosen · Choose". Earlier days collapse into "✓ Earlier days (2)". "See day" jumps to Day 3 with a "Today" pill. This is excellent. `p05_midtrip_home.png`, `p11_see_day.png`
- The cost label reads "Cost (USD)" with a $ prefix, which matches the trip's currency. ✓ `p03_activity.png`
- Problems:
  - **Map during the trip:** opens on a whole-country overview, not on today's place. Dashed lettered markers (B, C, E) sit on top of stop numbers 1, 3 and 6. They are other people's *suggestions*, which you only learn from a hover title, so this can't be found on a phone. Tapping them does nothing. `p07_map.png`, `p10_tap_b.png`
  - The phone map's "☰ List" button is labelled "Show map" for screen readers (inverted).

## Re-checks requested

| Check | Result |
|---|---|
| Versions/compare wording consistent with "only you can see your version" | ✓ Consistent in the dialog, toast, banner and compare, and Maya sees nothing. ✗ The Compare text promises "Suggest its changes… from the main trip", but no such action exists. Minor "copy" vs "version" mix. |
| Cost field label matches the trip currency | ✓ EUR/€ for Rome & Florence, USD/$ for the example trip |
| Phone Home has one clear "New trip" | ✓ On phone. Desktop has two (header button plus card). |
| No stacked duplicate notifications | ✓ No duplicates. Two *different* toasts do stack after quick consecutive adds. |
| No jargon | Mostly ✓. Leftovers: "pp", "T2/T3 · Traveler 2", "2 versions" counting the main trip. |

## Console errors

- A `401 (Unauthorized)` is logged on every server-mode page load. This is the signed-out session probe, logged as an error. It also appears for the anonymous viewer.
- The MapLibre warning "Expected value to be of type number, but found null instead." appears once to three times per session.
- There were no page errors (uncaught exceptions) in any persona.

---

## Overall "simple to adopt" score: **8.5 / 10**

The core loop needs very few actions and explains itself: create a trip in 7 actions, add an item in 3, invite in 2, and a viewer gets in with 1 tap and no account. Permissions are stated in plain words at the moment they matter: on the join card, in the activity panel, in the approval toast and in the view-only banner. Cost effects of "I'm out" show up everywhere and are explained. The during-trip Today card is genuinely useful. Points come off for the one dead end (Compare promises an action that doesn't exist), the conflicting "per person" figures, and a few rough edges on the map and Home.

## Remaining real problems (ranked) with concrete fixes

1. **Compare → "Suggest its changes to the group" has no button (dead end).** Add a primary "Suggest these changes to Maya" button on the version card in Compare and in the purple version banner. It would create one suggestion per difference. If that's out of scope, change the text to "Like an idea? Add it on the main trip and it'll go to Maya for approval."
2. **"€532 per person" in Compare (and the viewer header) conflicts with "You: €520" and "€538 your share".** In Compare, show the viewer's own share for each version ("Your share: €520 / €520"). Where an average is shown, label it "average per person".
3. **Map suggestion markers (dashed B/C/E) are unexplained, can't be tapped, and cover stop numbers on phone.** Make a tap open the suggestion card, offset them so they don't cover stop pins, and hide them on the whole-trip overview. During the trip, open the map centred on today's location.
4. **Desktop Home shows two "New trip" entries.** Drop the header button while the dashed "New trip" card is visible (or the reverse).
5. **Quick consecutive adds stack toasts.** Replace the previous toast, or merge them: "Added 2 activities · Undo".
6. **Small wording issues:** "2 versions" on Sam's Home card should read "Your version"; use "version" consistently, not "copy"; spell out "pp" as "/person"; show unjoined seats as "Invite spot 2" or "Friend 2 (not joined)" rather than the "T2" initials.
7. **Signed-out trip link defaults to "Create account".** When the URL is a trip (not a join link), default to the "Sign in" tab.
8. **Accessibility and console:** fix the inverted "Show map" label on the List button. Associate the "Cost" and "Password" labels with their inputs. Treat the signed-out 401 probe as a normal response so it isn't logged as an error.

## What's excellent

- The new-trip sheet: city search, nights steppers, "We don't have dates yet", and a live summary line. Travel between stops is added for you.
- Place autocomplete everywhere (activities and hotels), plus "Press Enter to add" for free text.
- Currency follows the destination automatically (EUR for Italy, USD for the example trip).
- Invite panel: one dropdown, one Copy button, and a single sentence explaining each role. The approval toggle is explained in plain words.
- The join card says who invited you, to what, and what you'll be able to do.
- Suggestion flow: "Sent to Maya for approval", the "To decide" chip, Accept/Not now, and "Maya accepted your suggestion" on the other side.
- "I'm out" is saved instantly and reflected in every cost view ("Pays €18 less: skipping Colosseum").
- View-only works with no account, a clear banner, and "Save to my trips". The site root brings Lee straight back to the trip.
- During the trip: the Today card with Directions, "Then: …", "Tonight: …", collapsed earlier days, and Preview Day 1 before departure.
