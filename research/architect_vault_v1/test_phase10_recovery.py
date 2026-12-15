"""Synthetic, actual ES256 assertions and durable recovery regression."""
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import struct
import tempfile
import time
import unittest
import jwt
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec,rsa,ed25519
from fido2.cose import ES256
from fido2.webauthn import AttestedCredentialData
from access_jwt import AccessJWTVerifier,KeyCache
from cloudflare_adapter import OwnerAdapter
from private_spool import canonical,digest,ZERO
from phase10_recovery import RecoveryJournal,scope_for,grant
from test_access_jwt import jwk,ISS,AUD,OWNER,EMAIL,POLICY
from test_phase7_webauthn import b64,RP,INTENT

class RecoveryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):cls.rsa=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        root=Path(self.tmp.name).resolve()
        self.paths={n:root/n for n in ("local","anchor","scratch","public","engine")}
        for p in self.paths.values():p.mkdir(mode=0o700)
        self.clock=int(time.time());self.epoch="phase10-synthetic-owner-epoch"
        self.admin,self.recovery,self.authority,self.anchor_key=[ed25519.Ed25519PrivateKey.generate() for _ in range(4)]
        self.adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,policy_digest=POLICY,gateway_issuer="fixture-gateway")
        self.verifier=AccessJWTVerifier(adapter=self.adapter,keys=KeyCache(ISS,lambda _:canonical({"keys":[jwk(self.rsa,"fixture")]})),clock=lambda:self.clock)
        self.headers=self.token()
        self.primary=self.device(b"primary");self.backup=self.device(b"backup");self.new=self.device(b"replacement")
        self.scope=scope_for(self.verifier,self.epoch,self.admin.public_key(),self.recovery.public_key(),self.authority.public_key(),self.anchor_key.public_key())
        detail={"primary":bytes(self.primary[1]).hex(),"backup":bytes(self.backup[1]).hex()}
        self.j=self.open(ZERO,bootstrap=self.grants("BOOTSTRAP",ZERO,detail))
        self.pin=self.j.last_pin
    def token(self,**kw):
        c={"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,"iat":self.clock-1,"nbf":self.clock-1,"exp":self.clock+180,"type":"app"};c.update(kw)
        return [["Cf-Access-Jwt-Assertion",jwt.encode(c,self.rsa,algorithm="RS256",headers={"kid":"fixture","typ":"JWT"})]]
    def device(self,identifier,key=None):
        k=key or ec.generate_private_key(ec.SECP256R1())
        return k,AttestedCredentialData.create(bytes(16),identifier,ES256.from_cryptography_key(k.public_key()))
    def grants(self,action,pin,detail,ttl=60):
        return tuple(grant(k,self.scope,action,pin,detail,self.clock,ttl) for k in (self.admin,self.recovery))
    def open(self,pin,local="local",**kw):
        return RecoveryJournal(self.paths[local],self.paths["anchor"],forbidden_roots=[self.paths["public"],self.paths["engine"]],verifier=self.verifier,epoch=self.epoch,admin=self.admin.public_key(),recovery=self.recovery.public_key(),authority=self.authority,anchor_key=self.anchor_key,expected=pin,**kw)
    def response(self,options,device,counter=1,flags=5,origin=None):
        key,c=device;data=canonical({"type":"webauthn.get","challenge":b64(options.public_key.challenge),"origin":origin or "https://"+RP,"crossOrigin":False})
        a=hashlib.sha256(RP.encode()).digest()+bytes([flags])+struct.pack(">I",counter)
        sig=key.sign(a+hashlib.sha256(data).digest(),ec.ECDSA(hashes.SHA256()))
        cid=b64(c.credential_id)
        return {"id":cid,"rawId":cid,"type":"public-key","response":{"clientDataJSON":b64(data),"authenticatorData":b64(a),"signature":b64(sig)}}
    def begin(self,role="primary",**kw):
        self.pin,h,o,p=self.j.begin(self.pin,self.headers,role,INTENT,**kw)
        return h,o,p
    def finish(self,h,o,device=None,counter=1,second=None,headers=None,intent=INTENT,flags=5):
        r=self.j.finish(self.pin,headers or self.headers,h,intent,self.response(o,device or self.primary,counter,flags),second)
        self.pin=r["pin"];return r
    def login(self,role,device,counter=1):
        h,o,_=self.begin(role);return self.finish(h,o,device,counter)
    def replace(self,target="primary",device=None,ttl=60):
        d=device or self.new;survivor="backup" if target=="primary" else "primary"
        detail={"role":target,"credential":bytes(d[1]).hex()}
        return self.begin(survivor,target=target,candidate=d[1],grants=self.grants("REPLACE",self.pin,detail,ttl))
    def revoke(self,role):
        g=self.grants("REVOKE",self.pin,{"role":role})[0];self.pin=self.j.revoke(self.pin,role,g)
    def restore_grants(self,pin):
        return self.grants("RECOVER",pin,{"destination":digest(str(self.paths["scratch"]).encode())})
    def test_primary_and_backup_independent_counters(self):
        self.assertTrue(self.login("primary",self.primary)["accepted"]);self.assertTrue(self.login("backup",self.backup)["accepted"])
        self.j=self.open(self.pin);s=self.j.snapshot(self.pin);self.assertEqual([s["devices"][r]["counter"] for r in ("primary","backup")],[1,1])
    def test_counter_replay_denied_and_consumed(self):
        self.login("primary",self.primary);h,o,_=self.begin();self.assertFalse(self.finish(h,o)["accepted"])
        with self.assertRaises(ValueError):self.j.finish(self.pin,self.headers,h,INTENT,self.response(o,self.primary,2))
        self.assertTrue(self.login("primary",self.primary,2)["accepted"])
    def test_wrong_owner_token_intent_and_uv(self):
        h,o,_=self.begin();self.assertFalse(self.finish(h,o,headers=self.token(sub="other"))["accepted"])
        h,o,_=self.begin();self.assertFalse(self.finish(h,o,intent="b"*64)["accepted"])
        h,o,_=self.begin();self.assertFalse(self.finish(h,o,flags=1)["accepted"])
        h,o,_=self.begin();self.assertFalse(self.finish(h,o,device=self.backup)["accepted"])
    def test_replacement_proves_survivor_and_candidate(self):
        self.login("primary",self.primary);h,o,p=self.replace()
        r=self.finish(h,o,self.backup,second=self.response(p,self.new));self.assertTrue(r["accepted"]);self.assertEqual(r["kind"],"REPLACE")
        h,o,_=self.begin();self.assertFalse(self.finish(h,o,self.primary,2)["accepted"])
        self.assertTrue(self.login("primary",self.new,2)["accepted"])
        self.assertTrue(self.login("backup",self.backup,2)["accepted"])
    def test_lost_primary_revoke_then_replace(self):
        self.revoke("primary")
        with self.assertRaises(ValueError):self.begin()
        h,o,p=self.replace();self.assertTrue(self.finish(h,o,self.backup,second=self.response(p,self.new))["accepted"])
        self.assertTrue(self.login("primary",self.new,2)["accepted"])
    def test_wrong_candidate_or_survivor_denied(self):
        h,o,p=self.replace();self.assertFalse(self.finish(h,o,self.backup,second=self.response(p,self.primary))["accepted"])
        h,o,p=self.replace();self.assertFalse(self.finish(h,o,self.primary,second=self.response(p,self.new))["accepted"])
        self.assertTrue(self.login("primary",self.primary)["accepted"])
    def test_two_distinct_grants_and_stale_grant_denied(self):
        detail={"role":"primary","credential":bytes(self.new[1]).hex()};gs=self.grants("REPLACE",self.pin,detail)
        with self.assertRaises(ValueError):self.begin("backup",target="primary",candidate=self.new[1],grants=[gs[0],gs[0]])
        self.login("primary",self.primary)
        with self.assertRaises(ValueError):self.begin("backup",target="primary",candidate=self.new[1],grants=gs)
    def test_grant_expiry_consumes_replacement(self):
        h,o,p=self.replace(ttl=2);self.clock+=2
        self.assertFalse(self.finish(h,o,self.backup,second=self.response(p,self.new))["accepted"])
        self.assertTrue(self.login("primary",self.primary)["accepted"])
    def test_reuse_old_id_or_public_key_denied(self):
        h,o,p=self.replace();self.finish(h,o,self.backup,second=self.response(p,self.new))
        for d in (self.primary,self.device(b"other-id",self.primary[0]),self.device(b"primary")):
            with self.assertRaises(ValueError):self.replace(device=d)
    def test_emergency_lock_invalidates_pending_and_both_devices(self):
        h,o,_=self.begin();self.revoke("ALL")
        with self.assertRaises(ValueError):self.j.finish(self.pin,self.headers,h,INTENT,self.response(o,self.primary))
        for role in ("primary","backup"):
            with self.assertRaises(ValueError):self.begin(role)
        with self.assertRaises(ValueError):self.replace()
    def test_stale_pin_and_joint_rollback_denied(self):
        old=self.pin;copies={}
        for name in ("local","anchor"):
            src=self.paths[name]/"phase10.sqlite";copies[name]=src.read_bytes()
        self.login("primary",self.primary);current=self.pin
        with self.assertRaises(ValueError):self.open(old)
        for name,data in copies.items():(self.paths[name]/"phase10.sqlite").write_bytes(data)
        with self.assertRaises(ValueError):self.open(current)
    def test_anchor_ahead_crash_recovery_fresh_scratch(self):
        h,o,_=self.begin();old=self.pin;retained=[]
        def crash(pin):
            retained.append(pin);raise RuntimeError("synthetic interruption after anchor commit")
        with self.assertRaises(RuntimeError):self.j.finish(old,self.headers,h,INTENT,self.response(o,self.primary),after_anchor=crash)
        self.assertEqual(len(retained),1)
        for p in (old,retained[0]):
            with self.assertRaises(ValueError):self.open(p)
        self.j=self.open(retained[0],local="scratch",restore=self.restore_grants(retained[0]));self.pin=self.j.last_pin
        self.assertEqual(self.j.snapshot(self.pin)["devices"]["primary"]["counter"],1)
        self.assertFalse(self.login("primary",self.primary)["accepted"])
        self.assertTrue(self.login("primary",self.primary,2)["accepted"])
    def test_restore_grant_wrong_pin_or_destination_denied(self):
        old=self.pin;self.login("primary",self.primary)
        with self.assertRaises(ValueError):self.open(old,local="scratch",restore=self.restore_grants(old))
        bad=self.grants("RECOVER",self.pin,{"destination":"a"*64})
        with self.assertRaises(ValueError):self.open(self.pin,local="scratch",restore=bad)
        self.assertEqual(list(self.paths["scratch"].iterdir()),[])
    def test_restore_invalidates_pending_and_preserves_revocation(self):
        self.revoke("primary");h,o,_=self.begin("backup");old=self.pin
        self.j=self.open(old,local="scratch",restore=self.restore_grants(old));self.pin=self.j.last_pin
        with self.assertRaises(ValueError):self.j.finish(self.pin,self.headers,h,INTENT,self.response(o,self.backup))
        with self.assertRaises(ValueError):self.begin("primary")
        self.assertTrue(self.login("backup",self.backup)["accepted"])
    def test_signed_chain_tamper_and_missing_anchor_denied(self):
        path=self.paths["anchor"]/"phase10.sqlite"
        with sqlite3.connect(path) as db:db.execute("UPDATE records SET receipt=? WHERE seq=1",(b"{}",))
        with self.assertRaises(ValueError):self.open(self.pin)
    def test_clock_rollback_and_root_overlap(self):
        self.clock-=1
        with self.assertRaises(ValueError):self.open(self.pin)
        self.clock+=1
        with self.assertRaises(ValueError):self.open(self.pin,local="anchor")
    def test_duplicate_key_custody_denied(self):
        with self.assertRaises(ValueError):scope_for(self.verifier,self.epoch,self.admin.public_key(),self.admin.public_key(),self.authority.public_key(),self.anchor_key.public_key())
