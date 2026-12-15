import copy
import unittest
from learning import *

A = "2026-12-01T15:00:00+00:00"
D = "a"*64
IDENTITY = {"sponsor":"Fixture Bio Inc", "cik":"0000001234", "ticker":"FIXT", "security_id":"FIXT-1",
            "relationship":"SPONSOR_IS_ISSUER", "effective_from":"2025-01-01T00:00:00Z",
            "effective_to":None, "known_at":"2025-01-01T00:00:00Z", "evidence_sha256":D}
VALUATION = {"cik":"0000001234", "security_id":"FIXT-1", "currency":"USD",
             "basis":"TOTAL_ISSUER_EQUITY_MARKET_CAP", "as_of":"2026-11-30T21:00:00Z",
             "known_at":"2026-11-30T21:05:00Z", "market_cap_usd":"300000000",
             "median_daily_dollar_volume_usd":"1000000", "evidence_sha256":D}
EVENT = {"id":"fixture-1", "sponsor":"Fixture Bio Inc", "published_at":"2026-12-01T14:59:00Z", "observed_at":A,
         "publication_evidence_sha256":D, "observation_evidence_sha256":D}
CLOSES = ["2026-11-30T21:00:00Z", "2026-12-01T15:00:00Z", "2026-12-01T16:00:00Z",
          "2026-12-01T17:00:00Z", "2026-12-01T18:00:00Z"]
CAL = {"closes":CLOSES,"evidence_sha256":D}
CUTOFF = "2026-12-01T20:00:00Z"

def series(sid, values):
    return {"security_id":sid, "basis":"VERIFIED_SPLIT_DIVIDEND_ADJUSTED_USD", "adjustment_basis_id":"fixture-v1",
            "evidence_sha256":D, "bars":[{"close_at":t, "available_at":t,"tradable":True,"adjusted_close":v}
                                         for t,v in zip(CLOSES, values)]}
STOCK = series("FIXT-1", ["8","9","10","12","11"])
BENCH = series("INDEX-1", ["98","99","100","105","110"])
def q(ids=None, caps=None):
    return qualify_issuer("Fixture Bio Inc", A, [IDENTITY] if ids is None else ids, [VALUATION] if caps is None else caps)
def run(**changes):
    args = dict(event=EVENT, identity=q(), schedule=CAL, prices=STOCK, benchmark=BENCH, horizon_bars=1, as_of=CUTOFF)
    args.update(changes)
    return outcome(**args)

class LearningTests(unittest.TestCase):
    def test_small_cap_boundary(self):
        self.assertEqual(q()["band"], "SMALL_CAP")
    def test_micro_boundary(self):
        self.assertEqual(q(caps=[dict(VALUATION,market_cap_usd="50000000")])["band"],"MICRO_CAP")
    def test_under_boundary(self):
        self.assertEqual(q(caps=[dict(VALUATION,market_cap_usd="49999999")])["band"],"OUTSIDE_TARGET")
    def test_upper_boundary(self):
        self.assertEqual(q(caps=[dict(VALUATION,market_cap_usd="2000000000")])["band"],"SMALL_CAP")
        self.assertEqual(q(caps=[dict(VALUATION,market_cap_usd="2000000001")])["band"],"OUTSIDE_TARGET")
    def test_current_ticker_not_historical(self):
        self.assertEqual(q(ids=[dict(IDENTITY,known_at="2026-12-02T00:00:00Z")])["status"],"IDENTITY_UNQUALIFIED")
    def test_ended_identity(self):
        self.assertEqual(q(ids=[dict(IDENTITY,effective_to=A)])["status"],"IDENTITY_UNQUALIFIED")
    def test_future_effective(self):
        self.assertEqual(q(ids=[dict(IDENTITY,effective_from="2026-12-02T00:00:00Z")])["status"],"IDENTITY_UNQUALIFIED")
    def test_multiple_listings_ambiguous(self):
        self.assertEqual(q(ids=[IDENTITY,dict(IDENTITY,ticker="FXB",security_id="B")])["status"],"IDENTITY_AMBIGUOUS")
    def test_undocumented_parent(self):
        self.assertEqual(q(ids=[dict(IDENTITY,relationship="FUZZY_PARENT")])["status"],"IDENTITY_UNQUALIFIED")
    def test_no_cap_no_qualification(self):
        self.assertEqual(q(caps=[])["status"],"VALUATION_UNQUALIFIED")
    def test_future_market_cap(self):
        self.assertEqual(q(caps=[dict(VALUATION,known_at="2026-12-02T00:00:00Z")])["status"],"VALUATION_UNQUALIFIED")
    def test_stale_valuation(self):
        self.assertEqual(q(caps=[dict(VALUATION,as_of="2026-11-20T00:00:00Z")])["status"],"VALUATION_UNQUALIFIED")
    def test_wrong_currency_or_float(self):
        self.assertEqual(q(caps=[dict(VALUATION,currency="EUR")])["status"],"VALUATION_UNQUALIFIED")
        with self.assertRaises(ValueError): q(caps=[dict(VALUATION,market_cap_usd=3e8)])
    def test_share_class_only_rejected(self):
        self.assertEqual(q(caps=[dict(VALUATION,basis="ONE_SHARE_CLASS")])["status"],"VALUATION_UNQUALIFIED")
    def test_conflicting_cap(self):
        self.assertEqual(q(caps=[VALUATION,dict(VALUATION,market_cap_usd="301000000")])["status"],"VALUATION_AMBIGUOUS")
    def test_hash_required(self):
        with self.assertRaises(ValueError): q(ids=[dict(IDENTITY,evidence_sha256="bad")])
    def test_qualification_not_live(self):
        self.assertFalse(q()["live_provider_qualified"])
        self.assertFalse(q()["liquidity_qualified"])
    def test_outcome_exact_arithmetic(self):
        r=run()
        self.assertEqual(r["entry_close"],"2026-12-01T16:00:00+00:00")
        self.assertEqual(Decimal(r["stock_return"]),Decimal(".2"))
        self.assertEqual(Decimal(r["benchmark_return"]),Decimal(".05"))
        self.assertEqual(Decimal(r["excess_return"]),Decimal(".15"))
        self.assertFalse(r["executable"])
    def test_receipt_later_than_release(self):
        self.assertEqual(event_anchor(EVENT),ts(A))
        with self.assertRaises(ValueError): event_anchor(dict(EVENT,published_at="2026-12-01T16:00:00Z"))
    def test_date_only_not_usable(self):
        with self.assertRaises(ValueError): event_anchor(dict(EVENT,published_at="2026-12-01"))
    def test_future_label(self):
        self.assertEqual(run(as_of="2026-12-01T16:30:00Z")["status"],"NOT_MATURE")
    def test_missing_bar_not_forward_filled(self):
        s=copy.deepcopy(STOCK);s["bars"].pop(2)
        self.assertEqual(run(prices=s)["status"],"MISSING_SCHEDULED_BAR")
    def test_halt(self):
        s=copy.deepcopy(STOCK);s["bars"][3]["tradable"]=False
        self.assertEqual(run(prices=s)["status"],"HALT_OR_NONTRADABLE")
    def test_delayed_bar(self):
        s=copy.deepcopy(STOCK);s["bars"][3]["available_at"]="2026-12-02T00:00:00Z"
        self.assertEqual(run(prices=s)["status"],"PRICE_NOT_AVAILABLE")
    def test_negative_outcome_retained(self):
        r=run(prices=series("FIXT-1",["8","9","10","8","7"]))
        self.assertEqual(Decimal(r["stock_return"]),Decimal("-.2"))
    def test_benchmark_alignment(self):
        b=copy.deepcopy(BENCH);b["bars"].pop(3)
        self.assertEqual(run(benchmark=b)["series"],"BENCHMARK")
    def test_adjustment_basis_required(self):
        with self.assertRaises(ValueError): run(prices=dict(STOCK,basis="UNADJUSTED"))
    def test_calendar_duplicate(self):
        with self.assertRaises(ValueError): run(schedule=dict(CAL,closes=CLOSES+[CLOSES[-1]]))
    def test_independent_control(self):
        with self.assertRaises(ValueError): run(benchmark=dict(BENCH,security_id="FIXT-1"))
    def test_training_embargo(self):
        r=run()
        cut="2026-12-01T16:30:00Z"
        self.assertEqual(len(training_partition([r],cut)["embargo"]),1)
        self.assertEqual(len(training_partition([r],"2026-12-01T18:00:00Z")["train"]),1)
        self.assertEqual(len(training_partition([r],"2026-12-01T16:00:00Z")["embargo"]),1)
        self.assertEqual(len(training_partition([r],A)["holdout"]),1)
    def test_delayed_label_embargo(self):
        s=copy.deepcopy(STOCK);s["bars"][3]["available_at"]="2026-12-01T19:00:00Z"
        r=run(prices=s)
        self.assertEqual(len(training_partition([r],"2026-12-01T18:00:00Z")["embargo"]),1)
    def test_duplicate_labels(self):
        r=run()
        with self.assertRaises(ValueError): training_partition([r,r],"2026-12-01T18:00:00Z")
    def test_unknown_issuer_not_learned(self):
        self.assertEqual(run(identity=q(ids=[]))["status"],"IDENTITY_NOT_QUALIFIED")

if __name__ == "__main__":
    unittest.main()
