/* Tripboard itinerary generator ("Auto-plan").
 *
 * A deterministic planning algorithm (no AI): it fills the free time of each day with the plan's unscheduled
 * ideas and, when the stop has a bundled city guide, the guide's sights and restaurants. It respects fixed events
 * (intercity travel with station/airport buffers, booked or planned items), opening hours, the guide's "best time",
 * meal times and the chosen pace, and orders each day to minimise travel (nearest neighbour + 2-opt).
 *
 * Public API:
 *   App.scheduler.generate(plan, opts) → Event[]           pure, nothing is saved
 *   App.scheduler.run(plan, opts) → { events, days: [{date, stayId, km, segments}], stats }
 *   App.scheduler.open(planId, { date?, stayId? })          configure + preview dialog, adds events in one undo step
 *   App.scheduler.parseDuration(str) → minutes | null
 *   App.scheduler.parseHours(str) → { open, close } (minutes) | null
 *   App.scheduler.parseBestTime(str, category) → { slot: "morning"|"afternoon"|"late"|"night"|"any", pref: minutes|null }
 *
 * Generated events carry ref.generated = true and status "idea". Scheduling an existing unscheduled idea keeps its id
 * (the dialog updates it in place) and marks ref.fromIdea = true so "replace previous" can put it back on the shelf.
 */
(function () {
  "use strict";
  const App = window.App, U = App.util, { $, $$, esc } = U;

  // ───────────────────────────── Parsing helpers ─────────────────────────────
  const DASH = /\s*(?:–|—|-|to)\s*/;

  /** "2–3 h" → 150, "45 min" → 45, "1.5–2 h" → 105, "Half day" → 240, "5–6 h incl. lunch" → 330, "2 h 30 min" → 150. */
  function parseDuration(str) {
    if (str == null) return null;
    if (typeof str === "number") return str > 0 ? str : null;
    const s = String(str).toLowerCase().replace(/~|approx\.?|about/g, "");
    if (/full\s*day|whole\s*day/.test(s)) return 420;
    if (/half[\s-]*day/.test(s)) return 240;
    // "2 h 30 min" / "2h30"
    let m = s.match(/(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?\s*(\d+)\s*m/);
    if (m) return Math.round(+m[1] * 60 + +m[2]);
    // range or single number followed by a unit
    m = s.match(/(\d+(?:\.\d+)?)(?:\s*(?:–|—|-|to)\s*(\d+(?:\.\d+)?))?\s*(h|hr|hrs|hour|hours|m|min|mins|minutes)\b/);
    if (!m) return null;
    const a = +m[1], b = m[2] != null ? +m[2] : a;
    const avg = (a + b) / 2;
    const mins = /^h/.test(m[3]) ? avg * 60 : avg;
    return mins > 0 ? Math.round(mins) : null;
  }

  const T_RE = /(\d{1,2})[:.](\d{2})/g;
  const tmin = (h, m) => +h * 60 + +m;

  /** "09:30–22:30, last entry 22:00" → {open: 570, close: 1350}. Returns null when always open / unknown. */
  function parseHours(str) {
    if (!str) return null;
    const s = String(str);
    if (/24\s*h|24\/7|all day|open all evening|always open/i.test(s) && !/(\d{1,2}):(\d{2})\s*(?:–|—|-|to)/.test(s)) return null;
    const m = s.match(/(\d{1,2})[:.](\d{2})\s*(?:\/\d{1,2}[:.]\d{2})?\s*(?:–|—|-|to)\s*(\d{1,2})[:.](\d{2})/);
    if (!m) {
      const from = s.match(/from\s+~?(\d{1,2})[:.](\d{2})/i);
      return from ? { open: tmin(from[1], from[2]), close: null } : null;
    }
    const open = tmin(m[1], m[2]);
    let close = tmin(m[3], m[4]);
    if (close <= open) close = 24 * 60 - 1; // past midnight: treat as open until the end of our day
    const last = s.match(/last (?:entry|admission)\s*~?(\d{1,2})[:.](\d{2})/i);
    return { open, close, lastEntry: last ? tmin(last[1], last[2]) : null };
  }

  const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  /** Weekdays a place is closed on ("closed Thursdays", "closed Mon") → Set of 0–6. "closed some Mondays" is ignored. */
  function parseClosedDays(str) {
    const out = new Set();
    if (!str) return out;
    const re = /closed\s+(?:on\s+)?(some\s+)?(mon|tue|wed|thu|fri|sat|sun)[a-z]*/gi;
    let m;
    while ((m = re.exec(String(str)))) if (!m[1]) out.add(DOW[m[2].toLowerCase()]);
    return out;
  }

  /** Reads a guide's "bestTime" text. slot: when in the day it belongs; pref: earliest preferred start (minutes). */
  function parseBestTime(str, category) {
    const t = String(str || "").toLowerCase();
    const tm = [...t.matchAll(T_RE)].filter((m) => tmin(m[1], m[2]) < 24 * 60);
    const times = tm.map((m) => tmin(m[1], m[2]));
    const first = times.length ? times[0] : null, timeIdx = tm.length ? tm[0].index : Infinity;
    if (category === "nightlife") return { slot: "night", pref: first != null && first >= 17 * 60 ? first : 20 * 60 };
    const kw = keywordSlot(t);
    if (kw && kw.index < timeIdx) {
      // keyword first ("After dark, 17:00–19:00", "Early afternoon; leave by dusk (~16:00)"): trust the words,
      // and borrow a clock time only when it agrees with them
      const v = { slot: kw.slot, pref: kw.pref };
      if (v.slot === "night" || v.slot === "late") { const x = times.find((m) => m >= 15 * 60); if (x != null) { v.pref = x; v.slot = x < 18 * 60 + 30 ? "late" : "night"; } }
      else if (v.slot === "morning") { const x = times.find((m) => m < 11 * 60 + 30); if (x != null) v.pref = x; }
      return v;
    }
    if (first != null && !/departure/.test(t)) {
      if (first >= 17 * 60) return { slot: first < 18 * 60 + 30 ? "late" : "night", pref: first };
      if (first >= 15 * 60 && /sunset|dusk|evening|lights|dark|night/.test(t)) return { slot: "late", pref: first };
      if (first < 11 * 60 + 30) return { slot: "morning", pref: first };
      return { slot: "afternoon", pref: first };
    }
    return kw ? { slot: kw.slot, pref: kw.pref } : { slot: "any", pref: null };
  }
  /** The first time-of-day phrase mentioned wins ("Late morning, or dusk" → late morning). */
  function keywordSlot(t) {
    const rules = [
      [/late afternoon/, { slot: "late", pref: 16 * 60 }],
      [/late morning/, { slot: "morning", pref: 10 * 60 + 30 }],
      [/early afternoon/, { slot: "afternoon", pref: 13 * 60 }],
      [/after dark|night|evening|dusk|sunset|lights? (?:come|show)|illuminat/, { slot: "night", pref: 19 * 60 }],
      [/morning|opening|early|sunrise|before the crowds|first thing/, { slot: "morning", pref: null }],
      [/midday|noon|lunch/, { slot: "any", pref: 11 * 60 + 30 }],
      [/afternoon/, { slot: "afternoon", pref: 13 * 60 }],
    ];
    let best = null, bi = Infinity;
    rules.forEach(([re, v]) => { const m = re.exec(t); if (m && m.index < bi) { bi = m.index; best = v; } });
    return best ? { ...best, index: bi } : null;
  }

  const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\(.*?\)/g, " ").replace(/[^a-z0-9一-鿿]+/g, " ").trim();
  function sameName(a, b) {
    const x = norm(a), y = norm(b);
    if (!x || !y) return false;
    if (x === y) return true;
    const [s, l] = x.length < y.length ? [x, y] : [y, x];
    return s.length >= 8 && new RegExp(`(^| )${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`).test(l);
  }

  // Seeded PRNG (mulberry32) so "Regenerate" gives variety but a given seed is reproducible.
  function rng(seed) {
    let a = (seed >>> 0) || 1;
    return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }

  const PACE = {
    relaxed: { max: 2, buffer: 30, lunch: 75, dinner: 90, late: 1, night: 1, fill: 0.6, durMul: 1.1 },
    balanced: { max: 3, buffer: 15, lunch: 60, dinner: 75, late: 1, night: 1, fill: 0.75, durMul: 1 },
    packed: { max: 4, buffer: 10, lunch: 45, dinner: 60, late: 1, night: 2, fill: 0.9, durMul: 1 },
  };
  const PRICE_USD = { "$": 8, "$$": 20, "$$$": 45, "$$$$": 90 };
  const LUNCH = { earliest: 11 * 60 + 45, nominal: 12 * 60, latest: 13 * 60 + 45 };
  const DINNER = { earliest: 17 * 60 + 45, nominal: 18 * 60 + 15, latest: 20 * 60 + 30 };
  const KIND_OF = { shopping: "shopping", nightlife: "nightlife", food: "meal" };
  const round5 = (m) => Math.ceil(m / 5) * 5;
  const hasPos = (o) => o && o.lat != null && o.lng != null && isFinite(o.lat) && isFinite(o.lng);
  const kmBetween = (a, b) => (hasPos(a) && hasPos(b) ? U.km([+a.lng, +a.lat], [+b.lng, +b.lat]) : null);
  const minsBetween = (a, b) => { const k = kmBetween(a, b); return k == null ? 0 : k < 0.15 ? 0 : U.travelMinutes(k); };
  const mapsSearch = (q, pos) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q + (hasPos(pos) ? ` ${(+pos.lat).toFixed(5)},${(+pos.lng).toFixed(5)}` : ""))}`;

  // ───────────────────────────── Candidates ─────────────────────────────
  function isUnscheduled(e) { return e.kind !== "travel" && e.kind !== "lodging" && e.kind !== "note" && (!e.date || !e.start); }
  function isPrevGenerated(e) { return e.ref?.generated && e.status === "idea"; }
  const SLOTTABLE = new Set(["activity", "shopping", "nightlife"]);
  /** Event that a re-plan (keepExisting: false) may move or rebuild: not booked, not lodging/notes, not long-distance travel. */
  function isReplannable(e) {
    if (!e.start || e.status === "booked" || e.kind === "lodging" || e.kind === "note") return false;
    if (e.kind === "travel" && (e.intercity || e.mode === "flight" || e.mode === "train" || e.mode === "ferry")) return false;
    return true;
  }

  function placeCandidate(p, guideKey, idx, r, jitter) {
    if (!p || !p.name || p.category === "transit" || p.category === "food") return null;
    const bt = parseBestTime(p.bestTime, p.category);
    const hours = parseHours(p.hours);
    let dur = parseDuration(p.duration) ?? 90;
    dur = U.clamp(dur, 20, 480);
    const kind = KIND_OF[p.category] || (bt.slot === "night" && p.category === "nightlife" ? "nightlife" : "activity");
    const notes = [p.whyGo || p.summary, p.bestTime && `Best time: ${p.bestTime}`, p.tips && `Tip: ${p.tips}`, p.hours && `Hours: ${p.hours}`, p.ticket && `Ticket: ${p.ticket}`].filter(Boolean).join("\n");
    const links = [];
    if (p.url) links.push({ label: "Info", url: p.url });
    if (hasPos(p)) links.push({ label: "Google Maps", url: mapsSearch(p.name, p) });
    return {
      key: "g:" + guideKey + ":" + p.name, src: "guide", name: p.name, title: p.name, kind, category: p.category || "sight",
      lat: hasPos(p) ? +p.lat : null, lng: hasPos(p) ? +p.lng : null, dur, slot: bt.slot, pref: bt.pref,
      open: hours?.open ?? null, close: hours ? (hours.lastEntry != null ? Math.min(hours.close ?? 1439, hours.lastEntry + dur) : hours.close) : null,
      closedDays: parseClosedDays(p.hours), includesLunch: /lunch/i.test(p.duration || ""),
      cost: p.priceUsd > 0 ? { usd: +p.priceUsd, perPerson: true, label: p.ticket ? String(p.ticket).split(/[;(]/)[0].trim().slice(0, 40) : null } : null,
      notes, links, location: p.name, ref: { place: p.name, guide: guideKey },
      prio: 1 + idx * 0.01 + (jitter ? r() * 0.6 : 0),
    };
  }

  function ideaCandidate(e, r, jitter, guide) {
    let dur = e._dur || (e.start && e.end ? U.toMin(e.end) - U.toMin(e.start) : 90);
    if (!(dur > 0)) dur = 90;
    let bt = e.kind === "nightlife" ? { slot: "night", pref: 20 * 60 } : { slot: "any", pref: null };
    // same place in the city guide? borrow its best time and opening hours
    const gp = (guide?.places || []).find((p) => p.category !== "transit" && (sameName(p.name, e.ref?.place) || sameName(p.name, e.title) || sameName(p.name, e.location)));
    const hours = gp ? parseHours(gp.hours) : null;
    if (gp?.bestTime) bt = parseBestTime(gp.bestTime, gp.category);
    // a re-timed event keeps the part of the day it was planned for
    if (e._origStart != null) {
      const t = e._origStart;
      bt = t >= 18 * 60 + 30 ? { slot: "night", pref: t } : t >= 16 * 60 ? { slot: "late", pref: t } : t < 11 * 60 + 30 ? { slot: "morning", pref: bt.slot === "morning" ? bt.pref : null } : { slot: bt.slot === "any" || bt.slot === "afternoon" ? bt.slot : "any", pref: bt.slot === "afternoon" ? bt.pref : null };
    }
    if (/night|evening|light show|after dark|bar|club/i.test(e.title) && bt.slot === "any") bt = { slot: "night", pref: 19 * 60 };
    return {
      open: hours?.open ?? null, close: hours?.close ?? null, closedDays: gp ? parseClosedDays(gp.hours) : new Set(),
      key: "i:" + e.id, src: "idea", idea: e, name: e.title, title: e.title, kind: e.kind === "meal" ? "meal" : e.kind || "activity", category: e.kind,
      lat: hasPos(e) ? +e.lat : null, lng: hasPos(e) ? +e.lng : null, dur: U.clamp(dur, 20, 600), slot: bt.slot, pref: bt.pref, fixedDate: e.date || null, includesLunch: false, prio: jitter ? r() * 0.3 : 0,
    };
  }

  function foodCandidates(guide, key) {
    return (guide?.food || []).filter((f) => f && f.name).map((f) => {
      const h = parseHours(f.hours);
      const late = h?.open != null && h.open >= 15 * 60;
      const kindTxt = `${f.cuisine || ""} ${f.name}`.toLowerCase();
      const skip = /convenience|station|vending|supermarket/.test(kindTxt);
      const light = /bakery|dessert|caf[eé]|coffee|tea ?house|snack|egg tart|ice cream|cha chaan teng/.test(kindTxt);
      const notes = [f.summary, f.mustOrder?.length && `Order: ${f.mustOrder.join(", ")}`, f.tips && `Tip: ${f.tips}`, f.hours && `Hours: ${f.hours}`].filter(Boolean).join("\n");
      return {
        key: "f:" + key + ":" + f.name, name: f.name, localName: f.localName, cuisine: f.cuisine, price: f.price, area: f.area,
        lat: hasPos(f) ? +f.lat : null, lng: hasPos(f) ? +f.lng : null, open: h?.open ?? null, close: h?.close ?? null, dinnerOnly: late, skip, light,
        closedDays: parseClosedDays(f.hours), notes, ref: { food: f.name, guide: key },
        links: hasPos(f) ? [{ label: "Google Maps", url: mapsSearch(f.name, f) }] : [],
        cost: PRICE_USD[f.price] ? { usd: PRICE_USD[f.price], perPerson: true, label: `${f.price} · estimate` } : null,
      };
    }).filter((f) => !f.skip);
  }

  // ───────────────────────────── Route ordering ─────────────────────────────
  /** Order items starting from `start` to minimise travel + time-of-day penalties. Nearest neighbour, then 2-opt. */
  function orderRoute(items, start) {
    if (items.length < 2) return items.slice();
    const cost = (seq) => {
      let c = 0, prev = start;
      seq.forEach((it, i) => {
        c += minsBetween(prev, it);
        if (hasPos(it)) prev = it;
        if (it.slot === "morning") c += i * 45;
        if (it.slot === "late") c += (seq.length - 1 - i) * 60;
        if (it.slot === "afternoon" && i === 0) c += 25;
        if (it.pref != null && i > 0 && seq[i - 1].pref != null && seq[i - 1].pref > it.pref) c += 40;
      });
      return c;
    };
    // nearest neighbour (morning items pulled forward, late items pushed back)
    const left = items.slice(), seq = [];
    let cur = start;
    while (left.length) {
      let bi = 0, bc = Infinity;
      left.forEach((it, i) => {
        const c = minsBetween(cur, it) + (it.slot === "morning" ? -30 : 0) + (it.slot === "late" ? 120 : 0);
        if (c < bc) { bc = c; bi = i; }
      });
      const [it] = left.splice(bi, 1); seq.push(it); if (hasPos(it)) cur = it;
    }
    // 2-opt
    let best = seq, bestC = cost(seq), improved = true, guard = 0;
    while (improved && guard++ < 50) {
      improved = false;
      for (let i = 0; i < best.length - 1; i++) for (let j = i + 1; j < best.length; j++) {
        const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        const c = cost(cand);
        if (c + 0.01 < bestC) { best = cand; bestC = c; improved = true; }
      }
    }
    return best;
  }

  // ───────────────────────────── Day structure ─────────────────────────────
  function travelBuffers(e) {
    const far = e.intercity || e.mode === "flight" || e.mode === "train";
    const before = e.mode === "flight" ? 90 : far ? 75 : 15;
    const after = e.mode === "flight" ? 60 : far ? 45 : 0;
    return { before, after };
  }

  /** Splits a day into segments (one per stay you're in) with free windows between fixed blocks. */
  function daySegments(plan, date, o, fixedEvents) {
    const dayStart = o.dayStartMin, dayEnd = o.dayEndMin;
    const blocks = [];
    let lunchDone = false, dinnerDone = false;
    fixedEvents.forEach((e) => {
      let s = U.toMin(e.start), en = e.end ? U.toMin(e.end) : s + 60;
      if (e.date !== date) { // multi-day event spilling into this date
        if (!(e.endDate && e.date < date && date <= e.endDate)) return;
        s = 0; en = e.endDate === date && e.end ? U.toMin(e.end) : 24 * 60;
      } else if (e.endDate && e.endDate > date) en = 24 * 60;
      if (en <= s) en = 24 * 60; // overnight
      const lastStay = plan.stays.at(-1), firstStay = plan.stays[0];
      if (e.kind === "travel" && !e.intercity && (e.mode === "flight" || e.mode === "train")) {
        if (lastStay?.checkout && date >= lastStay.checkout) en = 24 * 60;       // flying home: the trip is over
        else if (firstStay?.checkin && date <= firstStay.checkin) s = Math.min(s, 0); // arriving: nothing before
      }
      const buf = e.kind === "travel" ? travelBuffers(e) : { before: 10, after: 10 };
      blocks.push({ s: s - buf.before, e: en + buf.after, ev: e });
      if (e.kind === "meal") {
        if (s < 14 * 60 + 30 && en > 11 * 60 + 15) lunchDone = true;
        if (s < 21 * 60 && en > 17 * 60 + 30) dinnerDone = true;
      }
    });
    blocks.sort((a, b) => a.s - b.s);

    // Segment boundaries = intercity travel events of this date
    const legs = fixedEvents.filter((e) => e.kind === "travel" && e.intercity && e.date === date && e.start).sort(App.q.cmpEvents);
    const after = App.q.stayForDate(plan, date);
    // where you wake up on a travel day; null when it's not one of the plan's stops (e.g. the trip's origin)
    const before = plan.stays.find((s) => s.checkout === date) || (legs.length ? nearestStay(plan, legs[0].from) : null);
    const segs = [];
    let segStart = dayStart, stay = legs.length ? before : after;
    legs.forEach((l) => {
      const b = travelBuffers(l);
      segs.push({ stay, s: segStart, e: Math.min(dayEnd, U.toMin(l.start) - b.before) });
      let arr = l.end ? U.toMin(l.end) : U.toMin(l.start) + 120;
      if (arr <= U.toMin(l.start) || (l.endDate && l.endDate > date)) arr = 24 * 60;
      segStart = Math.max(dayStart, arr + b.after);
      stay = (l.stayId && App.q.stay(plan, l.stayId)) || nearestStay(plan, l.to) || after;
    });
    segs.push({ stay, s: segStart, e: dayEnd });

    return segs.filter((g) => g.e - g.s >= 45 && (g.stay || !plan.stays.length)).map((g) => {
      const hotel = g.stay?.hotel && hasPos(g.stay.hotel) ? { lat: +g.stay.hotel.lat, lng: +g.stay.hotel.lng, name: g.stay.hotel.name } : hasPos(g.stay) ? { lat: +g.stay.lat, lng: +g.stay.lng, name: g.stay.name } : null;
      // free windows = segment minus blocks
      const windows = [];
      let cur = g.s, pos = hotel;
      blocks.forEach((b) => {
        if (b.e <= cur || b.s >= g.e) { if (b.e <= g.s && hasPos(b.ev) && b.ev.kind !== "travel") pos = { lat: +b.ev.lat, lng: +b.ev.lng, name: b.ev.title }; return; }
        if (b.s > cur) windows.push({ s: cur, e: Math.min(b.s, g.e), pos });
        cur = Math.max(cur, b.e);
        if (hasPos(b.ev) && b.ev.kind !== "travel") pos = { lat: +b.ev.lat, lng: +b.ev.lng, name: b.ev.title };
        else if (b.ev.kind === "travel" && hasPos(b.ev.to)) pos = { lat: +b.ev.to.lat, lng: +b.ev.to.lng, name: b.ev.to.name };
      });
      if (cur < g.e) windows.push({ s: cur, e: g.e, pos });
      const free = windows.filter((w) => w.e - w.s >= 30);
      return { stay: g.stay, s: g.s, e: g.e, hotel, windows: free, freeMin: free.reduce((a, w) => a + w.e - w.s, 0) };
    }).map((seg) => Object.assign(seg, { lunchDone, dinnerDone, fixedActs: blocks.filter((b) => b.ev.kind !== "travel" && b.ev.kind !== "meal" && b.s < seg.e && b.e > seg.s).length }));
  }
  function nearestStay(plan, pt) {
    if (!hasPos(pt)) return null;
    let best = null, bk = Infinity;
    plan.stays.forEach((s) => { const k = kmBetween(s, pt); if (k != null && k < bk) { bk = k; best = s; } });
    return bk < 80 ? best : null;
  }

  // ───────────────────────────── Generator ─────────────────────────────
  function normOpts(plan, opts = {}) {
    const o = Object.assign({ pace: "balanced", dayStart: "09:00", dayEnd: "21:00", meals: true, includeGuide: true, keepExisting: true, replaceGenerated: false, seed: 0 }, opts);
    if (!PACE[o.pace]) o.pace = "balanced";
    o.dayStartMin = U.clamp(U.toMin(o.dayStart) ?? 540, 0, 23 * 60);
    o.dayEndMin = U.clamp(U.toMin(o.dayEnd) ?? 1260, 0, 24 * 60 - 1);
    if (o.dayEndMin - o.dayStartMin < 120) o.dayEndMin = Math.min(24 * 60 - 1, o.dayStartMin + 120);
    if (!o.dates?.length) {
      const st = o.stayId && App.q.stay(plan, o.stayId);
      o.dates = st?.checkin && st?.checkout ? U.dateRange(st.checkin, st.checkout) : App.q.days(plan);
    }
    o.dates = [...new Set(o.dates)].sort();
    return o;
  }

  function run(plan, opts) {
    const o = normOpts(plan, opts);
    const P = PACE[o.pace], r = rng(o.seed || 1), jitter = !!o.seed;
    const empty = { events: [], days: [], stats: { activities: 0, meals: 0, travel: 0, km: 0, ideas: 0 }, opts: o };
    if (!plan) return empty;
    const dateSet = new Set(o.dates);
    const inScope = (e) => dateSet.has(e.date) && (!o.stayId || e.stayId === o.stayId);
    const replaced = (e) => inScope(e) && ((o.replaceGenerated && isPrevGenerated(e)) || (!o.keepExisting && isReplannable(e)));
    // re-plan mode: your own activities are re-timed on their original day; meals and local transfers are rebuilt
    const reslot = (e) => replaced(e) && (e.ref?.fromIdea || SLOTTABLE.has(e.kind)) && !(e.ref?.generated && !e.ref?.fromIdea);

    // Existing events that stay on the plan
    const kept = plan.events.filter((e) => !replaced(e));
    // Ideas: still-unscheduled events, plus ideas that the replaced generation had scheduled
    const ideaEvents = plan.events.filter((e) => reslot(e) || (!replaced(e) && isUnscheduled(e)))
      .map((e) => (replaced(e) ? { ...e, date: e.ref?.fromIdea ? e.ref.ideaDate || null : e.date, start: null, end: null, _dur: e.start && e.end ? U.toMin(e.end) - U.toMin(e.start) : null, _origStart: e.start ? U.toMin(e.start) : null, _reslot: true } : e));
    // Names already on the plan (dedupe guide picks)
    const taken = kept.filter((e) => !isUnscheduled(e)).flatMap((e) => [e.title, e.location, e.ref?.place, e.ref?.food]).filter(Boolean);
    const isTaken = (name) => taken.some((t) => sameName(t, name));
    const usedFood = new Set(kept.map((e) => e.ref?.food).filter(Boolean).map(norm));

    // Candidate pools per stay
    const pools = new Map();
    const poolFor = (stay) => {
      const id = stay?.id || "_none";
      if (pools.has(id)) return pools.get(id);
      const guide = stay && o.includeGuide ? App.data.guideFor(stay) : null;
      const gk = stay?.dataKey || stay?.id || "";
      const ideas = ideaEvents.filter((e) => (stay ? e.stayId === stay.id || (!e.stayId && plan.stays.length === 1) : !e.stayId)).map((e) => ideaCandidate(e, r, jitter, stay ? App.data.guideFor(stay) : null));
      const places = guide ? (guide.places || []).map((p, i) => placeCandidate(p, gk, i, r, jitter)).filter((c) => c && !isTaken(c.name) && !ideas.some((i) => sameName(i.name, c.name))) : [];
      const pool = { stay, guide, items: [...ideas, ...places].sort((a, b) => a.prio - b.prio), food: guide ? foodCandidates(guide, gk) : [] };
      pools.set(id, pool);
      return pool;
    };

    // Remaining-days counter for spreading a stay's places across its days
    const segsByDate = {};
    o.dates.forEach((d) => {
      const fixed = kept.filter((e) => e.start && (e.date === d || (e.endDate && e.date < d && d <= e.endDate)) && !isUnscheduled(e))
        .filter((e) => o.keepExisting || e.kind === "travel" || e.status === "booked" || e.kind === "lodging");
      segsByDate[d] = daySegments(plan, d, o, fixed).filter((s) => !o.stayId || s.stay?.id === o.stayId);
    });
    const fullDay = o.dayEndMin - o.dayStartMin;
    const remainingFor = (stay, fromDate) => o.dates.filter((d) => d >= fromDate).reduce((a, d) => a + (segsByDate[d] || []).filter((s) => s.stay === stay).reduce((x, s) => x + Math.min(1, s.freeMin / fullDay), 0), 0);

    const events = [], days = [];
    const mk = (base) => ({ id: U.uid("ev"), endDate: null, mode: null, from: null, to: null, intercity: false, optional: false, color: null, status: "idea", links: [], notes: "", cost: null, location: "", lat: null, lng: null, ...base });

    o.dates.forEach((date) => {
      const dow = U.dt(date).getDay();
      const dayOut = { date, stayIds: [], km: 0, items: [] };
      (segsByDate[date] || []).forEach((seg) => {
        if (!seg.windows.length) return;
        const pool = poolFor(seg.stay);
        const stayId = seg.stay?.id || null;
        dayOut.stayIds.push(stayId);
        const avail = pool.items.filter((c) => !c.closedDays.has(dow) && (!c.fixedDate || c.fixedDate === date));
        const lastEnd = seg.windows.at(-1).e, firstStart = seg.windows[0].s;

        // ── choose today's set ──
        const daysLeft = Math.max(1, remainingFor(seg.stay, date));
        const share = Math.min(1, seg.freeMin / fullDay);
        let target = Math.ceil((avail.filter((c) => !c.fixedDate).length / daysLeft) * share) + avail.filter((c) => c.fixedDate === date).length;
        target = Math.min(Math.max(0, P.max - Math.min(seg.fixedActs, P.max - 1)), Math.max(target, seg.freeMin >= 150 && avail.length ? 1 : 0));
        if (seg.freeMin < 150) target = Math.min(target, 1);
        const overlapMin = (a, b) => seg.windows.reduce((x, w) => x + Math.max(0, Math.min(w.e, b) - Math.max(w.s, a)), 0);
        const dayBudget = overlapMin(0, 18 * 60) * P.fill - (o.meals ? P.lunch : 0);
        const nightBudget = Math.max(0, overlapMin(19 * 60, 24 * 60) - 10);
        const canNight = lastEnd >= 20 * 60, canLate = lastEnd >= 17 * 60 + 30;
        const fits = (c) => (c.slot !== "night" || canNight) && (c.slot !== "late" || canLate) && (c.slot !== "morning" || c.pref == null || firstStart <= c.pref + 120)
          && (c.close == null || c.close - Math.max(c.open ?? 0, firstStart) >= Math.min(c.dur, 60)) && c.dur * P.durMul <= seg.freeMin - 30;
        const chosen = [];
        let used = 0, usedNight = 0;
        const cnt = (slot) => chosen.filter((c) => c.slot === slot).length;
        const cost = (c) => (c.slot === "night" ? Math.min(c.dur, 120) : c.dur * P.durMul) + 20;
        const fitsBudget = (c) => (c.slot === "night" ? usedNight + Math.min(c.dur, 120) * 0.6 <= nightBudget : used + c.dur * P.durMul <= Math.max(dayBudget, chosen.length ? 0 : c.dur * P.durMul));
        const add = (c) => { chosen.push(c); if (c.slot === "night") usedNight += cost(c); else used += cost(c); };
        // must-do ideas pinned to this date first
        avail.filter((c) => c.fixedDate === date && fits(c)).forEach(add);
        const rest = avail.filter((c) => !chosen.includes(c) && fits(c));
        const dayRest = rest.filter((c) => c.slot !== "night" && (c.slot !== "late" || c.dur >= 150) && fitsBudget(c));
        const seed = dayRest.sort((a, b) => (a.prio - Math.min(a.dur, 360) / 240 - (a.src === "idea" ? 5 : 0)) - (b.prio - Math.min(b.dur, 360) / 240 - (b.src === "idea" ? 5 : 0)))[0] || rest[0];
        if (seed && chosen.length < target && fitsBudget(seed)) add(seed);
        while (chosen.length < target) {
          const located = chosen.filter(hasPos);
          const centre = located.length ? { lat: located.reduce((a, c) => a + c.lat, 0) / located.length, lng: located.reduce((a, c) => a + c.lng, 0) / located.length } : seg.hotel;
          let best = null, bc = Infinity;
          rest.forEach((c) => {
            if (chosen.includes(c)) return;
            if ((c.slot === "night" || c.slot === "late") && cnt(c.slot) >= P[c.slot]) return;
            if (!fitsBudget(c)) return;
            const k = kmBetween(centre, c);
            const sc = (k == null ? 8 : k) + c.prio * 3 + (c.src === "idea" ? -5 : 0);
            if (sc < bc) { bc = sc; best = c; }
          });
          if (!best) break;
          add(best);
        }
        if (o.debug) dayOut.debug = (dayOut.debug || []).concat({ stay: stayId, target, freeMin: seg.freeMin, windows: seg.windows.map((w) => U.toHHMM(w.s) + "-" + U.toHHMM(w.e)), chosen: chosen.map((c) => c.name + "/" + c.slot + "/" + c.dur), avail: avail.length });
        // nothing to do here: leave the time free (but still suggest meals from the guide's restaurants)
        if (!chosen.length && !seg.fixedActs && !(o.meals && pool.food.length)) return;

        // ── lay out the timeline ──
        const dayItems = orderRoute(chosen.filter((c) => c.slot !== "night"), seg.windows[0].pos || seg.hotel);
        const nightItems = chosen.filter((c) => c.slot === "night").sort((a, b) => (a.pref ?? 0) - (b.pref ?? 0));
        let wi = 0, cur = seg.windows[0].s, pos = seg.windows[0].pos || seg.hotel, placedAny = false;
        let lunchDone = seg.lunchDone || !o.meals || seg.windows.every((w) => w.e < LUNCH.earliest || w.s > LUNCH.latest);
        let dinnerDone = seg.dinnerDone || !o.meals || seg.windows.every((w) => w.e < DINNER.earliest + 45 || w.s > DINNER.latest);
        const segOut = [];

        /** Try to place an item: returns a slot in the current or a later window, or null. */
        const tryPlace = (it, dur, { earliest = 0, latestStart = 24 * 60, minDur = dur } = {}) => {
          for (let w = wi; w < seg.windows.length; w++) {
            const W = seg.windows[w];
            const c0 = w === wi ? cur : W.s;
            const p0 = w === wi ? pos : W.pos || pos;
            const km = kmBetween(p0, it), tm = round5(minsBetween(p0, it));
            const buf = c0 > W.s || (w === wi && placedAny) ? P.buffer : 0;
            const start = round5(Math.max(c0 + buf + tm, earliest, it.open ?? 0));
            if (start > latestStart) return null;
            // shorten a long visit (down to minDur) rather than drop it when the window or closing time is tight
            const limit = Math.min(W.e, o.dayEndMin, it.close ?? 24 * 60);
            const end = Math.min(start + dur, Math.floor(limit / 5) * 5);
            if (end - start < minDur) continue;
            return { w, start, end, km, tm, from: p0, short: end - start < dur };
          }
          return null;
        };
        const commit = (slot, ev, it) => {
          if (slot.w !== wi) { wi = slot.w; }
          if (slot.km != null) dayOut.km += slot.km;
          if (slot.tm > 15 && slot.from) {
            const walk = slot.km < 1.6;
            segOut.push(mk({ kind: "travel", mode: walk ? "walk" : "car", title: `${walk ? "Walk" : "Taxi"} to ${it.title || it.name}`, date, start: U.toHHMM(slot.start - slot.tm), end: U.toHHMM(slot.start), stayId,
              from: { name: slot.from.name || "Previous stop", lat: slot.from.lat, lng: slot.from.lng }, to: { name: it.title || it.name, lat: it.lat, lng: it.lng },
              location: slot.from.name || "", lat: slot.from.lat, lng: slot.from.lng, notes: U.travelText(slot.km) + (walk ? "" : ". Didi/taxi, or check transit."), ref: { generated: true, travelFor: ev.id }, _km: slot.km }));
          }
          segOut.push(ev);
          cur = slot.end; placedAny = true;
          if (hasPos(it)) pos = { lat: it.lat, lng: it.lng, name: it.title || it.name };
        };
        const activityEvent = (it, slot) => {
          const base = { kind: it.kind === "meal" ? "meal" : it.kind, title: it.title, date, start: U.toHHMM(slot.start), end: U.toHHMM(slot.end), stayId, location: it.location || it.idea?.location || "", lat: it.lat, lng: it.lng, _km: slot.km };
          if (it.src === "idea") {
            const e = it.idea;
            const orig = plan.events.find((x) => x.id === e.id) || e;
            const copy = clean(U.clone(e));
            // a re-timed existing event keeps its status and isn't flagged as auto-planned; a scheduled idea is
            const ref = e._reslot && !orig.ref?.fromIdea ? { ...(orig.ref || {}) } : { ...(orig.ref || {}), generated: true, fromIdea: true, ideaDate: orig.ref?.fromIdea ? orig.ref.ideaDate ?? null : e.date || null };
            return { ...copy, ...base, id: e.id, kind: e.kind || base.kind, status: e.status || "idea", ref, _idea: !e._reslot || !!orig.ref?.fromIdea, _moved: e._reslot && !orig.ref?.fromIdea };
          }
          const short = slot.short ? `Shortened to fit your day (guide suggests ${U.duration("00:00", U.toHHMM(it.dur))}).\n` : "";
          return mk({ ...base, cost: it.cost, notes: short + (it.notes || ""), links: it.links, ref: { ...it.ref, generated: true } });
        };
        const pickFood = (near1, near2, mealT, type) => {
          const cands = pool.food.filter((f) => !usedFood.has(norm(f.name)) && !f.closedDays.has(dow) && !isTaken(f.name)
            && (type === "lunch" ? !f.dinnerOnly && (f.open == null || f.open <= mealT + 30) : !(f.light && /bakery|dessert|egg tart|ice cream|coffee/.test(`${f.cuisine} ${f.name}`.toLowerCase())) && (f.close == null || f.close >= mealT + 60)));
          const nearest = (a, b, wb, max) => {
            let best = null, bk = Infinity;
            cands.forEach((f) => {
              const k = (kmBetween(a, f) ?? 6) + (b ? (kmBetween(b, f) ?? 6) * wb : 0) + (hasPos(f) ? 0 : 4);
              if (k < bk) { bk = k; best = f; }
            });
            return best && (!hasPos(best) || bk < max) ? best : null;
          };
          // near where you are (and where you're going next); after a far day trip, near the next stop or the hotel
          return nearest(near1, near2, 0.6, 12) || (near2 && nearest(near2, null, 0, 4)) || (seg.hotel && nearest(seg.hotel, null, 0, 4)) || null;
        };
        const placeMeal = (type, nextIt, latest) => {
          const M = { ...(type === "lunch" ? LUNCH : DINNER) }, dur = type === "lunch" ? P.lunch : P.dinner;
          if (latest) M.latest = latest;
          const f = pickFood(pos, nextIt, M.nominal, type);
          const label = type === "lunch" ? "Lunch" : "Dinner";
          if (f) {
            const it = { ...f, title: `${label}: ${f.name}` };
            const slot = tryPlace(it, dur, { earliest: M.earliest, latestStart: M.latest });
            if (slot) {
              usedFood.add(norm(f.name));
              commit(slot, mk({ kind: "meal", title: it.title, date, start: U.toHHMM(slot.start), end: U.toHHMM(slot.end), stayId, location: [f.localName, f.area].filter(Boolean).join(" · ") || f.name, lat: f.lat, lng: f.lng,
                cost: f.cost, notes: [f.cuisine && `${f.cuisine}${f.price ? ` · ${f.price}` : ""}`, f.notes].filter(Boolean).join("\n"), links: f.links, ref: { ...f.ref, generated: true }, _km: slot.km }), it);
              return true;
            }
          }
          // No guide food (or none fits): a flexible placeholder only when the day has something else going on
          if (!placedAny && !seg.fixedActs && !dayItems.length && !nightItems.length) return false;
          const ph = { title: label, lat: null, lng: null };
          const slot = tryPlace(ph, dur, { earliest: M.earliest, latestStart: M.latest });
          if (!slot) return false;
          const near = pos?.name ? `near ${pos.name}` : seg.stay ? `in ${seg.stay.name}` : "nearby";
          commit(slot, mk({ kind: "meal", title: label, date, start: U.toHHMM(slot.start), end: U.toHHMM(slot.end), stayId, location: near.replace(/^near /, "Near ").replace(/^in /, "In "),
            notes: `Flexible ${type} slot: pick somewhere ${near}.${pool.guide ? "" : " This stop has no city guide, so no restaurant was suggested."}`,
            links: [{ label: "Restaurants nearby", url: hasPos(pos) ? `https://www.google.com/maps/search/restaurants/@${(+pos.lat).toFixed(5)},${(+pos.lng).toFixed(5)},15z` : mapsSearch(`restaurants ${seg.stay?.name || ""}`.trim(), null) }],
            ref: { generated: true, placeholder: true } }), ph);
          return true;
        };

        const placedKeys = new Set();
        dayItems.forEach((it) => {
          const dur = Math.max(10, Math.round(it.dur * P.durMul / 5) * 5), minDur = Math.min(dur, Math.max(30, Math.round(dur * 0.7 / 5) * 5));
          const earliest = it.pref != null && (it.slot !== "any" || it.pref > cur) ? it.pref : it.slot === "afternoon" ? 13 * 60 : 0;
          let slot = tryPlace(it, dur, { earliest, minDur });
          if (!slot) return;
          const lunchFirst = slot.start >= LUNCH.earliest - 15 || (slot.start >= 11 * 60 && slot.end > LUNCH.nominal + 75 && !it.includesLunch);
          if (!lunchDone && lunchFirst && (cur >= 10 * 60 + 30 || slot.start >= LUNCH.nominal) && cur <= LUNCH.latest) {
            lunchDone = placeMeal("lunch", it) || cur > LUNCH.latest; slot = tryPlace(it, dur, { earliest, minDur });
            if (!slot) return;
          } else if (!lunchDone && slot.end > 13 * 60 + 30 && slot.start < LUNCH.earliest && it.includesLunch) lunchDone = true;
          const ev = activityEvent(it, slot);
          if (!lunchDone && slot.start < LUNCH.earliest && slot.end > 14 * 60 + 30) { ev.notes = `Plan lunch during this visit (around 12:30).\n${ev.notes || ""}`.trim(); lunchDone = true; }
          commit(slot, ev, it);
          placedKeys.add(it.key);
          if (!lunchDone && cur >= LUNCH.nominal - 10 && cur <= 14 * 60 + 30) lunchDone = placeMeal("lunch", null, 14 * 60 + 30) || true;
        });
        if (!lunchDone && cur <= LUNCH.latest && (placedAny || seg.fixedActs || nightItems.length)) placeMeal("lunch", null);
        if (!dinnerDone && (placedAny || seg.fixedActs || nightItems.length)) {
          if (cur < DINNER.earliest - 60 && !nightItems.length) { /* long gap: dinner still at dinner time */ }
          placeMeal("dinner", nightItems[0] || null);
        }
        nightItems.forEach((it) => {
          const dur = Math.max(10, Math.round(it.dur * P.durMul / 5) * 5);
          const slot = tryPlace(it, dur, { earliest: it.pref ?? 19 * 60, minDur: Math.min(dur, Math.max(30, Math.round(dur * 0.6 / 5) * 5)) });
          if (!slot) return;
          commit(slot, activityEvent(it, slot), it);
          placedKeys.add(it.key);
        });
        // consume placed items from the pool so they aren't repeated on later days
        pool.items = pool.items.filter((c) => !placedKeys.has(c.key));
        events.push(...segOut);
        dayOut.items.push(...segOut);
      });
      if (dayOut.items.length) days.push(dayOut);
      else if (o.debug) days.push(dayOut);
    });

    events.sort(App.q.cmpEvents);
    const real = events.filter((e) => e.kind !== "travel");
    const stats = {
      activities: real.filter((e) => e.kind !== "meal").length,
      meals: real.filter((e) => e.kind === "meal").length,
      travel: events.filter((e) => e.kind === "travel").length,
      ideas: events.filter((e) => e._idea).length,
      moved: events.filter((e) => e._moved).length,
      km: Math.round(days.reduce((a, d) => a + d.km, 0)),
    };
    return { events, days, stats, opts: o, replaceIds: plan.events.filter(replaced).map((e) => e.id), reslotIds: plan.events.filter(reslot).map((e) => e.id) };
  }

  /** Pure: returns new Event objects (not saved). Scheduled ideas keep their original id. */
  function generate(plan, opts) {
    return run(plan, opts).events.map(clean);
  }
  const clean = (e) => { const c = {}; Object.keys(e).forEach((k) => { if (k[0] !== "_") c[k] = e[k]; }); return c; };

  // ───────────────────────────── Dialog ─────────────────────────────
  const CSS = `
.sched { display: flex; flex-direction: column; gap: 14px; }
.sched-intro { display: flex; gap: 10px; align-items: flex-start; background: var(--blue-bg); color: var(--blue-ink); border-radius: var(--radius-sm); padding: 10px 12px; font-size: 13px; }
.sched-intro b { font-weight: 600; }
.sched-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; }
.sched-grid .tb-field { margin: 0; }
.sched-grid .tb-seg { align-self: flex-start; }
.sched-foot-note { margin: -4px 0 0; }
.sched-scope { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.sched-scope .tb-select { width: auto; flex: 1; min-width: 160px; height: 36px; }
.sched-times { display: flex; gap: 8px; align-items: center; }
.sched-times .tb-input { height: 36px; width: 120px; }
.sched-toggles { display: flex; flex-wrap: wrap; gap: 6px 16px; }
.sched-toggles label { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; min-height: 32px; font-size: 13.5px; }
.sched-toggles input { width: 16px; height: 16px; accent-color: var(--blue); }
.sched-stats { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between; border-top: 1px solid var(--line); padding-top: 12px; }
.sched-stats .chips { display: flex; gap: 6px; flex-wrap: wrap; }
.sched-preview { border: 1px solid var(--line); border-radius: var(--radius); max-height: 46vh; overflow: auto; background: var(--bg); }
.sched-preview.busy { opacity: .55; transition: opacity .1s; }
.sched-day { border-bottom: 1px solid var(--line); }
.sched-day:last-child { border-bottom: 0; }
.sched-day-h { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 10px; padding: 8px 12px; background: var(--bg-2); border-bottom: 1px solid var(--line); font-weight: 600; font-size: 13px; }
.sched-day-h .dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
.sched-day-h small { color: var(--muted); font-weight: 400; margin-left: auto; white-space: nowrap; }
.sched-day-h input, .sched-item input { width: 16px; height: 16px; accent-color: var(--blue); flex: none; margin: 0; cursor: pointer; }
.sched-item { display: grid; grid-template-columns: 18px 124px 22px 1fr; gap: 8px; align-items: start; padding: 7px 12px; cursor: pointer; }
.sched-item:hover { background: var(--bg-2); }
.sched-item .t { color: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; padding-top: 1px; }
.sched-item .ic { text-align: center; }
.sched-item .ti { min-width: 0; }
.sched-item .ti b { font-weight: 500; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sched-item .ti small { color: var(--muted); font-size: 12px; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sched-item.travel { padding-top: 2px; padding-bottom: 2px; color: var(--muted); font-size: 12.5px; cursor: default; }
.sched-item.travel .ti b { font-weight: 400; }
.sched-item.off .ti, .sched-item.off .ic, .sched-item.off .t { opacity: .45; text-decoration: line-through; }
.sched-item .tag { margin-left: 6px; vertical-align: 1px; }
.sched-empty { padding: 28px 16px; text-align: center; color: var(--muted); }
.sched-empty .big { font-size: 34px; }
.sched-foot-note { font-size: 12px; color: var(--amber); background: var(--amber-bg); border-radius: var(--radius-sm); padding: 8px 10px; }
@media (max-width: 640px) {
  .sched-grid { grid-template-columns: 1fr; }
  .sched-item { grid-template-columns: 18px 70px 20px 1fr; gap: 6px; padding: 7px 10px; }
  .sched-preview { max-height: 42vh; }
  .sched-times .tb-input { width: 100%; }
}`;
  function injectCss() {
    if ($("#sched-css")) return;
    const s = document.createElement("style"); s.id = "sched-css"; s.textContent = CSS; document.head.appendChild(s);
  }

  function open(planId, { date, stayId } = {}) {
    injectCss();
    const plan = App.store.get(planId) || App.store.active();
    if (!plan) { App.ui.toast("Create a plan first"); App.editor?.newPlan?.(); return; }
    const days = App.q.days(plan);
    if (!plan.stays.length || !days.length) {
      const m = App.ui.modal({
        title: "Generate itinerary", width: 460,
        body: `<div class="tb-empty" style="margin:8px auto"><div class="big">🗺️</div><h3>Add a stop first</h3><p class="tb-muted">The planner fills each day around where you're staying. Add at least one stop with dates, then come back to auto-plan your days.</p></div>`,
        actions: [{ label: "Cancel" }, { label: "Add a stop", kind: "primary", onClick: async () => {
          if (!App.editor?.addStop) { App.ui.toast("Stop editor isn't available yet"); return; }
          m.close();
          const s = await App.editor.addStop(plan.id);
          if (s) open(plan.id, { stayId: s.id });
        } }],
      });
      return m;
    }

    const prefs = App.store.prefs().scheduler || {};
    const st = {
      scope: date ? "day" : stayId ? "stay" : "trip",
      date: date && days.includes(date) ? date : days.includes(U.today()) ? U.today() : days[0],
      stayId: stayId && App.q.stay(plan, stayId) ? stayId : (App.q.stayForDate(plan, date || days[0])?.id || plan.stays[0].id),
      pace: prefs.pace || "balanced", dayStart: prefs.dayStart || "09:00", dayEnd: prefs.dayEnd || "21:00",
      meals: prefs.meals ?? true, includeGuide: prefs.includeGuide ?? true, keepExisting: true, replaceGenerated: false, seed: 0,
    };
    let result = null;
    const off = new Set(); // unchecked event ids

    const stayOpts = plan.stays.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} · ${esc(U.fmtRange(s.checkin, s.checkout))}</option>`).join("");
    const dayOpts = days.map((d) => `<option value="${d}">${esc(U.fmtDay(d))}${App.q.stayForDate(plan, d) ? ` · ${esc(App.q.stayForDate(plan, d).name)}` : ""}</option>`).join("");
    const body = U.h(`<div class="sched">
      <div class="sched-intro"><span>✨</span><span><b>Auto-planned from your ideas and the city guide.</b> Fills free time around what's already booked, keeps travel short, and adds meals. Nothing is saved until you add it, and you can undo.</span></div>
      <div class="sched-grid">
        <div class="tb-field" style="grid-column:1/-1"><span>Plan</span>
          <div class="sched-scope">
            <div class="tb-seg" role="radiogroup" aria-label="Scope" data-seg="scope">
              <button type="button" data-v="trip">Whole trip</button><button type="button" data-v="stay">A stop</button><button type="button" data-v="day">One day</button>
            </div>
            <select class="tb-select" data-k="stayId" aria-label="Stop">${stayOpts}</select>
            <select class="tb-select" data-k="date" aria-label="Day">${dayOpts}</select>
          </div>
        </div>
        <div class="tb-field"><span>Pace</span>
          <div class="tb-seg" role="radiogroup" aria-label="Pace" data-seg="pace">
            <button type="button" data-v="relaxed" title="Up to 2 sights a day, long breaks">Relaxed</button><button type="button" data-v="balanced" title="Up to 3 sights a day">Balanced</button><button type="button" data-v="packed" title="Up to 4 sights a day, short breaks">Packed</button>
          </div>
        </div>
        <div class="tb-field"><span>Day runs</span>
          <div class="sched-times"><input class="tb-input" type="time" data-k="dayStart" aria-label="Day starts" step="900"><span class="tb-muted">to</span><input class="tb-input" type="time" data-k="dayEnd" aria-label="Day ends" step="900"></div>
        </div>
      </div>
      <div class="sched-toggles">
        <label><input type="checkbox" data-k="meals"> Add lunch &amp; dinner</label>
        <label><input type="checkbox" data-k="includeGuide"> Use the city guide</label>
        <label><input type="checkbox" data-k="keepExisting"> Keep my existing events</label>
        <label data-replace-wrap><input type="checkbox" data-k="replaceGenerated"> <span data-replace-label>Replace previous auto-plan</span></label>
      </div>
      <p class="sched-foot-note" data-replan-note hidden>Re-plan mode: your activities in this range are re-timed on their day, and meals and local transfers are rebuilt. Travel between stops and booked items stay put.</p>
      <div class="sched-stats"><div class="chips" data-stats></div><button type="button" class="tb-btn sm ghost" data-all>Select all</button></div>
      <div class="sched-preview" data-preview aria-live="polite"></div>
    </div>`);

    const m = App.ui.modal({
      title: "Generate itinerary", width: 760, body, className: "sched-modal",
      actions: [
        { label: "↻ Regenerate", onClick: () => { st.seed = (st.seed || 0) + 1 + Math.floor(Math.random() * 1000); recompute(); return false; } },
        { label: "Cancel" },
        { label: "Add items", kind: "primary", onClick: () => commit() },
      ],
    });
    const foot = $(".tb-modal-foot", m.el);
    const [regenBtn, , addBtn] = $$(".tb-btn", foot);
    regenBtn.style.marginRight = "auto";
    regenBtn.title = "Shuffle for a different mix of places";
    const preview = $("[data-preview]", body);

    // controls
    const syncControls = () => {
      $$("[data-seg]", body).forEach((seg) => $$("button", seg).forEach((b) => { const on = st[seg.dataset.seg] === b.dataset.v; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); b.setAttribute("role", "radio"); }));
      $("[data-k=stayId]", body).hidden = st.scope !== "stay";
      $("[data-k=date]", body).hidden = st.scope !== "day";
      $("[data-k=stayId]", body).value = st.stayId; $("[data-k=date]", body).value = st.date;
      $("[data-k=dayStart]", body).value = st.dayStart; $("[data-k=dayEnd]", body).value = st.dayEnd;
      ["meals", "includeGuide", "keepExisting", "replaceGenerated"].forEach((k) => ($(`[data-k=${k}]`, body).checked = !!st[k]));
      const { dates, stayFilter } = scopeArgs();
      const ds = new Set(dates);
      const prev = plan.events.filter((e) => isPrevGenerated(e) && ds.has(e.date) && (!stayFilter || e.stayId === stayFilter)).length;
      $("[data-replace-wrap]", body).hidden = !prev;
      $("[data-replace-label]", body).textContent = `Replace ${prev} previously auto-planned item${prev === 1 ? "" : "s"}`;
      if (!prev) st.replaceGenerated = false;
      $("[data-replan-note]", body).hidden = st.keepExisting;
    };
    $$("[data-seg]", body).forEach((seg) => seg.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-v]"); if (!b) return;
      st[seg.dataset.seg] = b.dataset.v; recompute();
    }));
    $$("[data-k]", body).forEach((inp) => inp.addEventListener("change", () => {
      const k = inp.dataset.k;
      if (inp.type === "checkbox") st[k] = inp.checked;
      else if (inp.type === "time") { if (inp.value) st[k] = inp.value; }
      else st[k] = inp.value;
      if (k === "dayStart" || k === "dayEnd") {
        if (U.toMin(st.dayEnd) - U.toMin(st.dayStart) < 120) { App.ui.toast("Days need at least 2 hours"); st.dayEnd = U.toHHMM(Math.min(1439, U.toMin(st.dayStart) + 120)); }
      }
      recompute();
    }));
    $("[data-all]", body).onclick = () => {
      const anyOn = result.events.some((e) => !off.has(e.id) && e.kind !== "travel");
      result.events.forEach((e) => (anyOn ? off.add(e.id) : off.delete(e.id)));
      renderPreview();
    };

    function scopeArgs() {
      if (st.scope === "day") return { dates: [st.date], stayFilter: null };
      if (st.scope === "stay") { const s = App.q.stay(plan, st.stayId); return { dates: s?.checkin && s?.checkout ? U.dateRange(s.checkin, s.checkout).filter((d) => days.includes(d)) : days, stayFilter: st.stayId }; }
      return { dates: days, stayFilter: null };
    }
    function recompute() {
      syncControls();
      preview.classList.add("busy");
      // let the UI paint before the (fast, but synchronous) planning run
      requestAnimationFrame(() => setTimeout(() => {
        const { dates, stayFilter } = scopeArgs();
        const cur = App.store.get(plan.id) || plan;
        try {
          result = run(cur, { dates, stayId: stayFilter || undefined, pace: st.pace, dayStart: st.dayStart, dayEnd: st.dayEnd, meals: st.meals, includeGuide: st.includeGuide, keepExisting: st.keepExisting, replaceGenerated: st.replaceGenerated, seed: st.seed });
        } catch (err) {
          console.error(err);
          result = { events: [], days: [], stats: { activities: 0, meals: 0, travel: 0, km: 0, ideas: 0 }, replaceIds: [], error: err };
        }
        off.clear();
        preview.classList.remove("busy");
        renderPreview();
        App.store.setPref("scheduler", { pace: st.pace, dayStart: st.dayStart, dayEnd: st.dayEnd, meals: st.meals, includeGuide: st.includeGuide });
      }, 0));
    }

    function renderPreview() {
      const evs = result.events;
      // travel follows the item it leads to
      evs.forEach((e) => { if (e.kind === "travel" && e.ref?.travelFor) { if (off.has(e.ref.travelFor)) off.add(e.id); else off.delete(e.id); } });
      const sel = evs.filter((e) => !off.has(e.id));
      const n = sel.length;
      const s = result.stats;
      const selActs = sel.filter((e) => e.kind !== "meal" && e.kind !== "travel").length, selMeals = sel.filter((e) => e.kind === "meal").length;
      const unplaced = (result.reslotIds || []).filter((id) => !evs.some((e) => e.id === id && !off.has(e.id))).length;
      const km = Math.round(result.days.reduce((a, d) => a + d.items.filter((e) => !off.has(e.id)).reduce((x, e) => x + (e._km || 0), 0), 0));
      $("[data-stats]", body).innerHTML = evs.length
        ? `<span class="tb-chip blue">📍 ${selActs} activit${selActs === 1 ? "y" : "ies"}</span><span class="tb-chip amber">🍜 ${selMeals} meal${selMeals === 1 ? "" : "s"}</span><span class="tb-chip">🚕 ~${km} km travel</span>${s.ideas ? `<span class="tb-chip green">💡 ${s.ideas} of your ideas</span>` : ""}${s.moved ? `<span class="tb-chip purple">↔ ${s.moved} re-timed</span>` : ""}${unplaced ? `<span class="tb-chip amber" title="These don't fit the chosen pace or hours. They'll move to Unscheduled ideas.">⚠ ${unplaced} won't fit → ideas</span>` : ""}${result.replaceIds?.length - (s.moved || 0) > 0 ? `<span class="tb-chip red" title="Existing items in this range that will be removed or rebuilt">↺ replaces ${result.replaceIds.length - (s.moved || 0)}</span>` : ""}`
        : "";
      $("[data-all]", body).hidden = !evs.length;
      $("[data-all]", body).textContent = evs.some((e) => !off.has(e.id) && e.kind !== "travel") ? "Select none" : "Select all";
      addBtn.disabled = !n && !result.replaceIds?.length;
      addBtn.textContent = n ? `Add ${n} item${n === 1 ? "" : "s"}` : result.replaceIds?.length ? "Remove previous" : "Add items";

      if (result.error) { preview.innerHTML = `<div class="sched-empty"><div class="big">⚠️</div><p>Something went wrong while planning: ${esc(result.error.message)}</p></div>`; return; }
      if (!evs.length) {
        const { stayFilter } = scopeArgs();
        const stays = stayFilter ? [App.q.stay(plan, stayFilter)] : plan.stays;
        const anyGuide = st.includeGuide && stays.some((x) => App.data.guideFor(x));
        preview.innerHTML = `<div class="sched-empty"><div class="big">🌤️</div><p><b>Nothing to add${st.scope === "day" ? " for this day" : ""}.</b></p>
          <p class="tb-small">${anyGuide ? "Every guide sight here is already on your plan, or there's no free time left around your existing events." : "Add some ideas (events without a time) to plan them in, or turn on the city guide where one exists."}${st.keepExisting ? " You can also turn off “Keep my existing events”." : ""}</p></div>`;
        return;
      }
      preview.innerHTML = result.days.map((d) => {
        const stay = App.q.stay(plan, d.stayIds.at(-1));
        const items = d.items.slice().sort(App.q.cmpEvents);
        const allOn = items.every((e) => off.has(e.id) === false);
        const dkm = Math.round(d.items.filter((e) => !off.has(e.id)).reduce((x, e) => x + (e._km || 0), 0) * 10) / 10;
        return `<section class="sched-day" data-date="${d.date}">
          <label class="sched-day-h"><input type="checkbox" data-day="${d.date}" ${allOn ? "checked" : ""} aria-label="Include ${esc(U.fmtDayLong(d.date))}"><span class="dot" style="background:${esc(stay?.color || "#1a73e8")}"></span>${esc(U.fmtDayLong(d.date))}${stay ? ` <span class="tb-muted" style="font-weight:400">· ${esc(d.stayIds.map((id) => App.q.stay(plan, id)?.name).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" → "))}</span>` : ""}<small>${items.filter((e) => e.kind !== "travel").length} items · ${dkm} km</small></label>
          ${items.map((e) => {
            const isOff = off.has(e.id);
            if (e.kind === "travel") return `<div class="sched-item travel ${isOff ? "off" : ""}"><span></span><span class="t">${esc(U.fmtTime(e.start))}</span><span class="ic">${U.eventIcon(e)}</span><span class="ti"><b>${esc(e.title)} · ${esc(U.duration(e.start, e.end))}</b></span></div>`;
            const sub = e.kind === "meal" ? (e.notes.split("\n")[0] || e.location) : (e.notes.split("\n")[0] || e.location || "");
            const tags = [e._idea ? `<span class="tb-chip green tag">Your idea</span>` : "", e._moved ? `<span class="tb-chip purple tag">Re-timed</span>` : "", e.ref?.placeholder ? `<span class="tb-chip tag">Flexible</span>` : "", e.cost?.usd ? `<span class="tb-chip tag">${esc(U.money(e.cost.usd))}${e.cost.perPerson ? " pp" : ""}</span>` : ""].join("");
            return `<label class="sched-item ${isOff ? "off" : ""}" title="${esc(e.notes || e.title)}"><input type="checkbox" data-ev="${esc(e.id)}" ${isOff ? "" : "checked"} aria-label="Include ${esc(e.title)}"><span class="t">${esc(U.fmtTimeRange(e.start, e.end))}</span><span class="ic">${U.eventIcon(e)}</span><span class="ti"><b>${esc(e.title)}${tags}</b><small>${esc(sub)}</small></span></label>`;
          }).join("")}
        </section>`;
      }).join("");
      $$("input[data-ev]", preview).forEach((cb) => cb.addEventListener("change", () => { cb.checked ? off.delete(cb.dataset.ev) : off.add(cb.dataset.ev); renderKeepScroll(); }));
      $$("input[data-day]", preview).forEach((cb) => cb.addEventListener("change", () => {
        const d = result.days.find((x) => x.date === cb.dataset.day);
        d.items.forEach((e) => (cb.checked ? off.delete(e.id) : off.add(e.id)));
        renderKeepScroll();
      }));
    }
    function renderKeepScroll() { const y = preview.scrollTop; renderPreview(); preview.scrollTop = y; }

    function commit() {
      if (!result) return false;
      const chosen = result.events.filter((e) => !off.has(e.id));
      const replaceIds = new Set(result.replaceIds || []);
      if (!chosen.length && !replaceIds.size) return false;
      const ideaIds = new Set(chosen.filter((e) => e._idea || e._moved).map((e) => e.id));
      const reslotIds = new Set(result.reslotIds || []);
      App.store.update(plan.id, (p) => {
        // undo the previous auto-plan in scope: generated events go, scheduled ideas go back to the shelf
        p.events = p.events.filter((e) => {
          if (!replaceIds.has(e.id) || ideaIds.has(e.id)) return true;
          if (reslotIds.has(e.id)) { // not re-placed: back to the ideas shelf instead of deleting it
            if (e.ref?.fromIdea) { e.date = e.ref.ideaDate || null; const { generated, fromIdea, ideaDate, ...rest } = e.ref; e.ref = Object.keys(rest).length ? rest : null; }
            e.start = null; e.end = null;
            return true;
          }
          return false;
        });
        chosen.forEach((ev) => {
          const c = clean(ev);
          if (!ev._moved) c.ref = { ...(c.ref || {}), generated: true };
          const existing = p.events.find((x) => x.id === c.id);
          if (existing) Object.assign(existing, c);
          else p.events.push(App.model.normalizeEvent(c));
        });
      }, "generate itinerary");
      const first = chosen.map((e) => e.date).sort()[0] || result.opts.dates[0];
      const label = chosen.length ? `Added ${chosen.length} item${chosen.length === 1 ? "" : "s"} to your plan` : "Removed previous auto-plan";
      App.ui.toast(label, { action: { label: "Undo", fn: () => { App.store.undo(); App.ui.toast("Auto-plan undone"); } } });
      App.router.go("calendar", "trip", first);
      return true;
    }

    syncControls();
    preview.innerHTML = `<div style="padding:12px;display:grid;gap:8px">${'<div class="tb-skeleton" style="height:18px"></div>'.repeat(5)}</div>`;
    recompute();
    return m;
  }

  App.scheduler = { generate, run, open, parseDuration, parseHours, parseBestTime, parseClosedDays, orderRoute, sameName };
})();
