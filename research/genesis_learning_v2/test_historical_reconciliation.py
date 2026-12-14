import copy
from decimal import Decimal
import json
from pathlib import Path
import tempfile
import unittest
import historical_reconciliation as h

T0="2026-12-12T00:05:01.123+00:00"
T1="2026-12-12T00:35:00+00:00"
D0="2026-12-12T00:05:00+00:00"

def trade(coin="ADA",result="BREAKEVEN"):
    return {"coin":coin,"direction":"BUY","opened_at":T0,"closed_at":T1,
            "entry_price":Decimal("100"),"exit_price":Decimal("101"),
            "pnl":Decimal("0.001"),"result":result}

def fixtures():
    a=trade()
    i={**a,"trade_id":"private-identity-1","evidence_id":"private-decision-1"}
    r={**a,"opened_at":"2026-12-12T00:05:01.123Z","result":"BE"}
    return {"records":[a],"trades":[a]},{"trades":[i]},{"trades":{"private-identity-1":r}}

def decision():
    return {"evidence_id":"private-decision-1","trade_id":"private-identity-1",
            "coin":"ADA","direction":"BUY","decision_at":D0,"known_at":D0}

class HistoricalTests(unittest.TestCase):
    def test_alias_and_timestamp_provenance(self):
        c,i,r=fixtures()
        out,pairs,line=h.reconcile_trades(c,i,r)
        self.assertEqual(out["counts"]["distinct_intake_id_pairs"],1)
        self.assertEqual(out["registry_comparison"]["consistent_normalized_pair"],1)
        self.assertEqual(out["outcome_comparison"]["FINAL_LABEL_ALIAS"],1)
        self.assertEqual(line[0]["intake"]["opened_at"]["original"],T0)
        self.assertEqual(line[0]["registry"]["opened_at"]["original"],r["trades"]["private-identity-1"]["opened_at"])
        self.assertEqual(line[0]["entry_time_authority"],"AGREE_NOT_FILL_PROOF")
        self.assertFalse(line[0]["adaptive_learning_eligible"])
        self.assertEqual(out["adaptive_learning_eligible_rows"],0)

    def test_partial_not_promoted_by_positive_pnl(self):
        c,i,r=fixtures()
        r["trades"]["private-identity-1"]["result"]="PARTIAL"
        out,_,line=h.reconcile_trades(c,i,r)
        self.assertEqual(out["outcome_comparison"]["PARTIAL_VS_BREAKEVEN"],1)
        self.assertEqual(line[0]["research_status"],"QUARANTINE")
        self.assertEqual(h.label("TP1"),"PARTIAL_OR_EXIT_EVENT")
        self.assertEqual(h.label("SL"),"STOP_EVENT")
        self.assertEqual(h.label("BREAK_EVEN"),"BREAKEVEN")

    def test_subsecond_difference_never_auto_corrected(self):
        c,i,r=fixtures()
        r["trades"]["private-identity-1"]["opened_at"]="2026-12-12T00:05:00Z"
        out,_,line=h.reconcile_trades(c,i,r)
        self.assertEqual(out["opening_delta_intake_minus_registry_us"]["min"],1123000)
        self.assertEqual(out["quarantine_reasons"]["OPEN_TIMESTAMP_AUTHORITY_UNRESOLVED"],1)
        self.assertEqual(line[0]["entry_time_authority"],"UNRESOLVED")

    def test_boundary_crossing(self):
        c,i,r=fixtures()
        r["trades"]["private-identity-1"]["opened_at"]="2026-12-11T23:59:59Z"
        out,_,_=h.reconcile_trades(c,i,r)
        self.assertEqual(out["opening_delta_intake_minus_registry_us"]["utc_hour_boundary_crossings"],1)

    def test_naive_or_nonpositive_rejected(self):
        a=trade();a["opened_at"]="2026-12-12T00:05:01"
        self.assertIsNone(h.sig(a))
        a=trade();a["opened_at"]=T1
        self.assertIsNone(h.sig(a))

    def test_duplicate_signature_quarantined(self):
        c,i,r=fixtures()
        c["trades"].append(copy.deepcopy(c["trades"][0]))
        c["records"]=copy.deepcopy(c["trades"])
        out,pairs,_=h.reconcile_trades(c,i,r)
        self.assertTrue(out["canonical_mirror_equal"])
        self.assertEqual(len(pairs),0)
        self.assertEqual(out["quarantine_reasons"]["MISSING_OR_AMBIGUOUS_ATTRIBUTE_MATCH"],2)
        self.assertEqual(out["counts"]["quarantined_canonical_rows"],2)

    def test_duplicate_id_quarantined_even_with_different_attributes(self):
        c,i,r=fixtures()
        a=trade("SOL");c["trades"].append(a)
        c["records"]=copy.deepcopy(c["trades"])
        i["trades"].append({**a,"trade_id":"private-identity-1"})
        out,pairs,_=h.reconcile_trades(c,i,r)
        self.assertTrue(out["canonical_mirror_equal"])
        self.assertFalse(pairs)
        self.assertEqual(out["quarantine_reasons"]["MISSING_OR_DUPLICATE_INTAKE_ID"],2)
        self.assertEqual(out["intake_duplicate_id_rows"],2)

    def test_mirror_mismatch_refuses_pairs(self):
        c,i,r=fixtures();c["records"]=[]
        out,pairs,_=h.reconcile_trades(c,i,r)
        self.assertFalse(out["canonical_mirror_equal"])
        self.assertFalse(pairs)

    def test_missing_registry_key(self):
        c,i,r=fixtures();r["trades"]={}
        out,pairs,line=h.reconcile_trades(c,i,r)
        self.assertEqual(len(pairs),1)
        self.assertEqual(out["quarantine_reasons"]["REGISTRY_KEY_MISSING"],1)
        self.assertEqual(line[0]["research_status"],"QUARANTINE")

    def test_price_conflict_and_bool_rejected(self):
        c,i,r=fixtures()
        r["trades"]["private-identity-1"]["pnl"]=Decimal("5")
        out,_,_=h.reconcile_trades(c,i,r)
        self.assertEqual(out["quarantine_reasons"]["REGISTRY_PNL_CONFLICT"],1)
        a=trade();a["entry_price"]=True
        self.assertIsNone(h.sig(a))

    def test_lifecycle_internal_match_not_namespace_proof(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        a=trade()
        o={**a,"event_type":"OPENED","trade_key":"private-identity-1"}
        cl={**a,"event_type":"CLOSED_RECORDED","trade_key":"private-identity-1"}
        out=h.audit_lifecycle([o,cl],pairs)
        self.assertEqual(out["internal_lifecycle_consistency"]["one_to_one_consistent_open_close"],1)
        self.assertEqual(out["raw_intake_key_overlap"],1)
        self.assertFalse(out["cross_namespace_identity_proven"])
        self.assertEqual(out["verified_fill_joins"],0)
        out=h.audit_lifecycle([o,cl,cl],pairs)
        self.assertEqual(out["duplicate_close_key_rows"],2)
        self.assertEqual(out["raw_intake_key_overlap"],0)

    def test_explicit_decision_reference_only_candidate(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        out,_=h.audit_decisions([decision()],pairs)
        self.assertEqual(out["counts"]["unique_explicit_reference_candidates"],1)
        self.assertEqual(out["candidate_context"]["INTERNALLY_CONSISTENT_UNATTESTED"],1)
        self.assertEqual(out["qualified_research_rows"],0)

    def test_decision_duplicate_id_no_join(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        out,_=h.audit_decisions([decision(),decision()],pairs)
        self.assertEqual(out["counts"]["missing_or_ambiguous_reference"],1)
        self.assertEqual(out["id_namespaces"]["evidence_id"]["duplicate_rows"],2)

    def test_future_receipt_rejected(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        d=decision();d["known_at"]=T1
        out,_=h.audit_decisions([d],pairs)
        self.assertEqual(out["candidate_context"]["AVAILABILITY_AFTER_DECISION"],1)

    def test_decision_after_entry_rejected(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        d=decision();d["decision_at"]=T1
        out,_=h.audit_decisions([d],pairs)
        self.assertEqual(out["candidate_context"]["DECISION_AFTER_ENTRY_OR_INVALID"],1)

    def test_missing_availability_not_inferred(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        d=decision();del d["known_at"];d["timestamp"]=D0
        out,_=h.audit_decisions([d],pairs)
        self.assertEqual(out["candidate_context"]["AVAILABILITY_MISSING_OR_INVALID"],1)

    def test_unknown_nested_id_does_not_join(self):
        c,i,r=fixtures();i["trades"][0].pop("evidence_id")
        i["trades"][0]["unrecognized"]={"evidence_id":"private-decision-1"}
        _,pairs,_=h.reconcile_trades(c,i,r)
        d=decision();d.pop("trade_id")
        out,_=h.audit_decisions([d],pairs)
        self.assertEqual(out["counts"]["no_explicit_reference"],1)

    def test_conflicting_forward_reverse_no_join(self):
        c,i,r=fixtures();_,pairs,_=h.reconcile_trades(c,i,r)
        d=decision();d["trade_id"]="other"
        out,_=h.audit_decisions([d],pairs)
        self.assertEqual(out["counts"]["reverse_reference_conflict"],1)

    def test_shared_decision_no_unique_pair(self):
        c,i,r=fixtures();a=trade("SOL")
        c["trades"].append(a)
        c["records"]=copy.deepcopy(c["trades"])
        i["trades"].append({**a,"trade_id":"other","evidence_id":"private-decision-1"})
        reconciled,pairs,_=h.reconcile_trades(c,i,r)
        self.assertTrue(reconciled["canonical_mirror_equal"])
        self.assertEqual(len(pairs),2)
        d=decision();d.pop("trade_id")
        out,_=h.audit_decisions([d],pairs)
        self.assertEqual(out["counts"]["shared_decision_candidate"],2)
        self.assertEqual(out["counts"].get("unique_explicit_reference_candidates",0),0)
        self.assertEqual(out["qualified_research_rows"],0)

    def test_profile_masks_dynamic_keys(self):
        p,t=h.schema_profile({"private-identity-1":{"known_at":D0}})
        self.assertIn(("*.known_at","str"),p)
        self.assertNotIn("private-identity-1",repr(p))

    def test_source_limits_and_duplicate_json(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            p=root/h.FILES["canonical"]
            p.write_bytes(b'{"trades":[],"trades":[]}')
            with self.assertRaisesRegex(h.Unqualified,"DUPLICATE_JSON_KEY"):
                h.read_json(root,p.name)
            p.unlink();(root/"target").write_text("{}");p.symlink_to(root/"target")
            with self.assertRaises(OSError):
                h.read_json(root,p.name)
            with self.assertRaisesRegex(h.Unqualified,"SOURCE_NOT_ALLOWLISTED"):
                h.read_json(root,"target")

    def test_full_bundle_default_is_aggregate(self):
        c,i,r=fixtures()
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            values={"canonical":c,"intake":i,"registry":r,"lifecycle":[],
                    "decision_canonical":{"records":[decision()]},"decision_log":[decision()]}
            for k,v in values.items():
                (root/h.FILES[k]).write_text(json.dumps(v,default=lambda x:float(x)))
            before={p.name:p.read_bytes() for p in root.iterdir()}
            out=h.collect(root)
            encoded=json.dumps(out)
            self.assertNotIn("private-identity-1",encoded)
            self.assertNotIn("private-decision-1",encoded)
            self.assertEqual(out["real_data_verdict"],"DATA_NOT_QUALIFIED")
            self.assertEqual(out["unique_decision_id_string_overlap"]["evidence_id"],1)
            private=h.collect(root,private=True)
            self.assertEqual(private["private_lineage"][0]["intake_trade_id"],"private-identity-1")
            self.assertEqual(before,{p.name:p.read_bytes() for p in root.iterdir()})

    def test_missing_decision_archive_is_explicit(self):
        c,i,r=fixtures()
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            for k,v in {"canonical":c,"intake":i,"registry":r,"lifecycle":[]}.items():
                (root/h.FILES[k]).write_text(json.dumps(v,default=lambda x:float(x)))
            out=h.collect(root)
            self.assertEqual(out["decision_evidence"]["decision_log"]["status"],
                             "SOURCE_UNAVAILABLE_OR_UNQUALIFIED")
            self.assertEqual(out["real_data_verdict"],"DATA_NOT_QUALIFIED")

if __name__=="__main__":
    unittest.main()
