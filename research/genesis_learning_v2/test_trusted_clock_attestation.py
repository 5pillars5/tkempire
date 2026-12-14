"""Synthetic signed witness/checkpoint tests. No real signing authority."""
import copy
from pathlib import Path
import subprocess
import tempfile
import unittest

import decision_outcome_provenance as p
import prospective_evidence as q
import trusted_clock_attestation as a
from test_decision_outcome_provenance import T

def clock(t,epoch="fixture"):
    return q.clock(t,(t-T+100000)*1000000,epoch)

class AttestationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=tempfile.TemporaryDirectory(prefix="genesis-clock-tests-")
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.root=Path(cls.tmp.name)
        cls.keys={}
        for name in ("clock-a","clock-b","attester"):
            private=cls.root/(name+".pem")
            subprocess.run(["/usr/bin/openssl","genpkey","-algorithm","ED25519","-out",str(private)],
                           check=True,capture_output=True,timeout=5)
            public=subprocess.run(["/usr/bin/openssl","pkey","-in",str(private),"-pubout","-outform","DER"],
                                  check=True,capture_output=True,timeout=5).stdout
            cls.keys[name]=(private,public)

    def setUp(self):
        self.policy={"schema":a.VERSION,"campaign_id":"fixture-campaign","plan_sha256":"1"*64,
                     "evidence_policy_sha256":"2"*64,"authorities":{}}
        for name,(_,pub) in self.keys.items():
            self.policy["authorities"][name]={"role":"CHECKPOINT" if name=="attester" else "CLOCK",
                "independence_group":name+"-synthetic-group","public_key_sha256":q.sha(pub),
                "valid_from_ms":T-60000,"valid_until_ms":T+3600000}
        self.pin=p.digest(self.policy)
        self.state=a.initial_state(self.pin,self.policy["campaign_id"])
        self.state_pin=p.digest(self.state)
        self.request={"schema":a.VERSION,"policy_sha256":self.pin,"campaign_id":"fixture-campaign",
                      "sequence":1,"previous_state_sha256":self.state_pin,"challenge":"3"*64,"epoch":"fixture"}
        self.target=clock(T+1000)
        self.verification=clock(T+1100)
        self.samples=[self.sample("clock-a",T+900,T+920,T+910),
                      self.sample("clock-b",T+940,T+960,T+950)]
        self.expected={"event_count":20,"tip_sha256":"4"*64,"source_manifest_sha256":"5"*64}

    def sign(self,domain,claim,name):
        private,pub=self.keys[name]
        path=self.root/"fixture-message"
        path.write_bytes(a.signed_bytes(domain,claim))
        signature=subprocess.run(["/usr/bin/openssl","pkeyutl","-sign","-inkey",str(private),
            "-rawin","-in",str(path)],check=True,capture_output=True,timeout=5).stdout
        return signature,pub

    def sample(self,name,sent,received,utc,error=3):
        c={"schema":a.VERSION,"authority_id":name,"request_sha256":p.digest(self.request),
           "send_clock_sha256":p.digest(clock(sent)),"utc_sample_ms":utc,"uncertainty_ms":error}
        sig,pub=self.sign("CLOCK_WITNESS",c,name)
        return {"claim":c,"signature":sig,"public_der":pub,"sent":clock(sent),"received":clock(received)}

    def report(self):
        return a.clock_report(self.policy,self.pin,self.state,self.state_pin,self.request,self.samples,self.target)

    def claim(self):
        return {"schema":a.VERSION,"authority_id":"attester","request_sha256":p.digest(self.request),
            "plan_sha256":self.policy["plan_sha256"],"evidence_policy_sha256":self.policy["evidence_policy_sha256"],
            "previous_checkpoint_tip_sha256":self.state["checkpoint_tip_sha256"],
            "previous_event_count":self.state["event_count"],**self.expected,
            "clock_report_sha256":p.digest(self.report()),"issued_ms":T+1050}

    def verify(self,claim=None,signature=None,public=None):
        claim=self.claim() if claim is None else claim
        sig,pub=self.sign("EVIDENCE_CHECKPOINT",claim,"attester")
        return a.transition(self.policy,self.pin,self.state,self.state_pin,self.request,self.samples,self.target,
            claim,sig if signature is None else signature,pub if public is None else public,
            self.expected,self.verification)

    def test_conditional_clock_bound(self):
        r=self.report()
        self.assertGreaterEqual(r["conditional_uncertainty_ms"],10)
        self.assertLessEqual(r["conditional_uncertainty_ms"],100)
        self.assertEqual(r["applied_clock_correction_ms"],0)
        self.assertFalse(r["trusted_clock_verified"])
        self.assertFalse(r["independence_proven"])

    def test_union_not_optimistic_intersection(self):
        self.samples[1]=self.sample("clock-b",T+940,T+960,T+960)
        r=self.report()
        self.assertEqual(r["offset_lower_ms"],min(x["lower_ms"] for x in r["witnesses"]))
        self.assertEqual(r["offset_upper_ms"],max(x["upper_ms"] for x in r["witnesses"]))

    def test_disagreeing_witnesses(self):
        self.samples[1]=self.sample("clock-b",T+940,T+960,T+1100)
        with self.assertRaisesRegex(p.Unqualified,"WITNESS_DISAGREEMENT"):self.report()

    def test_wide_measurement_rejected(self):
        self.samples[0]=self.sample("clock-a",T+700,T+890,T+795,error=20)
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_BOUND_EXCEEDED"):self.report()

    def test_duplicate_witness_rejected(self):
        self.samples[1]=self.samples[0]
        with self.assertRaisesRegex(p.Unqualified,"WITNESS_DUPLICATE"):self.report()

    def test_missing_witness_rejected(self):
        self.samples.pop()
        with self.assertRaisesRegex(p.Unqualified,"WITNESS_QUORUM"):self.report()

    def test_duplicate_group_rejected(self):
        self.policy["authorities"]["clock-b"]["independence_group"]=self.policy["authorities"]["clock-a"]["independence_group"]
        with self.assertRaisesRegex(p.Unqualified,"AUTHORITY_NOT_DISTINCT"):
            a.policy_check(self.policy,p.digest(self.policy))

    def test_duplicate_key_rejected(self):
        self.policy["authorities"]["clock-b"]["public_key_sha256"]=self.policy["authorities"]["clock-a"]["public_key_sha256"]
        with self.assertRaisesRegex(p.Unqualified,"AUTHORITY_NOT_DISTINCT"):
            a.policy_check(self.policy,p.digest(self.policy))

    def test_policy_pin_tamper(self):
        self.policy["campaign_id"]="different"
        with self.assertRaisesRegex(p.Unqualified,"POLICY_PIN"):self.report()

    def test_wrong_signature(self):
        self.samples[0]["signature"]=bytes(64)
        with self.assertRaisesRegex(p.Unqualified,"BAD_SIGNATURE"):self.report()

    def test_request_binding(self):
        self.request["challenge"]="6"*64
        with self.assertRaisesRegex(p.Unqualified,"WITNESS_REQUEST"):self.report()

    def test_signed_send_binding(self):
        self.samples[0]["sent"]=clock(T+899)
        with self.assertRaisesRegex(p.Unqualified,"WITNESS_SEND_BINDING"):self.report()

    def test_clock_step_rejected(self):
        self.target["wall_ms"]+=100
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_STEP_OR_DRIFT"):self.report()

    def test_clock_epoch_rejected(self):
        self.target["epoch"]="restart"
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_EPOCH"):self.report()

    def test_stale_measurement_rejected(self):
        self.target=clock(T+32000)
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_ORDER_OR_AGE"):self.report()

    def test_slow_roundtrip_rejected(self):
        self.samples[0]=self.sample("clock-a",T+600,T+850,T+700)
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_ORDER_OR_AGE"):self.report()

    def test_expired_witness(self):
        policy=copy.deepcopy(self.policy)
        policy["authorities"]["clock-a"]["valid_until_ms"]=T+800
        self.pin=p.digest(policy);self.policy=policy
        self.state=a.initial_state(self.pin,policy["campaign_id"]);self.state_pin=p.digest(self.state)
        self.request.update(policy_sha256=self.pin,previous_state_sha256=self.state_pin)
        self.samples=[self.sample("clock-a",T+900,T+920,T+910),
                      self.sample("clock-b",T+940,T+960,T+950)]
        with self.assertRaisesRegex(p.Unqualified,"AUTHORITY_ROLE_OR_EXPIRY"):self.report()

    def test_provenance_keeps_original_bound(self):
        d=a.receipt_provenance("9"*64,"BINANCE_US_SPOT","BTCUSDT",T+947,self.target,self.report())
        self.assertEqual(d["original_exchange_event_ms"],T+947)
        self.assertEqual(d["legacy_clock_classification"],"UNCERTAINTY_INTERVAL_OVERLAP")
        self.assertEqual(d["applied_clock_correction_ms"],0)
        self.assertFalse(d["adaptive_learning_eligible"])

    def test_receipt_only_preserved(self):
        d=a.receipt_provenance("9"*64,"BINANCE_US_SPOT","BTCUSDT",None,self.target,self.report())
        self.assertIsNone(d["original_exchange_event_ms"])
        self.assertEqual(d["legacy_clock_classification"],"RECEIPT_ONLY")

    def test_receipt_binding_rejects_changed_clock(self):
        with self.assertRaisesRegex(p.Unqualified,"RECEIPT_REPORT_BINDING"):
            a.receipt_provenance("9"*64,"BINANCE_US_SPOT","BTCUSDT",T,clock(T+1001),self.report())

    def test_valid_signature_no_learning_authority(self):
        r=self.verify()
        self.assertTrue(r["signature_valid"])
        self.assertEqual(r["next_state"]["sequence"],1)
        self.assertEqual(r["next_state"]["event_count"],20)
        self.assertEqual(r["next_state_sha256"],p.digest(r["next_state"]))
        self.assertFalse(r["trusted_clock_verified"])
        self.assertTrue(r["durable_replay_state_required"])
        self.assertTrue(r["full_prefix_replay_required"])
        self.assertEqual(r["adaptive_learning_eligible_rows"],0)

    def test_replay_after_state_transition(self):
        c=self.claim();r=self.verify(c)
        self.state=r["next_state"];self.state_pin=r["next_state_sha256"]
        with self.assertRaisesRegex(p.Unqualified,"REPLAY_OR_STATE_SEQUENCE"):self.verify(c)

    def test_reused_challenge_rejected(self):
        r=self.verify()
        self.state=r["next_state"];self.state_pin=r["next_state_sha256"]
        self.request.update(sequence=2,previous_state_sha256=self.state_pin)
        with self.assertRaisesRegex(p.Unqualified,"CHALLENGE_REUSE"):self.report()

    def test_external_state_pin_required(self):
        self.state["event_count"]=99
        with self.assertRaisesRegex(p.Unqualified,"EXTERNAL_STATE_PIN"):self.report()

    def test_wrong_checkpoint_tip(self):
        c=self.claim();c["tip_sha256"]="a"*64
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_EXPECTATION"):self.verify(c)

    def test_wrong_predecessor(self):
        c=self.claim();c["previous_checkpoint_tip_sha256"]="b"*64
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_PREDECESSOR"):self.verify(c)

    def test_checkpoint_before_capture_rejected(self):
        c=self.claim();c["issued_ms"]=T+999
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_TIME"):self.verify(c)

    def test_future_checkpoint_rejected(self):
        c=self.claim();c["issued_ms"]=T+1100
        with self.assertRaisesRegex(p.Unqualified,"CHECKPOINT_TIME"):self.verify(c)

    def test_signature_domain_separated(self):
        c=self.claim();sig,pub=self.sign("CLOCK_WITNESS",c,"attester")
        with self.assertRaisesRegex(p.Unqualified,"BAD_SIGNATURE"):self.verify(c,sig,pub)

    def test_checkpoint_key_pin_rejected(self):
        with self.assertRaisesRegex(p.Unqualified,"KEY_PIN"):
            self.verify(public=self.keys["clock-a"][1])

if __name__=="__main__":
    unittest.main()
