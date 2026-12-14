import datetime as dt
import hashlib
import os
from pathlib import Path
import secrets
import tempfile
import time
import unittest
from unittest import mock
from dataclasses import asdict

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa,ed25519
from access_jwt import KeyCache,AccessJWTVerifier
from cloudflare_adapter import OwnerAdapter,PolicyEvidence
from ingress import IngressBoundVault
from replay import DurableReplay
from private_spool import AtomicSpool,canonical,strict_json
from signed_archive import sign_snapshot
from phase6_archive import GroupArchive,ArchiveProjection
from phase6_fixtures import make_receipts
from phase6_service import FixtureService,DOMAIN,request_digest
from test_access_jwt import jwk,ISS,AUD,OWNER,EMAIL,POLICY

HOST="vault.example.test"
EPOCH="synthetic-phase6-epoch-12345"

class Phase6Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rsa=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        root=Path(self.tmp.name);self.web=root/"web";self.web.mkdir();self.repo=root/"repo";self.repo.mkdir()
        self.spooldir=root/"spool";self.spooldir.mkdir(mode=0o700)
        self.evidence=root/"evidence";self.evidence.mkdir();self.evidence.chmod(0o2750)
        self.anchor=root/"anchor";self.anchor.mkdir();self.anchor.chmod(0o750)
        replay=root/"replay";replay.mkdir(mode=0o700)
        self.now=int(time.time());self.clock=self.now
        self.sign=ed25519.Ed25519PrivateKey.generate()
        self.proof=ed25519.Ed25519PrivateKey.generate()
        self.spool=AtomicSpool(self.spooldir,[self.web,self.repo])
        self.archive=GroupArchive(evidence=self.evidence,authority=self.anchor,forbidden_roots=[self.web,self.repo],
                   writer_uid=os.geteuid(),reader_gid=os.getegid(),authority_uid=os.geteuid(),public=self.sign.public_key(),epoch=EPOCH)
        self.store=ArchiveProjection(self.archive,lambda:self.clock,max_age=60)
        adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,policy_digest=POLICY,gateway_issuer="fixture-gateway")
        cache=KeyCache(ISS,lambda url:canonical({"keys":[jwk(self.rsa,"fixture")]}))
        self.verifier=AccessJWTVerifier(adapter=adapter,keys=cache,clock=lambda:self.clock)
        self.vault=IngressBoundVault(host=HOST,issuer="fixture-gateway",owner_subject=OWNER,key=secrets.token_bytes(32),
                    store=self.store,clock=lambda:self.clock,replay=DurableReplay(replay,[self.web,self.repo]))
        self.service=FixtureService(self.vault,self.verifier,self.proof.public_key())
        self.token=self.mint()
        self.first=self.publish()
    def mint(self,**kw):
        c={"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,"iat":self.now-1,"nbf":self.now-1,"exp":self.now+180,"type":"app"}
        c.update(kw)
        return jwt.encode(c,self.rsa,algorithm="RS256",headers={"kid":"fixture","typ":"JWT"})
    def stage(self,previous=None,failures=()):
        now=dt.datetime.fromtimestamp(self.clock,dt.timezone.utc)
        receipts,bad=make_receipts(now,failures)
        self.spool.publish(receipts=receipts,failures=bad,now=now)
        raw=sign_snapshot(self.spool,self.sign,epoch=EPOCH,previous=previous)
        return self.archive.stage(raw,previous=previous)
    def publish(self,previous=None,failures=()):
        a=self.stage(previous,failures)
        return self.archive.commit(a,previous=previous,bootstrap=previous is None)
    def request(self,path="/",method="GET",cookie=None,token=None,body=b"",extra=(),proof=True,change=None):
        token=self.token if token is None else token
        h=[["Host",HOST],["Cf-Access-Jwt-Assertion",token]]
        if method=="POST":h.append(["Origin","https://"+HOST])
        if cookie:h.append(["Cookie",cookie])
        h+=list(extra)
        policy=PolicyEvidence(AUD,OWNER,EMAIL,POLICY,hashlib.sha256(token.encode()).hexdigest(),self.clock-1,self.clock+30,True,True,True,True)
        obj={"mode":"SYNTHETIC_ONLY","request_sha256":request_digest(method,path,h,body),
             "nonce":secrets.token_urlsafe(24),"policy":asdict(policy)}
        if change:change(obj)
        raw=canonical(obj)
        return self.service.request(method,path,h,body,proof=raw if proof else None,signature=self.proof.sign(DOMAIN+raw) if proof else None)
    def login(self):
        r=self.request("/session/exchange","POST")
        self.assertEqual(r["status"],"303 See Other",r)
        return r["headers"]["Set-Cookie"].split(";")[0]
    def test_actual_fda_receipts_and_private_projection(self):
        raw=(self.evidence/("bundle-"+self.first.bundle_sha256+".json")).read_bytes()
        entries=strict_json(raw)["body"]["receipts"].values()
        sec=next(x for x in entries if x["source"]=="SEC")
        self.assertEqual(len(sec["fixture_origin"]["report"]["receipts"]),5)
        self.assertEqual({r["source"] for r in sec["fixture_origin"]["report"]["receipts"]},{"FDA","CT","RSS","SEC_MAP","SEC_0000001234"})
        r=self.request("/api/intelligence",cookie=self.login())
        self.assertEqual(r["status"],"200 OK")
        self.assertIn(b"FDA_SUBMISSION_APPROVED",r["body"])
        for forbidden in (b"Example Biotech",b"payload_sha256",b"fixture_origin",b"0000001234",b"signature",b"source_url"):
            self.assertNotIn(forbidden,r["body"])
        self.assertIn("no-store",r["headers"]["Cache-Control"])
    def test_unauthorized_never_reads_storage(self):
        with mock.patch.object(self.store,"read",side_effect=AssertionError("must not read")) as read:
            for kwargs in ({"proof":False},{"token":self.mint(sub="other")},{"change":lambda o:o["policy"].update(independent_mfa_verified=False)},{}):
                self.assertEqual(self.request("/api/intelligence",**kwargs)["status"],"403 Forbidden")
            read.assert_not_called()
    def test_session_and_mfa_both_required(self):
        c=self.login()
        self.assertEqual(self.request(cookie=c,proof=False)["status"],"403 Forbidden")
        self.assertEqual(self.request(cookie=c,token=self.mint(identity_nonce="rotated"))["status"],"403 Forbidden")
        self.assertEqual(self.request(cookie=c)["status"],"200 OK")
    def test_spoof_and_duplicate_headers(self):
        for extra in ([["X-Vault-Assertion","fake"]],[["Cf-Access-Jwt-Assertion",self.token]],[["X-Forwarded-Proto","https"]]):
            self.assertEqual(self.request(extra=extra)["status"],"403 Forbidden")
    def test_request_bound_proof(self):
        self.assertEqual(self.request("/session/exchange","POST",change=lambda o:o.update(request_sha256="0"*64))["status"],"403 Forbidden")
    def test_exchange_replay(self):
        self.login()
        self.assertEqual(self.request("/session/exchange","POST")["status"],"401 Unauthorized")
    def test_logout(self):
        c=self.login()
        value=c.split("=",1)[1];csrf=self.vault.sessions.lookup(value)["csrf"]
        r=self.request("/session/logout","POST",cookie=c,body=("csrf="+csrf).encode(),extra=[["Content-Type","application/x-www-form-urlencoded"]])
        self.assertEqual(r["status"],"303 See Other")
        self.assertEqual(self.request(cookie=c)["status"],"403 Forbidden")
    def test_staged_bundle_not_visible_until_anchor(self):
        c=self.login();self.clock+=61
        staged=self.stage(self.first)
        self.assertEqual(self.archive.current()[0],self.first)
        self.assertIn(b"STALE",self.request("/api/intelligence",cookie=c)["body"])
        self.archive.commit(staged,previous=self.first)
        self.assertEqual(self.archive.current()[0],staged)
        self.assertNotIn(b'"status": "STALE"',self.request("/api/intelligence",cookie=c)["body"])
    def test_interrupted_commit_retains_anchor(self):
        self.clock+=1;staged=self.stage(self.first)
        def interrupt():raise RuntimeError("synthetic interruption")
        with self.assertRaises(RuntimeError):self.archive.commit(staged,previous=self.first,before_pointer=interrupt)
        self.assertEqual(self.archive.current()[0],self.first)
    def test_failed_source_retains_evidence(self):
        self.clock+=61;self.publish(self.first,("FDA",))
        c=self.login();r=self.request("/api/intelligence",cookie=c)
        self.assertIn(b"retained=true",r["body"]);self.assertIn(b"ERROR",r["body"])
    def test_anchor_unavailable_never_falls_back(self):
        c=self.login();(self.anchor/"ANCHOR").unlink()
        r=self.request("/api/intelligence",cookie=c)
        self.assertEqual(r["status"],"503 Service Unavailable")
        self.assertNotIn(b"FDA_SUBMISSION",r["body"])
    def test_tampered_bundle_denied(self):
        c=self.login();path=self.evidence/("bundle-"+self.first.bundle_sha256+".json")
        path.write_bytes(b"{}")
        self.assertEqual(self.request("/api/intelligence",cookie=c)["status"],"503 Service Unavailable")
    def test_fixture_provenance_replay_denies_forgery(self):
        from phase6_fixtures import verify_origin
        receipts,_=make_receipts(dt.datetime.fromtimestamp(self.clock,dt.timezone.utc))
        r=receipts["FDA"];r["fixture_origin"]["report"]["events"][0]["evidence"]["secret"]="forged"
        with self.assertRaises(ValueError):verify_origin(r)
