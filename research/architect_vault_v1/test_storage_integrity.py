import datetime as dt
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest

from private_spool import AtomicSpool, canonical, digest, SOURCES
from test_phase3 import AT, all_receipts

class StorageIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        base=Path(self.tmp.name)
        self.root=base/"private";self.root.mkdir(mode=0o700)
        self.web=base/"web";self.web.mkdir()
        self.repo=base/"repo";self.repo.mkdir()
        self.s=AtomicSpool(self.root,[self.web,self.repo])
    def publish(self,t=AT,**kw):
        args={"receipts":all_receipts(t),"failures":{},"now":t};args.update(kw)
        return self.s.publish(**args)
    def rewrite_generation(self,obj):
        # Deliberately recompute hashes to test semantic consistency, not just
        # corruption detection. A compromised writer can still forge BOTH sides;
        # authenticated manifests/rollback protection remain a release gate.
        raw=canonical(obj);h=digest(raw)
        p=self.root/("generation-"+h+".json")
        p.write_bytes(raw);p.chmod(0o600)
        (self.root/"CURRENT").write_text(h)
    def test_rehashed_projection_tampering_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]["rows"][0]["title"]="SYNTHETIC forged"
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_rehashed_cross_source_receipt_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]=dict(o["sources"]["CT"])
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_rehashed_observation_time_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]["observed_at"]="2026-12-14T14:59:00Z"
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_rehashed_coverage_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]["status"]="COMPLETE_QUERY"
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_rehashed_retention_flag_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]["retained"]=True
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_rehashed_rows_without_receipt_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]["receipt_sha256"]=None
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_rehashed_live_mode_or_market_cap_denied(self):
        _,o=self.publish()
        o["sources"]["FDA"]["market_cap"]="SMALL_CAP"
        self.rewrite_generation(o)
        with self.assertRaises(ValueError):self.s.read()
    def test_read_time_freshness_and_no_evidence_write(self):
        h,o=self.publish()
        fresh=self.s.read_fresh(now=AT+dt.timedelta(seconds=60),max_age_seconds=60)
        stale=self.s.read_fresh(now=AT+dt.timedelta(seconds=61),max_age_seconds=60)
        self.assertTrue(fresh["sources"]["FDA"]["fresh"])
        self.assertFalse(stale["sources"]["FDA"]["fresh"])
        self.assertEqual(stale["sources"]["FDA"]["effective_status"],"STALE")
        self.assertEqual(stale["sources"]["FDA"]["observed_at"],o["sources"]["FDA"]["observed_at"])
        self.assertEqual((self.root/"CURRENT").read_text(),h)
        self.assertEqual(self.s.read(),o)
    def test_failed_retention_never_fresh(self):
        self.publish()
        t=AT+dt.timedelta(days=2)
        r=all_receipts(t);del r["FDA"]
        self.publish(t,receipts=r,failures={"FDA":"ERROR"})
        f=self.s.read_fresh(now=t)
        self.assertFalse(f["sources"]["FDA"]["fresh"])
        self.assertEqual(f["sources"]["FDA"]["effective_status"],"ERROR")
        self.assertTrue(f["sources"]["FDA"]["retained"])
        self.assertEqual(f["sources"]["FDA"]["age_seconds"],172800)
    def test_reader_clock_rollback(self):
        self.publish()
        with self.assertRaises(ValueError):self.s.read_fresh(now=AT-dt.timedelta(seconds=1))
    def test_invalid_freshness_bounds(self):
        self.publish()
        for x in (0,True,86401):
            with self.assertRaises(ValueError):self.s.read_fresh(now=AT,max_age_seconds=x)
    def test_missing_source_is_not_fresh(self):
        r=all_receipts();del r["SEC"]
        self.publish(receipts=r,failures={"SEC":"MISSING"})
        f=self.s.read_fresh(now=AT)["sources"]["SEC"]
        self.assertFalse(f["fresh"]);self.assertIsNone(f["age_seconds"])
    def crash(self,phase):
        # Real SIGKILL from child process after immutable generation durability
        # but before pointer replace, or after pointer fsync. No exception-based
        # simulated recovery; a fresh process/reader reopens disk state.
        code="""import datetime as dt,os,signal,sys
from private_spool import AtomicSpool
from test_phase3 import AT,all_receipts
s=AtomicSpool(sys.argv[1],sys.argv[2:4])
t=AT+dt.timedelta(minutes=1)
def crash():
    os.kill(os.getpid(),signal.SIGKILL)
s.publish(receipts=all_receipts(t),failures={},now=t,**{sys.argv[4]:crash})
"""
        env=dict(os.environ,PYTHONPATH=str(Path(__file__).resolve().parent))
        r=subprocess.run([sys.executable,"-B","-c",code,str(self.root),str(self.web),str(self.repo),phase],env=env,capture_output=True,timeout=10)
        self.assertEqual(r.returncode,-signal.SIGKILL,r.stderr.decode())
    def test_actual_child_kill_before_pointer(self):
        h,o=self.publish()
        self.crash("before_pointer")
        reopened=AtomicSpool(self.root,[self.web,self.repo])
        self.assertEqual(reopened.read(),o)
        self.assertEqual((self.root/"CURRENT").read_text(),h)
        self.s=reopened
        self.publish(AT+dt.timedelta(minutes=1))
        self.assertNotEqual((self.root/"CURRENT").read_text(),h)
    def test_actual_child_kill_after_durable_pointer(self):
        h,_=self.publish()
        self.crash("after_pointer")
        reopened=AtomicSpool(self.root,[self.web,self.repo])
        self.assertNotEqual((self.root/"CURRENT").read_text(),h)
        self.assertEqual(reopened.read()["generated_at"],"2026-12-14T15:01:00Z")
        self.assertTrue(reopened.read_fresh(now=AT+dt.timedelta(minutes=1))["sources"]["FDA"]["fresh"])
