"""Test helper: a fake Wikidata API + Wikidata SPARQL + English Wikipedia API on localhost, with real-shaped
"Airlines and destinations" wikitext for SZX (Shenzhen) and HRB (Harbin). Used by server/test_flights.py and
tests/test_flights.py (never the real network).

    fake = FakeWiki.start()          # fake.url -> "http://127.0.0.1:<port>"
    fake.env()                       # {GUIDE_WIKIDATA_API, GUIDE_WIKIPEDIA_API, WIKIDATA_SPARQL_URL} pointing at it
    fake.state["requests"]           # [(path, query dict)]
    fake.state["fail"] = {"wd"}      # make an upstream answer 500 ("wd", "sparql", "wp")
    fake.stop()
"""
import json
import re
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SZX_TITLE = "Shenzhen Bao'an International Airport"
HRB_TITLE = "Harbin Taiping International Airport"
PVG_TITLE = "Shanghai Pudong International Airport"

# Shenzhen: Passenger / Cargo sub-headings, refs with | and {{cite}}, a self-closing ref, comments, a 3rd column,
# Seasonal and Charter markers, and a cargo airline that "flies" to Harbin (must be skipped).
SZX_WIKITEXT = """==Airlines and destinations==
<!-- DO NOT ADD NEW FLIGHTS WITHOUT CITING A RELIABLE SOURCE!-->

===Passenger===
<!-- Please use independent sources. -->
{{Airport destination list
| 3rdcoltitle = Refs
<!-- -->
| [[Air China]] | [[Beijing Capital International Airport|Beijing–Capital]], [[Chengdu Tianfu International Airport|Chengdu–Tianfu]],<ref>{{cite web|last=Liu|first=Jim|title=Air China adds Shenzhen – Harbin? No.|url=https://www.aeroroutes.com/eng/x|publisher=AeroRoutes}}</ref> [[Shanghai Pudong International Airport|Shanghai–Pudong]] |
<!-- -->
| [[China Southern Airlines]] | [[Guangzhou Baiyun International Airport|Guangzhou]], [[Harbin Taiping International Airport|Harbin]],<ref name="cz/2026" /> [[Shenyang Taoxian International Airport|Shenyang]] <br>'''Seasonal:''' [[Sanya Phoenix International Airport|Sanya]] | <ref>{{cite web|url=https://example.test/cz|title=CZ}}</ref>
<!-- -->
| [[Hainan Airlines]] | [[Haikou Meilan International Airport|Haikou]], [[Xi'an Xianyang International Airport|Xi'an]] <br>'''Seasonal:''' [[Harbin Taiping International Airport|Harbin]] |
<!-- -->
| [[Spring Airlines]] | [[Shanghai Pudong International Airport|Shanghai–Pudong]], [[Harbin Taiping International Airport|Harbin]]<ref>{{Cite web |title=春秋航空 |url=https://mp.weixin.qq.com/s/abc |access-date=1 May 2026}}</ref> |
<!-- -->
| [[Tibet Airlines]] | [[Lhasa Gonggar International Airport|Lhasa]] <br>'''Charter:''' [[Harbin Taiping International Airport|Harbin]] |
<!-- -->
| [[XiamenAir]] | [[Fuzhou Changle International Airport|Fuzhou]], [[Harbin Airport|Harbin]], [[Xiamen Gaoqi International Airport|Xiamen]] |
<!-- -->
| [[Thai AirAsia]] | [[Don Mueang International Airport|Bangkok–Don Mueang]] |
}}

===Cargo===
{{Airport destination list
| [[SF Airlines]] | [[Harbin Taiping International Airport|Harbin]], [[Hangzhou Xiaoshan International Airport|Hangzhou]]
}}

==Ground transportation==
"""

# Harbin: no sub-headings (first table passengers, second cargo); links to Shenzhen by a redirect title and by label.
HRB_WIKITEXT = """==Airlines and destinations==
{{Airport destination list
| [[China Southern Airlines]] | [[Guangzhou Baiyun International Airport|Guangzhou]], [[Shenzhen Bao'an International Airport|Shenzhen]]
| [[Loong Air]] | [[Hangzhou Xiaoshan International Airport|Hangzhou]], [[Shenzhen Airport|Shenzhen]]
| [[Shandong Airlines]] | [[Jinan Yaoqiang International Airport|Jinan]], [[Shanghai Pudong International Airport|Shanghai–Pudong]]
| [[Okay Airways]] | [[Tianjin Binhai International Airport|Tianjin]] <br>'''Seasonal charter:''' [[Shenzhen Bao'an International Airport|Shenzhen]]
}}
{{Airport destination list
| [[SF Airlines]] | [[Shenzhen Bao'an International Airport|Shenzhen]]
}}
"""

AIRPORTS = {
    "SZX": {"qid": "Q842297", "title": SZX_TITLE, "place": ("Q15174", "Shenzhen"), "wikitext": SZX_WIKITEXT,
            "redirects": ["Shenzhen Airport", "Shenzhen Bao'an Airport"]},
    "HRB": {"qid": "Q1431212", "title": HRB_TITLE, "place": ("Q42956", "Harbin"), "wikitext": HRB_WIKITEXT,
            "redirects": ["Harbin Airport", "Harbin Taiping Airport"]},
    "PVG": {"qid": "Q233004", "title": PVG_TITLE, "place": ("Q8686", "Shanghai"), "wikitext": None, "redirects": []},
}
SITES = {"China Southern Airlines": "https://www.csair.com/", "Spring Airlines": "https://www.ch.com/", "XiamenAir": "https://www.xiamenair.com/"}


def _by(key, value):
    return next((dict(a, iata=k) for k, a in AIRPORTS.items() if a.get(key) == value), None)


class Handler(BaseHTTPRequestHandler):
    state = None

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        st = self.state
        st["requests"].append((u.path, q))
        st["agents"].append(self.headers.get("User-Agent", ""))
        kind = {"/wd/api.php": "wd", "/sparql": "sparql", "/wp/api.php": "wp"}.get(u.path)
        if not kind:
            return self._send(404, {})
        if kind in st["fail"]:
            return self._send(500, {"error": "down"})
        return self._send(200, getattr(self, kind)(q))

    # Wikidata action API
    def wd(self, q):
        if q.get("action") == "query" and q.get("list") == "search":
            m = re.match(r"haswbstatement:P238=([A-Z]{3})$", q.get("srsearch", ""))
            a = AIRPORTS.get(m.group(1)) if m else None
            return {"query": {"search": [{"ns": 0, "title": a["qid"]}] if a else []}}
        if q.get("action") == "wbgetentities":
            ents = {}
            if q.get("titles"):  # airline websites by enwiki title
                for i, t in enumerate(q["titles"].split("|")):
                    ents["Q90%d" % i] = {"sitelinks": {"enwiki": {"title": t}},
                                         "claims": {"P856": [{"mainsnak": {"datavalue": {"value": SITES[t]}}, "rank": "normal"}] if t in SITES else []}}
                return {"entities": ents}
            for qid in q.get("ids", "").split("|"):
                a = _by("qid", qid)
                if a:
                    ents[qid] = {"sitelinks": {"enwiki": {"title": a["title"]}},
                                 "claims": {"P238": [{"mainsnak": {"datavalue": {"value": a["iata"]}}}],
                                            "P931": [{"mainsnak": {"datavalue": {"value": {"id": a["place"][0]}}}}]}}
                pl = next((a for a in AIRPORTS.values() if a["place"][0] == qid), None)
                if pl:
                    ents[qid] = {"labels": {"en": {"language": "en", "value": pl["place"][1]}}}
            return {"entities": ents}
        return {"error": {"code": "badquery"}}

    # Wikidata SPARQL (the fallback): the airport query only
    def sparql(self, q):
        m = re.search(r'wdt:P238 "([A-Z]{3})"', q.get("query", ""))
        a = AIRPORTS.get(m.group(1)) if m else None
        rows = []
        if a:
            rows.append({"a": {"type": "uri", "value": "http://www.wikidata.org/entity/" + a["qid"]},
                         "article": {"type": "uri", "value": "https://en.wikipedia.org/wiki/" + urllib.parse.quote(a["title"].replace(" ", "_"))},
                         "placeLabel": {"type": "literal", "value": a["place"][1]}})
        return {"head": {"vars": ["a", "article", "placeLabel"]}, "results": {"bindings": rows}}

    # English Wikipedia API
    def wp(self, q):
        title = (q.get("titles") or q.get("page") or "").replace("_", " ")
        a = _by("title", title)
        if q.get("action") == "query":
            if not a:
                return {"query": {"pages": [{"title": title, "missing": True}]}}
            return {"query": {"pages": [{"pageid": 1, "ns": 0, "title": a["title"], "redirects": [{"ns": 0, "title": r} for r in a["redirects"]]}]}}
        if q.get("action") == "parse":
            if not a:
                return {"error": {"code": "missingtitle"}}
            if q.get("prop") == "sections":
                secs = [{"index": "1", "line": "History", "level": "2"}]
                if a["wikitext"]:
                    secs += [{"index": "2", "line": "Airlines and destinations", "level": "2"},
                             {"index": "3", "line": "Passenger", "level": "3"}, {"index": "4", "line": "Cargo", "level": "3"}]
                return {"parse": {"title": a["title"], "sections": secs}}
            if q.get("prop") == "wikitext" and q.get("section") == "2" and a["wikitext"]:
                return {"parse": {"title": a["title"], "wikitext": a["wikitext"]}}
            return {"parse": {"title": a["title"], "wikitext": ""}}
        return {}


class FakeWiki:
    def __init__(self):
        self.state = {"requests": [], "agents": [], "fail": set()}
        handler = type("FakeWikiHandler", (Handler,), {"state": self.state})
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]

    @classmethod
    def start(cls):
        f = cls()
        threading.Thread(target=f.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()
        return f

    def env(self):
        return {"GUIDE_WIKIDATA_API": self.url + "/wd/api.php", "GUIDE_WIKIPEDIA_API": self.url + "/wp/api.php",
                "WIKIDATA_SPARQL_URL": self.url + "/sparql"}

    def reset(self):
        self.state["requests"].clear()
        self.state["agents"].clear()
        self.state["fail"].clear()

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
