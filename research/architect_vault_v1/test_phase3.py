import datetime as dt
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest
from cloudflare_adapter import OwnerAdapter, VerifiedAccessToken, PolicyEvidence
from private_spool import AtomicSpool, SOURCES, CATEGORIES, HOSTS, canonical, digest

NOW=10000
D="a"*64
T="b"*64
ISS="https://fixture.cloudflareaccess.com"
def token():
    return VerifiedAccessToken(ISS,("fixture-app",),"fixture-owner","owner@example.test",NOW-10,NOW+100,"app",T)
def policy():
    return PolicyEvidence("fixture-app","fixture-owner","owner@example.test",D,T,NOW-1,NOW+60,True,True,True,True)

class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.a=OwnerAdapter(issuer=ISS,audience="fixture-app",owner_subject="fixture-owner",owner_email="owner@example.test",policy_digest=D,gateway_issuer="fixture-gateway")
    def test_bound_policy(self):
        x=self.a.qualify(token(),policy(),NOW)
        self.assertTrue(x.mfa_verified)
        self.assertEqual(x.expires_at,NOW+60)
    def test_jwt_alone_denied(self):
        with self.assertRaises(ValueError):self.a.qualify(token(),None,NOW)
    def test_browser_dictionary_denied(self):
        with self.assertRaises(ValueError):self.a.qualify(token().__dict__,policy(),NOW)
    def test_mfa_and_policy_negative(self):
        for field in ("independent_mfa_verified","owner_only_verified","no_bypass_verified","origin_isolated_verified"):
            with self.assertRaises(ValueError):self.a.qualify(token(),replace(policy(),**{field:False}),NOW)
    def test_policy_token_binding(self):
        with self.assertRaises(ValueError):self.a.qualify(token(),replace(policy(),token_sha256="c"*64),NOW)
    def test_policy_change(self):
        with self.assertRaises(ValueError):self.a.qualify(token(),replace(policy(),policy_digest="c"*64),NOW)
    def test_wrong_owner_or_email(self):
        for field,val in (("subject","other"),("email","other@example.test")):
            with self.assertRaises(ValueError):self.a.qualify(replace(token(),**{field:val}),policy(),NOW)
    def test_wrong_audience_issuer_type(self):
        for field,val in (("audience",("other",)),("issuer","https://other.cloudflareaccess.com"),("token_type","service")):
            with self.assertRaises(ValueError):self.a.qualify(replace(token(),**{field:val}),policy(),NOW)
    def test_expiration(self):
        with self.assertRaises(ValueError):self.a.qualify(replace(token(),expires_at=NOW),policy(),NOW)
        with self.assertRaises(ValueError):self.a.qualify(token(),replace(policy(),expires_at=NOW),NOW)

AT=dt.datetime(2026,12,14,15,0,tzinfo=dt.timezone.utc)
def receipt(source,at=AT):
    t=at.isoformat().replace("+00:00","Z")
    rows=[{"id":"fixture-1","category":CATEGORIES[source],"title":"SYNTHETIC event","observed_at":t}]
    return {"mode":"SYNTHETIC_ONLY","source":source,"source_url":"https://"+HOSTS[source]+"/fixture","observed_at":t,
            "coverage":"PARTIAL_QUERY","payload":rows,"payload_sha256":digest(canonical(rows))}
def all_receipts(at=AT):return {s:receipt(s,at) for s in SOURCES}

class SpoolTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        base=Path(self.tmp.name);self.root=base/"private";self.root.mkdir(mode=0o700)
        self.repo=base/"repo";self.repo.mkdir();self.web=base/"web";self.web.mkdir()
        self.s=AtomicSpool(self.root,[self.repo,self.web])
    def write(self,**kw):
        args={"receipts":all_receipts(),"failures":{},"now":AT};args.update(kw)
        return self.s.publish(**args)
    def test_atomic_generation_readback(self):
        h,obj=self.write()
        self.assertEqual(self.s.read(),obj)
        self.assertEqual((self.root/"CURRENT").read_text(),h)
        self.assertEqual(len(list(self.root.glob("receipt-*.json"))),4)
        self.assertTrue(all(x.stat().st_mode&0o777==0o600 for x in self.root.iterdir()))
    def test_all_four_sources_explicit(self):
        with self.assertRaises(ValueError):self.write(receipts={"FDA":receipt("FDA")})
    def test_hash_mismatch(self):
        r=all_receipts();r["FDA"]["payload_sha256"]="0"*64
        with self.assertRaises(ValueError):self.write(receipts=r)
        self.assertIsNone(self.s.read())
    def test_live_receipt_denied(self):
        r=all_receipts();r["FDA"]["mode"]="LIVE"
        with self.assertRaises(ValueError):self.write(receipts=r)
    def test_wrong_category(self):
        r=all_receipts();r["CT"]["payload"][0]["category"]=CATEGORIES["FDA"]
        r["CT"]["payload_sha256"]=digest(canonical(r["CT"]["payload"]))
        with self.assertRaises(ValueError):self.write(receipts=r)
    def test_failed_source_retains_last_good(self):
        _,old=self.write()
        later=AT+dt.timedelta(minutes=1);r=all_receipts(later);del r["FDA"]
        _,new=self.write(receipts=r,failures={"FDA":"ERROR"},now=later)
        x=new["sources"]["FDA"]
        self.assertEqual(x["observed_at"],old["sources"]["FDA"]["observed_at"])
        self.assertEqual(x["receipt_sha256"],old["sources"]["FDA"]["receipt_sha256"])
        self.assertTrue(x["retained"]);self.assertEqual(x["status"],"ERROR")
    def test_interrupted_pointer_keeps_previous(self):
        _,old=self.write()
        def interrupt():raise RuntimeError("fixture interruption")
        later=AT+dt.timedelta(minutes=1)
        with self.assertRaises(RuntimeError):self.write(receipts=all_receipts(later),now=later,before_pointer=interrupt)
        self.assertEqual(self.s.read(),old)
    def test_corrupt_generation(self):
        h,_=self.write();p=self.root/("generation-"+h+".json");p.write_text("{}")
        with self.assertRaises(ValueError):self.s.read()
    def test_corrupt_receipt(self):
        _,x=self.write();h=x["sources"]["FDA"]["receipt_sha256"]
        (self.root/("receipt-"+h+".json")).write_text("{}")
        with self.assertRaises(ValueError):self.s.read()
    def test_public_overlap_denied(self):
        with self.assertRaises(ValueError):AtomicSpool(self.web,[self.repo,self.web])
    def test_stale_or_future_rejected(self):
        for t in (AT-dt.timedelta(days=2),AT+dt.timedelta(seconds=1)):
            r=all_receipts();r["FDA"]=receipt("FDA",t)
            with self.assertRaises(ValueError):self.write(receipts=r)
    def test_no_fabricated_market_data(self):
        _,o=self.write()
        self.assertEqual(o["execution"],"DISABLED")
        self.assertEqual(o["publication"],"DISABLED")
        self.assertTrue(all(x["market_cap"]=="UNKNOWN" and x["outcomes"]=="UNQUALIFIED" for x in o["sources"].values()))
    def test_duplicate_event_dedup(self):
        r=all_receipts();r["FDA"]["payload"]*=2
        r["FDA"]["payload_sha256"]=digest(canonical(r["FDA"]["payload"]))
        _,x=self.write(receipts=r)
        self.assertEqual(len(x["sources"]["FDA"]["rows"]),1)
    def test_generation_clock_rollback(self):
        self.write()
        earlier=AT-dt.timedelta(seconds=1)
        with self.assertRaises(ValueError):self.write(receipts=all_receipts(earlier),now=earlier)
    def test_same_time_conflict(self):
        self.write();r=all_receipts();r["FDA"]["payload"][0]["title"]="SYNTHETIC revision"
        r["FDA"]["payload_sha256"]=digest(canonical(r["FDA"]["payload"]))
        with self.assertRaises(ValueError):self.write(receipts=r)
    def test_symlink_pointer_rejected(self):
        self.write();p=self.root/"CURRENT";p.unlink();p.symlink_to(self.web/"missing")
        with self.assertRaises(OSError):self.s.read()
