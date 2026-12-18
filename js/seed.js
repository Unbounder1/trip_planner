/* Builds the built-in "Example Group Trip" sample plan.
 *
 * Deliberately kept at the level of detail of the original plan: day-level activities (no clock times unless the
 * original plan gave one) plus the intercity legs. The city guides' hour-by-hour schedules are NOT imported; they stay
 * available in the Guides view ("Use this schedule") for anyone who wants that level of planning.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util;
  const SEED_VERSION = 4; // bump to force-rebuild the sample plan in existing browsers

  // Stations the legs name (WGS84, OpenStreetMap). Flights use the bundled airport data (js/places.js).
  const STN = {
    chengduEast: { name: "Chengdu East Station", lat: 30.6296, lng: 104.1415 },
    zjjWest: { name: "Zhangjiajie West Station", lat: 29.1714, lng: 110.458 },
    gzSouth: { name: "Guangzhou South Station", lat: 22.9911, lng: 113.2647 },
    westKowloon: { name: "West Kowloon Station", lat: 22.3043, lng: 114.1662 },
    futian: { name: "Futian Station", lat: 22.5413, lng: 114.0512 },
  };

  // The original plan, day by day. t: [start, end] only where the original plan gave times.
  // a: activity name from itinerary.js (for coordinates); other fields override.
  const PLAN = [
    { date: "2026-12-28", items: [
      { leg: "2026-12-28", t: ["08:00", "11:58"], title: "Train G2445 · Chengdu East → Zhangjiajie West", cost: 62, from: STN.chengduEast, to: STN.zjjWest,
        notes: "3h 58m. About £46 (~$62) per person, ~$310 for the group.\nBackup trains: G2417 at 12:56 or G2447 at 14:10 (4h 39m).\nWhy not fly: Kiwi has no nonstop flights on this route; the cheapest option is an overnight self-transfer via Hangzhou (11–12 h, $881 for 5).\nCheck before booking: a later date-specific search did not show G2445 running on Dec 28 (it showed T2321 10:30 and T2447 14:10)." },
      { kind: "travel", mode: "bus", title: "Bus or taxi to Wulingyuan (~1 hr), check in mid-afternoon", stay: "wulingyuan" },
    ] },
    { date: "2026-12-29", items: [
      { a: "Bailong Elevator", title: "National Forest Park: Bailong Elevator" },
      { a: "Yuanjiajie (Avatar Mountains)", title: "Yuanjiajie" },
      { a: "Tianzi Mountain" },
      { kind: "note", title: "Weather backup", notes: "If snow, ice or wind closes the lifts or the glass bridge, swap Dec 29, 30 and 31 around.", stay: "wulingyuan" },
    ] },
    { date: "2026-12-30", items: [
      { a: "Golden Whip Stream" },
      { a: "Huangshi Village" },
      { a: "Grand Canyon Glass Bridge (alt)", title: "Grand Canyon Glass Bridge (alternative)", optional: true },
    ] },
    { date: "2026-12-31", items: [
      { leg: "2026-12-31", title: "Move to a hotel in Zhangjiajie city" },
      { a: "Tianmen Mountain", title: "Tianmen Mountain (Line C)", notes: "Use Line C. It's New Year's Eve and will be busy, so go up early." },
    ] },
    { date: "2027-01-01", items: [
      { leg: "2027-01-01", title: "Train · Zhangjiajie West → Guangzhou", cost: 73, from: STN.zjjWest,
        notes: "About 5.5–6.5 hrs, roughly £55 (~$73) per person. 12 trains a day; the earliest leaves at 07:05. Arrivals are split across Guangzhou South, Guangzhou North and Guangzhou station: pick the one closest to your hotel." },
      { kind: "meal", title: "Evening dim sum", stay: "guangzhou" },
      { a: "Canton Tower" },
    ] },
    { date: "2027-01-02", items: [
      { a: "Shamian Island" }, { a: "Chen Clan Ancestral Hall" }, { a: "Beijing Road" },
    ] },
    { date: "2027-01-03", items: [
      { leg: "2027-01-03", title: "Train · Guangzhou South → West Kowloon", cost: 30, from: STN.gzSouth, to: STN.westKowloon,
        notes: "About 1 hr, ~£22 (~$30) per person. 53 trains a day. Last day of the New Year holiday: book as soon as tickets go on sale (about Dec 19)." },
      { a: "TST Promenade", title: "Tsim Sha Tsui promenade" },
      { a: "Temple Street Night Market", title: "Temple Street" },
    ] },
    { date: "2027-01-04", items: [
      { a: "Victoria Peak" }, { a: "Central" }, { a: "Star Ferry Pier (TST)", title: "Star Ferry" },
    ] },
    { date: "2027-01-05", items: [
      { a: "Ngong Ping 360 / Tian Tan Buddha", title: "Ngong Ping 360 and Tian Tan Buddha", notes: "The cable car's maintenance doesn't start until Jan 12." },
    ] },
    { date: "2027-01-06", items: [
      { leg: "2027-01-06", title: "Train · West Kowloon → Shenzhen North or Futian", cost: 11, from: STN.westKowloon, to: STN.futian,
        notes: "14–19 mins, ~£8 (~$11) per person. 137 trains a day; Futian is the more central station." },
      { a: "OCT Loft" }, { a: "Huaqiangbei" },
      { a: "Dongmen Pedestrian St", title: "Dongmen (evening)" },
      { a: "Window of the World (alt)", title: "Window of the World (instead of Dongmen)", optional: true },
    ] },
    { date: "2027-01-07", items: [
      { leg: "2027-01-07", title: "Flight · Shenzhen (SZX) → Harbin (HRB)", cost: 178, costMax: 286, from: "SZX", to: "HRB",
        notes: "Fastest: 4h15m, $1,431 for 5, probably nonstop.\nCheapest: Spring Airlines 1-stop through Huai'an, 06:55 → 12:40, $891 for 5.\nPick: the nonstop if the budget allows (the cheap one means a very early start, and Spring Airlines charges for bags).\nThe train is not an option (37 hrs). Flying from Guangzhou instead isn't worth it: fastest $1,339, saves only ~$90." },
      { kind: "travel", mode: "car", title: "6-seater Didi to the center", stay: "harbin" },
      { a: "Central Street", title: "Evening walk on Central Street" },
    ] },
    { date: "2027-01-08", items: [
      { a: "Saint Sophia Cathedral" },
      { a: "Ice and Snow World", title: "Ice and Snow World (from about 3:30 PM)" },
    ] },
    { date: "2027-01-09", items: [
      { a: "Siberian Tiger Park" },
      { a: "Songhua River ice", title: "Songhua River", notes: "It's a Saturday, so expect crowds and go early." },
    ] },
    { date: "2027-01-10", items: [
      { leg: "2027-01-10", t: ["11:35", "14:45"], title: "Flight · Juneyao nonstop Harbin → Pudong (PVG)", cost: 166, from: "HRB", to: "PVG",
        notes: "$829 for 5. Other flights: Juneyao 18:50 ($829), China Eastern 17:05 ($927). The fastest train takes 12.5 hrs, so it isn't worth it." },
      { a: "The Bund", title: "Evening on the Bund" },
    ] },
    { date: "2027-01-11", items: [
      { a: "Yu Garden & Old City", title: "Yu Garden and the Old City", notes: "Check before going: Yu Garden is reported closed on Mondays." },
      { a: "Former French Concession" },
    ] },
    { date: "2027-01-12", items: [
      { a: "Nanjing Road" }, { a: "Jing'an Temple" },
      { kind: "nightlife", title: "Final group night out", stay: "shanghai" },
    ] },
    { date: "2027-01-13", items: [
      { kind: "travel", mode: "flight", title: "Fly home from Pudong (PVG)", stay: "shanghai", lat: 31.1443, lng: 121.8083, location: "Shanghai Pudong (PVG)",
        notes: "Not checked yet (home city unknown)." },
    ] },
  ];

  App.seed = {
    id: "china-2026",
    version: SEED_VERSION,
    build() {
      const T = App.data.trip;
      if (!T) return null;
      const stays = T.stays.map((s) => ({ id: s.id, name: s.city, lat: s.lat, lng: s.lng, checkin: s.checkin, checkout: s.checkout, color: s.color, dataKey: s.id, notes: "", hotel: null }));
      const posOf = (id) => {
        if (id === "start") return { name: T.start.name, lat: T.start.lat, lng: T.start.lng };
        const s = T.stays.find((x) => x.id === id);
        return { name: s.city, lat: s.lat, lng: s.lng };
      };
      const events = [];

      PLAN.forEach((day) => {
        day.items.forEach((it, i) => {
          const id = `s_${day.date}_${i}`;
          if (it.leg) {
            const l = T.legs.find((x) => x.iso === it.leg);
            // Legs start/end where you board: the named station or the airport (city stays the fallback).
            const end = (o, city) => (typeof o === "string" ? App.places?.airportPoint?.(o, city) : o ? { ...o, kind: "station", city } : null) || city;
            const a = end(it.from, posOf(l.from)), b = end(it.to, posOf(l.to));
            const trainLeg = (App.data.trains?.legs || []).find((x) => x.date === l.iso);
            const links = [];
            if (l.link) links.push({ label: l.mode === "flight" ? "Kiwi.com search" : "Trip.com route timetable", url: l.link });
            if (trainLeg?.url) links.push({ label: "Trip.com trains on this date", url: trainLeg.url });
            events.push({
              id, kind: "travel", mode: l.mode, intercity: true, title: it.title, date: day.date, start: it.t?.[0] || null, end: it.t?.[1] || null,
              stayId: l.to, location: a.name, lat: a.lat, lng: a.lng, from: a, to: b,
              cost: it.cost ? { usd: it.cost, perPerson: true, label: it.costMax ? `$${it.cost}–$${it.costMax} pp` : null } : null,
              status: "planned", notes: it.notes || "", links,
            });
            return;
          }
          const act = it.a ? T.activities.find((x) => x.name === it.a) : null;
          const stayId = act?.stay || it.stay || App.q.stayForDate({ stays }, day.date)?.id || null;
          const stay = stays.find((s) => s.id === stayId);
          const ev = {
            id, kind: it.kind || "activity", mode: it.mode || null, title: it.title || (act ? act.name.replace(/ \(alt\)$/, "") : "Untitled"),
            date: day.date, start: it.t?.[0] || null, end: it.t?.[1] || null, stayId,
            location: it.location || act?.name || "", lat: it.lat ?? act?.lat ?? null, lng: it.lng ?? act?.lng ?? null,
            optional: !!it.optional, status: "planned", notes: it.notes || "", ref: act?.aid ? { aid: act.aid } : null,
          };
          if (ev.kind === "travel" && !act && stay && ev.mode !== "flight") ev.to = { name: stay.name, lat: stay.lat, lng: stay.lng };
          events.push(ev);
        });
      });

      // Keep hotel picks from the old single-page version
      try {
        const oldPicks = JSON.parse(localStorage.getItem("tripPicks") || "{}");
        stays.forEach((s) => {
          const name = oldPicks[s.id]; if (!name) return;
          const h = App.data.hotelsFor(s).find((x) => x.name === name);
          if (h) s.hotel = U.pickHotelFields({ ...h, pn: h.perNightUsd ?? (h.totalUsd != null ? h.totalUsd / App.q.nights(s) : null), total: h.totalUsd });
        });
      } catch (e) { /* ignore */ }

      return App.model.normalizePlan({
        id: this.id, seed: this.id, seedVersion: SEED_VERSION, seedStamp: `v${SEED_VERSION}:${events.length}`, userEdited: false,
        name: "Example Group Trip", emoji: "🇨🇳", people: T.people, rooms: 3, startDate: "2026-12-28", endDate: "2027-01-13", currency: "USD",
        origin: { name: T.start.name, lat: T.start.lat, lng: T.start.lng },
        stays, events, checklist: {}, budgetExtras: [], createdAt: "2026-12-15T00:00:00Z", updatedAt: new Date().toISOString(),
      });
    },
  };
})();
