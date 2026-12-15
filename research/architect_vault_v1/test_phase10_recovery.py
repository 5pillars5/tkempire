"""Synthetic, actual ES256 assertions and durable recovery regression."""
from contextlib import closing
import hashlib
import multiprocessing
import os
import signal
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
from phase10_recovery import ANCHOR, RecoveryJournal, Store, scope_for, grant
from phase10_pin import DurableSyntheticPin
from phase7_witness import signed, verify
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
        with closing(sqlite3.connect(path)) as db, db:db.execute("UPDATE records SET receipt=? WHERE seq=1",(b"{}",))
        with self.assertRaises(ValueError):self.open(self.pin)
    def test_clock_rollback_and_root_overlap(self):
        self.clock-=1
        with self.assertRaises(ValueError):self.open(self.pin)
        self.clock+=1
        with self.assertRaises(ValueError):self.open(self.pin,local="anchor")
    def test_duplicate_key_custody_denied(self):
        with self.assertRaises(ValueError):scope_for(self.verifier,self.epoch,self.admin.public_key(),self.admin.public_key(),self.authority.public_key(),self.anchor_key.public_key())

    # Phase 10B: only forked disposable synthetic children are killed.
    # The parent never acknowledges a receipt without signed CAS + fsync/readback.
    def _durable_holder(self,create=False):
        root=Path(self.tmp.name).resolve()/"external-pin"
        if create:root.mkdir(mode=0o700)
        holder=DurableSyntheticPin(root,self.scope,self.anchor_key.public_key(),
                                   forbidden_roots=list(self.paths.values()),create=create)
        if create:self._ack_known(holder,ZERO,self.pin)
        return holder

    def _anchor_receipt(self):
        path=self.paths["anchor"]/"phase10.sqlite"
        with closing(sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)) as db:
            return db.execute("SELECT anchor FROM records ORDER BY seq DESC LIMIT 1").fetchone()[0]

    def _ack_known(self,holder,prior,returned_pin):
        # Only for completed fixture setup calls whose exact returned pin is known.
        # Never used to infer a missing current pin after a crash.
        raw=self._anchor_receipt()
        self.assertEqual(digest(raw),returned_pin)
        self.assertEqual(holder.acknowledge(prior,raw)["pin"],returned_pin)

    def _process_boundary(self,holder,action,kill_at=None,expect_error=False):
        ctx=multiprocessing.get_context("fork")
        parent,child=ctx.Pipe(duplex=True)
        def entry():
            parent.close()
            def boundary(stage,raw):
                child.send(("boundary",stage,raw))
                if child.recv()!="ACK":raise RuntimeError("missing synthetic parent ACK")
                if stage=="after_anchor_commit":
                    child.send(("boundary","pin_acknowledged",raw))
                    if child.recv()!="ACK":raise RuntimeError("missing pin ACK")
            try:child.send(("result",action(boundary)))
            except Exception as exc:child.send(("error",type(exc).__name__,str(exc)))
            finally:child.close()
        proc=ctx.Process(target=entry)
        proc.start();child.close()
        try:
            self.assertNotEqual(proc.pid,os.getpid())
            for _ in range(12):
                self.assertTrue(parent.poll(20),"child boundary/result timeout")
                msg=parent.recv()
                if msg[0]=="boundary":
                    _,stage,raw=msg
                    if stage==kill_at:
                        proc.kill();proc.join(10)
                        self.assertEqual(proc.exitcode,-signal.SIGKILL)
                        print("PHASE10B_ACTUAL_SIGKILL_PASS boundary="+stage,flush=True)
                        return None
                    if stage=="after_anchor_commit":
                        prior=holder.read()["pin"]
                        self.assertEqual(holder.acknowledge(prior,raw)["pin"],digest(raw))
                    if stage in ("pin_acknowledged","after_local_commit"):
                        self.assertEqual(self._durable_holder().read()["pin"],digest(raw))
                    parent.send("ACK")
                    continue
                proc.join(10)
                self.assertEqual(proc.exitcode,0)
                self.assertIsNone(kill_at,"child exited before requested crash boundary")
                if expect_error:
                    self.assertEqual(msg[0],"error",msg)
                    self.assertEqual(msg[1],"ValueError",msg)
                    return msg[2]
                self.assertEqual(msg[0],"result",msg)
                return msg[1]
            self.fail("child boundary count exceeded")
        finally:
            if proc.is_alive():proc.kill();proc.join(10)
            parent.close();proc.close()

    def _fresh(self,holder,pin,local="local",restore=None,*,kill_at=None,expect_error=False):
        def action(boundary):
            journal=self.open(pin,local=local,restore=restore,boundary=boundary)
            return {"pin":journal.last_pin,"state":journal.snapshot(journal.last_pin)}
        return self._process_boundary(holder,action,kill_at,expect_error)

    def _replacement_child(self):
        holder=self._durable_holder(create=True)
        prior=self.pin;self.revoke("primary");self._ack_known(holder,prior,self.pin)
        prior=self.pin;h,o,p=self.replace();self._ack_known(holder,prior,self.pin)
        old=self.pin;response=self.response(o,self.backup);candidate=self.response(p,self.new)
        def action(boundary):
            journal=self.open(old)
            return journal.finish(old,self.headers,h,INTENT,response,candidate,boundary=boundary)
        return holder,old,action

    def _assert_replacement(self,s):
        old=self.j.device(bytes(self.primary[1]).hex())
        new=self.j.device(bytes(self.new[1]).hex())
        self.assertIn(old["id"],s["ids"]);self.assertIn(old["key"],s["keys"])
        self.assertEqual(s["devices"]["primary"]["id"],new["id"])
        self.assertFalse(s["devices"]["primary"]["revoked"])
        self.assertEqual(s["devices"]["primary"]["counter"],1)
        self.assertEqual(s["devices"]["backup"]["counter"],1)
        self.assertIsNone(s["pending"])
        self.assertGreaterEqual(s["revision"],3)

    def test_phase10b_sigkill_before_anchor_commit(self):
        holder,old,action=self._replacement_child()
        self._process_boundary(holder,action,"before_anchor_commit")
        self.assertEqual(self._durable_holder().read()["pin"],old)
        s=self._fresh(holder,old)["state"]
        self.assertTrue(s["devices"]["primary"]["revoked"])
        self.assertIsNotNone(s["pending"])
        result=self._process_boundary(holder,action)
        self.assertTrue(result["accepted"])
        current=self._durable_holder().read()["pin"];self.assertEqual(result["pin"],current)
        self._assert_replacement(self._fresh(holder,current)["state"])
        self._fresh(holder,old,expect_error=True)

    def test_phase10b_sigkill_anchor_committed_pin_not_acknowledged(self):
        holder,old,action=self._replacement_child()
        self._process_boundary(holder,action,"after_anchor_commit")
        self.assertEqual(self._durable_holder().read()["pin"],old)
        self._fresh(holder,old,expect_error=True)
        self._fresh(holder,old,local="scratch",restore=self.restore_grants(old),expect_error=True)
        self.assertEqual(list(self.paths["scratch"].iterdir()),[])
        print("PHASE10B_MISSING_CURRENT_PIN_HOLD_PASS",flush=True)

    def test_phase10b_sigkill_pin_acknowledged_before_local_commit(self):
        holder,old,action=self._replacement_child()
        self._process_boundary(holder,action,"pin_acknowledged")
        current=self._durable_holder().read()["pin"];self.assertNotEqual(current,old)
        self._fresh(holder,old,expect_error=True)
        self._fresh(holder,current,expect_error=True)
        recovered=self._fresh(holder,current,local="scratch",restore=self.restore_grants(current))
        self.assertEqual(recovered["pin"],self._durable_holder().read()["pin"])
        self.assertNotEqual(recovered["pin"],current)
        self._assert_replacement(recovered["state"])
        self._fresh(holder,current,local="scratch",expect_error=True)
        print("PHASE10B_FRESH_PROCESS_RECOVERY_PASS",flush=True)

    def test_phase10b_sigkill_local_commit_before_caller_ack(self):
        holder,old,action=self._replacement_child()
        self._process_boundary(holder,action,"after_local_commit")
        current=self._durable_holder().read()["pin"];self.assertNotEqual(current,old)
        self._assert_replacement(self._fresh(holder,current)["state"])
        self._fresh(holder,old,expect_error=True)

    def test_phase10b_sigkill_during_fresh_recovery(self):
        holder,old,action=self._replacement_child()
        self._process_boundary(holder,action,"pin_acknowledged")
        current=self._durable_holder().read()["pin"]
        self._fresh(holder,current,local="scratch",restore=self.restore_grants(current),
                    kill_at="pin_acknowledged")
        newest=self._durable_holder().read()["pin"];self.assertNotEqual(current,newest)
        self._fresh(holder,newest,local="scratch",expect_error=True)
        self.paths["scratch2"]=Path(self.tmp.name).resolve()/"scratch2"
        self.paths["scratch2"].mkdir(mode=0o700)
        grants=self.grants("RECOVER",newest,{"destination":digest(str(self.paths["scratch2"]).encode())})
        recovered=self._fresh(holder,newest,local="scratch2",restore=grants)
        self._assert_replacement(recovered["state"])
        self.assertEqual(recovered["pin"],self._durable_holder().read()["pin"])
        self.assertGreaterEqual(recovered["state"]["revision"],5)

    def test_phase10b_sigkill_emergency_revocation_retained(self):
        holder=self._durable_holder(create=True)
        prior=self.pin;h,o,_=self.begin();self._ack_known(holder,prior,self.pin)
        old=self.pin;authorization=self.grants("REVOKE",old,{"role":"ALL"})[0]
        def revoke(boundary):
            return self.open(old).revoke(old,"ALL",authorization,boundary=boundary)
        self._process_boundary(holder,revoke,"pin_acknowledged")
        current=self._durable_holder().read()["pin"]
        result=self._fresh(holder,current,local="scratch",restore=self.restore_grants(current))
        s=result["state"];self.assertIsNone(s["pending"])
        self.assertTrue(all(d["revoked"] for d in s["devices"].values()))
        for role in ("primary","backup"):
            def attempt(boundary):
                return self.open(result["pin"],local="scratch").begin(result["pin"],self.headers,role,INTENT)
            self._process_boundary(holder,attempt,expect_error=True)
        print("PHASE10B_EMERGENCY_REVOCATION_RECOVERY_PASS",flush=True)

    def test_phase10b_durable_pin_rejects_stale_forged_missing(self):
        holder=self._durable_holder(create=True)
        old=holder.read();raw=self._anchor_receipt()
        with self.assertRaises(ValueError):holder.acknowledge(old["pin"],raw)
        with self.assertRaises(ValueError):holder.acknowledge(ZERO,raw)
        body=verify(ANCHOR,raw,self.anchor_key.public_key())
        body.update(seq=old["sequence"]+1,previous=old["pin"])
        with self.assertRaises(ValueError):
            holder.acknowledge(old["pin"],signed(ANCHOR,body,self.admin))
        body["scope"]="a"*64
        with self.assertRaises(ValueError):
            holder.acknowledge(old["pin"],signed(ANCHOR,body,self.anchor_key))
        self.assertEqual(self._durable_holder().read(),old)
        (holder.root/"pin.json").unlink()
        with self.assertRaises(ValueError):self._durable_holder()
        with self.assertRaises(ValueError):
            DurableSyntheticPin(holder.root,self.scope,self.anchor_key.public_key(),
                                forbidden_roots=list(self.paths.values()),create=True)

    def test_phase10b_sqlite_initialization_closes_connection(self):
        from unittest.mock import patch
        opened=[];connect=sqlite3.connect
        def track(*args,**kwargs):
            db=connect(*args,**kwargs);opened.append(db);return db
        with patch("phase10_recovery.sqlite3.connect",side_effect=track):
            store=Store(self.paths["scratch"],self.scope,True)
            with store.connect() as db:self.assertEqual(store.rows(db),[])
        self.assertEqual(len(opened),2)
        for db in opened:
            with self.assertRaises(sqlite3.ProgrammingError):db.execute("SELECT 1")
