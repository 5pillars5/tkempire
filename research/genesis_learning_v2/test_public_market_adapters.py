"""Public wire-shape fixtures; no real exchange accounts or keys."""
import unittest
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch
import public_market_adapters as a
import prospective_evidence as q
import decision_outcome_provenance as p
from test_decision_outcome_provenance import T

def hl():
    return a.metadata(q.wire({"universe":[{"name":"BTC","szDecimals":5}]}),"HYPERLIQUID_PERP")["bindings"]["BTC"]
def bus():
    return a.metadata(q.wire({"symbols":[{"symbol":"BTCUSDT","baseAsset":"BTC","quoteAsset":"USDT","status":"TRADING","isSpotTradingAllowed":True}]}),"BINANCE_US_SPOT")["bindings"]["BTC"]
def level(px="100",sz="1"):
    return {"px":px,"sz":sz,"n":1}
def hframe(t=T):
    return q.wire({"channel":"bbo","data":{"coin":"BTC","time":t,"bbo":[level(),level("101")]}})
def bframe(u=100):
    return q.wire({"u":u,"s":"BTCUSDT","b":"100","B":"1","a":"101","A":"1"})
def c(t=T+100):
    return a.receipt(t,(t-T+10000)*1000000,"fixture",10)
def snap():
    return q.wire({"lastUpdateId":100,"bids":[["100","1"]],"asks":[["101","1"]]})
def diff(first,last,t=T):
    return q.wire({"e":"depthUpdate","E":t,"s":"BTCUSDT","U":first,"u":last,"b":[["100","0"]],"a":[]})

class AdapterTests(unittest.TestCase):
    def test_hl_binding_exact(self):
        r=a.metadata(q.wire({"universe":[{"name":"BTC","szDecimals":5},{"name":"kPEPE","szDecimals":0}]}),"HYPERLIQUID_PERP")
        self.assertEqual(set(r["bindings"]),{"BTC"})
        self.assertEqual(r["bindings"]["BTC"]["settlement"],"UNVERIFIED")
    def test_hl_delisted(self):
        r=a.metadata(q.wire({"universe":[{"name":"BTC","szDecimals":5,"isDelisted":True}]}),"HYPERLIQUID_PERP")
        self.assertEqual(r["missing"]["BTC"],"DELISTED")
    def test_duplicate_mapping_rejected(self):
        with self.assertRaisesRegex(p.Unqualified,"META_DUPLICATE"):
            a.metadata(q.wire({"universe":[{"name":"BTC"},{"name":"BTC"}]}),"HYPERLIQUID_PERP")
    def test_binance_inactive(self):
        r=a.metadata(q.wire({"symbols":[{"symbol":"BTCUSDT","baseAsset":"BTC","quoteAsset":"USDT","status":"BREAK","isSpotTradingAllowed":True}]}),"BINANCE_US_SPOT")
        self.assertEqual(r["missing"]["BTC"],"NOT_ACTIVE_SPOT")
    def test_binance_exact_quote(self):
        self.assertEqual(bus()["instrument"],"BTCUSDT")
    def test_hl_bbo_wire(self):
        d=a.decode_quote(hframe(),hl(),"HL_BBO")
        self.assertEqual(d["exchange_event_ms"],T)
        self.assertIsNone(d["exchange_update_id"])
        self.assertEqual(d["top"]["ask"],"101")
    def test_hl_l2_wire(self):
        d=a.decode_quote(q.wire({"channel":"l2Book","data":{"coin":"BTC","time":T,"levels":[[level()],[level("101")]]}}),hl(),"HL_L2")
        self.assertEqual(d["top"]["bid_size"],"1")
    def test_hl_empty_side(self):
        d=a.decode_quote(q.wire({"channel":"bbo","data":{"coin":"BTC","time":T,"bbo":[None,level("101")]}}),hl(),"HL_BBO")
        self.assertIsNone(d["top"])
    def test_wrong_instrument(self):
        with self.assertRaisesRegex(p.Unqualified,"QUOTE_INSTRUMENT"):
            a.decode_quote(hframe().replace(b'"BTC"',b'"ETH"'),hl(),"HL_BBO")
    def test_crossed_quote(self):
        with self.assertRaisesRegex(p.Unqualified,"CROSSED_BOOK"):
            a.decode_quote(hframe().replace(b'"101"',b'"99"'),hl(),"HL_BBO")
    def test_bus_wire_no_timestamp(self):
        d=a.decode_quote(bframe(),bus(),"BUS_BOOK_TICKER")
        self.assertIsNone(d["exchange_event_ms"])
        self.assertEqual(d["exchange_update_id"],100)
    def test_bus_rest_no_sequence(self):
        d=a.decode_quote(q.wire({"symbol":"BTCUSDT","bidPrice":"100","bidQty":"1","askPrice":"101","askQty":"1"}),bus(),"BUS_REST_TICKER")
        self.assertIsNone(d["exchange_update_id"])
        self.assertIsNone(d["exchange_event_ms"])
    def test_noncontiguous_bookticker(self):
        s=a.ObservationSession(bus(),"BUS_BOOK_TICKER","s1",c(),a.Budget())
        s.ingest(bframe(100),c())
        d=s.ingest(bframe(900),c(T+200))
        self.assertFalse(d["exchange_gap_free"])
        self.assertEqual(d["time_basis"],"RECEIPT_ONLY")
    def test_same_id_different_payload(self):
        s=a.ObservationSession(bus(),"BUS_BOOK_TICKER","s1",c(),a.Budget())
        s.ingest(bframe(),c())
        with self.assertRaisesRegex(p.Unqualified,"SAME_UPDATE"):
            s.ingest(bframe().replace(b'"101"',b'"102"'),c(T+200))
        self.assertTrue(s.closed)
    def test_reconnect_boundary(self):
        b=a.Budget();s=a.ObservationSession(hl(),"HL_BBO","s1",c(),b)
        s.end("DISCONNECT")
        with self.assertRaisesRegex(p.Unqualified,"SESSION_ENDED"):s.ingest(hframe(),c())
        t=a.ObservationSession(hl(),"HL_BBO","s2",c(),b)
        self.assertFalse(t.ingest(hframe(),c())["exchange_gap_free"])
    def test_clock_uncertainty(self):
        s=a.ObservationSession(hl(),"HL_BBO","s1",c(),a.Budget())
        with self.assertRaisesRegex(p.Unqualified,"SOURCE_CLOCK"):
            s.ingest(hframe(T+95),c())
    def test_clock_drift(self):
        s=a.ObservationSession(bus(),"BUS_BOOK_TICKER","s1",c(),a.Budget())
        with self.assertRaisesRegex(p.Unqualified,"CLOCK_DRIFT"):
            s.ingest(bframe(),a.receipt(T+1000,c()["mono_ns"],"fixture",10))
    def test_budget_latched(self):
        b=a.Budget()
        with patch.object(a,"MAX_FRAMES",1):
            b.charge(bframe(),c())
            with self.assertRaisesRegex(p.Unqualified,"RESOURCE_CAP"):b.charge(bframe(),c())
        with self.assertRaisesRegex(p.Unqualified,"BUDGET_LATCHED"):b.charge(bframe(),c())
    def test_depth_overlap_then_gap(self):
        s=a.BinanceDepthSequence(bus(),"s1",snap(),"BTCUSDT")
        self.assertEqual(s.apply(diff(99,102)),"INTERVAL_ACCEPTED_NOT_BOOK_PROOF")
        self.assertEqual(s.apply(diff(103,104,T+1)),"INTERVAL_ACCEPTED_NOT_BOOK_PROOF")
        with self.assertRaisesRegex(p.Unqualified,"DEPTH_SEQUENCE_GAP"):s.apply(diff(106,107,T+2))
        with self.assertRaisesRegex(p.Unqualified,"DEPTH_RESYNC_REQUIRED"):s.apply(diff(105,106,T+3))
    def test_depth_first_next_id(self):
        s=a.BinanceDepthSequence(bus(),"s1",snap(),"BTCUSDT")
        self.assertEqual(s.apply(diff(101,102)),"INTERVAL_ACCEPTED_NOT_BOOK_PROOF")
    def test_depth_later_overlap_rejected(self):
        s=a.BinanceDepthSequence(bus(),"s1",snap(),"BTCUSDT")
        s.apply(diff(101,102))
        with self.assertRaisesRegex(p.Unqualified,"DEPTH_SEQUENCE_GAP"):
            s.apply(diff(102,104,T+1))
    def test_depth_request_binding(self):
        with self.assertRaisesRegex(p.Unqualified,"DEPTH_REQUEST_BINDING"):
            a.BinanceDepthSequence(bus(),"s1",snap(),"ETHUSDT")
    def test_depth_stale(self):
        s=a.BinanceDepthSequence(bus(),"s1",snap(),"BTCUSDT")
        self.assertEqual(s.apply(diff(90,100)),"STALE_OR_DUPLICATE_IGNORED")
        self.assertFalse(s.bridged)

class AttestationTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.key=self.root/"fixture-private.pem";self.pub=self.root/"fixture-public.der"
        subprocess.run(["/usr/bin/openssl","genpkey","-algorithm","ED25519","-out",str(self.key)],check=True,capture_output=True)
        subprocess.run(["/usr/bin/openssl","pkey","-in",str(self.key),"-pubout","-outform","DER","-out",str(self.pub)],check=True,capture_output=True)
        self.public=self.pub.read_bytes();self.pin=q.sha(self.public)
        self.claim={"schema":a.VERSION,"authority_id":"fixture-attester","plan_sha256":"1"*64,"policy_sha256":"2"*64,"source_manifest_sha256":"3"*64,"event_count":2,"tip_sha256":"4"*64,"issued_ms":T,"challenge":"5"*64}
        self.expected={k:v for k,v in self.claim.items() if k not in ("schema","issued_ms")}
        self.expected["max_age_ms"]=1000
        msg=self.root/"message";msg.write_bytes(a.wire_claim(self.claim))
        self.sig=subprocess.run(["/usr/bin/openssl","pkeyutl","-sign","-inkey",str(self.key),"-rawin","-in",str(msg)],check=True,capture_output=True).stdout
    def verify(self,claim=None,expected=None,pin=None,now=T):
        return a.verify_checkpoint(self.public,pin or self.pin,claim or self.claim,self.sig,expected or self.expected,now)
    def test_signature_valid_not_source_truth(self):
        r=self.verify()
        self.assertTrue(r["signature_valid"])
        self.assertFalse(r["source_truth_verified"])
    def test_wrong_key_pin(self):
        with self.assertRaisesRegex(p.Unqualified,"ATTESTER_KEY_PIN"):self.verify(pin="0"*64)
    def test_signed_claim_tampered(self):
        with self.assertRaisesRegex(p.Unqualified,"ATTESTATION_BAD_SIGNATURE"):
            self.verify(claim={**self.claim,"issued_ms":T-1})
    def test_replay_challenge(self):
        with self.assertRaisesRegex(p.Unqualified,"ATTESTATION_EXPECTATION"):
            self.verify(expected={**self.expected,"challenge":"6"*64})
    def test_expired(self):
        with self.assertRaisesRegex(p.Unqualified,"ATTESTATION_AGE"):self.verify(now=T+1001)

if __name__=="__main__":unittest.main()
