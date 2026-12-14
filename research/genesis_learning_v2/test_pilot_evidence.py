"""Synthetic full-day pilot evidence fixtures; no production data."""
import copy
from datetime import timedelta
import unittest
import campaign_readiness as readiness
import core
import decision_outcome_provenance as p
import prospective_evidence as q
import pilot_evidence as v
import test_decision_outcome_provenance as fixture

HEAD="33d39d95373fbf56696d1919338241606f731b88"

def make_fixture():
    plan=fixture.plan()
    plan["frozen_ms"]=plan["start_ms"]-2*p.DAY
    start=plan["start_ms"]
    contract={"schema":v.VERSION,"research_head":HEAD,"baseline_sources":dict(core.PINNED_BASELINE),
              "provenance_plan":plan,"quote_policy_sha256":"d"*64,"cost_contract_sha256":"e"*64}
    events=[];candles={};decisions={};rows=[]
    def add(kind,asset,t,payload):
        n=len(events)+1
        event=p.seal(plan,n,events[-1]["sha256"] if events else p.ZERO,kind,asset,
                     t,t,t+100,f"fixture-{n}",payload)
        events.append(event)
        return event
    # Warmup candles already observed at their actual close.
    for h in range(-11,24):
        hour=start+h*p.HOUR
        for asset in p.ASSETS:
            candles[(asset,h)]=add("CANDLE",asset,hour,{"close":"100"})
        if h<0:continue
        slot=hour+300000
        for i,asset in enumerate(p.ASSETS):
            action=("NONE","BUY","SELL")[(h+i)%3]
            cs=[candles[(asset,j)] for j in range(h-11,h+1)]
            d=add("DECISION",asset,slot,{"decision_id":p.decision_id(p.digest(plan),asset,slot),
                "slot_ms":slot,"baseline_action":action,"baseline_known_ms":slot,
                "baseline_config_sha256":plan["baseline_config_sha256"],
                "baseline_inputs_sha256":"c"*64,"candle_refs":[e["sha256"] for e in cs]})
            decisions[asset]=d
        entry={a:add("QUOTE",a,slot+1000,{"bid":"99","ask":"100"}) for a in p.ASSETS}
        exit={a:add("QUOTE",a,slot+1800000,{"bid":"101","ask":"102"}) for a in p.ASSETS}
        for asset in p.ASSETS:
            d=decisions[asset]
            m=add("MARKOUT",asset,slot+1801000,{"decision_ref":d["sha256"],
                "entry_quote_ref":entry[asset]["sha256"],"exit_quote_ref":exit[asset]["sha256"],
                "carry_buy_bps":"0","carry_sell_bps":"0","carry_known_ms":slot+1800000})
            # Explicit independent expected normalized record from fixture schedule.
            rows.append({"decision_ref":d["sha256"],"markout_ref":m["sha256"],"row":{
                "asset":asset,"decision_at":v.at(slot),"baseline_known_at":v.at(slot),
                "baseline_action":d["payload"]["baseline_action"],"baseline_config_sha256":plan["baseline_config_sha256"],
                "candles":[{"end":v.at(start+j*p.HOUR),"known_at":v.at(start+j*p.HOUR+100),"close":"100"}
                           for j in range(h-11,h+1)],
                "entry":{"at":v.at(slot+1000),"known_at":v.at(slot+1100),"bid":"99","ask":"100"},
                "exit":{"at":v.at(slot+1800000),"known_at":v.at(slot+1800100),"bid":"101","ask":"102"},
                "carry_buy_bps":"0","carry_sell_bps":"0","carry_known_at":v.at(slot+1801100)}})
    manifest={"schema":v.VERSION,"contract_sha256":p.digest(contract),"events_sha256":p.digest(events),
              "checkpoint":{"plan_sha256":p.digest(plan),"event_count":len(events),"tip_sha256":events[-1]["sha256"]},
              "rows":rows}
    return contract,manifest,events

class PilotTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original=make_fixture()
    def setUp(self):
        self.contract,self.manifest,self.events=copy.deepcopy(self.original)
    def verify(self,head=HEAD):
        c=q.wire(self.contract);m=q.wire(self.manifest);e=q.wire(self.events)
        return v.verify(c,q.sha(c),m,q.sha(m),e,head)
    def repin_contract(self):
        self.manifest["contract_sha256"]=p.digest(self.contract)
    def repin_events(self):
        self.manifest["events_sha256"]=p.digest(self.events)
        self.manifest["checkpoint"]["event_count"]=len(self.events)
        self.manifest["checkpoint"]["tip_sha256"]=self.events[-1]["sha256"]
    def test_exact_360_replayed_rows(self):
        r=self.verify()
        self.assertEqual(r["structural_rows"],360)
        self.assertEqual(r["baseline_actions"],{"NONE":120,"BUY":120,"SELL":120})
        self.assertTrue(r["pilot_manifest_verified"])
        self.assertFalse(r["campaign_ready"])
        self.assertEqual(r["adaptive_learning_eligible_rows"],0)
    def test_actual_git_revision(self):
        self.assertEqual(readiness.git_revision(HEAD),HEAD)
    def test_sha256_not_git_revision(self):
        with self.assertRaisesRegex(p.Unqualified,"GIT_REVISION_INVALID"):
            readiness.git_revision("a"*64)
    def test_git_revision_not_evidence_hash(self):
        with self.assertRaisesRegex(p.Unqualified,"HASH_INVALID"):
            p.pin(HEAD)
    def test_wrong_git_revision(self):
        with self.assertRaisesRegex(p.Unqualified,"PILOT_REVISION"):
            self.verify("a"*40)
    def test_missing_row(self):
        self.manifest["rows"].pop()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_ROW_COUNT"):self.verify()
    def test_duplicate_row_with_same_count(self):
        self.manifest["rows"][1]=copy.deepcopy(self.manifest["rows"][0])
        with self.assertRaisesRegex(p.Unqualified,"PILOT_MANIFEST_ROW_MISMATCH"):self.verify()
    def test_changed_baseline_action(self):
        self.manifest["rows"][0]["row"]["baseline_action"]="SELL"
        with self.assertRaisesRegex(p.Unqualified,"PILOT_MANIFEST_ROW_MISMATCH"):self.verify()
    def test_changed_quote(self):
        self.manifest["rows"][0]["row"]["entry"]["ask"]="100.01"
        with self.assertRaisesRegex(p.Unqualified,"PILOT_MANIFEST_ROW_MISMATCH"):self.verify()
    def test_changed_reference(self):
        self.manifest["rows"][0]["decision_ref"]=self.manifest["rows"][1]["decision_ref"]
        with self.assertRaisesRegex(p.Unqualified,"PILOT_MANIFEST_ROW_MISMATCH"):self.verify()
    def test_reordered_rows(self):
        self.manifest["rows"][0],self.manifest["rows"][1]=self.manifest["rows"][1],self.manifest["rows"][0]
        with self.assertRaisesRegex(p.Unqualified,"PILOT_MANIFEST_ROW_MISMATCH"):self.verify()
    def test_truncated_evidence_with_repin(self):
        self.events.pop();self.repin_events()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_INCOMPLETE_REPLAY"):self.verify()
    def test_event_tamper_with_new_manifest_hash(self):
        self.events[0]["payload"]["close"]="101"
        self.repin_events()
        with self.assertRaisesRegex(p.Unqualified,"EVENT_HASH"):self.verify()
    def test_wrong_manifest_pin(self):
        c=q.wire(self.contract);m=q.wire(self.manifest)
        with self.assertRaisesRegex(p.Unqualified,"PILOT_EXTERNAL_PIN"):
            v.verify(c,q.sha(c),m,"f"*64,q.wire(self.events),HEAD)
    def test_noncanonical_manifest(self):
        c=q.wire(self.contract);m=q.wire(self.manifest)+b" "
        with self.assertRaisesRegex(p.Unqualified,"PILOT_CANONICAL"):
            v.verify(c,q.sha(c),m,q.sha(m),q.wire(self.events),HEAD)
    def test_postpilot_commit_rejected(self):
        self.events[-1]["committed_ms"]=self.contract["provenance_plan"]["end_ms"]
        self.repin_events()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_LATE_COMMIT"):self.verify()
    def test_nonresearch_event_rejected(self):
        self.events[-1]["kind"]="FILL";self.repin_events()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_NONRESEARCH_EVENT"):self.verify()
    def test_invalid_pilot_duration(self):
        self.contract["provenance_plan"]["end_ms"]+=p.DAY;self.repin_contract()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_24H_WINDOW"):self.verify()
    def test_baseline_source_pin(self):
        self.contract["baseline_sources"]["bot.py"]="9"*64;self.repin_contract()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_BASELINE_PINS"):self.verify()
    def test_zero_cost_contract_rejected(self):
        self.contract["cost_contract_sha256"]=p.ZERO;self.repin_contract()
        with self.assertRaisesRegex(p.Unqualified,"PILOT_CONTRACT_PIN"):self.verify()
    def campaign(self):
        end=core.timestamp(v.at(self.contract["provenance_plan"]["end_ms"]))
        start=end+timedelta(days=1);hstart=start+timedelta(days=22)
        plan={"schema":core.VERSION,"frozen_at":(end+timedelta(hours=1)).isoformat(),
              "train_start":start.isoformat(),"train_end":(start+timedelta(days=21)).isoformat(),
              "holdout_start":hstart.isoformat(),"holdout_end":(hstart+timedelta(days=30)).isoformat(),
              "baseline_sources":dict(core.PINNED_BASELINE),
              "baseline_config_sha256":self.contract["provenance_plan"]["baseline_config_sha256"]}
        now=(end+timedelta(hours=2)).isoformat()
        manifest_sha=p.digest(self.manifest)
        receipts={g:{"gate":g,"verdict":"PASS","research_head":HEAD,"plan_sha256":core.sha(plan),
                     "evidence_sha256":manifest_sha if g=="ALL_ASSET_PILOT_COVERAGE" else "a"*64,
                     "reviewed_at":now} for g in readiness.GATES}
        return plan,now,receipts
    def evaluate(self,plan,now,receipts):
        c=q.wire(self.contract);m=q.wire(self.manifest)
        return v.evaluate_exact(plan,core.sha(plan),now,receipts,HEAD,c,q.sha(c),m,q.sha(m),q.wire(self.events))
    def test_exact_preflight_remains_unauthorized(self):
        plan,now,receipts=self.campaign()
        r=self.evaluate(plan,now,receipts)
        self.assertEqual(r["structural_preflight"],"PASS_CLAIMS_ONLY")
        self.assertEqual(r["pilot_structural_rows"],360)
        self.assertFalse(r["campaign_ready"])
        self.assertEqual(r["adaptive_learning_eligible_rows"],0)
    def test_missing_independent_review(self):
        plan,now,receipts=self.campaign();del receipts["INDEPENDENT_STACK_REVIEW"]
        self.assertEqual(self.evaluate(plan,now,receipts)["structural_preflight"],"HOLD")
    def test_pilot_manifest_receipt_bound(self):
        plan,now,receipts=self.campaign();receipts["ALL_ASSET_PILOT_COVERAGE"]["evidence_sha256"]="f"*64
        self.assertEqual(self.evaluate(plan,now,receipts)["structural_preflight"],"HOLD")
    def test_campaign_config_must_match_pilot(self):
        plan,now,receipts=self.campaign();plan["baseline_config_sha256"]="b"*64
        with self.assertRaisesRegex(p.Unqualified,"PILOT_CAMPAIGN_CONFIG_MISMATCH"):
            self.evaluate(plan,now,receipts)

if __name__=="__main__":
    unittest.main()
