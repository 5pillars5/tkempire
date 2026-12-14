import datetime as dt
import unittest
from collector import RSSSchemaError, rss_events, UTC, collect
from test_collector import Fake, RSS_SAMPLE, DAY, NOW
from test_learning import EVENT, q, run

class BoundaryCorrections(unittest.TestCase):
    def test_event_sponsor_bound(self):
        self.assertEqual(run(event=dict(EVENT,sponsor="Another Sponsor"))["status"],"IDENTITY_EVENT_BINDING_MISMATCH")
    def test_event_anchor_bound(self):
        self.assertEqual(run(event=dict(EVENT,observed_at="2026-12-01T15:01:00Z"))["status"],"IDENTITY_EVENT_BINDING_MISMATCH")
    def test_missing_sponsor_bound(self):
        e=dict(EVENT);del e["sponsor"]
        self.assertEqual(run(event=e)["status"],"IDENTITY_EVENT_BINDING_MISMATCH")
    def test_issuer_normalization_bound(self):
        self.assertEqual(run(event=dict(EVENT,sponsor="FIXTURE BIO INC."))["status"],"DESCRIPTIVE_FIXTURE_OUTCOME")
    def test_rss_official_accessdata_link(self):
        raw=RSS_SAMPLE.replace("www.fda.gov/drugs/example","www.accessdata.fda.gov/scripts/cder/example")
        self.assertEqual(len(rss_events(raw,DAY,DAY,NOW)),1)
    def test_rss_relative_link(self):
        raw=RSS_SAMPLE.replace("https://www.fda.gov/drugs/example","/drugs/example")
        self.assertEqual(rss_events(raw,DAY,DAY,NOW)[0]["source_url"],"https://www.fda.gov/drugs/example")
    def test_rss_html_diagnostic(self):
        for raw in ("<!DOCTYPE html><html>blocked</html>","<html>blocked</html>"):
            with self.assertRaises(RSSSchemaError) as ctx:
                rss_events(raw,DAY,DAY,NOW)
            self.assertEqual(ctx.exception.code,"RSS_HTML_RESPONSE")
    def test_rss_missing_date_diagnostic(self):
        raw=RSS_SAMPLE.replace("<pubDate>Fri, 11 Dec 2026 20:00:00 GMT</pubDate>","")
        with self.assertRaises(RSSSchemaError) as ctx:
            rss_events(raw,DAY,DAY,NOW)
        self.assertEqual(ctx.exception.code,"RSS_ITEM_DATE_MISSING")
    def test_rss_unknown_host_still_fails(self):
        for url in ("https://www.fda.gov.evil.test/a","//evil.test/a","http://www.fda.gov/a","https://www.fda.gov@evil.test/a"):
            raw=RSS_SAMPLE.replace("https://www.fda.gov/drugs/example",url)
            with self.assertRaises(RSSSchemaError) as ctx:
                rss_events(raw,DAY,DAY,NOW)
            self.assertEqual(ctx.exception.code,"RSS_ITEM_LINK_NOT_APPROVED")
    def test_rss_safe_diagnostic_in_coverage(self):
        raw="<html>untrusted content</html>"
        r=collect(Fake({"www.fda.gov":raw}),DAY,DAY,sources=("RSS",),now=lambda:NOW)
        self.assertEqual(r["coverage"]["RSS"]["diagnostic_code"],"RSS_HTML_RESPONSE")
        self.assertNotIn("untrusted content",str(r["coverage"]))
        self.assertEqual(r["events"],[])
    def test_rss_utc_date_window(self):
        raw=RSS_SAMPLE.replace("Fri, 11 Dec 2026 20:00:00 GMT","Fri, 11 Dec 2026 23:00:00 -0500")
        day=DAY+dt.timedelta(days=1)
        self.assertEqual(rss_events(raw,day,day,NOW)[0]["source_date"],day.isoformat())

if __name__=="__main__":
    unittest.main()
