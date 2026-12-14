"""Pre-admission evidence fixture qualification; no live engine imports."""
import ast
import copy
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import core
import decision_outcome_provenance as p
import prospective_evidence as q
import pilot_evidence as pilot
import pre_admission_learning_evidence as capture
import test_pilot_evidence as fixture

WRITER="67410f3a53eb354aabeab509ad5d299401b38654b8b6c54bb200d4d11974c6d5"

def capture_fixture():
    contract,manifest,events=fixture.make_fixture()
    cc={"schema":capture.VERSION,"pilot_contract":contract,
        "scanner_source_sha256":core.PINNED_BASELINE["bot.py"],"candle_writer_sha256":WRITER}
    items=[];pending=[]
    for e in events:
        if e["kind"]=="CANDLE":
            items.append(("CANDLE",{"event":e,"receipt_sha256":p.digest({"synthetic_receipt":e["sha256"]}),
                                    "writer_sha256":WRITER}))
        elif e["kind"]=="DECISION":
            pending.append(e)
            if len(pending)==len(p.ASSETS):
                slot=e["event_ms"];obs=[]
                for d in pending:
                    x=d["payload"]
                    obs.append({"asset":d["asset"],"kind":"EVALUATED","observed_ms":x["baseline_known_ms"],
                        "action":x["baseline_action"],"bull_score":"60","bear_score":"40",
                        "config_sha256":x["baseline_config_sha256"],"inputs_sha256":x["baseline_inputs_sha256"],
                        "candle_refs":x["candle_refs"]})
                cycle=capture.explicit_cycle("cycle-"+str(slot),slot-1000,slot,slot,obs)
                items.append(("CYCLE",cycle))
                pending=[]
    return cc,manifest,events,items

def chain(contract,items):
    records=[]
    for kind,payload in items:
        records.append(capture.seal(contract,len(records)+1,records[-1]["sha256"] if records else p.ZERO,kind,payload))
    return records,capture.checkpoint(contract,records)

def admission(cycle,asset,status,reason="FIXTURE_POLICY",obs_id="fixture-admission"):
    return ("ADMISSION",{"cycle_ref":cycle["sha256"],"asset":asset,
             "observation_id":obs_id,"observed_ms":cycle["payload"]["captured_ms"]+200,
             "status":status,"reason":reason})

class CaptureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original=capture_fixture()

    def setUp(self):
        self.contract,self.manifest,self.events,self.items=copy.deepcopy(self.original)
        end=next(i for i,x in enumerate(self.items) if x[0]=="CYCLE")+1
        self.first=self.items[:end]

    def check(self,items):
        r,cp=chain(self.contract,items)
        return capture.validate(self.contract,r,cp)

    def pilot(self,items):
        r,cp=chain(self.contract,items)
        c=q.wire(self.contract["pilot_contract"]);m=q.wire(self.manifest);e=q.wire(self.events)
        return capture.verify_pilot(self.contract,r,cp,c,q.sha(c),m,q.sha(m),e,fixture.HEAD)

    def test_all_evaluations_preserved(self):
        result=self.check(self.items)
        self.assertEqual(result["counts"]["CYCLE"],24)
        self.assertEqual(result["counts"]["EVALUATED"],360)
        self.assertEqual(result["counts"]["CANDLE"],525)
        self.assertEqual(result["counts"]["ACTION_NONE"],120)
        self.assertEqual(result["counts"]["ACTION_BUY"],120)
        self.assertEqual(result["counts"]["ACTION_SELL"],120)

    def test_rejected_candidate_preserves_action(self):
        r,_=chain(self.contract,self.first)
        cycle=r[-1]
        asset=next(o["asset"] for o in cycle["payload"]["outcomes"] if o["action"]=="SELL")
        result=self.check(self.first+[admission(cycle,asset,"REJECTED")])
        self.assertEqual(result["counts"]["ADMISSION_REJECTED"],1)
        self.assertEqual(result["counts"]["ACTION_SELL"],5)
        self.assertEqual(result["outcomes"][asset][0][3]["action"],"SELL")

    def test_none_is_not_gap(self):
        out=self.check(self.first)
        self.assertEqual(out["counts"]["ACTION_NONE"],5)
        self.assertEqual(out["counts"].get("GAP",0),0)

    def test_missing_asset_explicit_gap(self):
        cy=self.first[-1][1]
        missing=cy["outcomes"][0]["asset"]
        cy["outcomes"]=capture.explicit_cycle(cy["cycle_id"],cy["started_ms"],cy["ended_ms"],
                  cy["captured_ms"],cy["outcomes"][1:])["outcomes"]
        out=self.check(self.first)
        self.assertEqual(out["counts"]["GAP"],1)
        self.assertEqual(out["counts"]["EVALUATED"],14)
        self.assertEqual(out["outcomes"][missing][0][3]["reason"],"NOT_OBSERVED")

    def test_missing_cycle_slot_not_backfilled(self):
        r,cp=chain(self.contract,self.first)
        chosen,gaps,_=capture.slots(self.contract,r,cp)
        self.assertEqual(len(chosen),15)
        self.assertEqual(len(gaps),345)
        self.assertTrue(all(x["reason"]=="NO_OBSERVATION_IN_WINDOW" for x in gaps))

    def test_duplicate_asset_rejected(self):
        cy=self.first[-1][1]
        with self.assertRaisesRegex(p.Unqualified,"CYCLE_DUPLICATE_ASSET"):
            capture.explicit_cycle(cy["cycle_id"],cy["started_ms"],cy["ended_ms"],cy["captured_ms"],
                                  [cy["outcomes"][0],cy["outcomes"][0]])

    def test_later_gap_blocks_earlier_evaluation(self):
        cy=self.first[-1][1];slot=cy["ended_ms"];asset=p.ASSETS[0]
        cy["ended_ms"]=cy["captured_ms"]=slot-1
        for x in cy["outcomes"]:x["observed_ms"]=slot-1
        next_cycle=capture.explicit_cycle("next",slot,slot,slot,[])
        r,cp=chain(self.contract,self.first+[("CYCLE",next_cycle)])
        selected,gaps,_=capture.slots(self.contract,r,cp)
        self.assertNotIn((asset,slot),selected)
        self.assertIn({"asset":asset,"slot_ms":slot,"reason":"NOT_OBSERVED"},gaps)

    def test_late_cycle_capture_fails_slot(self):
        cy=self.first[-1][1];cy["captured_ms"]+=1
        r,cp=chain(self.contract,self.first)
        chosen,gaps,_=capture.slots(self.contract,r,cp)
        self.assertEqual(len(chosen),0)
        self.assertEqual(sum(x["reason"]=="CAPTURE_AFTER_SLOT" for x in gaps),15)

    def test_ambiguous_latest_evaluation(self):
        cy=copy.deepcopy(self.first[-1][1]);cy["cycle_id"]="parallel"
        r,cp=chain(self.contract,self.first+[("CYCLE",cy)])
        chosen,gaps,_=capture.slots(self.contract,r,cp)
        self.assertEqual(len(chosen),0)
        self.assertEqual(sum(x["reason"]=="AMBIGUOUS_LATEST_OBSERVATION" for x in gaps),15)

    def test_invalid_candle_receipt(self):
        self.first[0][1]["receipt_sha256"]=p.ZERO
        with self.assertRaisesRegex(p.Unqualified,"CANDLE_RECEIPT_PIN"):self.check(self.first)

    def test_wrong_candle_writer(self):
        self.first[0][1]["writer_sha256"]="f"*64
        with self.assertRaisesRegex(p.Unqualified,"CANDLE_RECEIPT_PIN"):self.check(self.first)

    def test_candle_duplicate_rejected(self):
        with self.assertRaisesRegex(p.Unqualified,"CANDLE_DUPLICATE"):
            self.check([self.first[0],self.first[0]])

    def test_wrong_asset_candle_reference(self):
        self.first[-1][1]["outcomes"][0]["candle_refs"][0]=self.first[-1][1]["outcomes"][1]["candle_refs"][0]
        with self.assertRaisesRegex(p.Unqualified,"EVALUATION_CANDLE_PROVENANCE"):self.check(self.first)

    def test_candle_time_order_rejected(self):
        e=self.first[0][1]["event"];e["received_ms"]=e["event_ms"]-1;e["sha256"]=p.event_hash(e)
        with self.assertRaisesRegex(p.Unqualified,"CANDLE_CHRONOLOGY"):self.check(self.first)

    def test_wrong_baseline_config(self):
        self.first[-1][1]["outcomes"][0]["config_sha256"]="f"*64
        with self.assertRaisesRegex(p.Unqualified,"EVALUATION_INPUT_PIN"):self.check(self.first)

    def test_none_cannot_be_approved(self):
        r,_=chain(self.contract,self.first);cy=r[-1]
        a=next(o["asset"] for o in cy["payload"]["outcomes"] if o["action"]=="NONE")
        with self.assertRaisesRegex(p.Unqualified,"ADMISSION_NONE"):
            self.check(self.first+[admission(cy,a,"APPROVED")])

    def test_pilot_exact_360_bound_to_capture(self):
        out=self.pilot(self.items)
        self.assertEqual(out["structural_rows"],360)
        self.assertTrue(out["pre_admission_capture_verified"])
        self.assertEqual(out["baseline_actions"],{"NONE":120,"BUY":120,"SELL":120})
        self.assertFalse(out["actual_producer_integration_verified"])
        self.assertEqual(out["adaptive_learning_eligible_rows"],0)

    def test_pilot_gap_prevents_qualification(self):
        cy=next(x[1] for x in self.items if x[0]=="CYCLE")
        o=cy["outcomes"][0]
        cy["outcomes"][0]={"asset":o["asset"],"kind":"GAP","observed_ms":o["observed_ms"],
                           "reason":"MARKET_DATA_MISSING"}
        with self.assertRaisesRegex(p.Unqualified,"PRE_ADMISSION_SLOT_GAPS"):self.pilot(self.items)

    def test_pilot_action_substitution_rejected(self):
        cy=next(x[1] for x in self.items if x[0]=="CYCLE")
        cy["outcomes"][0]["action"]="SELL" if cy["outcomes"][0]["action"]!="SELL" else "BUY"
        with self.assertRaisesRegex(p.Unqualified,"PILOT_PRE_ADMISSION_BINDING"):self.pilot(self.items)

    def test_admission_has_no_effect_on_pilot_selection(self):
        first_cycle_index=len(self.first)-1
        r,_=chain(self.contract,self.first)
        a=next(x["asset"] for x in r[-1]["payload"]["outcomes"] if x["action"]=="BUY")
        original=q.wire(self.items)
        approve=self.items[:first_cycle_index+1]+[admission(r[-1],a,"APPROVED")]+self.items[first_cycle_index+1:]
        reject=self.items[:first_cycle_index+1]+[admission(r[-1],a,"REJECTED")]+self.items[first_cycle_index+1:]
        x=self.pilot(approve);y=self.pilot(reject)
        self.assertEqual(x["baseline_actions"],y["baseline_actions"])
        self.assertEqual(x["manifest_sha256"],y["manifest_sha256"])
        self.assertEqual(q.wire(self.items),original)
        self.assertEqual(x["execution_authority"],"NONE")
        self.assertEqual(y["execution_authority"],"NONE")

    def test_capture_module_import_boundary(self):
        tree=ast.parse(Path(capture.__file__).read_text())
        imports=set()
        for n in ast.walk(tree):
            if isinstance(n,ast.Import):imports.update(a.name for a in n.names)
            elif isinstance(n,ast.ImportFrom):imports.add(n.module)
        self.assertEqual(imports,{"copy","os","sqlite3","collections","core",
            "decision_outcome_provenance","prospective_evidence","pilot_evidence"})

    def test_input_snapshot_not_mutated(self):
        before=q.wire(self.first)
        self.check(self.first)
        self.assertEqual(q.wire(self.first),before)

class JournalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixture=capture_fixture()
    def setUp(self):
        self.contract,_,_,items=self.fixture
        self.items=copy.deepcopy(items[:2])
        self.temp=tempfile.TemporaryDirectory(prefix=q.FIXTURE_PREFIX)
        self.addCleanup(self.temp.cleanup)
        self.path=Path(self.temp.name)/"evidence.sqlite3"
        self.j=capture.Journal(self.path,self.contract,create=True)
        self.addCleanup(lambda:self.j.close())
        self.empty=capture.checkpoint(self.contract,[])
    def reopen(self):
        self.j.close();self.j=capture.Journal(self.path,self.contract)
    def child(self,body):
        code="""import os,sys
from pathlib import Path
import pre_admission_learning_evidence as c
import prospective_evidence as q
data=q.strict_json(sys.stdin.buffer.read(),65536)
j=c.Journal(Path(sys.argv[1]),data["contract"])
cp=data["checkpoint"]
items=data["items"]
"""+body
        payload=q.wire({"contract":self.contract,"checkpoint":self.empty,"items":self.items[:1]})
        r=subprocess.run([sys.executable,"-B","-c",code,str(self.path)],input=payload,
                         cwd=Path(__file__).resolve().parent,timeout=15,capture_output=True)
        self.assertEqual(r.returncode,73,r.stderr.decode(errors="replace"))

    def test_durable_candle_readback(self):
        cp=self.j.append(self.empty,self.items);self.reopen()
        records,read=self.j.readback(cp)
        self.assertEqual(read,cp)
        self.assertEqual(len(records),2)
        self.assertEqual(records[0]["payload"],self.items[0][1])

    def test_atomic_invalid_batch(self):
        bad=copy.deepcopy(self.items);bad[1][1]["receipt_sha256"]=p.ZERO
        with self.assertRaisesRegex(p.Unqualified,"CANDLE_RECEIPT_PIN"):
            self.j.append(self.empty,bad)
        self.assertEqual(self.j.readback(self.empty)[0],[])

    def test_stale_checkpoint_rejected(self):
        self.j.append(self.empty,self.items[:1])
        with self.assertRaisesRegex(p.Unqualified,"CAPTURE_EXTERNAL_CHECKPOINT"):
            self.j.append(self.empty,self.items[1:])

    def test_schema_drift_detected(self):
        self.j.db.execute("DROP TRIGGER records_no_update")
        with self.assertRaisesRegex(p.Unqualified,"CAPTURE_SCHEMA_DRIFT"):self.j.readback()

    def test_actual_child_exit_before_candle_commit(self):
        self.child('orig=j._insert\ndef crash(e):\n    orig(e)\n    os._exit(73)\nj._insert=crash\nj.append(cp,items)')
        self.reopen()
        self.assertEqual(self.j.readback(self.empty)[0],[])

    def test_actual_child_exit_after_candle_commit(self):
        self.child("j.append(cp,items)\nos._exit(73)")
        self.reopen()
        records,cp=self.j.readback()
        self.assertEqual(len(records),1)
        self.assertEqual(records[0]["payload"],self.items[0][1])
        self.assertEqual(cp,capture.checkpoint(self.contract,records))
        with self.assertRaisesRegex(p.Unqualified,"CAPTURE_EXTERNAL_CHECKPOINT"):
            self.j.readback(self.empty)

    def test_database_rollback_against_external_checkpoint(self):
        backup=Path(self.temp.name)/"backup"
        shutil.copyfile(self.path,backup)
        cp=self.j.append(self.empty,self.items)
        self.j.close();shutil.copyfile(backup,self.path)
        self.j=capture.Journal(self.path,self.contract)
        with self.assertRaisesRegex(p.Unqualified,"CAPTURE_EXTERNAL_CHECKPOINT"):self.j.readback(cp)

if __name__=="__main__":
    unittest.main()
