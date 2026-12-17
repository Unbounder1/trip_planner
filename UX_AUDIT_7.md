# UX Audit 7: first-time-user check

Method: a real Chromium browser driven by Playwright, using only visible text and roles. Three separate people: an organizer (desktop 1440×900), a friend (phone 390×844) and an anonymous view-only visitor (phone). Fresh data dir, server on port 8796.

## 1. Organizer (desktop): smooth

- **Sign up:** 4 actions (name, email, password, Create account). This lands on an empty state with a clear "+ New trip" button.
- **Create the trip:** 8 actions. New trip → type "Kyoto" + Enter → type "Osaka" + Enter → Kyoto "−" (the first stop defaults to 3 nights, the next to 2) → click date → people "+" → Create trip. The summary line ("Kyoto 2 nights → Osaka 2 nights · Dec 18 – Dec 22") confirms the result before you commit.
  - **Unwanted extra stops:** none. After Enter the search box clears. Clicking the date and people controls with the box empty added nothing.
  - **Edge case:** if you type a city and *don't* press Enter, the suggestion list covers the date field. Clicking where the date field sits then adds that city. Here it added the city I typed (Nara), so I don't count it as a real problem.
- **Travel mode:** Train is picked automatically for Kyoto → Osaka ("🚄 Train · Kyoto → Osaka · Not booked yet", with Rome2rio / Trip.com links). Opening it shows a clear row of choices: Train / Flight / Car / Bus / Ferry, with From/To, a ¥ cost field with per person/total, and who's going. Easy to understand.
- **Timed + untimed activities on Day 1:** 2 actions each (click "Add to Fri, Dec 18…", type, pick a suggestion). Setting a time takes 3 more (open the item, type the time, close). Result: an "ANY TIME" group (Fushimi Inari) comes first, then "10am Tea Ceremony". The order makes sense. The 10am item sits right under the "ANY TIME" heading with only a thin divider, so it can briefly look like part of that group. Cosmetic.
- **Own hotel for Kyoto:** 5 actions. The label "Price per night (optional, per room, JPY)" with a ¥ prefix is clear for a yen trip. The result reads "¥25,000/night · ¥100,000 for 2 rooms", and the header updates to "¥33,333 your share".

## 2. Friend (phone): mostly smooth, two real problems

- **Join:** the editable link is the default "Can suggest & vote". The join screen says who invited you, the trip and "You'll be able to suggest changes and vote". 4 actions to create an account and join.
- **Suggest an activity:** 3 actions. It appears inline as "Suggested by you" with votes, plus a "Sent to Olivia for approval" toast.
- **Organizer declines ("Not now"):** 2 actions (To decide → Not now). There is an Undo toast and an "All caught up" screen.
- **Can the friend see what happened?** Yes, but only if they look for it. The suggestion silently disappears from Day 2, with no notice in that spot. Opening "Suggestions" shows "You suggest adding Arashiyama Bamboo Grove · Sat — **Not now by Olivia · just now**". This survives a reload.
- **Own version:** ⋯ → Try another version → Create (3 actions). The explanation is clear ("Only you can see your version…"), and a purple bar shows "Your version | Suggest to Olivia | Compare | Main trip". Changed Kyoto to 3 nights (1 action). Tapping "Suggest to Olivia" (1 action) changes it to a disabled "**Sent to Olivia ✓**" and shows a "Sent 1 suggestion to Olivia" toast. That stays after a reload, so there are no repeated sends. The organizer sees "Felix has an idea: Felix's version: +1 night in Kyoto, ends Dec 23".
- **Tapping people avatars in the trip header:**
  - **Main trip:** sensible. A People sheet shows Olivia as Organizer ("here now"), Felix as You/Traveler and Traveler 3 "Not joined yet". It explains that only organizers can change the approval setting.
  - **Inside "Felix's version": not sensible (real problem).** The same sheet lists **Felix as "Organizer"** and **Olivia as "Not joined yet"**, with ✕ buttons to remove Olivia. It also offers a fresh invite link to Felix's private version and a "Travelers' changes need my approval" switch. That contradicts "Only you can see your version" and misstates who's on the trip.

## 3. View-only (phone, no account): smooth, one real problem

- Open link → "View the trip / No account needed" → 1 tap. A banner says "You can view this trip. Only the people planning it can make changes", and a bottom bar says "View only · Save to my trips".
- **Back arrow:** goes to a sensible "Shared with you" page with the trip card and a hint to use "Save to my trips". Good.
- **Real problem:** the viewer sees a yellow **"To decide 1"** button in the trip header and a red **"1 to decide"** badge on the trip card. Opening it says **"NEEDS YOUR VOTE"**, but there are no vote buttons. That's a call to action a view-only person can't act on.

## Other real problems seen

1. **Broken "Suggestions" label on phone:** it renders as "**S uggestions**", with the first letter split off.
2. **Phone trip header wraps badly** once the Suggestions pill shows up. The "Saved ✓" check drops onto its own otherwise-empty second row, wasting space.
3. **Naming mismatch:** the friend's button says "Suggestions", but the sheet it opens is titled "To decide". The organizer's button says "To decide". Minor.
4. **Wrong wording for a traveler:** in the friend's People sheet the invite help text says "Their changes wait for **your** approval", but the friend isn't the approver. Minor.

## Score

**Simple to adopt: 8 / 10.** Trip creation, hotels, costs in yen, suggestions and the version → "Sent ✓" flow are all clear and quick. Points lost for:

- the People sheet inside a personal version (wrong roles, a "remove Olivia" control)
- "To decide / Needs your vote" shown to view-only visitors
- a declined suggestion vanishing without any notice where it was
- the "S uggestions" label and header wrapping on phone
