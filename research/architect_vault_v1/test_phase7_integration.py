"""Composed synthetic service tests; no actual gateway or enrollment."""
import datetime as dt
import os
from pathlib import Path
import secrets
import tempfile
import time
import unittest
import signal
import subprocess
import sys
import json
from cryptography.hazmat.primitives import serialization
from unittest import mock
import jwt
from cryptography.hazmat.primitives.asymmetric import ec,rsa,ed25519
from fido2.cose import ES256
from fido2.webauthn import AttestedCredentialData
import test_phase7_webauthn as webauthn_fixture
from test_phase7_webauthn import RP
from test_access_jwt import jwk,ISS,AUD,OWNER,EMAIL,POLICY
from access_jwt import AccessJWTVerifier,KeyCache
from cloudflare_adapter import OwnerAdapter
from phase7_credentials import CredentialState,DurableCeremony,revoke_grant,enrollment_scope
from phase7_auth_anchor import AuthAuthority,AuthGuard
from phase7_service import DualArchive,IntegratedService,FixturePolicy
from phase7_witness import Trust,History,Witness,Floor,Reader
from phase6_run import sign_run
from phase6_archive import ArchiveProjection
from ingress import IngressBoundVault
from replay import DurableReplay
from private_spool import canonical,digest
from signed_archive import ZERO

EPOCH="synthetic-phase7-integrated-epoch"
class IntegratedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rsa=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        for name in ("web","repo","credential","witness","floor","replay","auth-authority"):
            (self.root/name).mkdir(mode=0o700)
        self.bounds=[self.root/"web",self.root/"repo"]
        self.now=int(time.time());self.t=self.now
        self.clock=lambda:self.t
        self.auth=ec.generate_private_key(ec.SECP256R1())
        self.cred=AttestedCredentialData.create(bytes(16),b"fixture-owner",ES256.from_cryptography_key(self.auth.public_key()))
        self.owner,self.writer,self.wkey,self.fkey=[ed25519.Ed25519PrivateKey.generate() for _ in range(4)]
        self.adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,policy_digest=POLICY,gateway_issuer="fixture-gateway")
        self.keys={"keys":[jwk(self.rsa,"fixture")]}
        self.verifier=AccessJWTVerifier(adapter=self.adapter,keys=KeyCache(ISS,lambda _:canonical(self.keys),ttl=30,min_refresh=5),clock=self.clock)
        self.trust=Trust("fixture-vault",EPOCH,self.owner.public_key(),self.wkey.public_key())
        self.wh=History(self.root/"witness",role="witness",vault="fixture-vault",epoch=EPOCH,create=True)
        self.fh=History(self.root/"floor",role="floor",vault="fixture-vault",epoch=EPOCH,create=True)
        self.w=Witness(self.wh,self.trust,self.writer.public_key(),self.wkey)
        self.f=Floor(self.fh,self.trust,self.fkey)
        self.raw=sign_run(self.writer,epoch=EPOCH,previous=None,previous_raw=None,now=dt.datetime.fromtimestamp(self.t,dt.timezone.utc))
        self.receipt=self.w.advance(self.raw,expected=ZERO,now=self.t);self.f.retain(self.receipt)
        self.a=self.trust.receipt(self.receipt)[0]
        self.bundles={digest(self.raw):self.raw}
        self.authkey=ed25519.Ed25519PrivateKey.generate()
        self.authscope=digest(canonical(enrollment_scope(self.verifier,self.owner.public_key(),EPOCH,digest(bytes(self.cred)))))
        self.authority=self.open_authority(create=True)
        self.state=self.open_state(create=True)
        self.service=self.open_service()
        self.token=self.mint()
    def mint(self,**kw):
        c={"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,"iat":self.now-1,"nbf":self.now-1,"exp":self.now+180,"type":"app"}
        c.update(kw)
        return jwt.encode(c,self.rsa,algorithm="RS256",headers={"kid":"fixture","typ":"JWT"})
    def open_authority(self,create=False):
        return AuthAuthority(self.root/"auth-authority",forbidden_roots=self.bounds+[self.root/"credential"],
            scope=self.authscope,owner_public=self.owner.public_key(),private=self.authkey,create=create)
    def open_state(self,create=False):
        guard=AuthGuard(scope=self.authscope,owner_public=self.owner.public_key(),public=self.authkey.public_key(),
            latest=self.authority.latest,advance=self.authority.advance,clock=self.clock)
        return CredentialState(self.root/"credential",forbidden_roots=self.bounds,verifier=self.verifier,
            owner_public=self.owner.public_key(),epoch=EPOCH,credential_sha256=digest(bytes(self.cred)),
            guard=guard,credential=self.cred if create else None,create=create)
    def open_service(self):
        self.reader=Reader(self.trust,self.writer.public_key(),self.fkey.public_key(),self.clock)
        self.archive=DualArchive(self.reader,self.w.latest,self.f.latest,self.bundles.__getitem__)
        store=ArchiveProjection(self.archive,self.clock,max_age=60)
        vault=IngressBoundVault(host=RP,issuer="fixture-gateway",owner_subject=OWNER,key=secrets.token_bytes(32),
            store=store,clock=self.clock,replay=DurableReplay(self.root/"replay",self.bounds))
        return IntegratedService(vault=vault,ceremony=DurableCeremony(self.state),policy=FixturePolicy(POLICY,"https://"+RP))
    def headers(self,token=None,cookie=None,post=False):
        h=[["Host",RP],["Cf-Access-Jwt-Assertion",token or self.token]]
        if post:h.append(["Origin","https://"+RP])
        if cookie:h.append(["Cookie",cookie])
        return h
    def response(self,options,**kw):
        return webauthn_fixture.WebAuthnTests.response(self,options,**kw)
    def begin(self):return self.service.begin(self.headers(post=True))
    def login(self,count=1):
        h,i,o=self.begin()
        r=self.service.exchange(self.headers(post=True),h,i,self.response(o,counter=count))
        self.assertEqual(r["status"],"303 See Other",r)
        return r["headers"]["Set-Cookie"].split(";")[0]
    def read(self,cookie,**kw):return self.service.request("GET","/api/intelligence",self.headers(cookie=cookie,**kw))
    def advance(self,retain=True):
        self.t+=1
        raw=sign_run(self.writer,epoch=EPOCH,previous=self.a,previous_raw=self.raw,now=dt.datetime.fromtimestamp(self.t,dt.timezone.utc))
        receipt=self.w.advance(raw,expected=digest(self.receipt),now=self.t)
        self.bundles[digest(raw)]=raw
        if retain:self.f.retain(receipt)
        return raw,receipt
    def test_composed_owner_read_no_private_payload(self):
        r=self.read(self.login())
        self.assertEqual(r["status"],"200 OK")
        self.assertIn(b"FDA approvals",r["body"])
        self.assertIn("no-store",r["headers"]["Cache-Control"])
        for field in (b"fixture_origin",b"run_journal",b"payload_sha256",b"0000001234",b"signature"):
            self.assertNotIn(field,r["body"])
    def test_no_jwt_only_or_forged_session(self):
        with mock.patch.object(self.archive,"current",side_effect=AssertionError("must not read")) as read:
            for c in (None,"__Host-architect_session="+secrets.token_urlsafe(32)):
                self.assertEqual(self.read(c)["status"],"403 Forbidden")
            h,i,o=self.begin()
            self.assertEqual(self.service.exchange(self.headers(post=True),h,i,{"mfa_verified":True})["status"],"403 Forbidden")
            self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o))["status"],"403 Forbidden")
            read.assert_not_called()
    def test_restart_preserves_counter_and_consumed_challenge(self):
        h,i,o=self.begin()
        r=self.service.exchange(self.headers(post=True),h,i,self.response(o))
        self.assertEqual(r["status"],"303 See Other")
        cookie=r["headers"]["Set-Cookie"].split(";")[0]
        self.state=self.open_state();self.service=self.open_service()
        self.assertEqual(self.state.snapshot()[0],1)
        self.assertEqual(self.read(cookie)["status"],"403 Forbidden")
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o))["status"],"403 Forbidden")
        h,i,o=self.begin()
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o,counter=1))["status"],"403 Forbidden")
        self.assertEqual(self.read(self.login(2))["status"],"200 OK")
    def test_pending_challenge_survives_restart_once(self):
        h,i,o=self.begin()
        self.state=self.open_state();self.service=self.open_service()
        r=self.service.exchange(self.headers(post=True),h,i,self.response(o))
        self.assertEqual(r["status"],"303 See Other")
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o,counter=2))["status"],"403 Forbidden")
    def test_dual_disagreement_blocks_authenticated_data(self):
        c=self.login()
        raw,r=self.advance(False)
        denied=self.read(c)
        self.assertEqual(denied["status"],"503 Service Unavailable")
        self.assertNotIn(b"FDA approvals",denied["body"])
        self.f.retain(r)
        self.assertEqual(self.read(c)["status"],"200 OK")
    def test_exact_bundle_unavailable_or_rollback_denied(self):
        c=self.login()
        raw,r=self.advance()
        del self.bundles[digest(raw)]
        self.assertEqual(self.read(c)["status"],"503 Service Unavailable")
        self.bundles[digest(raw)]=self.raw
        self.assertEqual(self.read(c)["status"],"503 Service Unavailable")
    def test_owner_signed_revocation_invalidates_active_and_pending(self):
        c=self.login()
        h,i,o=self.begin()
        with self.assertRaises(ValueError):self.state.revoke(revoke_grant(self.writer,self.state,self.t))
        self.state.revoke(revoke_grant(self.owner,self.state,self.t))
        self.assertEqual(self.read(c)["status"],"403 Forbidden")
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o,counter=2))["status"],"403 Forbidden")
        self.state=self.open_state();self.service=self.open_service()
        self.assertEqual(self.state.snapshot()[:3],(1,2,1))
        with self.assertRaises(ValueError):self.begin()
    def test_token_rotation_and_duplicate_headers(self):
        c=self.login()
        self.assertEqual(self.read(c,token=self.mint(identity_nonce="new"))["status"],"403 Forbidden")
        h=self.headers(cookie=c)+[["X-Vault-Assertion","invented"]]
        self.assertEqual(self.service.request("GET","/api/intelligence",h)["status"],"403 Forbidden")
        h=self.headers(cookie=c)+[["Cf-Access-Jwt-Assertion",self.token]]
        self.assertEqual(self.service.request("GET","/api/intelligence",h)["status"],"403 Forbidden")
    def test_durable_clock_rollback(self):
        self.login()
        self.state=self.open_state();self.service=self.open_service()
        self.t-=1
        with self.assertRaises(ValueError):self.begin()
    def test_revoked_upstream_key_denies_after_refresh(self):
        c=self.login()
        self.keys={"keys":[jwk(rsa.generate_private_key(public_exponent=65537,key_size=2048),"replacement")]}
        self.t+=31
        self.assertEqual(self.read(c)["status"],"403 Forbidden")
    def test_missing_database_never_reenrolls(self):
        self.state.path.unlink()
        with self.assertRaises((OSError,ValueError)):self.open_state()
    def test_stale_data_explicit_not_fresh(self):
        c=self.login();self.t+=61
        r=self.read(c)
        self.assertEqual(r["status"],"200 OK")
        self.assertIn(b"STALE",r["body"])

    def test_rollback_counter_and_consumed_challenge_denied(self):
        h,i,o=self.begin()
        old=self.state.path.read_bytes()
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o))["status"],"303 See Other")
        self.state.path.write_bytes(old)
        self.state=self.open_state()
        self.service=self.open_service()
        with self.assertRaises(ValueError):self.state.snapshot()
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o))["status"],"403 Forbidden")
        self.state.recover()
        self.assertEqual(self.state.snapshot()[0],1)
        self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o))["status"],"403 Forbidden")
        self.assertEqual(self.read(self.login(2))["status"],"200 OK")
    def test_rollback_revocation_requires_signed_recovery(self):
        c=self.login()
        old=self.state.path.read_bytes()
        self.state.revoke(revoke_grant(self.owner,self.state,self.t))
        self.state.path.write_bytes(old)
        self.assertEqual(self.read(c)["status"],"403 Forbidden")
        self.state=self.open_state()
        self.state.recover()
        self.assertEqual(self.state.snapshot()[:3],(1,2,1))
        self.assertEqual(self.read(c)["status"],"403 Forbidden")
        with self.assertRaises(ValueError):self.begin()
    def test_independent_authority_missing_or_stale_denies(self):
        c=self.login()
        original=self.authority.path.read_bytes()
        self.login(2)
        self.authority.path.write_bytes(original)
        self.assertEqual(self.read(c)["status"],"403 Forbidden")
        with self.assertRaises(ValueError):self.state.recover()
        self.authority.path.unlink()
        self.assertEqual(self.read(c)["status"],"403 Forbidden")
    def test_actual_credential_process_crashes(self):
        # A child opens the same private local DBs and receives only synthetic
        # fixture keys. SIGKILL happens at each real transaction boundary.
        for boundary,expected in (("before_authority",0),("after_authority",1),("before_local",2),("after_local",3)):
            h,i,o=self.begin()
            counter=self.state.snapshot()[0]+1
            data={"root":str(self.root),"scope":self.authscope,"epoch":EPOCH,
                  "credential_sha":digest(bytes(self.cred)),"clock":self.t,
                  "owner":self.owner.public_key().public_bytes_raw().hex(),
                  "authority":self.authkey.private_bytes_raw().hex(),
                  "jwks":self.keys,"headers":self.headers(post=True),"handle":h,"intent":i,
                  "response":self.response(o,counter=counter),"boundary":boundary}
            child=self.root/"child.json"
            fd=os.open(child,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
            with os.fdopen(fd,"wb") as f:f.write(canonical(data))
            run=subprocess.run([sys.executable,"-B",str(Path(__file__).with_name("phase7_auth_crash_probe.py")),str(child)],
                               capture_output=True,timeout=30)
            self.assertEqual(run.returncode,-signal.SIGKILL,run.stderr.decode()[-2000:])
            child.unlink()
            self.authority=self.open_authority()
            self.state=self.open_state()
            self.service=self.open_service()
            if boundary in ("after_authority","before_local"):
                with self.assertRaises(ValueError):self.state.snapshot()
                self.state.recover()
            self.assertEqual(self.state.snapshot()[0],counter-1 if boundary=="before_authority" else counter)
            self.assertEqual(self.service.exchange(self.headers(post=True),h,i,self.response(o,counter=counter))["status"],"403 Forbidden")
        self.assertEqual(self.read(self.login(self.state.snapshot()[0]+1))["status"],"200 OK")
