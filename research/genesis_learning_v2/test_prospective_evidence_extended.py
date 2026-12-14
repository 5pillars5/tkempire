"""Extended synthetic crash and integrity regression tests."""
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest
from unittest.mock import patch
import prospective_evidence as q
import decision_outcome_provenance as p
import test_prospective_evidence as base
from test_decision_outcome_provenance import T

class ExtendedTests(unittest.TestCase):
    setUp=base.EvidenceTests.setUp
    clock=base.EvidenceTests.clock
    capture=base.EvidenceTests.capture
    anchor=base.EvidenceTests.anchor
    frame=base.EvidenceTests.frame
    window=base.EvidenceTests.window
    assess=base.EvidenceTests.assess

    def child(self,body):
        prefix="""import sys, os, sqlite3
from pathlib import Path
import prospective_evidence as q
from test_decision_outcome_provenance import Fixture,T
f=Fixture();f.decision()
j=q.Journal(Path(sys.argv[1]),f.plan,q.fixture_policy(f.plan))
c=q.clock(T+1000,101000000000,"fixture")
"""
        r=subprocess.run([sys.executable,"-B","-c",prefix+body,str(self.path)],
                         cwd=Path(__file__).resolve().parent,
                         capture_output=True,timeout=10)
        self.assertEqual(r.returncode,73,r.stderr.decode(errors="replace"))

    def test_process_exit_after_capture_commit(self):
        self.child('j.capture("ANCHOR",c,{"parent_decision":f.events[-1]},j.checkpoint(),lambda:os._exit(73))')
        self.j.close();self.j=q.Journal(self.path,self.plan,self.policy)
        self.cp=self.j.checkpoint()
        self.assertEqual(self.cp["event_count"],1)
        self.assertEqual(self.assess()["missing_acks"],1)
        self.assertEqual(self.assess()["structural_status"],"HOLD")

    def test_process_exit_after_both_commits(self):
        self.child('j.capture("ANCHOR",c,{"parent_decision":f.events[-1]},j.checkpoint(),lambda:c)\nos._exit(73)')
        self.j.close();self.j=q.Journal(self.path,self.plan,self.policy)
        self.cp=self.j.checkpoint()
        self.assertEqual(self.cp["event_count"],2)
        self.assertEqual(self.assess()["missing_acks"],0)

    def test_uncommitted_transaction_process_exit(self):
        self.child('j.db.execute("BEGIN IMMEDIATE")\nj.db.execute("INSERT INTO events VALUES (1,?,?)",("x",b"x"))\nos._exit(73)')
        self.j.close();self.j=q.Journal(self.path,self.plan,self.policy)
        self.assertEqual(self.j.checkpoint(),self.cp)

    def test_no_ack_fabrication_after_reopen(self):
        def fail():raise RuntimeError("interrupted")
        with self.assertRaises(RuntimeError):
            self.j.capture("ANCHOR",self.clock(T+1000),{"parent_decision":self.f.events[-1]},self.cp,fail)
        self.j.close();self.j=q.Journal(self.path,self.plan,self.policy)
        cp=self.j.checkpoint()
        with self.assertRaisesRegex(p.Unqualified,"ACK_NOT_PENDING"):
            self.j._append("ACK",self.clock(T+1000),{"capture_sha256":cp["tip_sha256"]},cp)
        self.assertEqual(self.j.checkpoint(),cp)

    def test_boolean_checkpoint_rejected(self):
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_COUNT_TYPE"):
            q.assess(self.j,self.plan,self.policy,{**self.cp,"event_count":False})

    def test_schema_drop_detected(self):
        self.j.db.execute("DROP TRIGGER event_no_update")
        with self.assertRaisesRegex(p.Unqualified,"DB_SCHEMA_DRIFT"):self.j.read()

    def test_external_body_tamper_detected_before_append(self):
        self.anchor()
        with sqlite3.connect(self.path) as c:
            ddl=c.execute("SELECT sql FROM sqlite_master WHERE name='event_no_update'").fetchone()[0]
            c.execute("DROP TRIGGER event_no_update")
            c.execute("UPDATE events SET body=? WHERE seq=1",(b"{}",))
            c.execute(ddl)
        with self.assertRaises(p.Unqualified):
            self.capture("GAP",T+2000,{})

    def test_row_budget_reserves_ack(self):
        with patch.object(q,"MAX_ROWS",1):
            with self.assertRaisesRegex(p.Unqualified,"CAPTURE_ACK_ROW_BUDGET"):self.anchor()
        self.assertEqual(self.j.checkpoint(),self.cp)

    def test_oversized_body_not_committed(self):
        with self.assertRaisesRegex(p.Unqualified,"BODY_LIMIT"):
            self.capture("GAP",T+1000,{"reason":"a"*q.MAX_BODY})
        self.assertEqual(self.j.checkpoint(),self.cp)

    def test_oversized_raw_frame(self):
        with self.assertRaisesRegex(p.Unqualified,"FRAME_BYTE_LIMIT"):
            q.frame_payload("ENTRY",b"a"*(q.MAX_RAW+1))

    def test_first_eligible_not_best_price(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        self.frame("ENTRY",1,T+2000,size="0")
        self.frame("ENTRY",2,T+3000,bid="100",ask="101")
        chosen=self.frame("ENTRY",3,T+4000,bid="100",ask="100.2")
        for seq,t in enumerate(range(T+5000,T+60001,1000),4):
            self.frame("ENTRY",seq,t,bid="99",ask="99.01")
        self.capture("CLOSE",T+60000,{"stream":"ENTRY","final_sequence":59})
        self.window(ref,"EXIT",T+1800000,T+1860000)
        result=self.assess()
        self.assertEqual(result["candidate_pairs"],1)
        self.assertEqual(result["selected_quote_refs"][0]["entry"]["capture_ref"],chosen)

    def test_gap_after_eligible_quote_invalidates_window(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        self.frame("ENTRY",1,T+2000)
        self.capture("GAP",T+3000,{"stream":"ENTRY","reason":"SOURCE_GAP"})
        self.assertEqual(self.assess()["candidate_pairs"],0)
        self.assertEqual(self.assess()["window_rejection_reasons"]["SOURCE_GAP"],1)

if __name__=="__main__":unittest.main()
