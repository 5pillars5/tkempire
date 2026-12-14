"""Public-source FDA research collector. No trading, production or publishing hooks."""
import argparse
import datetime as dt
import email.utils
import hashlib
import json
import os
from pathlib import Path
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

UTC = dt.timezone.utc
FDA = "https://api.fda.gov/drug/drugsfda.json"
SEC_MAP = "https://www.sec.gov/files/company_tickers.json"
CT = "https://clinicaltrials.gov/api/v2/studies"
RSS = "https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/drugs/rss.xml"
HOSTS = {"api.fda.gov", "www.sec.gov", "data.sec.gov", "clinicaltrials.gov", "www.fda.gov"}
MAX_BYTES = 12 * 1024 * 1024
FORMS = {"8-K", "8-K/A", "6-K", "6-K/A"}

def canonical(x):
    return json.dumps(x, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")

def digest(x):
    return hashlib.sha256(canonical(x)).hexdigest()

def timestamp(x):
    t = dt.datetime.fromisoformat(x.replace("Z", "+00:00"))
    if t.tzinfo is None:
        raise ValueError("timezone required")
    return t.astimezone(UTC)

def stamp(t):
    return t.astimezone(UTC).isoformat()

def date_value(x):
    if re.fullmatch(r"[0-9]{8}", x):
        x = x[:4] + "-" + x[4:6] + "-" + x[6:]
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", x):
        raise ValueError("exact date required")
    return dt.date.fromisoformat(x)

def safe_url(url):
    u = urllib.parse.urlsplit(url)
    if u.scheme != "https" or u.netloc not in HOSTS or u.username or u.password:
        raise ValueError("unapproved URL")
    return url

class SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        safe_url(newurl)
        if urllib.parse.urlsplit(newurl).netloc != urllib.parse.urlsplit(req.full_url).netloc:
            raise ValueError("cross-host redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)

class PublicClient:
    def __init__(self, sec_contact=None):
        self.sec_contact = sec_contact
        self.last_sec = 0.0
        self.opener = urllib.request.build_opener(SafeRedirect())

    def get(self, url, kind="json"):
        safe_url(url)
        host = urllib.parse.urlsplit(url).netloc
        ua = "Genesis-FDA-Research/1.0"
        if host in {"www.sec.gov", "data.sec.gov"}:
            if not self.sec_contact or not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", self.sec_contact):
                raise ValueError("operator SEC contact email required")
            ua += " " + self.sec_contact
            time.sleep(max(0, .5 - (time.monotonic() - self.last_sec)))
            self.last_sec = time.monotonic()
        try:
            with self.opener.open(urllib.request.Request(url, headers={"User-Agent": ua,
                    "Accept": "application/json" if kind == "json" else "application/rss+xml, application/xml"}), timeout=20) as r:
                raw = r.read(MAX_BYTES + 1)
                if len(raw) > MAX_BYTES:
                    raise ValueError("response too large")
        except urllib.error.HTTPError as e:
            # FDA explicitly returns 404 for no matching records; other 404s fail.
            if host == "api.fda.gov" and e.code == 404:
                error = json.loads(e.read(8192))
                if error.get("error", {}).get("code") == "NOT_FOUND":
                    return {"results": [], "meta": {"results": {"total": 0}}}
            raise
        return json.loads(raw) if kind == "json" else raw.decode("utf-8")

def query(base, **params):
    return base + "?" + urllib.parse.urlencode(params)

def norm(name):
    # No fuzzy or suffix-stripping matches; subsidiaries need explicit evidence.
    return re.sub(r"[^a-z0-9]+", " ", name.casefold()).strip()

def issuer_index(payload):
    if not isinstance(payload, dict) or not payload:
        raise ValueError("empty SEC issuer map")
    index = {}
    for row in payload.values():
        name, cik, ticker = row["title"], str(row["cik_str"]), row["ticker"]
        if not isinstance(name, str) or not norm(name) or not cik.isdigit() or len(cik) > 10 or not re.fullmatch(r"[A-Z0-9.-]{1,15}", ticker):
            raise ValueError("invalid issuer")
        index.setdefault(norm(name), set()).add((cik.zfill(10), ticker))
    return index

def match_issuer(name, index):
    candidates = sorted(index.get(norm(name), ()))
    if len(candidates) != 1:
        return {"status": "AMBIGUOUS" if candidates else "UNMAPPED", "candidates": [list(c) for c in candidates]}
    cik, ticker = candidates[0]
    return {"status": "EXACT_NAME_CANDIDATE", "cik": cik, "ticker": ticker,
            "market_cap_status": "UNKNOWN", "historical_identity_verified": False}

def event(source, key, category, source_date, observed, url, data):
    return {"id": digest([source, key]), "source": source, "category": category,
            "source_date": source_date, "observed_at": stamp(observed),
            "source_url": url, "evidence": data, "research_only": True}

def fda_events(payload, start, end, observed, index):
    if not isinstance(payload.get("results"), list):
        raise ValueError("FDA results missing")
    rows = []
    for app in payload["results"]:
        app_id, sponsor = app["application_number"], app["sponsor_name"]
        if not re.fullmatch(r"(NDA|ANDA|BLA)[0-9]{6}", app_id) or not norm(sponsor):
            raise ValueError("invalid FDA application")
        for sub in app["submissions"]:
            # Search matches whole applications, not necessarily the same submission.
            day = date_value(sub["submission_status_date"])
            if sub["submission_status"] != "AP" or not start <= day <= end:
                continue
            typ, number = sub["submission_type"], str(sub["submission_number"])
            if not typ or not number:
                raise ValueError("invalid FDA submission")
            evidence = {"application_number": app_id, "sponsor": sponsor,
                        "submission_type": typ, "submission_number": number,
                        "submission_status": "AP", "products": app.get("products", []),
                        "issuer": match_issuer(sponsor, index),
                        "approval_scope": "SUBMISSION_APPROVAL_NOT_NECESSARILY_NEW_DRUG"}
            url = "https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=" + app_id[3:]
            rows.append(event("OPENFDA", [app_id, typ, number, day.isoformat()],
                              "FDA_SUBMISSION_APPROVED", day.isoformat(), observed, url, evidence))
    return rows

def ct_events(payload, start, end, observed, index):
    if not isinstance(payload.get("studies"), list):
        raise ValueError("ClinicalTrials studies missing")
    rows = []
    for record in payload["studies"]:
        p = record["protocolSection"]
        ident, status = p["identificationModule"], p["statusModule"]
        nct = ident["nctId"]
        if not re.fullmatch(r"NCT[0-9]{8}", nct):
            raise ValueError("invalid NCT ID")
        day = date_value(status["lastUpdatePostDateStruct"]["date"])
        if not start <= day <= end:
            continue
        phases = p.get("designModule", {}).get("phases", [])
        if "PHASE3" not in phases:
            continue
        sponsor = p["sponsorCollaboratorsModule"]["leadSponsor"]["name"]
        evidence = {"nct_id": nct, "title": ident["briefTitle"], "sponsor": sponsor,
                    "phases": phases, "overall_status": status["overallStatus"],
                    "results_posted": record.get("hasResults") is True,
                    "issuer": match_issuer(sponsor, index)}
        # Distinct revisions on same posted date are retained, not conflated.
        rows.append(event("CLINICALTRIALS", [nct, day.isoformat(), digest(record)],
                          "PHASE3_RECORD_UPDATE", day.isoformat(), observed,
                          "https://clinicaltrials.gov/study/" + nct, evidence))
    return rows

def sec_events(payload, cik, start, end, observed):
    if str(payload["cik"]).zfill(10) != cik:
        raise ValueError("SEC CIK mismatch")
    recent = payload["filings"]["recent"]
    keys = ["form", "accessionNumber", "filingDate", "acceptanceDateTime", "primaryDocument"]
    if not all(isinstance(recent[k], list) for k in keys) or len({len(recent[k]) for k in keys}) != 1:
        raise ValueError("SEC parallel arrays mismatch")
    rows = []
    for form, acc, day, accepted, doc in zip(*(recent[k] for k in keys)):
        d = date_value(day)
        if form not in FORMS or not start <= d <= end:
            continue
        if not re.fullmatch(r"[0-9]{10}-[0-9]{2}-[0-9]{6}", acc) or not re.fullmatch(r"[A-Za-z0-9_.-]+", doc) or doc in {".", ".."}:
            raise ValueError("invalid SEC filing reference")
        t = timestamp(accepted)
        if t > observed:
            raise ValueError("future SEC acceptance")
        url = "https://www.sec.gov/Archives/edgar/data/" + str(int(cik)) + "/" + acc.replace("-", "") + "/" + doc
        rows.append(event("SEC_EDGAR", acc, "ISSUER_FILING_REVIEW_REQUIRED", d.isoformat(), observed, url,
                          {"cik": cik, "form": form, "accession": acc, "accepted_at": stamp(t),
                           "issuer_name": payload["name"], "tickers": payload.get("tickers", []),
                           "regulatory_content_verified": False}))
    return rows

class RSSSchemaError(ValueError):
    """Fixed diagnostic code only; never includes raw payload or URL."""
    def __init__(self, code):
        self.code = code
        super().__init__(code)

RSS_ITEM_HOSTS = {"www.fda.gov", "fda.gov", "www.accessdata.fda.gov", "accessdata.fda.gov"}

def rss_item_url(value, *, allow_legacy_official_http=False):
    value = value.strip()
    # The link is evidence, not fetched. Permit only absolute FDA HTTPS or
    # an FDA root-relative path. Never relax the transport host allowlist.
    if value.startswith("/") and not value.startswith("//"):
        value = "https://www.fda.gov" + value
    u = urllib.parse.urlsplit(value)
    # Legacy FDA links are evidence only; never make an HTTP request or follow
    # an item redirect. The strict standalone parser retains its default.
    if (allow_legacy_official_http and u.scheme == "http" and u.netloc in RSS_ITEM_HOSTS
            and not u.username and not u.password):
        u = u._replace(scheme="https")
        value = urllib.parse.urlunsplit(u)
    if u.scheme != "https" or u.netloc not in RSS_ITEM_HOSTS or u.username or u.password:
        raise RSSSchemaError("RSS_ITEM_LINK_NOT_APPROVED")
    if not u.path.startswith("/") or any(c.isspace() for c in value):
        raise RSSSchemaError("RSS_ITEM_LINK_INVALID")
    return value

def rss_events(raw, start, end, observed, *, quarantine=None, allow_legacy_official_http=False):
    if not isinstance(raw, str):
        raise RSSSchemaError("RSS_PAYLOAD_NOT_TEXT")
    if re.search(r"<!DOCTYPE|<!ENTITY", raw, re.I):
        # Keep XML entity protection. Distinguish an HTML response without parsing it.
        if re.search(r"<!DOCTYPE\s+html\b", raw, re.I):
            raise RSSSchemaError("RSS_HTML_RESPONSE")
        raise RSSSchemaError("RSS_XML_DECLARATION_FORBIDDEN")
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as e:
        raise RSSSchemaError("RSS_XML_MALFORMED") from e
    if root.tag.split("}")[-1].lower() == "html":
        raise RSSSchemaError("RSS_HTML_RESPONSE")
    if root.tag != "rss" or root.find("channel") is None:
        raise RSSSchemaError("RSS_UNEXPECTED_ROOT")
    rows = []
    for item in root.findall("./channel/item"):
        title, url, pub = (item.findtext(k) for k in ("title", "link", "pubDate"))
        if not title or not title.strip():
            raise RSSSchemaError("RSS_ITEM_TITLE_MISSING")
        if not url or not url.strip():
            raise RSSSchemaError("RSS_ITEM_LINK_MISSING")
        if not pub or not pub.strip():
            raise RSSSchemaError("RSS_ITEM_DATE_MISSING")
        try:
            canonical_url = rss_item_url(url, allow_legacy_official_http=allow_legacy_official_http)
        except (RSSSchemaError, ValueError) as e:
            if quarantine is None:
                raise
            # Do not expose arbitrary links or fetch them. Record only a digest,
            # a bounded static classification and the reason.
            try:
                parts = urllib.parse.urlsplit(url.strip())
                scheme = parts.scheme if parts.scheme in {"http", "https"} else "OTHER"
                host = "OFFICIAL_FDA" if parts.netloc in RSS_ITEM_HOSTS else "OTHER_OR_MISSING"
            except ValueError:
                scheme, host = "INVALID", "OTHER_OR_MISSING"
            quarantine.append({"item_sha256": digest({"title": title, "link": url, "pubDate": pub}),
                               "scheme_class": scheme, "host_class": host,
                               "reason": e.code if isinstance(e, RSSSchemaError) else "RSS_ITEM_LINK_INVALID"})
            continue
        try:
            t = email.utils.parsedate_to_datetime(pub)
        except (ValueError, TypeError, OverflowError) as e:
            raise RSSSchemaError("RSS_ITEM_DATE_INVALID") from e
        if t.tzinfo is None:
            raise RSSSchemaError("RSS_ITEM_DATE_TIMEZONE_MISSING")
        if t > observed:
            raise RSSSchemaError("RSS_ITEM_DATE_FUTURE")
        day = t.astimezone(UTC).date()
        if start <= day <= end:
            rows.append(event("FDA_NEWS", [canonical_url, stamp(t), title], "FDA_NEWS_REVIEW_REQUIRED",
                              day.isoformat(), observed, canonical_url,
                              {"title": title, "published_at": stamp(t), "original_link": url}))
    return rows


def collect(client, start, end, *, ciks=(), max_pages=3, now=lambda: dt.datetime.now(UTC), sources=("FDA", "CT", "RSS", "SEC")):
    if not 1 <= max_pages <= 10 or start > end or (end-start).days > 31 or end > now().date():
        raise ValueError("invalid collection bounds")
    if len(ciks) > 20 or any(not re.fullmatch(r"[0-9]{10}", c) or int(c) == 0 for c in ciks):
        raise ValueError("invalid CIK watchlist")
    if not sources or set(sources) - {"FDA", "CT", "RSS", "SEC"}:
        raise ValueError("invalid sources")
    observations, health, receipts = [], {}, []
    rss_quarantine = []
    index = {}
    def fetch(url, source, kind="json"):
        body = client.get(url, kind)
        observed = now()
        receipts.append({"source": source, "url": url, "observed_at": stamp(observed), "payload_sha256": digest(body), "payload": body})
        return body, observed
    def attempt(source, fn):
        try:
            complete, rows = fn()
            health[source] = {"status": "COMPLETE_QUERY" if complete else "PARTIAL_QUERY", "rows": len(rows)}
            observations.extend(rows)
        except Exception as e:
            # No potentially sensitive error bodies, URLs, or contact strings.
            health[source] = {"status": "ERROR", "error_type": type(e).__name__, "rows": 0}
            if isinstance(e, RSSSchemaError):
                health[source]["diagnostic_code"] = e.code
            if isinstance(e, urllib.error.HTTPError):
                # Static numeric transport status, never error body, query, URL or contact.
                if type(e.code) is int and 100 <= e.code <= 599:
                    health[source]["http_status"] = e.code
    def load_index():
        nonlocal index
        body, _ = fetch(SEC_MAP, "SEC_MAP")
        index = issuer_index(body)
        return True, []
    if "SEC" in sources:
        attempt("SEC_MAP", load_index)
    def fda():
        rows = []
        for i in range(max_pages):
            body, obs = fetch(query(FDA, search="submissions.submission_status_date:[" + start.strftime("%Y%m%d") + " TO " + end.strftime("%Y%m%d") + "]", limit=100, skip=i*100), "FDA")
            total = body["meta"]["results"]["total"]
            if type(total) is not int or total < 0 or len(body["results"]) != min(100, max(0, total-i*100)):
                raise ValueError("FDA pagination mismatch")
            rows.extend(fda_events(body, start, end, obs, index))
            if (i+1)*100 >= total:
                return True, rows
        return False, rows
    def ct():
        rows, token, seen = [], None, set()
        for _ in range(max_pages):
            params = {"query.term": "AREA[Phase]PHASE3 AND AREA[LastUpdatePostDate]RANGE[" + start.isoformat() + ", " + end.isoformat() + "]", "pageSize": 100, "format": "json"}
            if token:
                params["pageToken"] = token
            body, obs = fetch(query(CT, **params), "CT")
            rows.extend(ct_events(body, start, end, obs, index))
            token = body.get("nextPageToken")
            if not token:
                return True, rows
            if not isinstance(token, str) or token in seen:
                raise ValueError("CT pagination loop")
            seen.add(token)
        return False, rows
    def rss():
        body, obs = fetch(RSS, "RSS", "xml")
        # RSS is a rolling feed, never an exhaustive historical query.
        return False, rss_events(body, start, end, obs, quarantine=rss_quarantine,
                                 allow_legacy_official_http=True)
    if "FDA" in sources:
        attempt("FDA", fda)
    if "CT" in sources:
        attempt("CT", ct)
    if "RSS" in sources:
        attempt("RSS", rss)
        if rss_quarantine:
            health["RSS"]["quarantined_items"] = len(rss_quarantine)
            health["RSS"]["quarantine"] = rss_quarantine
    if "SEC" in sources:
        for cik in sorted(set(ciks)):
            def filings(cik=cik):
                body, obs = fetch("https://data.sec.gov/submissions/CIK" + cik + ".json", "SEC_" + cik)
                # Recent arrays only: older filing archives not fetched.
                return False, sec_events(body, cik, start, end, obs)
            attempt("SEC_" + cik, filings)
    unique = {}
    for row in observations:
        # Preserve revisions separately, dedupe repeated identical evidence within run.
        unique.setdefault((row["id"], digest(row["evidence"])), row)
    return {"schema": "GENESIS_FDA_CATALYST_RESEARCH_V1", "mode": "RESEARCH_ONLY",
            "started_window": [start.isoformat(), end.isoformat()], "finished_at": stamp(now()),
            "coverage": health, "events": list(unique.values()), "receipts": receipts,
            "small_cap_qualified": 0, "publication": "DISABLED", "execution": "DISABLED"}

def save_once(root, report):
    # Immutable content-addressed local evidence; interrupted writes cannot replace a prior receipt.
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    raw = canonical(report)
    sha = hashlib.sha256(raw).hexdigest()
    final = root / (sha + ".json")
    import tempfile
    fd, name = tempfile.mkstemp(prefix=".receipt-", dir=root)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.link(name, final)
        except FileExistsError:
            if final.read_bytes() != raw:
                raise ValueError("receipt hash collision or corruption")
        dfd = os.open(root, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
        if final.read_bytes() != raw:
            raise ValueError("receipt readback failed")
    finally:
        os.unlink(name)
    return final, sha

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--start", required=True, type=date_value)
    p.add_argument("--end", required=True, type=date_value)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--cik", action="append", default=[])
    p.add_argument("--max-pages", type=int, default=3)
    p.add_argument("--sources", default="FDA,CT,RSS,SEC")
    args = p.parse_args()
    report = collect(PublicClient(os.environ.get("GENESIS_SEC_CONTACT")), args.start, args.end,
                     ciks=args.cik, max_pages=args.max_pages, sources=tuple(args.sources.split(",")))
    path, sha = save_once(args.out, report)
    print(json.dumps({"file": str(path), "sha256": sha, "coverage": report["coverage"],
                      "events": len(report["events"]), "mode": report["mode"]}))
    return 2 if any(x["status"] == "ERROR" for x in report["coverage"].values()) else 0

if __name__ == "__main__":
    raise SystemExit(main())
