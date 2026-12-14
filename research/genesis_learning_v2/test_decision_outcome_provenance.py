"""Synthetic-only protocol fixtures; no network or production data."""
import copy
import unittest
import decision_outcome_provenance as p

S=1797379200000  # UTC midnight
S=S//p.DAY*p.DAY
T=S+300000

def plan():
    return {"schema":p.VERSION,"campaign_id":"synthetic-campaign",
            "frozen_ms":S-p.DAY,"start_ms":S,"end_ms":S+p.DAY,
            "baseline_config_sha256":"a"*64,
            "sources":{r:{"producer_id":r+"-fixture","source_sha256":"b"*64}
                       for r in set(p.ROLES.values())},
            "markets":{a:{"venue":"HYPERLIQUID_PERP","instrument":a,
                           "quote_currency":"USDC"} for a in p.ASSETS}}

class Fixture:
    def __init__(self):
        self.plan=plan();self.events=[]
    def add(self,kind,t,payload,asset="ADA",received=None,committed=None,source_id=None):
        n=len(self.events)+1
        event=p.seal(self.plan,n,self.events[-1]["sha256"] if self.events else p.ZERO,
                     kind,asset,t,t if received is None else received,
                     t if committed is None else committed,source_id or f"fixture-{n}",payload)
        self.events.append(event)
        return event["sha256"]
    def decision(self,action="BUY",asset="ADA",slot=T,late_candle=False,known=None):
        refs=[]
        for i in range(12):
            t=slot-300000-(11-i)*p.HOUR
            refs.append(self.add("CANDLE",t,{"close":"100"},asset,
                                 committed=t+1000))
        return self.add("DECISION",slot,{"decision_id":p.decision_id(p.digest(self.plan),asset,slot),
            "slot_ms":slot,"baseline_action":action,"baseline_known_ms":slot if known is None else known,
            "baseline_config_sha256":"a"*64,"baseline_inputs_sha256":"c"*64,"candle_refs":refs},
            asset,committed=slot+100)
    def markout(self,d):
        q0=self.add("QUOTE",T+1000,{"bid":"99","ask":"100"})
        q1=self.add("QUOTE",T+1800000,{"bid":"101","ask":"102"})
        return self.add("MARKOUT",T+1801000,{"decision_ref":d,"entry_quote_ref":q0,
            "exit_quote_ref":q1,"carry_buy_bps":"0","carry_sell_bps":"0","carry_known_ms":T+1800000})
    def position(self,d,kind="PAPER_MODELLED",side="BUY"):
        return self.add("POSITION",T+1000,{"decision_ref":d,"position_id":"pos-1",
            "evidence_kind":kind,"side":side,"quote_currency":"USDC"})
    def fill(self,pos,phase,t,fid,price="100",qty="1",fee="0",kind="PAPER_MODELLED",currency="USDC"):
        return self.add("FILL",t,{"position_ref":pos,"fill_id":fid,"phase":phase,
            "quantity":qty,"price":price,"fee_quote":fee,"currency":currency,
            "evidence_kind":kind},source_id=fid)
    def close(self,pos,refs,kind="PAPER_MODELLED",cash="0"):
        fu=self.add("FUNDING",T+4000,{"position_ref":pos,"funding_id":"fund-1",
            "cashflow_quote":cash,"currency":"USDC","evidence_kind":kind},source_id="fund-1")
        return self.add("CLOSE",T+5000,{"position_ref":pos,"fill_refs":refs,"funding_ref":fu})
    def replay(self,checkpoint=None):
        return p.replay(self.plan,self.events,checkpoint or {"plan_sha256":p.digest(self.plan),
            "event_count":len(self.events),"tip_sha256":self.events[-1]["sha256"]})

class ProvenanceTests(unittest.TestCase):
    def test_immutable_decision_and_markout(self):
        f=Fixture();d=f.decision();f.markout(d)
        r=f.replay()
        self.assertEqual(r["decision_slots"],1)
        self.assertEqual(r["markout_slots"],1)
        self.assertEqual(r["expected_slots"],360)
        self.assertEqual(r["structural_coverage"],"INCOMPLETE")
        self.assertEqual(r["adaptive_learning_eligible_rows"],0)
        self.assertFalse(r["production_authorized"])
    def test_none_decision_retained(self):
        f=Fixture();d=f.decision("NONE");f.markout(d)
        self.assertEqual(f.replay()["decision_slots"],1)
    def test_plan_frozen_before_start(self):
        q=plan();q["frozen_ms"]=S
        with self.assertRaisesRegex(p.Unqualified,"PLAN_WINDOW"):p.plan_check(q)
    def test_plan_complete_universe(self):
        q=plan();del q["markets"]["SOL"]
        with self.assertRaisesRegex(p.Unqualified,"MARKET_UNIVERSE"):p.plan_check(q)
    def test_duplicate_market_mapping(self):
        q=plan();q["markets"]["SOL"]=copy.deepcopy(q["markets"]["ADA"])
        with self.assertRaisesRegex(p.Unqualified,"MARKET_DUPLICATE"):p.plan_check(q)
    def test_hash_tampering(self):
        f=Fixture();f.decision();f.events[0]["payload"]["close"]="99"
        with self.assertRaisesRegex(p.Unqualified,"EVENT_HASH"):f.replay()
    def test_truncated_prefix(self):
        f=Fixture();f.decision();cp={"plan_sha256":p.digest(f.plan),
            "event_count":len(f.events),"tip_sha256":f.events[-1]["sha256"]}
        f.events.pop()
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_COUNT"):f.replay(cp)
    def test_checkpoint_tip_mismatch(self):
        f=Fixture();f.decision()
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_TIP"):
            f.replay({"plan_sha256":p.digest(f.plan),"event_count":len(f.events),"tip_sha256":p.ZERO})
    def test_clock_future_receipt(self):
        f=Fixture();f.add("QUOTE",T,{"bid":"99","ask":"100"},received=T+100,committed=T)
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_ORDER"):f.replay()
    def test_baseline_lookahead(self):
        f=Fixture();f.decision(known=T+1)
        with self.assertRaisesRegex(p.Unqualified,"BASELINE_LOOKAHEAD"):f.replay()
    def test_quote_crossed(self):
        f=Fixture();f.add("QUOTE",T,{"bid":"101","ask":"100"})
        with self.assertRaisesRegex(p.Unqualified,"QUOTE_SPREAD"):f.replay()
    def test_no_same_time_entry(self):
        f=Fixture();d=f.decision()
        q0=f.add("QUOTE",T+100,{"bid":"99","ask":"100"})
        q1=f.add("QUOTE",T+1800000,{"bid":"101","ask":"102"})
        f.add("MARKOUT",T+1801000,{"decision_ref":d,"entry_quote_ref":q0,"exit_quote_ref":q1,
            "carry_buy_bps":"0","carry_sell_bps":"0","carry_known_ms":T+1800000})
        with self.assertRaisesRegex(p.Unqualified,"ENTRY_AFTER_DURABLE_DECISION"):f.replay()
    def test_cross_market_quote(self):
        f=Fixture();d=f.decision()
        q0=f.add("QUOTE",T+1000,{"bid":"99","ask":"100"},"SOL")
        q1=f.add("QUOTE",T+1800000,{"bid":"101","ask":"102"})
        f.add("MARKOUT",T+1801000,{"decision_ref":d,"entry_quote_ref":q0,"exit_quote_ref":q1,
            "carry_buy_bps":"0","carry_sell_bps":"0","carry_known_ms":T+1800000})
        with self.assertRaisesRegex(p.Unqualified,"REFERENCE_MARKET"):f.replay()
    def test_modeled_cost_aware_breakeven(self):
        f=Fixture();pos=f.position(f.decision())
        a=f.fill(pos,"ENTRY",T+2000,"e",fee="0.5")
        b=f.fill(pos,"EXIT",T+3000,"x",price="101",fee="0.5")
        f.close(pos,[a,b])
        self.assertEqual(f.replay()["accounting_label_counts_unattested"],{"PAPER_MODELLED:BREAKEVEN":1})
    def test_realized_separate_and_cost_loss(self):
        f=Fixture();pos=f.position(f.decision(),"REALIZED")
        a=f.fill(pos,"ENTRY",T+2000,"e",fee="1",kind="REALIZED")
        b=f.fill(pos,"EXIT",T+3000,"x",price="101",fee="1",kind="REALIZED")
        f.close(pos,[a,b],"REALIZED")
        self.assertEqual(f.replay()["accounting_label_counts_unattested"],{"REALIZED:LOSS":1})
    def test_partial_not_closed(self):
        f=Fixture();pos=f.position(f.decision())
        a=f.fill(pos,"ENTRY",T+2000,"e",qty="2")
        b=f.fill(pos,"EXIT",T+3000,"x",price="101",qty="1")
        f.close(pos,[a,b])
        with self.assertRaisesRegex(p.Unqualified,"QUANTITY_NOT_FLAT"):f.replay()
    def test_missing_fee(self):
        f=Fixture();pos=f.position(f.decision())
        f.fill(pos,"ENTRY",T+2000,"e")
        e=f.events[-1];del e["payload"]["fee_quote"];e["sha256"]=p.event_hash(e)
        with self.assertRaisesRegex(p.Unqualified,"SCHEMA_FIELDS"):f.replay()
    def test_cross_currency_rejected(self):
        f=Fixture();pos=f.position(f.decision())
        f.fill(pos,"ENTRY",T+2000,"e",currency="USD")
        with self.assertRaisesRegex(p.Unqualified,"FILL_KIND_OR_CURRENCY"):f.replay()
    def test_mixed_realized_and_modeled(self):
        f=Fixture();pos=f.position(f.decision())
        f.fill(pos,"ENTRY",T+2000,"e",kind="REALIZED")
        with self.assertRaisesRegex(p.Unqualified,"FILL_KIND_OR_CURRENCY"):f.replay()
    def test_missing_funding_not_zero_assumed(self):
        f=Fixture();pos=f.position(f.decision())
        a=f.fill(pos,"ENTRY",T+2000,"e")
        b=f.fill(pos,"EXIT",T+3000,"x")
        f.add("CLOSE",T+4000,{"position_ref":pos,"fill_refs":[a,b],"funding_ref":p.ZERO})
        with self.assertRaisesRegex(p.Unqualified,"CLOSE_DUPLICATE_OR_FUNDING_MISSING"):f.replay()
    def test_fill_omission(self):
        f=Fixture();pos=f.position(f.decision())
        a=f.fill(pos,"ENTRY",T+2000,"e")
        b=f.fill(pos,"EXIT",T+3000,"x")
        f.close(pos,[a,a])
        with self.assertRaisesRegex(p.Unqualified,"FILL_SET_INCOMPLETE"):f.replay()
    def test_duplicate_fill_source_id(self):
        f=Fixture();pos=f.position(f.decision())
        f.fill(pos,"ENTRY",T+2000,"same")
        f.fill(pos,"EXIT",T+3000,"same")
        with self.assertRaisesRegex(p.Unqualified,"SOURCE_EVENT_DUPLICATE"):f.replay()
    def test_gap_retained(self):
        f=Fixture();f.add("GAP",T,{"gap_start_ms":T-1000,"gap_end_ms":T})
        r=f.replay();self.assertEqual(r["gap_events"],1)
        self.assertEqual(r["structural_coverage"],"INCOMPLETE")
    def test_unclosed_position_remains_open(self):
        f=Fixture();f.position(f.decision())
        r=f.replay();self.assertEqual(r["positions_without_complete_close"],1)
        self.assertEqual(r["accounting_label_counts_unattested"],{})
    def test_source_hash_pin(self):
        f=Fixture();f.decision();e=f.events[-1]
        e["source_sha256"]="d"*64;e["sha256"]=p.event_hash(e)
        with self.assertRaisesRegex(p.Unqualified,"SOURCE_PIN"):f.replay()

if __name__=="__main__":
    unittest.main()
