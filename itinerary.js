// Trip data: stops (where we sleep), activities, and transport legs.
// Coordinates are WGS84 (matches OpenStreetMap tiles).
window.TRIP = {
  title: "China Group Trip",
  people: 5,
  dates: "Dec 28, 2026 – Jan 13, 2027",

  stays: [
    {
      id: "wulingyuan", n: 1, city: "Zhangjiajie · Wulingyuan", color: "#2f855a",
      lat: 29.3480, lng: 110.5480, checkin: "2026-12-28", checkout: "2026-12-31", nights: 3,
      hotelFile: "hotels-wulingyuan.json",
      days: [
        ["Dec 28 (Mon)", "Train Chengdu East → Zhangjiajie West: T2321 10:30 → 15:27 (only ~6 seats left) or T2447 14:10 → 18:49. Bus/taxi ~1 hr to Wulingyuan, check in. (G2445 at 08:00 does not run this day.)"],
        ["Dec 29 (Tue)", "National Forest Park: Bailong Elevator, Yuanjiajie (Avatar Hallelujah Mountains), Tianzi Mountain."],
        ["Dec 30 (Wed)", "Golden Whip Stream + Huangshi Village (or Grand Canyon Glass Bridge)."],
      ],
    },
    {
      id: "zhangjiajie-city", n: 2, city: "Zhangjiajie City", color: "#38a169",
      lat: 29.1170, lng: 110.4790, checkin: "2026-12-31", checkout: "2027-01-01", nights: 1,
      hotelFile: "hotels-zhangjiajie-city.json",
      days: [
        ["Dec 31 (Thu)", "Move to city (~40 min). Tianmen Mountain: Heaven's Gate + glass skywalks. Only Line C runs (city cableway suspended): free shuttle → Tianmen Cave cableway → summit escalators. CNY 288, book with passport 1–3 days ahead. NYE – go early."],
      ],
    },
    {
      id: "guangzhou", n: 3, city: "Guangzhou", color: "#c05621",
      lat: 23.1291, lng: 113.2900, checkin: "2027-01-01", checkout: "2027-01-03", nights: 2,
      hotelFile: "hotels-guangzhou.json",
      days: [
        ["Jan 1 (Fri)", "Train Zhangjiajie West → Guangzhou: G6115 09:05 → 14:10 (Guangzhou North) or T6095 09:42 → 15:30 (Guangzhou South). Holiday: book the moment sales open, Dec 18. Evening dim sum + Canton Tower."],
        ["Jan 2 (Sat)", "Shamian Island, Chen Clan Ancestral Hall, Beijing Road."],
      ],
    },
    {
      id: "hongkong", n: 4, city: "Hong Kong", color: "#c53030",
      lat: 22.2988, lng: 114.1722, checkin: "2027-01-03", checkout: "2027-01-06", nights: 3,
      hotelFile: "hotels-hongkong.json",
      days: [
        ["Jan 3 (Sun)", "Train Guangzhou South → West Kowloon: T5603 10:14 → 11:01. TST promenade, Temple Street Night Market."],
        ["Jan 4 (Mon)", "Victoria Peak, Central, Star Ferry."],
        ["Jan 5 (Tue)", "Lantau: Ngong Ping 360 + Tian Tan Buddha (cable car maintenance starts Jan 12)."],
      ],
    },
    {
      id: "shenzhen", n: 5, city: "Shenzhen", color: "#6b46c1",
      lat: 22.5431, lng: 114.0579, checkin: "2027-01-06", checkout: "2027-01-07", nights: 1,
      hotelFile: "hotels-shenzhen.json",
      days: [
        ["Jan 6 (Wed)", "Train West Kowloon → Futian: T5610 09:08 (14 min). OCT Loft, Huaqiangbei tech markets, Dongmen in the evening (or Window of the World instead of Dongmen)."],
      ],
    },
    {
      id: "harbin", n: 6, city: "Harbin", color: "#2b6cb0",
      lat: 45.7740, lng: 126.6170, checkin: "2027-01-07", checkout: "2027-01-10", nights: 3,
      hotelFile: "hotels-harbin.json",
      days: [
        ["Jan 7 (Thu)", "Fly SZX → HRB (~4.5 hr). 6-seat Didi to center (~45 min). Evening on Central Street."],
        ["Jan 8 (Fri)", "Saint Sophia Cathedral, then Ice and Snow World ~3:30 PM (daylight + lit up)."],
        ["Jan 9 (Sat)", "Siberian Tiger Park + Songhua River ice activities (Saturday – go early)."],
      ],
    },
    {
      id: "shanghai", n: 7, city: "Shanghai", color: "#b7791f",
      lat: 31.2350, lng: 121.4800, checkin: "2027-01-10", checkout: "2027-01-13", nights: 3,
      hotelFile: "hotels-shanghai.json",
      days: [
        ["Jan 10 (Sun)", "Fly HRB → PVG (Juneyao 11:35 → 14:45). Evening on The Bund."],
        ["Jan 11 (Mon)", "Nanjing Road, Jing'an Temple, Former French Concession. (Yu Garden is closed Mondays, so it moved to Tuesday.)"],
        ["Jan 12 (Tue)", "Yu Garden + Old City, then the final group night out."],
        ["Jan 13 (Wed)", "Fly home from Pudong (PVG)."],
      ],
    },
  ],

  activities: [
    { stay: "wulingyuan", name: "Bailong Elevator", aid: "bailong", lat: 29.3507, lng: 110.4630, day: "Dec 29" },
    { stay: "wulingyuan", name: "Yuanjiajie (Avatar Mountains)", aid: "wly-park", lat: 29.347, lng: 110.437, day: "Dec 29" },
    { stay: "wulingyuan", name: "Tianzi Mountain", aid: "tianzi-cable", lat: 29.384, lng: 110.490, day: "Dec 29" },
    { stay: "wulingyuan", name: "Golden Whip Stream", aid: "wly-park", lat: 29.334, lng: 110.439, day: "Dec 30" },
    { stay: "wulingyuan", name: "Huangshi Village", aid: "wly-park", lat: 29.333, lng: 110.426, day: "Dec 30" },
    { stay: "wulingyuan", name: "Grand Canyon Glass Bridge (alt)", aid: "glass-bridge", lat: 29.3990, lng: 110.6990, day: "Dec 30" },
    { stay: "zhangjiajie-city", name: "Tianmen Mountain", aid: "tianmen", lat: 29.0520, lng: 110.4820, day: "Dec 31" },
    { stay: "zhangjiajie-city", name: "Zhangjiajie West Station", lat: 29.1714, lng: 110.4580, day: "Dec 28 / Jan 1", transit: true },
    { stay: "guangzhou", name: "Canton Tower", aid: "canton-tower", lat: 23.1089, lng: 113.3189, day: "Jan 1" },
    { stay: "guangzhou", name: "Shamian Island", lat: 23.1094, lng: 113.2394, day: "Jan 2" },
    { stay: "guangzhou", name: "Chen Clan Ancestral Hall", aid: "chen-clan", lat: 23.1298, lng: 113.2405, day: "Jan 2" },
    { stay: "guangzhou", name: "Beijing Road", lat: 23.1262, lng: 113.2650, day: "Jan 2" },
    { stay: "guangzhou", name: "Guangzhou South Station", lat: 22.9886, lng: 113.2690, day: "Jan 3", transit: true },
    { stay: "hongkong", name: "West Kowloon Station", lat: 22.3040, lng: 114.1655, day: "Jan 3 / Jan 6", transit: true },
    { stay: "hongkong", name: "TST Promenade", lat: 22.2934, lng: 114.1722, day: "Jan 3" },
    { stay: "hongkong", name: "Temple Street Night Market", lat: 22.3060, lng: 114.1700, day: "Jan 3" },
    { stay: "hongkong", name: "Victoria Peak", aid: "peak", lat: 22.2759, lng: 114.1455, day: "Jan 4" },
    { stay: "hongkong", name: "Central", lat: 22.2819, lng: 114.1580, day: "Jan 4" },
    { stay: "hongkong", name: "Star Ferry Pier (TST)", aid: "star-ferry", lat: 22.2937, lng: 114.1685, day: "Jan 4" },
    { stay: "hongkong", name: "Ngong Ping 360 / Tian Tan Buddha", aid: "np360", lat: 22.2540, lng: 113.9050, day: "Jan 5" },
    { stay: "shenzhen", name: "Futian Station", lat: 22.5390, lng: 114.0550, day: "Jan 6", transit: true },
    { stay: "shenzhen", name: "OCT Loft", lat: 22.5400, lng: 113.9880, day: "Jan 6" },
    { stay: "shenzhen", name: "Window of the World (alt)", aid: "window-world", lat: 22.5360, lng: 113.9730, day: "Jan 6" },
    { stay: "shenzhen", name: "Huaqiangbei", lat: 22.5450, lng: 114.0870, day: "Jan 6" },
    { stay: "shenzhen", name: "Dongmen Pedestrian St", lat: 22.5478, lng: 114.1156, day: "Jan 6" },
    { stay: "shenzhen", name: "Shenzhen Airport (SZX)", lat: 22.6393, lng: 113.8107, day: "Jan 7", transit: true },
    { stay: "harbin", name: "Harbin Airport (HRB)", lat: 45.6234, lng: 126.2503, day: "Jan 7 / Jan 10", transit: true },
    { stay: "harbin", name: "Central Street", lat: 45.7722, lng: 126.6130, day: "Jan 7" },
    { stay: "harbin", name: "Saint Sophia Cathedral", aid: "sophia", lat: 45.76819, lng: 126.62129, day: "Jan 8" },
    { stay: "harbin", name: "Ice and Snow World", aid: "ice-snow", lat: 45.77555, lng: 126.55738, day: "Jan 8" },
    { stay: "harbin", name: "Siberian Tiger Park", aid: "tiger-park", lat: 45.81518, lng: 126.59654, day: "Jan 9" },
    { stay: "harbin", name: "Songhua River ice", aid: "songhua", lat: 45.7780, lng: 126.6220, day: "Jan 9" },
    { stay: "shanghai", name: "Pudong Airport (PVG)", lat: 31.1443, lng: 121.8083, day: "Jan 10 / Jan 13", transit: true },
    { stay: "shanghai", name: "The Bund", lat: 31.2400, lng: 121.4900, day: "Jan 10" },
    { stay: "shanghai", name: "Yu Garden & Old City", aid: "yu-garden", lat: 31.2272, lng: 121.4921, day: "Jan 12" },
    { stay: "shanghai", name: "Former French Concession", lat: 31.2100, lng: 121.4550, day: "Jan 11" },
    { stay: "shanghai", name: "Nanjing Road", lat: 31.2360, lng: 121.4750, day: "Jan 11" },
    { stay: "shanghai", name: "Jing'an Temple", aid: "jingan", lat: 31.2236, lng: 121.4456, day: "Jan 11" },
  ],

  start: { name: "Chengdu East Station", lat: 30.6296, lng: 104.1415 },

  // perPerson in USD. Trains converted from GBP (~1.34), 2nd class lowest fare.
  legs: [
    { from: "start", to: "wulingyuan", mode: "train", date: "Dec 28", iso: "2026-12-28", label: "Chengdu East → Zhangjiajie West", detail: "T2321 10:30 → 15:27 (6 seats left) or T2447 14:10 → 18:49", perPerson: 63, link: "https://www.trip.com/trains/china/route/chengdu-to-zhangjiajie/" },
    { from: "wulingyuan", to: "zhangjiajie-city", mode: "car", date: "Dec 31", iso: "2026-12-31", label: "Wulingyuan → Zhangjiajie city", detail: "~40 min by Didi / bus", perPerson: 0 },
    { from: "zhangjiajie-city", to: "guangzhou", mode: "train", date: "Jan 1", iso: "2027-01-01", label: "Zhangjiajie West → Guangzhou", detail: "G6115 09:05 → 14:10 (Guangzhou North) or T6095 09:42 → 15:30 (Guangzhou South). On sale Dec 18, 16:30 Beijing time", perPerson: 77, link: "https://www.trip.com/trains/china/route/zhangjiajie-to-guangzhou/" },
    { from: "guangzhou", to: "hongkong", mode: "train", date: "Jan 3", iso: "2027-01-03", label: "Guangzhou South → West Kowloon", detail: "T5603 10:14 → 11:01 (47 min). On sale Dec 20, 10:15", perPerson: 32, link: "https://www.trip.com/trains/china/route/guangzhou-to-hong-kong/" },
    { from: "hongkong", to: "shenzhen", mode: "train", date: "Jan 6", iso: "2027-01-06", label: "West Kowloon → Futian", detail: "T5610 09:08 or G890 09:13 (14 min). On sale Dec 23, 08:00", perPerson: 10, link: "https://www.trip.com/trains/china/route/hong-kong-to-shenzhen/" },
    { from: "shenzhen", to: "harbin", mode: "flight", date: "Jan 7", iso: "2027-01-07", label: "SZX → HRB", detail: "1-stop $178 pp (06:55, Spring) · fastest 4h15m $286 pp", perPerson: 178, perPersonMax: 286, link: "https://www.kiwi.com/en/search/results/shenzhen-china/harbin-china/2027-01-07/no-return/?adults=5&sortBy=price" },
    { from: "harbin", to: "shanghai", mode: "flight", date: "Jan 10", iso: "2027-01-10", label: "HRB → PVG", detail: "Juneyao nonstop 11:35 → 14:45", perPerson: 166, link: "https://www.kiwi.com/en/search/results/harbin-china/shanghai-china/2027-01-10/no-return/?adults=5&sortBy=price" },
  ],
};
