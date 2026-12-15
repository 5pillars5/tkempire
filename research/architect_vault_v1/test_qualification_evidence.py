"""Additional Phase 5 evidence: real worker deadline and key-history denial."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest import mock

from trusted_jwks import TrustedHTTPSLoader
from access_jwt import KeyCache
from test_access_jwt import jwk
from cryptography.hazmat.primitives.asymmetric import rsa

ISS="https://fixture.cloudflareaccess.com"
URL=ISS+"/cdn-cgi/access/certs"

class QualificationEvidenceTests(unittest.TestCase):
    def test_real_worker_timeout_reaps_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            marker=root/"pid"
            script=root/"slow_fixture.py"
            script.write_text("import os,time\nfrom pathlib import Path\nPath("+repr(str(marker))+").write_text(str(os.getpid()))\ntime.sleep(60)\n")
            loader=TrustedHTTPSLoader(ISS,deadline=3)
            started=time.monotonic()
            # Substitute only the script under test, not subprocess.run.
            # Actual OS child, timeout, kill and wait; no network or secrets.
            with mock.patch("trusted_jwks.__file__",str(script)):
                with self.assertRaises(ValueError) as caught:
                    loader(URL)
            self.assertIsInstance(caught.exception.__cause__,subprocess.TimeoutExpired)
            self.assertLess(time.monotonic()-started,10)
            pid=int(marker.read_text())
            with self.assertRaises(ProcessLookupError):
                os.kill(pid,0)

    def test_key_history_survives_failed_refresh(self):
        old=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        changed=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        state={"keys":[jwk(old,"old")]}
        def load(url):
            self.assertEqual(url,URL)
            if state is None:
                raise OSError("fixture outage")
            return json.dumps(state).encode()
        cache=KeyCache(ISS,load,ttl=30,min_refresh=5)
        self.assertEqual(cache.select("old",10000).public_numbers(),old.public_key().public_numbers())
        state=None
        with self.assertRaises(ValueError):
            cache.select("old",10030)
        state={"keys":[jwk(changed,"old")]}
        with self.assertRaises(ValueError):
            cache.select("old",10035)
        state={"keys":[jwk(old,"old")]}
        self.assertEqual(cache.select("old",10040).public_numbers(),old.public_key().public_numbers())
