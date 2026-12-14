import unittest
import urllib.error
from collector import collect
from test_collector import Fake, DAY, NOW

class HTTPDiagnostics(unittest.TestCase):
    def test_rss_http_status_no_body_or_url(self):
        for status in (403,404,429,503):
            error=urllib.error.HTTPError("https://www.fda.gov/private?x=secret",status,"private response",{},None)
            r=collect(Fake({"www.fda.gov":error}),DAY,DAY,sources=("RSS",),now=lambda:NOW)
            h=r["coverage"]["RSS"]
            self.assertEqual(h["status"],"ERROR")
            self.assertEqual(h["http_status"],status)
            self.assertNotIn("secret",str(h))
            self.assertNotIn("private response",str(h))
            self.assertEqual(r["events"],[])
            self.assertEqual(r["receipts"],[])
