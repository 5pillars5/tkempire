import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
import custodian_ack_recovery as r
import independent_custodian as c
import durable_replay_authority as d
import prospective_evidence as q
import decision_outcome_provenance as p
import test_independent_custodian as base

class AckRecoveryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        base.CustodianTests.setUpClass.__func__(cls)
    setUp=base.CustodianTests.setUp
    setup_remote=base.CustodianTests.setup_remote
    issue_local=base.CustodianTests.issue_local
    def setup_all(self):
        self.setup_remote()
        self.at=tempfile.TemporaryDirectory(prefix=q.FIXTURE_PREFIX)
        self.addCleanup(self.at.cleanup)
        self.apath=Path(self.at.name)/"evidence.sqlite3"
        self.ledger=r.ReceiptLedger(self.apath,self.f.policy,self.f.pin,create=True)
        self.addCleanup(lambda:self.ledger.close())
    def recover(self,tip=None):
        return r.recover(self.s,self.client,self.ledger,tip)
    def child(self,body):
        prefix="""import os,sys
from pathlib import Path
import custodian_ack_recovery as r
import independent_custodian as c
import durable_replay_authority as d
import prospective_evidence as q
policy=q.strict_json(bytes.fromhex(sys.argv[4]),32768)
pin=sys.argv[5]
local=d.Store(Path(sys.argv[1]),policy,pin)
remote=d.Store(Path(sys.argv[2]),policy,pin)
ledger=r.ReceiptLedger(Path(sys.argv[3]),policy,pin)
client=c.Client(pin,b'x'*32,c.SyntheticLink(c.Custodian(remote,b'x'*32)))
"""
        out=subprocess.run([sys.executable,"-B","-c",prefix+body,str(self.path),str(self.rpath),str(self.apath),q.wire(self.f.policy).hex(),self.f.pin],cwd=Path(__file__).resolve().parent,timeout=15,capture_output=True)
        self.assertEqual(out.returncode,73,out.stderr.decode(errors="replace"))
    def test_exit_after_remote_commit_before_response(self):
        self.setup_all();self.issue_local()
        self.child('orig=client.link.server.dispatch\ndef crash(raw):\n    result=orig(raw)\n    request=c.open_envelope("REQUEST",raw,b"x"*32,c.MAX_REQUEST)\n    if request["method"]=="CAS":os._exit(73)\n    return result\nclient.link.server.dispatch=crash\nr.recover(local,client,ledger)')
        self.assertEqual(self.ledger.readback()["receipt_count"],0)
        self.assertEqual(self.remote.readback()["anchor"]["journal_count"],1)
        self.assertEqual(self.recover()["status"],"ALREADY_COMMITTED")
    def test_exit_during_receipt_transaction(self):
        self.setup_all();self.issue_local()
        self.child('orig=ledger._insert\ndef crash(*args):\n    orig(*args)\n    os._exit(73)\nledger._insert=crash\nr.recover(local,client,ledger)')
        self.assertEqual(self.ledger.readback()["receipt_count"],0)
        self.assertEqual(self.recover()["status"],"ALREADY_COMMITTED")
    def test_exit_after_receipt_commit(self):
        self.setup_all();self.issue_local()
        self.child('r.recover(local,client,ledger)\nos._exit(73)')
        self.assertEqual(self.ledger.readback()["receipt_count"],1)
        self.assertEqual(self.recover()["status"],"ALREADY_CONFIRMED")
        self.assertEqual(self.ledger.readback()["receipt_count"],1)
    def test_receipt_rollback_detected(self):
        self.setup_all()
        backup=Path(self.at.name)/"backup"
        shutil.copyfile(self.apath,backup)
        self.issue_local()
        tip=self.recover()["receipt"]["receipt_tip_sha256"]
        self.ledger.close();shutil.copyfile(backup,self.apath)
        self.ledger=r.ReceiptLedger(self.apath,self.f.policy,self.f.pin)
        with self.assertRaisesRegex(p.Unqualified,"ACK_EXTERNAL_TIP_MISMATCH"):self.recover(tip)
    def test_receipt_partition_no_advance(self):
        self.setup_all();self.issue_local();self.link.fault="PARTITION"
        with self.assertRaises(c.LinkUnavailable):self.recover()
        self.assertEqual(self.ledger.readback()["receipt_count"],0)
    def test_two_transitions_without_receipt_rejected(self):
        self.setup_all();out=self.issue_local()
        self.s.cancel(out["anchor_sha256"],"OPERATOR_CANCEL")
        with self.assertRaisesRegex(p.Unqualified,"LOCAL_ACK_SEQUENCE"):self.recover()
    def test_confirmed_remote_rollback_detected(self):
        self.setup_all();backup=Path(self.rt.name)/"backup"
        shutil.copyfile(self.rpath,backup);self.issue_local();self.recover()
        self.remote.close();shutil.copyfile(backup,self.rpath)
        self.remote=d.Store(self.rpath,self.f.policy,self.f.pin)
        self.link.server=c.Custodian(self.remote,self.key)
        with self.assertRaisesRegex(p.Unqualified,"REMOTE_ROLLBACK_OR_DIVERGENCE"):self.recover()

if __name__=="__main__":unittest.main()
