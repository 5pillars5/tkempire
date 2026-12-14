"""Durability and signed replay regression fixtures."""
import copy
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import durable_replay_authority as d
import trusted_clock_attestation as a
import prospective_evidence as q
import decision_outcome_provenance as p
import test_trusted_clock_attestation as fixture
from test_decision_outcome_provenance import T

class DurableAuthorityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixture.AttestationTests.setUpClass.__func__(cls)

    def setUp(self):
        self.f=fixture.AttestationTests()
        self.f.keys=self.keys
        self.f.root=self.root
        self.f.setUp()
        self.tmpdb=tempfile.TemporaryDirectory(prefix=q.FIXTURE_PREFIX)
        self.addCleanup(self.tmpdb.cleanup)
        self.path=Path(self.tmpdb.name)/"evidence.sqlite3"
        self.s=d.Store(self.path,self.f.policy,self.f.pin,create=True)
        self.addCleanup(lambda:self.s.close())
        self.initial=p.digest(d.initial_anchor(self.f.policy,self.f.pin))
        self.anchor=self.initial

    def issue(self):
        r=self.s.issue(self.anchor,fixture.clock(T+800))
        self.anchor=r["anchor_sha256"]
        self.f.request=r["pending"]["request"]
        self.f.samples=[self.f.sample("clock-a",T+900,T+920,T+910),
                        self.f.sample("clock-b",T+940,T+960,T+950)]
        return r

    def proof(self):
        c=self.f.claim()
        sig,pub=self.f.sign("EVIDENCE_CHECKPOINT",c,"attester")
        samples=[{**x,"signature":x["signature"].hex(),"public_der":x["public_der"].hex()} for x in self.f.samples]
        return {"request":self.f.request,"samples":samples,"target":self.f.target,
                "claim":c,"signature":sig.hex(),"public_der":pub.hex(),
                "expected":self.f.expected,"verification_clock":self.f.verification}

    def accept(self):
        r=self.s.accept(self.anchor,q.wire(self.proof()))
        self.anchor=r["anchor_sha256"]
        return r

    def reopen(self):
        self.s.close()
        self.s=d.Store(self.path,self.f.policy,self.f.pin)

    def test_initial_pin(self):
        self.assertEqual(self.s.readback(self.initial)["anchor_sha256"],self.initial)

    def test_issue_durable_before_transmit(self):
        r=self.issue();self.reopen()
        self.assertEqual(self.s.readback(self.anchor)["pending"],r["pending"])

    def test_signed_accept_and_replay(self):
        self.issue();r=self.accept();self.reopen()
        out=self.s.readback(self.anchor,verify_signatures=True)
        self.assertEqual(out["state"]["sequence"],1)
        self.assertEqual(out["state"],r["state"])
        self.assertEqual(out["accepted"],1)
        self.assertIsNone(out["pending"])
        self.assertFalse(out["trusted_clock_verified"])

    def test_stale_anchor_rejected(self):
        self.issue()
        with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_ANCHOR_MISMATCH"):
            self.s.cancel(self.initial,"OPERATOR_CANCEL")

    def test_concurrent_connection_stale_anchor(self):
        other=d.Store(self.path,self.f.policy,self.f.pin)
        try:
            self.issue()
            with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_ANCHOR_MISMATCH"):
                other.issue(self.initial,fixture.clock(T+800))
        finally:other.close()

    def test_pending_cannot_be_overwritten(self):
        self.issue()
        with self.assertRaisesRegex(p.Unqualified,"PENDING_ALREADY_ISSUED"):
            self.s.issue(self.anchor,fixture.clock(T+800))

    def test_duplicate_challenge_after_cancel(self):
        r=self.issue()
        out=self.s.cancel(self.anchor,"OPERATOR_CANCEL")
        self.anchor=out["anchor_sha256"]
        with patch.object(d.secrets,"token_hex",return_value=r["pending"]["request"]["challenge"]):
            with self.assertRaisesRegex(p.Unqualified,"CHALLENGE_EVER_REUSED"):
                self.s.issue(self.anchor,fixture.clock(T+800))

    def test_cancel_retains_state(self):
        self.issue()
        r=self.s.cancel(self.anchor,"RECOVERY_HOLD")
        self.assertIsNone(r["pending"])
        self.assertEqual(r["state"]["sequence"],0)
        self.assertEqual(r["cancelled"],1)

    def test_accept_replay_rejected(self):
        self.issue();raw=q.wire(self.proof());self.accept()
        with self.assertRaisesRegex(p.Unqualified,"NO_PENDING_REQUEST"):
            self.s.accept(self.anchor,raw)

    def test_bad_signature_atomic(self):
        self.issue();proof=self.proof();proof["signature"]="0"*128
        with self.assertRaisesRegex(p.Unqualified,"BAD_SIGNATURE"):
            self.s.accept(self.anchor,q.wire(proof))
        self.assertIsNotNone(self.s.readback(self.anchor)["pending"])

    def test_proof_binding(self):
        self.issue();proof=self.proof();proof["request"]["challenge"]="9"*64
        with self.assertRaisesRegex(p.Unqualified,"PENDING_REQUEST_BINDING"):
            self.s.accept(self.anchor,q.wire(proof))

    def test_witness_before_issue_rejected(self):
        self.issue();self.f.samples[0]=self.f.sample("clock-a",T+700,T+720,T+710)
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_ORDER_OR_AGE"):
            self.s.accept(self.anchor,q.wire(self.proof()))

    def test_noncanonical_proof_rejected(self):
        self.issue()
        with self.assertRaisesRegex(p.Unqualified,"PROOF_CANONICAL"):
            self.s.accept(self.anchor,q.wire(self.proof())+b" ")

    def test_oversized_proof_rejected(self):
        with self.assertRaisesRegex(p.Unqualified,"BYTE_LIMIT"):
            self.s.accept(self.anchor,b"x"*(d.MAX_PROOF+1))

    def test_row_budget(self):
        with patch.object(d,"MAX_ROWS",1):
            with self.assertRaisesRegex(p.Unqualified,"ISSUE_TERMINAL_ROW_BUDGET"):
                self.issue()
        self.s.readback(self.initial)

    def test_schema_tamper(self):
        self.s.db.execute("DROP TRIGGER journal_no_update")
        with self.assertRaisesRegex(p.Unqualified,"AUTHORITY_SCHEMA_DRIFT"):
            self.s.readback(self.anchor)

    def test_rollback_copy_detected(self):
        backup=Path(self.tmpdb.name)/"backup"
        shutil.copyfile(self.path,backup)
        self.issue();self.s.close()
        shutil.copyfile(backup,self.path)
        self.s=d.Store(self.path,self.f.policy,self.f.pin)
        with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_ANCHOR_MISMATCH"):
            self.s.readback(self.anchor)

    def child(self,body):
        prefix="""import sys,os
from pathlib import Path
import durable_replay_authority as d
import prospective_evidence as q
import test_trusted_clock_attestation as f
policy=q.strict_json(bytes.fromhex(sys.argv[2]),32768)
s=d.Store(Path(sys.argv[1]),policy,sys.argv[3])
anchor=sys.argv[4]
"""
        r=subprocess.run([sys.executable,"-B","-c",prefix+body,str(self.path),
            q.wire(self.f.policy).hex(),self.f.pin,self.anchor],
            cwd=Path(__file__).resolve().parent,timeout=10,capture_output=True)
        self.assertEqual(r.returncode,73,r.stderr.decode(errors="replace"))

    def test_process_exit_after_issue_commit(self):
        self.child('s.issue(anchor,f.clock(f.T+800))\nos._exit(73)')
        self.reopen()
        r=self.s.readback()
        self.assertIsNotNone(r["pending"])
        with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_ANCHOR_MISMATCH"):
            self.s.readback(self.initial)

    def test_process_exit_uncommitted_issue(self):
        self.child('s.db.execute("BEGIN IMMEDIATE")\ns.db.execute("INSERT INTO journal VALUES (1,?,?)",("x",b"x"))\nos._exit(73)')
        self.reopen()
        self.assertEqual(self.s.readback(self.initial)["anchor_sha256"],self.initial)

    def test_process_exit_after_cancel_commit(self):
        self.issue()
        old=self.anchor
        self.child('s.cancel(anchor,"RECOVERY_HOLD")\nos._exit(73)')
        self.reopen()
        self.assertEqual(self.s.readback()["cancelled"],1)
        with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_ANCHOR_MISMATCH"):
            self.s.readback(old)

if __name__=="__main__":
    unittest.main()
