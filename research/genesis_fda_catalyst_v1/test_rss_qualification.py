import datetime as dt
import tempfile
import unittest
from collector import collect, rss_events, RSSSchemaError
from smoke import probe
from test_collector import Fake, RSS_SAMPLE, DAY, NOW

def mixed(link):
    item=RSS_SAMPLE.split("<item>")[1].split("</item>")[0]
    return RSS_SAMPLE.replace("</channel>","<item>"+item.replace("https://www.fda.gov/drugs/example",link)+"</item></channel>")

class RSSQualification(unittest.TestCase):
    def test_legacy_official_upgrade_explicit_only(self):
        raw=RSS_SAMPLE.replace("https://www.fda.gov/","http://www.fda.gov/")
        with self.assertRaises(RSSSchemaError):
            rss_events(raw,DAY,DAY,NOW)
        report=collect(Fake({"www.fda.gov":raw}),DAY,DAY,now=lambda:NOW,sources=("RSS",))
        self.assertEqual(report["events"][0]["source_url"],"https://www.fda.gov/drugs/example")
        self.assertEqual(report["events"][0]["evidence"]["original_link"],"http://www.fda.gov/drugs/example")
        self.assertEqual(report["coverage"]["RSS"]["status"],"PARTIAL_QUERY")
    def test_mixed_items_quarantine_not_fetched(self):
        f=Fake({"www.fda.gov":mixed("https://evil.example/private?x=secret")})
        r=collect(f,DAY,DAY,now=lambda:NOW,sources=("RSS",))
        self.assertEqual(len(f.calls),1)
        self.assertEqual(len(r["events"]),1)
        h=r["coverage"]["RSS"]
        self.assertEqual(h["quarantined_items"],1)
        self.assertEqual(h["quarantine"][0]["host_class"],"OTHER_OR_MISSING")
        self.assertNotIn("evil.example",str(h))
        self.assertNotIn("secret",str(h))
    def test_all_rejected_not_smoke_pass(self):
        raw=RSS_SAMPLE.replace("https://www.fda.gov/","https://evil.example/")
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("RSS",Fake({"www.fda.gov":raw}),out,now=lambda:NOW)
            self.assertFalse(ok)
            self.assertEqual(s["quarantined_items"],1)
    def test_partial_schema_pass_explicit_quarantine(self):
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("RSS",Fake({"www.fda.gov":mixed("http://evil.example/a")}),out,now=lambda:NOW)
            self.assertTrue(ok)
            self.assertEqual(s["coverage_scope"],"APPROVED_OFFICIAL_LINKS_ONLY")
            self.assertEqual(s["quarantined_items"],1)
            self.assertEqual(s["historical_completeness"],"NOT_VERIFIED")
    def test_unknown_http_never_upgraded(self):
        q=[]
        rows=rss_events(RSS_SAMPLE.replace("https://www.fda.gov/","http://www.fda.gov.evil.example/"),
                        DAY,DAY,NOW,quarantine=q,allow_legacy_official_http=True)
        self.assertEqual(rows,[])
        self.assertEqual(q[0]["host_class"],"OTHER_OR_MISSING")
    def test_missing_date_still_fails_closed(self):
        raw=RSS_SAMPLE.replace("<pubDate>Fri, 11 Dec 2026 20:00:00 GMT</pubDate>","")
        r=collect(Fake({"www.fda.gov":raw}),DAY,DAY,now=lambda:NOW,sources=("RSS",))
        self.assertEqual(r["coverage"]["RSS"]["status"],"ERROR")
        self.assertEqual(r["events"],[])
