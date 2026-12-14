import unittest
import public_market_clock_diagnostics as d
import public_market_adapters as a
import decision_outcome_provenance as p
from test_decision_outcome_provenance import T

def c(t=T,uncertainty=100):
    return a.receipt(t,(t-T+10000)*1000000,"fixture",uncertainty)

class ClockDiagnosticTests(unittest.TestCase):
    def test_receipt_only_never_exchange_time_pass(self):
        x=d.ClockDiagnostics()
        x.observe(None,c())
        r=x.report()
        self.assertEqual((r["clock_accepted"],r["clock_rejected"],r["receipt_only_frames"]),(0,0,1))
        self.assertEqual(r["clock_status"],"RECEIPT_ONLY")
    def test_future_event_distinct(self):
        x=d.ClockDiagnostics()
        self.assertEqual(x.observe(T+5,c()),"EVENT_AFTER_LOCAL_RECEIPT")
        self.assertEqual(x.report()["receipt_minus_event_ms_min"],-5)
    def test_near_instant_receipt_overlap(self):
        x=d.ClockDiagnostics()
        self.assertEqual(x.observe(T-99,c()),"UNCERTAINTY_INTERVAL_OVERLAP")
        self.assertEqual(x.report()["clock_status"],"HOLD")
    def test_stale_distinct(self):
        x=d.ClockDiagnostics()
        self.assertEqual(x.observe(T-1901,c()),"SOURCE_AGE_EXCEEDED")
    def test_exact_bounds_preserved(self):
        x=d.ClockDiagnostics()
        for age in (100,1900):
            self.assertEqual(x.observe(T-age,c()),"ACCEPTED_ASSUMED_BOUND")
        self.assertEqual(x.report()["clock_accepted"],2)
        self.assertFalse(x.report()["trusted_clock_verified"])
    def test_single_reject_holds_entire_session(self):
        x=d.ClockDiagnostics()
        x.observe(T-200,c());x.observe(T-10,c())
        self.assertEqual(x.report()["clock_status"],"HOLD")
        self.assertEqual(x.report()["clock_rejected"],1)
    def test_mixed_time_basis_holds(self):
        x=d.ClockDiagnostics()
        x.observe(None,c());x.observe(T-200,c())
        self.assertEqual(x.report()["clock_status"],"HOLD_MIXED_TIME_BASIS")
    def test_server_bracket_does_not_correct_clock(self):
        r=d.server_time_bracket(T+50,c(T),c(T+100))
        self.assertEqual((r["server_minus_local_lower_ms"],r["server_minus_local_upper_ms"]),(-50,50))
        self.assertEqual(r["applied_clock_correction_ms"],0)
        self.assertFalse(r["trusted_clock_verified"])

if __name__=="__main__":unittest.main()
