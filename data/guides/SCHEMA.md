# City guide schema: `data/guides/<stayId>.json`

One file per stop. Every field is optional except `stayId`, `city`, `summary`, `schedule`. Use `null` for unknown values.
Never invent facts: if you could not verify something for these dates, say so in the text (e.g. "unverified for Jan 2027").
Coordinates are WGS84 decimal degrees (what OpenStreetMap / Google use outside mainland China; in mainland China use OSM/Wikipedia/WGS84, NOT Amap/Baidu GCJ-02 offsets).

```jsonc
{
  "stayId": "harbin",                      // must match the file name
  "city": "Harbin",
  "updatedAt": "2026-12-17T00:00:00Z",
  "tagline": "Ice festival capital with Russian-era architecture",     // <= 70 chars
  "summary": "2–3 short paragraphs: what the place is like, why it's on this trip, what to expect in late Dec / early Jan.",
  "weather": { "summary": "Typical conditions for these dates", "highC": -12, "lowC": -24, "daylight": "07:10–15:50", "packing": ["..."] },
  "gettingAround": "Metro / taxi / Didi / walking advice, station tips, typical fares.",
  "arrival": "How to get from the arrival station/airport to the hotel area, time and cost.",
  "neighborhoods": [ { "name": "Daoli (Central Street)", "why": "Best base: walkable to ...", "lat": 45.77, "lng": 126.62 } ],
  "mustKnow": [ "Short practical tips (booking, closures, payments, scams, etiquette) specific to this city and dates" ],

  // Every sight on this stop. For sights already in the plan, use EXACTLY the itinerary name (see itinerary.js activities).
  "places": [ {
      "name": "Ice and Snow World",
      "category": "sight",                 // sight | nature | museum | shopping | nightlife | food | transit | experience
      "summary": "1–2 sentences.",
      "whyGo": "1 sentence.",
      "duration": "3–4 h",
      "bestTime": "Arrive ~15:00 to see daylight + lights",
      "tips": "Practical tips.",
      "ticket": "CNY 328 (2025–26 price; 2026–27 unconfirmed)",
      "priceUsd": 47,
      "hours": "11:00–21:30",
      "lat": 45.784, "lng": 126.572,
      "image": "https://upload.wikimedia.org/...800px-....jpg",   // optional, Wikimedia Commons preferred
      "url": "official or best info page"
  } ],

  // 6–12 well-reviewed places to eat near the plan (mix of budgets; group of 5 friendly).
  "food": [ {
      "name": "Huamei Western Restaurant", "localName": "华梅西餐厅",
      "cuisine": "Russian", "price": "$$", "area": "Central Street",
      "summary": "Why go.", "mustOrder": ["borscht", "..."],
      "lat": 45.774, "lng": 126.617, "hours": "...", "tips": "Queue/booking notes"
  } ],

  // A realistic TIMED plan for every date this stop covers (check-in date through the day before check-out,
  // plus the departure morning if travel leaves from here). Keep the user's chosen sights; add meals, transfers and
  // buffers. Respect fixed train/flight times given in the task. 24h "HH:MM" local time.
  "schedule": [ {
      "date": "2027-01-08",
      "title": "Cathedral & Ice and Snow World",
      "summary": "1–2 sentences about the day.",
      "items": [ {
          "start": "09:30", "end": "10:30",
          "type": "activity",               // activity | meal | travel | hotel | free | shopping | nightlife
          "title": "Saint Sophia Cathedral",
          "place": "Saint Sophia Cathedral", // name matching places[] / food[] / itinerary activity, if any
          "lat": 45.770, "lng": 126.629,
          "notes": "Short tip",
          "cost": { "amount": 20, "currency": "CNY", "usd": 3 }   // per person, optional
      } ]
  } ],

  "rainyDay": [ "Indoor alternatives" ],
  "budgetTips": [ "Ways to save" ],
  "sources": [ "https://..." ]
}
```

Essentials (`data/guides/_essentials.json`) uses a different shape: see that agent's task.
