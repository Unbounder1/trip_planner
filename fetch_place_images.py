#!/usr/bin/env python3
"""Fetch a photo + Wikipedia link for each sight and city into data/place-images.json.

Uses the public Wikipedia REST summary API (no key). Run once: python3 fetch_place_images.py
"""
import json
import os
import time
import urllib.parse
import urllib.request
import urllib.error

here = os.path.dirname(os.path.abspath(__file__))

# itinerary name -> Wikipedia article title(s) to try in order
TITLES = {
    # cities / stays
    "wulingyuan": ["Wulingyuan"], "zhangjiajie-city": ["Zhangjiajie"], "guangzhou": ["Guangzhou"],
    "hongkong": ["Hong Kong"], "shenzhen": ["Shenzhen"], "harbin": ["Harbin"], "shanghai": ["Shanghai"],
    "start": ["Chengdu East railway station", "Chengdu"],
    # sights
    "Bailong Elevator": ["Bailong Elevator"],
    "Yuanjiajie (Avatar Mountains)": ["Yuanjiajie", "Zhangjiajie National Forest Park"],
    "Tianzi Mountain": ["Tianzi Mountain"],
    "Golden Whip Stream": ["Golden Whip Stream", "Zhangjiajie National Forest Park"],
    "Huangshi Village": ["Huangshizhai", "Zhangjiajie National Forest Park"],
    "Grand Canyon Glass Bridge (alt)": ["Zhangjiajie Glass Bridge"],
    "Tianmen Mountain": ["Tianmen Mountain"],
    "Zhangjiajie West Station": ["Zhangjiajie West railway station"],
    "Canton Tower": ["Canton Tower"],
    "Shamian Island": ["Shamian Island"],
    "Chen Clan Ancestral Hall": ["Chen Clan Ancestral Hall"],
    "Beijing Road": ["Beijing Road (Guangzhou)"],
    "Guangzhou South Station": ["Guangzhou South railway station"],
    "West Kowloon Station": ["Hong Kong West Kowloon station"],
    "TST Promenade": ["Tsim Sha Tsui Promenade", "Avenue of Stars, Hong Kong"],
    "Temple Street Night Market": ["Temple Street, Hong Kong"],
    "Victoria Peak": ["Victoria Peak"],
    "Central": ["Central, Hong Kong"],
    "Star Ferry Pier (TST)": ["Star Ferry"],
    "Ngong Ping 360 / Tian Tan Buddha": ["Tian Tan Buddha", "Ngong Ping 360"],
    "Futian Station": ["Futian railway station", "Futian station"],
    "OCT Loft": ["OCT Loft", "Overseas Chinese Town"],
    "Window of the World (alt)": ["Window of the World"],
    "Huaqiangbei": ["Huaqiangbei"],
    "Dongmen Pedestrian St": ["Dongmen, Shenzhen", "Dongmen Pedestrian Street"],
    "Shenzhen Airport (SZX)": ["Shenzhen Bao'an International Airport"],
    "Harbin Airport (HRB)": ["Harbin Taiping International Airport"],
    "Central Street": ["Central Street (Harbin)", "Zhongyang Street"],
    "Saint Sophia Cathedral": ["Saint Sophia Cathedral in Harbin"],
    "Ice and Snow World": ["Harbin Ice and Snow World", "Harbin International Ice and Snow Sculpture Festival"],
    "Siberian Tiger Park": ["Siberian Tiger Park"],
    "Songhua River ice": ["Songhua River"],
    "Pudong Airport (PVG)": ["Shanghai Pudong International Airport"],
    "The Bund": ["The Bund"],
    "Yu Garden & Old City": ["Yu Garden"],
    "Former French Concession": ["Shanghai French Concession"],
    "Nanjing Road": ["Nanjing Road"],
    "Jing'an Temple": ["Jing'an Temple"],
}


def summary(title, tries=4):
    for i in range(tries):
        try:
            return _summary(title)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise
            time.sleep(2 * (i + 1))  # rate limited / transient: back off
    return _summary(title)


def _summary(title):
    time.sleep(0.7)
    url = "https://en.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(title.replace(" ", "_"), safe="")
    req = urllib.request.Request(url, headers={"User-Agent": "trip-map/1.0 (personal trip planner)"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


out_path = os.path.join(here, "data", "place-images.json")
out = json.load(open(out_path)) if os.path.exists(out_path) else {}
for key, titles in TITLES.items():
    if key in out:
        print(f"✓ {key} (cached)")
        continue
    for t in titles:
        try:
            d = summary(t)
        except Exception:
            continue
        img = (d.get("originalimage") or d.get("thumbnail") or {}).get("source")
        thumb = (d.get("thumbnail") or {}).get("source")
        if img:
            # Wikimedia thumbnails can be resized via the /NNNpx- segment; use ~800px
            if thumb and "/thumb/" in thumb:
                import re
                img = re.sub(r"/\d+px-", "/960px-", thumb)
            out[key] = {"image": img, "page": d.get("content_urls", {}).get("desktop", {}).get("page"), "extract": d.get("extract", "")[:400], "title": d.get("title")}
            break
        time.sleep(0.2)
    print(f"{'✓' if key in out else '·'} {key}")

with open(os.path.join(here, "data", "place-images.json"), "w") as f:
    json.dump(out, f, ensure_ascii=False, indent=1)
print(f"{len(out)}/{len(TITLES)} with images")
