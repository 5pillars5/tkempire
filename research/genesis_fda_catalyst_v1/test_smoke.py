import datetime as dt
import tempfile
import unittest
from collector import UTC, RSS
from smoke import probe
from test_collector import Fake, app, sub, trial, sec, RSS_SAMPLE

NOW=dt.datetime(2026,12,14,15,0,tzinfo=UTC)
class SmokeFixtures(unittest.TestCase):
    def test_rss_canonical_path(self):
        self.assertEqual(RSS,"https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/drugs/rss.xml")
    def test_fda_nonempty_schema(self):
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("FDA",Fake({"api.fda.gov":app([sub(day="20240611")])}),out,now=lambda:NOW)
            self.assertTrue(ok)
            self.assertEqual(s["events"],1)
            self.assertEqual(s["historical_completeness"],"NOT_VERIFIED")
    def test_no_results_not_live_pass(self):
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("FDA",Fake({"api.fda.gov":{"results":[],"meta":{"results":{"total":0}}}}),out,now=lambda:NOW)
            self.assertFalse(ok)
    def test_rss_rolling_partial_is_schema_pass_only(self):
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("RSS",Fake({"www.fda.gov":RSS_SAMPLE}),out,now=lambda:NOW)
            self.assertTrue(ok)
            self.assertEqual(s["coverage"]["RSS"]["status"],"PARTIAL_QUERY")
    def test_rss_html_not_xml(self):
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("RSS",Fake({"www.fda.gov":"<html>blocked</html>"}),out,now=lambda:NOW)
            self.assertFalse(ok)
    def test_ct_real_parser_path(self):
        with tempfile.TemporaryDirectory() as out:
            s,ok=probe("CT",Fake({"clinicaltrials.gov":trial()}),out,now=lambda:NOW)
            self.assertTrue(ok)
    def test_sec_both_endpoints_required(self):
        with tempfile.TemporaryDirectory() as out:
            x=sec();x["cik"]="318154"
            data={"data.sec.gov":x,"www.sec.gov":{"0":{"title":"Amgen Inc","ticker":"AMGN","cik_str":318154}}}
            s,ok=probe("SEC",Fake(data),out,now=lambda:NOW)
            self.assertTrue(ok)
            data["www.sec.gov"]=OSError()
            s,ok=probe("SEC",Fake(data),out,now=lambda:NOW)
            self.assertFalse(ok)

if __name__=="__main__":
    unittest.main()
