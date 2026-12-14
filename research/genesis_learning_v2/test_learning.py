import copy
from datetime import datetime, timezone, timedelta
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import core
import accounting
import cli

UTC=timezone.utc
T=datetime(2026,12,14,0,5,tzinfo=UTC)
H="a"*64


def iso(t):
    return t.isoformat()


def row(t=T, asset="ADA", base="NONE", upward=True):
    hour=t-timedelta(minutes=5)
    return {"asset":asset,"decision_at":iso(t),"baseline_known_at":iso(t),
            "baseline_action":base,"baseline_config_sha256":H,
            "candles":[{"end":iso(hour-timedelta(hours=11-i)),
                        "known_at":iso(hour-timedelta(hours=11-i)+timedelta(seconds=1)),
                        "close":str(100+i if upward else 111-i)} for i in range(12)],
            "entry":{"at":iso(t+timedelta(seconds=1)),
                     "known_at":iso(t+timedelta(seconds=2)),"bid":"100","ask":"100.01"},
            "exit":{"at":iso(t+timedelta(minutes=30)),
                    "known_at":iso(t+timedelta(minutes=30,seconds=1)),"bid":"101","ask":"101.01"},
            "carry_buy_bps":"0","carry_sell_bps":"0",
            "carry_known_at":iso(t+timedelta(minutes=30,seconds=1))}


def plan():
    start=T-timedelta(minutes=5)
    end=start+timedelta(days=21)
    hs=end+timedelta(days=1)
    return {"schema":core.VERSION,"frozen_at":iso(start-timedelta(days=1)),
            "train_start":iso(start),"train_end":iso(end),
            "holdout_start":iso(hs),"holdout_end":iso(hs+timedelta(days=30)),
            "baseline_sources":dict(core.PINNED_BASELINE),"baseline_config_sha256":H}


def ledger_row():
    return {"trade_id":"trade1","coin":"ADA","result":"WIN","side":"BUY",
            "opened_at":iso(T),"closed_at":iso(T+timedelta(hours=1)),"quote_currency":"USD"}


def fill_evidence():
    return {"trade_id":"trade1","asset":"ADA","side":"BUY","currency":"USD","kind":"REALIZED",
            "entry_fills":[{"fill_id":"f1","at":iso(T),"quantity":"2","price":"100","fee_quote":"1"}],
            "exit_fills":[{"fill_id":"f2","at":iso(T+timedelta(hours=1)),"quantity":"2","price":"101","fee_quote":"2"}],
            "funding_quote":"0","funding_evidence_id":"fund1","closed_at":iso(T+timedelta(hours=1))}


class ResearchTests(unittest.TestCase):
    def test_shadow_discovery_ignores_execution_environment(self):
        r=row()
        with patch.dict(os.environ,{"GENESIS_TESTNET_AUTO":"1","EMPIRE_GATED_LEARNING":"0"}):
            a=core.decision(r,H)
        with patch.dict(os.environ,{"GENESIS_TESTNET_AUTO":"0","EMPIRE_GATED_LEARNING":"1"}):
            b=core.decision(r,H)
        self.assertEqual(a,b)
        self.assertEqual(a["baseline"],"NONE")
        self.assertEqual(a["rules"]["MOMENTUM"],"BUY")
        self.assertGreater(a["net"]["BUY"],0)
        self.assertLess(a["net"]["SELL"],0)
        self.assertEqual(r["baseline_action"],"NONE")

    def test_reversal_and_cost(self):
        a=core.decision(row(upward=False),H)
        self.assertEqual(a["rules"]["REVERSAL"],"BUY")
        self.assertLess(a["net"]["BUY"],100-core.ROUND_TRIP_COST_BPS)

    def test_future_or_missing_candles_fail(self):
        r=row()
        r["candles"][-1]["known_at"]=iso(T+timedelta(seconds=1))
        with self.assertRaisesRegex(core.Unqualified,"CANDLE_LOOKAHEAD"):
            core.decision(r,H)
        r=row();r["candles"].pop()
        with self.assertRaisesRegex(core.Unqualified,"CANDLE_COUNT"):
            core.decision(r,H)

    def test_quote_timing_and_config_fail(self):
        r=row();r["entry"]["at"]=iso(T)
        with self.assertRaisesRegex(core.Unqualified,"QUOTE_TIME"):
            core.decision(r,H)
        with self.assertRaisesRegex(core.Unqualified,"CONFIG_PIN_MISMATCH"):
            core.decision(row(),"b"*64)
        r=row();r["baseline_known_at"]=iso(T+timedelta(seconds=1))
        with self.assertRaisesRegex(core.Unqualified,"BASELINE_LOOKAHEAD"):
            core.decision(r,H)

    def test_invalid_prices_and_missing_carry(self):
        r=row();r["exit"]["bid"]="NaN"
        with self.assertRaises(core.Unqualified):
            core.decision(r,H)
        r=row();del r["carry_buy_bps"]
        with self.assertRaises(core.Unqualified):
            core.decision(r,H)

    def test_plan_dates_and_pins(self):
        p=plan();core.plan_info(p)
        p["holdout_start"]=p["train_end"]
        with self.assertRaisesRegex(core.Unqualified,"PLAN_TIME_ORDER"):
            core.plan_info(p)
        p=plan();p["baseline_sources"]["bot.py"]="b"*64
        with self.assertRaisesRegex(core.Unqualified,"BASELINE_PIN_MISMATCH"):
            core.plan_info(p)

    def test_missing_and_duplicate_slots_fail_closed(self):
        p=plan();start,end,_,_=core.plan_info(p)
        with self.assertRaisesRegex(core.Unqualified,"INCOMPLETE_COVERAGE"):
            core.ingest([row()],p,start,end)
        with self.assertRaisesRegex(core.Unqualified,"DUPLICATE_SLOT"):
            core.ingest([row(),row()],p,start,end)

    def test_all_assets_and_grid(self):
        p=plan();start,_,_,_=core.plan_info(p)
        end=start+timedelta(hours=1)
        rows=[row(t,a) for t,a in core.slots(start,end)]
        self.assertEqual(len(core.ingest(rows,p,start,end)),15)

    def test_training_never_uses_holdout(self):
        records=[core.decision(row(T+timedelta(days=d,hours=h)),H)
                 for d in range(12) for h in range(3)]
        chosen=core.select_rules(records)
        self.assertEqual(chosen["ADA"],"MOMENTUM")
        self.assertEqual(chosen["AVAX"],"ABSTAIN")
        test=core.decision(row(T+timedelta(days=40)),H)
        test["net"]["BUY"]=Decimal(-1000)
        core.evaluate_holdout([test],chosen)
        self.assertEqual(chosen["ADA"],"MOMENTUM")

    def test_small_samples_cannot_pass(self):
        rules={a:"MOMENTUM" for a in core.ASSETS}
        r=core.evaluate_holdout([core.decision(row(),H)],rules)
        self.assertEqual(r["numerical_gate"],"HOLD")
        self.assertEqual(r["rehabilitation"]["ADA"]["status"],"INSUFFICIENT_OR_NEGATIVE_EVIDENCE")

    def test_positive_holdout_and_adverse_drawdown(self):
        # Synthetic outcomes only, not historical qualification.
        rules={a:"MOMENTUM" for a in core.ASSETS}
        rows=[core.decision(row(T+timedelta(days=d,hours=h)),H)
              for d in range(30) for h in range(2)]
        report=core.evaluate_holdout(rows,rules)
        self.assertEqual(report["numerical_gate"],"PASS_REVIEW_REQUIRED")
        self.assertFalse(report["rehabilitation"]["ADA"]["production_block_changed"])
        for r in rows:
            r["net"]["BUY"]=Decimal(-20)
        self.assertEqual(core.evaluate_holdout(rows,rules)["numerical_gate"],"HOLD")

    def test_block_bootstrap_reproducible(self):
        a=[Decimal(i%5-1) for i in range(30)]
        self.assertEqual(core.lower_block_bound(a),core.lower_block_bound(a))
        self.assertIsNone(core.lower_block_bound(a[:10]))

    def test_full_grid_train_holdout_freeze_and_tamper(self):
        p=plan()
        start,end,hs,he=core.plan_info(p)
        # All 18,360 independent slot/asset rows; no data from production.
        train=[row(t,a) for t,a in core.slots(start,end)]
        policy=cli.training_stage(p,train,H,H)
        self.assertEqual(set(policy["rules"].values()),{"MOMENTUM"})
        test=[row(t,a) for t,a in core.slots(hs,he)]
        out=cli.holdout_stage(p,train,policy,test,H,H)
        self.assertFalse(out["production_authorized"])
        self.assertEqual(out["report"]["holdout_days"],30)
        self.assertEqual(out["report"]["numerical_gate"],"PASS_REVIEW_REQUIRED")
        forged=copy.deepcopy(policy);forged["rules"]["ADA"]="REVERSAL"
        with self.assertRaisesRegex(core.Unqualified,"FROZEN_POLICY_MISMATCH"):
            cli.holdout_stage(p,train,forged,[],H,H)


class AccountingTests(unittest.TestCase):
    def test_reclassifies_net_of_fees(self):
        r=accounting.reconcile([ledger_row()],[fill_evidence()],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["REALIZED_ACCOUNTING_MATCH"],1)
        self.assertEqual(r["counts"]["LABEL_MISMATCH"],1)
        self.assertEqual(r["net_label_counts"]["ADA"]["REALIZED:LOSS"],1)
        self.assertFalse(r["risk_policy_changed"])

    def test_breakeven_is_not_loss(self):
        e=fill_evidence();e["exit_fills"][0]["fee_quote"]="1"
        r=accounting.reconcile([ledger_row()],[e],canonical_id_field="trade_id")
        self.assertEqual(r["net_label_counts"]["ADA"]["REALIZED:BE"],1)

    def test_paper_never_counted_as_realized(self):
        e=fill_evidence();e["kind"]="PAPER_MODELLED"
        r=accounting.reconcile([ledger_row()],[e],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["PAPER_MODELLED_ACCOUNTING_MATCH"],1)
        self.assertNotIn("REALIZED_ACCOUNTING_MATCH",r["counts"])

    def test_duplicate_identity_no_reconciliation(self):
        r=accounting.reconcile([ledger_row(),ledger_row()],[fill_evidence()],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["AMBIGUOUS_CANONICAL_ROWS"],2)
        self.assertNotIn("REALIZED_ACCOUNTING_MATCH",r["counts"])

    def test_reused_fill_and_unknown_currency_rejected(self):
        e=fill_evidence();e["exit_fills"][0]["fill_id"]="f1"
        r=accounting.reconcile([ledger_row()],[e],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["FILL_ID_REUSED"],1)
        e=fill_evidence();e["currency"]="BTC"
        r=accounting.reconcile([ledger_row()],[e],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["CURRENCY_UNVERIFIED"],1)

    def test_missing_fee_and_partial_quantity_rejected(self):
        e=fill_evidence();del e["exit_fills"][0]["fee_quote"]
        r=accounting.reconcile([ledger_row()],[e],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["FILL_FIELDS"],1)
        e=fill_evidence();e["exit_fills"][0]["quantity"]="1"
        r=accounting.reconcile([ledger_row()],[e],canonical_id_field="trade_id")
        self.assertEqual(r["counts"]["QUANTITY_MISMATCH"],1)

    def test_inventory_matches_known_blocked_counts(self):
        rows=[]
        for coin,w,l in (("ADA",2,4),("AVAX",1,4),("INJ",0,5),("LINK",2,4),("TIA",2,5)):
            rows += [{"coin":coin,"result":"WIN"}]*w+[{"coin":coin,"result":"LOSS"}]*l
        inv=accounting.inventory(rows)
        self.assertEqual(sum(sum(v.values()) for v in inv.values()),29)
        self.assertEqual(inv["INJ"]["LOSS"],5)

    def test_hashed_input_and_duplicate_json_key(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/"fixture.json"
            raw=b'{"a":1,"a":2}';p.write_bytes(raw)
            with self.assertRaisesRegex(core.Unqualified,"DUPLICATE_JSON_KEY"):
                cli.read(p,hashlib.sha256(raw).hexdigest())
            with self.assertRaisesRegex(core.Unqualified,"INPUT_HASH_MISMATCH"):
                cli.read(p,H)
            q=Path(d)/"symlink";q.symlink_to(p)
            with self.assertRaises(OSError):
                cli.read(q,hashlib.sha256(raw).hexdigest())


if __name__=="__main__":
    unittest.main()
