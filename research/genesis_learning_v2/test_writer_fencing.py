import unittest
from unittest.mock import patch
import test_custodian_ack_recovery as base
import writer_fencing as f
import streaming_budget as b
import public_market_adapters as a
import campaign_readiness as r
import core
import decision_outcome_provenance as p
import independent_custodian as c

class FenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        base.AckRecoveryTests.setUpClass.__func__(cls)
    setUp=base.AckRecoveryTests.setUp
    setup_remote=base.AckRecoveryTests.setup_remote
    setup_all=base.AckRecoveryTests.setup_all
    def writer(self):
        self.setup_all()
        return f.Writer(self.s,self.client,self.ledger)
    def test_issue_then_cancel(self):
        w=self.writer()
        x=w.issue(p.ZERO,base.base.base.fixture.clock(base.base.base.T+800))
        y=w.cancel(x["next_external_receipt_tip"],"OPERATOR_CANCEL")
        self.assertEqual(y["receipt"]["receipt_count"],2)
        self.assertIsNone(y["pending"])
    def test_stale_pin(self):
        w=self.writer()
        w.issue(p.ZERO,base.base.base.fixture.clock(base.base.base.T+800))
        with self.assertRaisesRegex(p.Unqualified,"ACK_EXTERNAL_TIP_MISMATCH"):
            w.cancel(p.ZERO,"OPERATOR_CANCEL")
    def test_unconfirmed_transition_blocks_next(self):
        w=self.writer()
        self.s.issue(self.initial,base.base.base.fixture.clock(base.base.base.T+800))
        with self.assertRaisesRegex(p.Unqualified,"UNCONFIRMED_LOCAL_TRANSITION"):
            w.cancel(p.ZERO,"OPERATOR_CANCEL")
        x=w.recover(p.ZERO)
        self.assertEqual(x["receipt"]["receipt_count"],1)
    def test_partition_prevents_mutation(self):
        w=self.writer();self.link.fault="PARTITION"
        with self.assertRaises(c.LinkUnavailable):
            w.issue(p.ZERO,base.base.base.fixture.clock(base.base.base.T+800))
        self.s.readback(self.initial)
    def test_competing_lock(self):
        w=self.writer();other=f.Writer(self.s,self.client,self.ledger)
        with w._exclusive():
            with self.assertRaisesRegex(p.Unqualified,"WRITER_FENCE_BUSY"):
                other.recover(p.ZERO)
    def test_missing_pin(self):
        w=self.writer()
        with self.assertRaises(p.Unqualified):w.recover(None)

class BudgetTests(unittest.TestCase):
    def test_exact_rate_limit_and_first_breach(self):
        budget=b.RunBudget()
        with patch.object(b.time,"monotonic_ns",return_value=1000000000):
            for i in range(100):budget.charge(b"x","A" if i<60 else "B")
            with self.assertRaisesRegex(p.Unqualified,"RUN_BUDGET_LATCHED"):
                budget.charge(b"x","B")
        self.assertEqual(budget.first_breach["reasons"],["FRAMES_PER_SECOND"])
        self.assertEqual(budget.first_breach["bucket_streams"],{"A":60,"B":41})
        self.assertEqual(budget.high_water,101)
    def test_latch_survives_bucket_change(self):
        budget=b.RunBudget()
        with patch.object(b.time,"monotonic_ns",return_value=1000000000):
            for i in range(100):budget.charge(b"x","A")
            with self.assertRaises(p.Unqualified):budget.charge(b"x","A")
        first=budget.first_breach.copy()
        with patch.object(b.time,"monotonic_ns",return_value=2000000000):
            with self.assertRaises(p.Unqualified):budget.charge(b"x","B")
        self.assertEqual(budget.first_breach,first)
    def test_fixed_bucket_boundary(self):
        budget=b.RunBudget()
        for t in (1999999999,2000000000):
            with patch.object(b.time,"monotonic_ns",return_value=t):
                for i in range(100):budget.charge(b"x","A")
        self.assertFalse(budget.failed)
        self.assertEqual(budget.high_water,100)
    def test_total_frames_limit(self):
        budget=b.RunBudget();budget.frames=a.MAX_FRAMES
        with self.assertRaises(p.Unqualified):budget.charge(b"x","A")
        self.assertEqual(budget.first_breach["reasons"],["TOTAL_FRAMES"])
    def test_total_bytes_limit(self):
        budget=b.RunBudget();budget.bytes=a.MAX_BYTES
        with self.assertRaises(p.Unqualified):budget.charge(b"x","A")
        self.assertEqual(budget.first_breach["reasons"],["TOTAL_BYTES"])

class ReadinessTests(unittest.TestCase):
    def setUp(self):
        self.plan={"schema":core.VERSION,"frozen_at":"2026-12-14T12:00:00Z","train_start":"2026-12-15T00:00:00Z","train_end":"2027-01-05T00:00:00Z","holdout_start":"2027-01-06T00:00:00Z","holdout_end":"2027-02-05T00:00:00Z","baseline_sources":core.PINNED_BASELINE.copy(),"baseline_config_sha256":"1"*64}
        self.head="2"*40;self.now="2026-12-14T13:00:00Z"
        self.pilot={"slots":360,"assets":list(core.ASSETS),"qualified_rows":360,"missing_rows":0,"duplicate_rows":0,"gap_rows":0,"baseline_none_recorded":True,"manifest_sha256":"3"*64,"end_at":"2026-12-14T11:00:00Z"}
        self.receipts={g:{"gate":g,"verdict":"PASS","research_head":self.head,"plan_sha256":core.sha(self.plan),"evidence_sha256":"3"*64,"reviewed_at":self.now} for g in r.GATES}
    def evaluate(self):
        return r.evaluate(self.plan,core.sha(self.plan),self.now,self.receipts,self.head,self.pilot)
    def test_complete_claims_not_authorization(self):
        x=self.evaluate()
        self.assertEqual(x["structural_preflight"],"PASS_CLAIMS_ONLY")
        self.assertFalse(x["campaign_ready"])
        self.assertEqual(x["training_rows_required"],7560)
        self.assertEqual(x["holdout_rows_required"],10800)
    def test_missing_review(self):
        del self.receipts["INDEPENDENT_STACK_REVIEW"]
        self.assertEqual(self.evaluate()["structural_preflight"],"HOLD")
    def test_gap(self):
        self.pilot["gap_rows"]=1
        self.assertEqual(self.evaluate()["structural_preflight"],"HOLD")
    def test_wrong_head(self):
        self.receipts["WRITER_FENCING"]["research_head"]="4"*40
        self.assertEqual(self.evaluate()["invalid_gates"],["WRITER_FENCING"])
    def test_late_freeze(self):
        self.now="2026-12-15T00:00:00Z"
        self.assertEqual(self.evaluate()["structural_preflight"],"HOLD")
    def test_missing_abstentions(self):
        self.pilot["baseline_none_recorded"]=False
        self.assertEqual(self.evaluate()["structural_preflight"],"HOLD")
    def test_wrong_pilot_manifest(self):
        self.pilot["manifest_sha256"]="5"*64
        self.assertIn("ALL_ASSET_PILOT_COVERAGE",self.evaluate()["invalid_gates"])

if __name__=="__main__":unittest.main()
