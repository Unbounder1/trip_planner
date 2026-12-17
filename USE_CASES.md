# Tripboard: users, jobs, use cases and scenarios

This is the checklist the simplified app (branch `simple`) must satisfy. Every scenario lists the expected path in the UI;
if a scenario needs more than ~3 decisions or a hunt for the right place, the design is wrong.

## People
| Persona | Context | What they need most |
|---|---|---|
| **Organizer** (Maya) | Creates the trip, does most planning, books things | Fast building, a clear overview, invite people, see what's undecided, costs |
| **Contributor** (Sam) | Invited friend, plans a bit | Understand the plan in 10 seconds, add ideas, vote, say "I'm out for this one" |
| **Passenger** (Lee) | Invited, barely engaged, mostly on phone | Today's plan, where to go, what it costs them; zero learning |
| **Solo planner** | No group | Everything above minus voting; group features must stay out of the way |
| **Viewer** (parent, partner at home) | Read-only link | See where everyone is and when |
| **Server owner** (you) | Hosts the server | Easy install, backups, invite-only option |

## Core jobs (what the app is for)
1. **Build the trip**: where, when, how long in each place, how to get between them, where to sleep.
2. **Fill the days**: things to do and eat, with times when it matters.
3. **Decide together**: propose, vote, settle disagreements, compare alternatives.
4. **Know the money**: total, per person, who paid what.
5. **Use it on the trip**: today's plan, map/directions, confirmations, offline-friendly.

## Use cases (by stage)
### A. Getting started
- A1 First visit (signed out): understand what this is in 5 s; sign up in < 30 s; optional example trip to explore.
- A2 Create a trip from scratch: name, dates, travelers → first stop → done. (Defaults for everything else.)
- A3 Create from an idea with no dates yet ("sometime in spring, Japan"): allow undated trip; dates later.
- A4 Open an invite link: see trip preview → "Which one are you?" or "I'm new" → sign in/up inline → land in the trip.
- A5 Return visit: land on the last trip, see what changed since last time ("Bea added 2 ideas").
- A6 Use without a server (file://): solo, saved on this device, export/import file.

### B. Building the route
- B1 Add a stop by searching a city; nights stepper; dates chain automatically.
- B2 Reorder / shorten / lengthen stops; later stops shift.
- B3 Remove a stop (its activities become unscheduled ideas, not lost).
- B4 Travel between stops: suggested automatically (mode by distance), with booking links; set times when booked.
- B5 Pick a hotel per stop: browse with photos + prices + map; one choice; booking link; mark as booked.
- B6 Change trip dates: everything shifts (offer), or warn what falls outside.

### C. Filling the days
- C1 Add an activity to a day: one field ("Canton Tower") with place search; time optional.
- C2 Add from city guide: browse photo cards for the stop → "Add to day…".
- C3 Unscheduled ideas list per stop; drag/assign to a day later.
- C4 Move an item to another day/time (drag on desktop, "Move to…" on phone).
- C5 Mark booked / attach confirmation (link or note) / cost.
- C6 See a day on the map with the order of places and distances.
- C7 Auto-plan a day from ideas + guide (optional helper, never the default path).
- C8 Notes/checklists for the trip (packing, visas): "Before you go".

### D. Group decisions
- D1 Invite people with a link (editor or viewer); see who joined.
- D2 Group setting: **"Everyone can edit"** (default for friends) or **"Changes need approval"** (organizer approves). No per-user mode toggles.
- D3 Propose an idea for a day ("Hotpot dinner?") → appears as a proposal everyone can 👍/👎 and comment on.
- D4 With approval on: any edit by a non-organizer becomes a proposal automatically, with clear copy ("Sent to Maya for approval").
- D5 See everything that needs my input in one place ("To decide · 3") and clear it in under a minute.
- D6 Accept / decline a proposal; the author is notified (activity feed "Maya accepted your idea").
- D7 "I'm out" for an activity (RSVP), which affects my cost share.
- D8 Compare alternatives: make a copy of the trip ("Plan B"), change it, compare side by side, vote, adopt one.
- D9 See what changed since I last looked (activity).
- D10 Two people editing at the same time: both changes survive; live updates; nobody loses work.

### E. Money
- E1 Total and per person, with estimates clearly marked.
- E2 Per-person differences from RSVPs ("Chen pays $33 less").
- E3 Record who paid for what; settle up with the fewest transfers.
- E4 Card credits/points (power-user detail, collapsed).

### F. On the trip
- F1 Open on phone → **Today** first: next item, time, place, directions button, today's hotel with address.
- F2 Show a place name in local script to a driver (Chinese characters).
- F3 Quick change on the go (running late → move dinner).
- F4 Works with flaky connection (local cache; syncs later).

### G. Sharing and output
- G1 Share read-only with family.
- G2 Print / PDF itinerary.
- G3 Add to Google/Apple Calendar (.ics).
- G4 Copy as text (WhatsApp/WeChat).
- G5 Export/backup a trip file; import one.

### H. Account and admin
- H1 Edit profile (name, emoji, color).
- H2 Leave a trip; organizer removes someone or changes their access.
- H3 Delete a trip (with undo).
- H4 Sign out; session expired → sign in again without losing edits.
- H5 Server owner: invite-only signups, backups, upgrade.

## Scenario walk-throughs (expected path in the simplified UI)
1. **Maya builds a Tokyo trip (A2, B1, B4, B5, C1, D1)**: Home → "New trip" → name/dates/people → "Where first?" Tokyo, 3 nights → "Next stop?" Kyoto, 2 nights → trip opens on the Plan with both stops, a train between them and "Choose a hotel" on each stop → adds "teamLab" to day 2 → "Invite" → copy link.
2. **Sam joins and weighs in (A4, D3, D5, D7)**: link → "Maya invited you" → taps his avatar placeholder → sign up → trip opens with a banner "2 things to decide" → votes → on a dinner taps "I'm out" → adds "Sumo practice?" as an idea on day 3.
3. **Maya resolves (D6)**: badge "To decide · 2" → accepts Sam's idea; it moves into day 3; Sam sees it in activity.
4. **Lee on day 3 (F1, F2)**: opens app → lands on **Today** → next: "Fushimi Inari, 9:00, 25 min by train" → Directions → hotel card with address in Japanese.
5. **Conflict (D10)**: Maya moves dinner while Sam votes on it → both persist; Maya sees Sam's vote appear live.
6. **Plan B (D8)**: Bea: "Make a copy to try something" → edits → "Compare with main plan" → group votes → Maya "Use Plan B".
7. **Money (E1–E3)**: Costs → per person list → "Who paid" on 3 items → "Sam owes Maya $120".
8. **Solo user**: never sees votes, people or proposals until they invite someone.
