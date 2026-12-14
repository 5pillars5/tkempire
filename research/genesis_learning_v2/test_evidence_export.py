import hashlib,json,tempfile,unittest
from pathlib import Path
from datetime import datetime,timezone
import evidence_export as e

NOW=int(datetime(2026,12,14,4,tzinfo=timezone.utc).timestamp()*1000)
KEY="2026-12-14T02"
H=NOW-2*e.HOUR

class ExportTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.root=Path(self.tmp.name)
    def tearDown(self):
        self.tmp.cleanup()
    def put(self,path,obj):
        p=self.root/path;p.parent.mkdir(parents=True,exist_ok=True)
        p.write_text(json.dumps(obj));return p
    def test_canonical_no_inferred_identity_currency_or_time(self):
        r=e.canonical({"coin":"ADA/USDC","result":"TP1","id":"exact1","timestamp":"2026-12-14T00:00:00Z"})
        self.assertEqual(r,{"coin":"ADA","result":"WIN","id":"exact1"})
        self.assertIsNone(e.account_candidate(r))
    def test_outcome_labels_and_unknowns(self):
        self.assertEqual(e.outcome({"status":"BREAKEVEN"}),"BE")
        self.assertEqual(e.coin({"coin":"BAD"}),"UNMAPPED")
        self.assertEqual(e.canonical(None)["result"],"UNKNOWN")
    def test_exact_namespaces_not_fuzzy(self):
        rows=[e.canonical({"coin":"ADA","id":"same"}),e.canonical({"coin":"LINK","trade_id":"same"})]
        life=[{"id":"same","event_type":"CLOSED_RECORDED"}]
        a=e.inventory(rows,life)
        self.assertEqual(a["identities"]["id"]["unique_exact_lifecycle_close_matches"],1)
        self.assertEqual(a["identities"]["trade_id"]["unique_exact_lifecycle_close_matches"],0)
    def test_duplicate_canonical_id_reported(self):
        row={"coin":"ADA","result":"WIN","trade_id":"same"}
        a=e.inventory([row,row],[{"trade_id":"same","event_type":"CLOSED_RECORDED"}])
        self.assertEqual(a["identities"]["trade_id"]["duplicate_rows"],2)
        self.assertEqual(a["identities"]["trade_id"]["unique_exact_lifecycle_close_matches"],0)
    def test_no_fabricated_accounting(self):
        a={"trade_id":"1","asset":"ADA","side":"BUY","currency":"USD","kind":"PAPER_MODELLED",
           "entry_fills":[{"fill_id":"a","at":"2026-12-14T01:00:00Z","quantity":"1","price":"2","fee_quote":"0"}],
           "exit_fills":[{"fill_id":"b","at":"2026-12-14T02:00:00Z","quantity":"1","price":"3","fee_quote":"0"}],
           "funding_quote":"0","funding_evidence_id":"f","closed_at":"2026-12-14T02:00:00Z"}
        self.assertEqual(e.account_candidate(a),a)
        del a["exit_fills"][0]["fee_quote"]
        self.assertIsNone(e.account_candidate(a))
    def tape(self,known=None):
        t={"venue":"hyperliquid","asset":"ADA","event_ms":H+1000,"received_ms":H+1100,"tid":1,"price":"2","size":"1"}
        raw=(json.dumps(t)+"\n").encode()
        p=self.root/"trades/ADA"/(KEY+".jsonl");p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(raw)
        self.put("attestations/ADA/"+KEY+".json",
                 {"venue":"hyperliquid","asset":"ADA","start_ms":H,"end_ms":H+e.HOUR,
                  "known_ms":known or H+e.HOUR+120000,"verified":True,"gaps":[],
                  "trade_lines":1,"sha256":hashlib.sha256(raw).hexdigest()})
        return p
    def test_hash_verified_hour_and_late_tail(self):
        p=self.tape();a=e.verified_hour(self.root,"ADA",KEY,NOW)
        self.assertTrue(a["known_by_hour_plus_5m"])
        with p.open("ab") as f:f.write(b"later tail\n")
        self.assertEqual(e.verified_hour(self.root,"ADA",KEY,NOW),a)
    def test_late_attestation_not_point_in_time(self):
        self.tape(H+e.HOUR+600000)
        self.assertFalse(e.verified_hour(self.root,"ADA",KEY,NOW)["known_by_hour_plus_5m"])
    def test_tampered_tape_rejected(self):
        p=self.tape();p.write_bytes(b"bad\n")
        with self.assertRaisesRegex(ValueError,"ATTESTED_PREFIX_HASH"):
            e.verified_hour(self.root,"ADA",KEY,NOW)
    def test_symlink_and_duplicate_json_denied(self):
        p=self.put("x.json",{})
        (self.root/"link.json").symlink_to(p)
        with self.assertRaises(OSError):e.read(self.root,Path("link.json"))
        with self.assertRaisesRegex(ValueError,"DUPLICATE_JSON_KEY"):e.parse(b'{"a":1,"a":2}')
    def test_missing_ledger_fails_not_zero(self):
        with self.assertRaisesRegex(ValueError,"CANONICAL_LEDGER_UNAVAILABLE"):
            e.collect(self.root,self.root,NOW)
    def test_complete_bundle_no_source_mutation_or_fake_decisions(self):
        p=self.put("data/genesis/canonical_closed_trades.json",{"trades":[{"coin":"ADA","result":"LOSS","trade_id":"id1"}]})
        before=p.read_bytes()
        self.tape()
        out=e.collect(self.root,self.root,NOW)
        self.assertEqual(p.read_bytes(),before)
        self.assertEqual(out["report"]["canonical"]["rows"],1)
        self.assertEqual(out["accounting_candidates"],[])
        self.assertEqual(out["research_rows"],[])
        self.assertEqual(out["report"]["archive"]["assets"]["ADA"]["verified_hours"],1)
        self.assertFalse(out["report"]["archive"]["full_campaign_coverage_verified"])
        self.assertEqual(out["report"]["execution_authority"],"NONE")

if __name__=="__main__":
    unittest.main()
