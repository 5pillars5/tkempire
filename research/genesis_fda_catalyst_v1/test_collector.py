import datetime as dt
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from collector import *

DAY = dt.date(2026, 12, 11)
NOW = dt.datetime(2026, 12, 14, 13, 0, tzinfo=UTC)
INDEX = issuer_index({"0": {"title": "Example Biotech Inc.", "cik_str": 1234, "ticker": "EXMP"}})

def app(subs):
    return {"results": [{"application_number": "NDA123456", "sponsor_name": "Example Biotech Inc.",
                         "submissions": subs}], "meta": {"results": {"total": 1}}}

def sub(status="AP", day="20261211", typ="ORIG", num="1"):
    return {"submission_status": status, "submission_status_date": day, "submission_type": typ, "submission_number": num}

def trial(phase="PHASE3", date="2026-12-11"):
    return {"studies": [{"protocolSection": {"identificationModule": {"nctId": "NCT12345678", "briefTitle": "Example"},
             "statusModule": {"lastUpdatePostDateStruct": {"date": date}, "overallStatus": "COMPLETED"},
             "designModule": {"phases": [phase]}, "sponsorCollaboratorsModule": {"leadSponsor": {"name": "Example Biotech Inc."}}},
             "hasResults": True}]}

def sec():
    return {"cik": "1234", "name": "Example", "tickers": ["EXMP"], "filings": {"recent": {
        "form": ["8-K", "10-Q"], "accessionNumber": ["0000001234-26-000001", "0000001234-26-000002"],
        "filingDate": ["2026-12-11"]*2, "acceptanceDateTime": ["2026-12-11T20:00:00Z"]*2,
        "primaryDocument": ["form8k.htm", "form10q.htm"]}}}

RSS_SAMPLE = '<rss><channel><item><title>FDA approves Example</title><link>https://www.fda.gov/drugs/example</link><pubDate>Fri, 11 Dec 2026 20:00:00 GMT</pubDate></item></channel></rss>'

class Fake:
    def __init__(self, data):
        self.data = data
        self.calls = []
    def get(self, url, kind):
        self.calls.append(url)
        key = urllib.parse.urlsplit(url).netloc
        x = self.data[key]
        if isinstance(x, Exception):
            raise x
        return x

class Tests(unittest.TestCase):
    def test_exact_mapping(self):
        self.assertEqual(match_issuer("EXAMPLE BIOTECH INC", INDEX)["ticker"], "EXMP")
    def test_unmapped_subsidiary(self):
        self.assertEqual(match_issuer("Example Biotech LLC", INDEX)["status"], "UNMAPPED")
    def test_ambiguous(self):
        index = issuer_index({"a": {"title": "X", "cik_str": 1, "ticker": "A"}, "b": {"title": "X", "cik_str": 2, "ticker": "B"}})
        self.assertEqual(match_issuer("X", index)["status"], "AMBIGUOUS")
    def test_market_cap_unknown(self):
        self.assertEqual(match_issuer("Example Biotech Inc.", INDEX)["market_cap_status"], "UNKNOWN")
    def test_fda_same_submission(self):
        rows = fda_events(app([sub("AP", "20261201"), sub("RE", "20261211"), sub()]), DAY, DAY, NOW, INDEX)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["category"], "FDA_SUBMISSION_APPROVED")
    def test_fda_supplement_not_new_drug(self):
        row = fda_events(app([sub(typ="SUPPL")]), DAY, DAY, NOW, INDEX)[0]
        self.assertIn("NOT_NECESSARILY_NEW_DRUG", row["evidence"]["approval_scope"])
    def test_fda_no_approval(self):
        self.assertEqual(fda_events(app([sub("RE")]), DAY, DAY, NOW, INDEX), [])
    def test_fda_invalid_date(self):
        with self.assertRaises(ValueError):
            fda_events(app([sub(day="20261299")]), DAY, DAY, NOW, INDEX)
    def test_ct_phase3_is_not_approval(self):
        row = ct_events(trial(), DAY, DAY, NOW, INDEX)[0]
        self.assertEqual(row["category"], "PHASE3_RECORD_UPDATE")
    def test_ct_phase2(self):
        self.assertEqual(ct_events(trial("PHASE2"), DAY, DAY, NOW, INDEX), [])
    def test_ct_outside_window(self):
        self.assertEqual(ct_events(trial(date="2026-12-10"), DAY, DAY, NOW, INDEX), [])
    def test_sec_filings_not_regulatory_claims(self):
        rows = sec_events(sec(), "0000001234", DAY, DAY, NOW)
        self.assertEqual(len(rows), 1)
        self.assertFalse(rows[0]["evidence"]["regulatory_content_verified"])
    def test_sec_parallel_arrays(self):
        x = sec()
        x["filings"]["recent"]["form"].pop()
        with self.assertRaises(ValueError):
            sec_events(x, "0000001234", DAY, DAY, NOW)
    def test_sec_future(self):
        x = sec()
        x["filings"]["recent"]["acceptanceDateTime"][0] = "2027-01-01T00:00:00Z"
        with self.assertRaises(ValueError):
            sec_events(x, "0000001234", DAY, DAY, NOW)
    def test_sec_contact_required(self):
        with self.assertRaises(ValueError):
            PublicClient().get(SEC_MAP)
    def test_rss_review_only(self):
        self.assertEqual(rss_events(RSS_SAMPLE, DAY, DAY, NOW)[0]["category"], "FDA_NEWS_REVIEW_REQUIRED")
    def test_rss_external_link(self):
        with self.assertRaises(ValueError):
            rss_events(RSS_SAMPLE.replace("www.fda.gov", "evil.example"), DAY, DAY, NOW)
    def test_rss_entity_rejected(self):
        with self.assertRaises(ValueError):
            rss_events("<!DOCTYPE foo>" + RSS_SAMPLE, DAY, DAY, NOW)
    def test_host_allowlist(self):
        for url in ("http://api.fda.gov/x", "https://api.fda.gov.evil.com/x", "https://evil@api.fda.gov/x"):
            with self.assertRaises(ValueError):
                safe_url(url)
    def test_observed_not_source_date(self):
        row = fda_events(app([sub()]), DAY, DAY, NOW, INDEX)[0]
        self.assertEqual(row["source_date"], "2026-12-11")
        self.assertEqual(row["observed_at"], stamp(NOW))
    def test_collect_full(self):
        f = Fake({"api.fda.gov": app([sub()]), "clinicaltrials.gov": trial(), "www.fda.gov": RSS_SAMPLE,
                  "www.sec.gov": {"0": {"title": "Example Biotech Inc.", "cik_str": 1234, "ticker": "EXMP"}}, "data.sec.gov": sec()})
        r = collect(f, DAY, DAY, ciks=["0000001234"], now=lambda: NOW)
        self.assertEqual(len(r["events"]), 4)
        self.assertEqual(r["small_cap_qualified"], 0)
        self.assertEqual(r["execution"], "DISABLED")
        self.assertEqual(r["coverage"]["RSS"]["status"], "PARTIAL_QUERY")
        self.assertEqual(len(r["receipts"]), 5)
        self.assertTrue(all(digest(x["payload"]) == x["payload_sha256"] for x in r["receipts"]))
    def test_source_failure_is_not_zero_event_success(self):
        r = collect(Fake({"api.fda.gov": OSError()}), DAY, DAY, sources=("FDA",), now=lambda: NOW)
        self.assertEqual(r["coverage"]["FDA"]["status"], "ERROR")
    def test_ct_page_cap(self):
        x = trial()
        x["nextPageToken"] = "next"
        r = collect(Fake({"clinicaltrials.gov": x}), DAY, DAY, max_pages=1, sources=("CT",), now=lambda: NOW)
        self.assertEqual(r["coverage"]["CT"]["status"], "PARTIAL_QUERY")
    def test_ct_repeat_token(self):
        x = trial()
        x["nextPageToken"] = "next"
        r = collect(Fake({"clinicaltrials.gov": x}), DAY, DAY, sources=("CT",), now=lambda: NOW)
        self.assertEqual(r["coverage"]["CT"]["status"], "ERROR")
    def test_duplicate_evidence(self):
        r = collect(Fake({"api.fda.gov": app([sub(), sub()])}), DAY, DAY, sources=("FDA",), now=lambda: NOW)
        self.assertEqual(len(r["events"]), 1)
    def test_future_window_rejected(self):
        with self.assertRaises(ValueError):
            collect(Fake({}), DAY, dt.date(2027,1,1), now=lambda: NOW)
    def test_receipt_immutable(self):
        with tempfile.TemporaryDirectory() as d:
            path, sha = save_once(d, {"a":1})
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), sha)
            self.assertEqual(save_once(d, {"a":1})[0], path)
            self.assertNotEqual(save_once(d, {"a":2})[0], path)
            self.assertEqual(len(list(Path(d).glob("*.json"))), 2)
    def test_corruption_detected(self):
        with tempfile.TemporaryDirectory() as d:
            path, _ = save_once(d, {"a":1})
            path.write_text("bad")
            with self.assertRaises(ValueError):
                save_once(d, {"a":1})
    def test_malformed_fda_pagination(self):
        x = app([sub()])
        x["meta"]["results"]["total"] = 50
        r = collect(Fake({"api.fda.gov": x}), DAY, DAY, sources=("FDA",), now=lambda: NOW)
        self.assertEqual(r["coverage"]["FDA"]["status"], "ERROR")

if __name__ == "__main__":
    unittest.main()
