"""Which airlines fly a route, from Wikipedia airport articles (no key; stdlib only). Used by flight_providers.py.

For a route like SZX -> HRB:
  1. IATA -> English Wikipedia article + the city it serves (P931 "place served"; also data/airports.js's city):
     the Wikidata API (list=search srsearch=haswbstatement:P238=SZX, then wbgetentities), falling back to SPARQL
       SELECT ... WHERE { ?a wdt:P238 "SZX". ?article schema:about ?a; schema:isPartOf <https://en.wikipedia.org/>. ... }
     when the API fails (the query service is often rate-limited). Plus the article's redirects (links may use them).
  2. The article's "Airlines and destinations" section: action=parse&prop=sections, then prop=wikitext&section=N.
  3. Parse its {{Airport destination list}} templates (refs and comments stripped; tables under a "Cargo" heading, or
     every table after the first when there are no headings, are skipped). Each row is airline | destinations.
  4. An airline flies the route when the origin's row links the destination's article (or a redirect to it), or a
     link is labelled with the destination's city; and the same the other way round in the destination's article.
     Destinations after '''Seasonal:''' / '''Charter:''' / '''Seasonal charter:''' markers are flagged.
Each airport's parsed data is cached for FLIGHT_ROUTES_TTL_DAYS (default 30) in the flights sqlite DB.
Content is Wikipedia's (CC BY-SA 4.0): answers carry routesSource for attribution.

Airline websites (links.airline) are Wikidata P856 of the airline's article, one wbgetentities call per 50 airlines.

Env: GUIDE_WIKIDATA_API and GUIDE_WIKIPEDIA_API (shared with the guide module; defaults https://www.wikidata.org/w/api.php
and https://{lang}.wikipedia.org/w/api.php), WIKIDATA_SPARQL_URL (default https://query.wikidata.org/sparql),
FLIGHT_ROUTES=0 turns this off.
"""
import os
import re
import threading
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
AIRPORTS_JS = os.path.join(os.path.dirname(HERE), "data", "airports.js")
LICENSE = "CC BY-SA 4.0"


def _env(name, default=None):
    v = os.environ.get(name)
    return v.strip() if v and v.strip() else default


def enabled():
    return (_env("FLIGHT_ROUTES", "1") or "1").lower() not in ("0", "false", "no", "off")


def sparql_url():
    return _env("WIKIDATA_SPARQL_URL", "https://query.wikidata.org/sparql")


def wikidata_api():
    return _env("GUIDE_WIKIDATA_API", "https://www.wikidata.org/w/api.php")


def wikipedia_api():
    return _env("GUIDE_WIKIPEDIA_API", "https://{lang}.wikipedia.org/w/api.php").replace("{lang}", "en")


def article_url(title):
    return "https://en.wikipedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_"), safe="_;@$!*(),/~:-.")


def ttl():
    try:
        return max(0.0, float(_env("FLIGHT_ROUTES_TTL_DAYS", "30"))) * 86400
    except ValueError:
        return 30 * 86400.0


# ───────────────────────────── wikitext parsing ─────────────────────────────
def norm_title(t):
    t = re.sub(r"[_\s]+", " ", str(t or "")).strip().split("#")[0].strip()
    return (t[:1].upper() + t[1:]) if t else ""


def norm_name(s):
    s = re.sub(r"[‐-―−-]", "-", str(s or "").lower())
    return re.sub(r"\s+", " ", s).strip()


def strip_noise(text):
    """Drop refs and comments (refs can hold | and {{cite}} that would break the cell split)."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = re.sub(r"<ref\b[^>]*?/\s*>", "", text, flags=re.I)
    text = re.sub(r"<ref[^>]*>.*?</ref\s*>", "", text, flags=re.I | re.S)
    return text


def find_templates(text, name="airport destination list"):
    """[(start offset, body)] for each {{<name> ...}} with brace-depth matching (nested templates allowed)."""
    out, low, i = [], text.lower(), 0
    pat = re.compile(r"\{\{\s*" + re.escape(name).replace(r"\ ", r"[\s_]+"), re.I)
    while True:
        m = pat.search(text, i)
        if not m:
            return out
        depth, j = 0, m.start()
        while j < len(text):
            if low.startswith("{{", j):
                depth += 1
                j += 2
            elif low.startswith("}}", j):
                depth -= 1
                j += 2
                if depth == 0:
                    break
            else:
                j += 1
        out.append((m.start(), text[m.end():j - 2] if depth == 0 else text[m.end():]))
        i = j


def split_cells(body):
    """Split a template body on top-level | (not inside [[ ]] or {{ }})."""
    cells, buf, sq, br, i = [], [], 0, 0, 0
    while i < len(body):
        two = body[i:i + 2]
        if two == "[[":
            sq += 1; buf.append(two); i += 2; continue
        if two == "]]" and sq:
            sq -= 1; buf.append(two); i += 2; continue
        if two == "{{":
            br += 1; buf.append(two); i += 2; continue
        if two == "}}" and br:
            br -= 1; buf.append(two); i += 2; continue
        if body[i] == "|" and not sq and not br:
            cells.append("".join(buf)); buf = []; i += 1; continue
        buf.append(body[i]); i += 1
    cells.append("".join(buf))
    return cells[1:] if cells and not cells[0].strip() else cells  # text before the first | (the template name's rest)


LINK = re.compile(r"\[\[([^\[\]|]+)(?:\|([^\[\]]*))?\]\]")
MARK = re.compile(r"'''+\s*([^']+?)\s*:?\s*'''+")


def plain(s):
    s = LINK.sub(lambda m: m.group(2) or m.group(1), s)
    s = re.sub(r"\{\{[^{}]*\|([^{}|]*)\}\}", r"\1", s)
    s = re.sub(r"'{2,}|<[^>]+>|\{\{|\}\}", "", s)
    return re.sub(r"\s+", " ", s).strip(" ,;")


def parse_destinations(cell):
    """[{target, label, seasonal, charter}] for each linked destination in a cell, in order."""
    out, seasonal, charter = [], False, False
    for m in re.finditer(LINK.pattern + "|" + MARK.pattern, cell):
        if m.group(1) is not None:
            target = norm_title(m.group(1))
            if not target or re.match(r"^(File|Image|Category):", target, re.I):
                continue
            out.append({"target": target, "label": plain(m.group(2) or m.group(1)), "seasonal": seasonal, "charter": charter})
        else:
            mk = m.group(3).lower()
            seasonal, charter = "seasonal" in mk, "charter" in mk
    return out


def parse_section(wikitext):
    """Passenger rows of an "Airlines and destinations" section: [{airline, article, destinations: [...]}]."""
    text = strip_noise(wikitext)
    heads = [(m.start(), m.group(1).strip().lower()) for m in re.finditer(r"^={2,6}\s*(.*?)\s*={2,6}\s*$", text, re.M)]
    sub = [h for h in heads if h[0] > 0 and not re.match(r"airlines and destinations", h[1])]
    rows = []
    for n, (pos, body) in enumerate(find_templates(text)):
        if sub:
            above = [h for h in heads if h[0] < pos]
            if above and "cargo" in above[-1][1]:
                continue
        elif n > 0:  # no sub-headings: the first table is passengers, the later ones cargo
            break
        cells = [c for c in split_cells(body)]
        named = [c for c in cells if re.match(r"^\s*[A-Za-z0-9_ ]+\s*=", c) and "[[" not in c.split("=")[0]]
        step = 3 if any(re.match(r"^\s*3rdcol", c, re.I) for c in named) else 2
        cells = [c for c in cells if c not in named]
        for i in range(0, len(cells) - 1, step):
            a, d = cells[i], cells[i + 1]
            lm = LINK.search(a)
            name = plain(a)
            if not name:
                continue
            rows.append({"airline": name, "article": norm_title(lm.group(1)) if lm else None, "destinations": parse_destinations(d)})
    return rows


def find_route(rows, titles, cities):
    """Airlines in `rows` serving an airport known by `titles` (article + redirects) or `cities` (link labels)."""
    titles = {norm_title(t) for t in titles if t}
    cities = {norm_name(c) for c in cities if c}
    out = []
    for r in rows:
        hits = []
        for d in r["destinations"]:
            if d["target"] in titles:
                hits.append(d)
            elif norm_name(d["label"]) in cities and not re.search(r"airport|airfield|air base", d["target"], re.I):
                hits.append(d)
        if hits:
            out.append({"airline": r["airline"], "article": r["article"],
                        "seasonal": all(h["seasonal"] for h in hits), "charter": all(h["charter"] for h in hits)})
    return out


# ───────────────────────────── fetching ─────────────────────────────
_AIRPORTS = None


def local_city(iata):
    """City from data/airports.js (OurAirports), or None."""
    global _AIRPORTS
    if _AIRPORTS is None:
        try:
            with open(AIRPORTS_JS, encoding="utf-8") as f:
                _AIRPORTS = {m.group(1): m.group(2) for m in re.finditer(r'\["([A-Z]{3})","[^"]*","([^"]*)"', f.read())}
        except OSError:
            _AIRPORTS = {}
    return _AIRPORTS.get(iata)


class RouteFinder:
    """Looks up and caches airports (article, cities, redirects, passenger rows); answers routes for a pair."""

    def __init__(self, http, cache, log):
        self.http, self.cache, self.log = http, cache, log
        self.locks, self.locks_lock = {}, threading.Lock()

    def _lock(self, key):
        with self.locks_lock:
            return self.locks.setdefault(key, threading.Lock())

    def airport(self, iata):
        key = "airport:" + iata
        hit = self.cache.get(key)
        if hit is not None:
            return hit
        with self._lock(key):
            hit = self.cache.get(key)
            if hit is not None:
                return hit
            info = self._fetch_airport(iata)
            self.cache.put(key, info, ttl() if info.get("title") else min(ttl(), 86400.0))
            return info

    def _sparql(self, q):
        return self.http.get_json(sparql_url(), {"query": q, "format": "json"},
                                  headers={"Accept": "application/sparql-results+json"})

    def _wiki(self, params):
        return self.http.get_json(wikipedia_api(), dict(params, format="json", formatversion="2"))

    def _wd(self, params):
        return self.http.get_json(wikidata_api(), dict(params, format="json", formatversion="2"))

    def identify(self, iata):
        """(enwiki title or None, [city names]) for an IATA code: the Wikidata API (search haswbstatement:P238, then
        wbgetentities), or the SPARQL endpoint when the API fails."""
        try:
            return self._identify_api(iata)
        except Exception as ex:
            self.log.info("flights: wikidata API failed for %s (%s); trying SPARQL", iata, ex)
            return self._identify_sparql(iata)

    def _identify_api(self, iata):
        hits = (((self._wd({"action": "query", "list": "search", "srsearch": "haswbstatement:P238=" + iata, "srlimit": "5", "srnamespace": "0"})
                  or {}).get("query") or {}).get("search")) or []
        ids = [h.get("title") for h in hits if re.match(r"^Q\d+$", str(h.get("title") or ""))]
        if not ids:
            return None, []
        ents = ((self._wd({"action": "wbgetentities", "ids": "|".join(ids), "props": "sitelinks|claims", "sitefilter": "enwiki"}) or {})
                .get("entities")) or {}
        for qid in ids:
            e = ents.get(qid) or {}
            codes = [((c.get("mainsnak") or {}).get("datavalue") or {}).get("value") for c in (e.get("claims") or {}).get("P238") or []]
            title = ((e.get("sitelinks") or {}).get("enwiki") or {}).get("title")
            if not title or (codes and iata not in codes):
                continue
            places = [(((c.get("mainsnak") or {}).get("datavalue") or {}).get("value") or {}).get("id")
                      for c in (e.get("claims") or {}).get("P931") or []]
            places = [x for x in places if x and re.match(r"^Q\d+$", x)][:5]
            cities = []
            if places:
                lab = ((self._wd({"action": "wbgetentities", "ids": "|".join(places), "props": "labels", "languages": "en"}) or {})
                       .get("entities")) or {}
                cities = [((lab.get(x) or {}).get("labels") or {}).get("en", {}).get("value") for x in places]
            return norm_title(title), [c for c in cities if c]
        return None, []

    def _identify_sparql(self, iata):
        q = ('SELECT ?a ?article ?placeLabel WHERE { ?a wdt:P238 "%s". '
             '?article schema:about ?a; schema:isPartOf <https://en.wikipedia.org/>. '
             'OPTIONAL { ?a wdt:P931 ?place. } '
             'SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }' % iata)
        rows = ((self._sparql(q) or {}).get("results") or {}).get("bindings") or []
        title, cities = None, []
        for b in rows:
            art = (b.get("article") or {}).get("value") or ""
            if not title and "/wiki/" in art:
                title = norm_title(urllib.parse.unquote(art.split("/wiki/", 1)[1]))
            pl = (b.get("placeLabel") or {}).get("value")
            if pl and not re.match(r"^Q\d+$", pl) and pl not in cities:
                cities.append(pl)
        return title, cities

    def _fetch_airport(self, iata):
        title, cities = self.identify(iata)
        cities = list(cities)
        lc = local_city(iata)
        if lc and lc not in cities:
            cities.append(lc)
        info = {"iata": iata, "title": title, "cities": cities, "redirects": [], "rows": [], "fetched": time.time()}
        if not title:
            return info
        info["url"] = article_url(title)
        rd = self._wiki({"action": "query", "titles": title, "prop": "redirects", "rdlimit": "max", "rdnamespace": "0", "redirects": "1"})
        for p in ((rd or {}).get("query") or {}).get("pages") or []:
            if isinstance(p, dict):
                if p.get("title"):
                    info["title"] = title = norm_title(p["title"])
                info["redirects"] = [norm_title(r.get("title")) for r in p.get("redirects") or [] if isinstance(r, dict) and r.get("title")]
        secs = ((self._wiki({"action": "parse", "page": title, "prop": "sections", "redirects": "1"}) or {}).get("parse") or {}).get("sections") or []
        sec = next((s for s in secs if re.match(r"^\s*airlines\s+and\s+destinations", plain(s.get("line") or ""), re.I)), None) \
            or next((s for s in secs if re.search(r"destinations", plain(s.get("line") or ""), re.I)), None)
        if not sec:
            return info
        wt = ((self._wiki({"action": "parse", "page": title, "prop": "wikitext", "section": str(sec.get("index")), "redirects": "1"}) or {})
              .get("parse") or {}).get("wikitext")
        if isinstance(wt, dict):  # formatversion=1 shape
            wt = wt.get("*")
        info["rows"] = parse_section(wt or "")
        info["hasTable"] = True
        return info

    def routes(self, origin, dest):
        """{routes: [...], source: {...}} for origin -> dest; raises on network errors (the caller turns that into a note)."""
        box = {}

        def other():
            try:
                box["b"] = self.airport(dest)
            except Exception as ex:
                box["err"] = ex

        t = threading.Thread(target=other, daemon=True)
        t.start()
        a = self.airport(origin)
        t.join()
        if "err" in box:
            raise box["err"]
        b = box["b"]
        merged = {}

        def add(found, where):
            for r in found:
                k = norm_name(r["article"] or r["airline"])
                m = merged.get(k)
                if m is None:
                    merged[k] = m = dict(r, listedAt=[])
                else:
                    m["seasonal"] = m["seasonal"] and r["seasonal"]
                    m["charter"] = m["charter"] and r["charter"]
                if where not in m["listedAt"]:
                    m["listedAt"].append(where)

        if a.get("rows"):
            add(find_route(a["rows"], [b.get("title")] + (b.get("redirects") or []), b.get("cities") or []), origin)
        if b.get("rows"):
            add(find_route(b["rows"], [a.get("title")] + (a.get("redirects") or []), a.get("cities") or []), dest)
        sources = [{"airport": x["iata"], "title": x["title"], "url": x["url"]} for x in (a, b) if x.get("title") and x.get("rows")]
        out = sorted(merged.values(), key=lambda r: (r["charter"], r["seasonal"], r["airline"].lower()))
        return {"routes": out, "sources": sources,
                "source": {"name": "Wikipedia", "url": sources[0]["url"] if sources else (a.get("url") or b.get("url")), "license": LICENSE,
                           "licenseUrl": "https://creativecommons.org/licenses/by-sa/4.0/"} if (sources or a.get("url") or b.get("url")) else None}

    def websites(self, articles):
        """{airline article title: official website (Wikidata P856)} for the titles not cached yet (one request per 50)."""
        out, missing = {}, []
        for t in articles:
            hit = self.cache.get("site:" + t)
            if hit is not None:
                if hit.get("url"):
                    out[t] = hit["url"]
            else:
                missing.append(t)
        found = {}
        for i in range(0, len(missing), 50):
            part = missing[i:i + 50]
            ents = ((self._wd({"action": "wbgetentities", "sites": "enwiki", "titles": "|".join(part), "props": "sitelinks|claims",
                               "sitefilter": "enwiki"}) or {}).get("entities")) or {}
            for e in ents.values():
                t = ((e.get("sitelinks") or {}).get("enwiki") or {}).get("title")
                sites = [((c.get("mainsnak") or {}).get("datavalue") or {}).get("value") for c in (e.get("claims") or {}).get("P856") or []
                         if c.get("rank") != "deprecated"]
                sites = [x for x in sites if isinstance(x, str) and x.startswith(("https://", "http://"))]
                if t and sites:
                    found[norm_title(t)] = sites[0]
        if missing:
            for t in missing:
                self.cache.put("site:" + t, {"url": found.get(t)}, ttl())
                if found.get(t):
                    out[t] = found[t]
        return out
