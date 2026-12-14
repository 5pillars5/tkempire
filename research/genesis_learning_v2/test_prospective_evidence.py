import tempfile
from pathlib import Path
import unittest
import prospective_evidence as q
import decision_outcome_provenance as p
from test_decision_outcome_provenance import Fixture,T

class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix=q.FIXTURE_PREFIX)
        self.addCleanup(self.tmp.cleanup)
        self.path=Path(self.tmp.name)/"evidence.sqlite3"
        self.f=Fixture();self.f.decision()
        self.plan=self.f.plan;self.policy=q.fixture_policy(self.plan)
        self.j=q.Journal(self.path,self.plan,self.policy,create=True)
        self.addCleanup(lambda:self.j.close() if self.j else None)
        self.cp=self.j.checkpoint()
    def clock(self,t,epoch="fixture"):
        return q.clock(t,(t-T+100000)*1000000,epoch)
    def capture(self,k,t,v,epoch="fixture"):
        h,self.cp=self.j.capture(k,self.clock(t,epoch),v,self.cp,lambda:self.clock(t,epoch))
        return h
    def anchor(self):
        return self.capture("ANCHOR",T+1000,{"parent_decision":self.f.events[-1]})
    def frame(self,stream,seq,t,bid="100",ask="100.1",size="1"):
        raw=q.wire({"schema":"SYNTHETIC_BBO_V1","stream":stream,"sequence":seq,
                    "venue":"HYPERLIQUID_PERP","instrument":"ADA","event_ms":t,
                    "bid":bid,"ask":ask,"bid_size":size,"ask_size":size})
        return self.capture("FRAME",t,q.frame_payload(stream,raw))
    def window(self,ref,phase,start,end):
        self.capture("OPEN",start,{"stream":phase,"anchor_ref":ref,"phase":phase,"first_sequence":1})
        seq=1
        for t in range(start+1000,end+1,1000):
            self.frame(phase,seq,t);seq+=1
        self.capture("CLOSE",end,{"stream":phase,"final_sequence":seq-1})
    def assess(self):
        return q.assess(self.j,self.plan,self.policy,self.cp)
    def test_empty_checkpoint(self):
        self.assertEqual(self.assess()["structural_status"],"HOLD")
    def test_complete_windows(self):
        ref=self.anchor()
        self.window(ref,"ENTRY",T+1000,T+60000)
        self.window(ref,"EXIT",T+1800000,T+1860000)
        r=self.assess()
        self.assertEqual(r["candidate_pairs"],1)
        self.assertEqual(r["selected_quote_refs"][0]["entry"]["event_ms"],T+2000)
        self.assertEqual(r["adaptive_learning_eligible_rows"],0)
    def test_missing_ack_reopen(self):
        def crash():raise RuntimeError("simulated interruption")
        with self.assertRaises(RuntimeError):
            self.j.capture("ANCHOR",self.clock(T+1000),{"parent_decision":self.f.events[-1]},self.cp,crash)
        self.j.close()
        self.j=q.Journal(self.path,self.plan,self.policy)
        self.cp=self.j.checkpoint()
        self.assertEqual(self.assess()["missing_acks"],1)
    def test_stale_writer(self):
        old=self.cp;self.anchor()
        with self.assertRaisesRegex(p.Unqualified,"STALE_WRITER"):
            self.j.capture("GAP",self.clock(T+2000),{},old,lambda:self.clock(T+2000))
    def test_wrong_checkpoint(self):
        self.anchor()
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_MISMATCH"):
            q.assess(self.j,self.plan,self.policy,{**self.cp,"tip_sha256":p.ZERO})
    def test_append_only(self):
        self.anchor()
        import sqlite3
        with self.assertRaises(sqlite3.IntegrityError):
            self.j.db.execute("DELETE FROM events")
        with self.assertRaises(sqlite3.IntegrityError):
            self.j.db.execute("UPDATE events SET hash='bad'")
    def test_policy_drift(self):
        with self.assertRaisesRegex(p.Unqualified,"POLICY_DRIFT"):
            q.validate_policy(self.plan,{**self.policy,"max_spread_bps":999})
    def test_duplicate_json(self):
        with self.assertRaisesRegex(p.Unqualified,"DUPLICATE_JSON_KEY"):
            q.strict_json(b'{"a":1,"a":2}',100)
    def test_float_json(self):
        with self.assertRaisesRegex(p.Unqualified,"NONFINITE_OR_FLOAT"):
            q.strict_json(b'{"a":1.1}',100)
    def test_gap(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        self.capture("GAP",T+2000,{"stream":"ENTRY","reason":"DISCONNECT"})
        self.assertEqual(self.assess()["window_rejection_reasons"]["DISCONNECT"],1)
    def test_sequence_gap(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        self.frame("ENTRY",2,T+2000)
        self.assertEqual(self.assess()["window_rejection_reasons"]["SEQUENCE_GAP_OR_DUPLICATE"],1)
    def test_clock_regression(self):
        self.anchor()
        with self.assertRaisesRegex(p.Unqualified,"WALL_CLOCK_REGRESSION"):
            self.capture("GAP",T,{})
    def test_clock_drift(self):
        self.anchor()
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_DRIFT"):
            self.j.capture("GAP",q.clock(T+2000,1_000_000_000_000,"fixture"),{},self.cp,lambda:self.clock(T+2000))
    def test_crossed_quote(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        self.frame("ENTRY",1,T+2000,bid="101")
        self.assertEqual(self.assess()["window_rejection_reasons"]["FRAME_INVALID"],1)
    def test_insufficient_depth(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        self.frame("ENTRY",1,T+2000,size="0")
        self.assertEqual(self.assess()["window_rejection_reasons"]["NO_ELIGIBLE_QUOTE"],1)
    def test_fixture_path_only(self):
        with self.assertRaisesRegex(p.Unqualified,"FIXTURE_PATH_ONLY"):
            q.fixture_path(Path(self.tmp.name)/"other.sqlite3",True)
    def test_reopen_checkpoint(self):
        self.anchor();before=self.cp
        self.j.close();self.j=q.Journal(self.path,self.plan,self.policy)
        self.assertEqual(self.j.checkpoint(),before)
    def test_raw_hash_tamper(self):
        ref=self.anchor()
        self.capture("OPEN",T+1000,{"stream":"ENTRY","anchor_ref":ref,"phase":"ENTRY","first_sequence":1})
        payload=q.frame_payload("ENTRY",b"{}");payload["raw_sha256"]=p.ZERO
        self.capture("FRAME",T+2000,payload)
        self.assertEqual(self.assess()["window_rejection_reasons"]["FRAME_INVALID"],1)

if __name__=="__main__":unittest.main()
