"""Synthetic transport faults and separate SQLite custodian fixtures."""
import shutil
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import independent_custodian as c
import durable_replay_authority as d
import prospective_evidence as q
import decision_outcome_provenance as p
import test_durable_replay_authority as base

class CustodianTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        base.DurableAuthorityTests.setUpClass.__func__(cls)
    setUp=base.DurableAuthorityTests.setUp
    proof=base.DurableAuthorityTests.proof
    def setup_remote(self):
        self.rt=tempfile.TemporaryDirectory(prefix=q.FIXTURE_PREFIX)
        self.addCleanup(self.rt.cleanup)
        self.rpath=Path(self.rt.name)/"evidence.sqlite3"
        self.remote=d.Store(self.rpath,self.f.policy,self.f.pin,create=True)
        self.addCleanup(lambda:self.remote.close())
        self.key=b"x"*32
        self.link=c.SyntheticLink(c.Custodian(self.remote,self.key))
        self.client=c.Client(self.f.pin,self.key,self.link)
    def issue_local(self):
        return self.s.issue(self.initial,base.fixture.clock(base.T+800))
    def test_initial_read(self):
        self.setup_remote()
        self.assertEqual(self.client.check_current(self.initial)["anchor_sha256"],self.initial)
    def test_cas_issue(self):
        self.setup_remote();r=self.issue_local()
        out=self.client.reconcile(self.s,self.initial)
        self.assertEqual(out["confirmed_anchor_sha256"],r["anchor_sha256"])
        self.assertEqual(out["status"],"COMMITTED")
        self.assertFalse(out["production_authorized"])
    def test_lost_before_commit(self):
        self.setup_remote();self.issue_local();self.link.fault="DROP_BEFORE"
        with self.assertRaises(c.LinkUnavailable):self.client.reconcile(self.s,self.initial)
        self.remote.readback(self.initial)
        self.link.fault="NONE"
        self.assertEqual(self.client.reconcile(self.s,self.initial)["status"],"COMMITTED")
    def test_lost_after_cas_commit(self):
        self.setup_remote();r=self.issue_local()
        op=c.prepare(self.s,self.initial)
        self.link.fault="DROP_AFTER"
        with self.assertRaises(c.LinkUnavailable):self.client._call("CAS",op)
        self.remote.readback(r["anchor_sha256"])
        self.link.fault="NONE"
        self.assertEqual(self.client.reconcile(self.s,self.initial)["status"],"ALREADY_COMMITTED")
        self.assertEqual(self.remote.readback()["anchor"]["journal_count"],1)
    def test_partition(self):
        self.setup_remote();self.issue_local();self.link.fault="PARTITION"
        with self.assertRaises(c.LinkUnavailable):self.client.reconcile(self.s,self.initial)
        self.remote.readback(self.initial)
    def test_tampered_response(self):
        self.setup_remote();self.link.fault="TAMPER"
        with self.assertRaisesRegex(p.Unqualified,"TRANSPORT_AUTH"):self.client.check_current(self.initial)
    def test_replayed_response(self):
        self.setup_remote();self.client.check_current(self.initial)
        self.link.fault="REPLAY_RESPONSE"
        with self.assertRaisesRegex(p.Unqualified,"RESPONSE_BINDING"):self.client.check_current(self.initial)
    def test_competing_transition(self):
        self.setup_remote();self.issue_local()
        self.remote.issue(self.initial,base.fixture.clock(base.T+800))
        with self.assertRaisesRegex(p.Unqualified,"REMOTE_ROLLBACK_OR_DIVERGENCE"):self.client.reconcile(self.s,self.initial)
    def test_remote_rollback(self):
        self.setup_remote()
        backup=Path(self.rt.name)/"backup";shutil.copyfile(self.rpath,backup)
        self.issue_local();r=self.client.reconcile(self.s,self.initial)
        self.remote.close();shutil.copyfile(backup,self.rpath)
        self.remote=d.Store(self.rpath,self.f.policy,self.f.pin)
        self.link.server=c.Custodian(self.remote,self.key)
        with self.assertRaisesRegex(p.Unqualified,"REMOTE_ROLLBACK_OR_DIVERGENCE"):
            self.client.check_current(r["confirmed_anchor_sha256"])
    def test_local_rollback(self):
        self.setup_remote()
        backup=Path(self.tmpdb.name)/"backup";shutil.copyfile(self.path,backup)
        self.issue_local();r=self.client.reconcile(self.s,self.initial)
        self.s.close();shutil.copyfile(backup,self.path)
        self.s=d.Store(self.path,self.f.policy,self.f.pin)
        with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_ANCHOR_MISMATCH"):
            self.s.readback(r["confirmed_anchor_sha256"])
    def test_two_unconfirmed_events_rejected(self):
        self.setup_remote();r=self.issue_local()
        self.s.cancel(r["anchor_sha256"],"OPERATOR_CANCEL")
        with self.assertRaisesRegex(p.Unqualified,"LOCAL_PREFIX_EXTERNAL_MISMATCH"):
            self.client.reconcile(self.s,self.initial)
    def test_wrong_successor_atomic(self):
        self.setup_remote();self.issue_local()
        op=c.prepare(self.s,self.initial)
        bad=c.operation(self.initial,"f"*64,op["event"],self.f.pin)
        with self.assertRaisesRegex(p.Unqualified,"CAS_SUCCESSOR_MISMATCH"):self.client._call("CAS",bad)
        self.remote.readback(self.initial)
    def test_signed_accept_remote_replay(self):
        self.setup_remote();r=self.issue_local()
        self.client.reconcile(self.s,self.initial)
        self.f.request=r["pending"]["request"]
        self.f.samples=[self.f.sample("clock-a",base.T+900,base.T+920,base.T+910),
                        self.f.sample("clock-b",base.T+940,base.T+960,base.T+950)]
        final=self.s.accept(r["anchor_sha256"],q.wire(self.proof()))
        out=self.client.reconcile(self.s,r["anchor_sha256"])
        self.assertEqual(out["confirmed_anchor_sha256"],final["anchor_sha256"])
        self.assertEqual(self.remote.readback(verify_signatures=True)["accepted"],1)
    def test_old_retry_after_advance(self):
        self.setup_remote();r=self.issue_local();op=c.prepare(self.s,self.initial)
        self.client.reconcile(self.s,self.initial)
        self.s.cancel(r["anchor_sha256"],"OPERATOR_CANCEL")
        self.client.reconcile(self.s,r["anchor_sha256"])
        with self.assertRaisesRegex(p.Unqualified,"CAS_CONFLICT_OR_ADVANCED"):self.client._call("CAS",op)

if __name__=="__main__":unittest.main()
