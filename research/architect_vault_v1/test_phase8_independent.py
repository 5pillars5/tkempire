"""Actual loopback TLS and cross-language independent floor fixtures."""
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import threading
import unittest
from unittest.mock import patch
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import test_phase7_retention as fx
from private_spool import canonical,digest,strict_json
from phase7_auth_anchor import AuthGuard
from phase7_witness import nonce,signed,kid
from phase8_transport import (fixture_certificates,contexts,Nonces,Server,Client,
    RemoteAuth,RemoteWitness,auth_handlers,witness_handlers,REQUEST,header_for,check_request)
from phase8_checkpoint import (NativeProjection,config,FloorClient,DurablePin,BoundFloor,
    GuardedAuth,GuardedWitness,PublishedAuth,PublishedWitness,REQUEST as FLOOR_REQUEST,PROJECTION,LIMITS)
from phase8_monitor import Monitor,Policy,inspect
from phase7_capacity import StoragePolicy,MIB

class Bridge:
    def __init__(self,path,cfg,key,clock):
        self.path,self.cfg,self.key,self.clock=path,cfg,key,clock
        self.available=True
        self.invoke("create")
    def invoke(self,action,raw=None):
        if not self.available:raise ValueError("fixture floor unavailable")
        obj={"action":action,"db":str(self.path),"config":self.cfg}
        if action=="request":
            obj.update(request=raw.decode(),now=self.clock(),floor_private=self.key.private_bytes(
                serialization.Encoding.DER,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()).hex())
        r=subprocess.run(["node",str(Path(__file__).with_name("phase8_floor_fixture.mjs"))],input=canonical(obj),
                         capture_output=True,timeout=4,check=True)
        x=strict_json(r.stdout)
        if not x["ok"]:raise ValueError(x["error"])
        return x
    def send(self,raw):return self.invoke("request",raw)["response"].encode()

class Phase8Tests(unittest.TestCase):
    def setUp(self):
        self.f=fx.RetentionTests("test_authentication_capacity_beyond_4096")
        self.f.setUp();self.addCleanup(self.f.doCleanups)
        self.root=self.f.root
        self.f.start_auth()
        self.rpc_client,self.rpc_server=[Ed25519PrivateKey.generate() for _ in range(2)]
        self.tlsroot=self.root/"tls";self.tlsroot.mkdir(mode=0o700)
        self.certs=fixture_certificates(self.tlsroot)
        self.nroot=self.root/"nonces";self.nroot.mkdir(mode=0o700)
        self.clock=lambda:self.f.now
        self.serial=0
    def server(self,handlers=None,role="auth",scope=fx.SCOPE,ledger=None):
        self.serial+=1
        if ledger is None:
            ledger=Nonces(self.nroot/("ledger-"+str(self.serial)),scope=scope,role=role,client_public=self.rpc_client.public_key(),create=True)
        sc,_=contexts(self.certs)
        return Server(context=sc,client_pin=self.certs["client"]["pin"],scope=scope,role=role,client_public=self.rpc_client.public_key(),
                      server_key=self.rpc_server,ledger=ledger,clock=self.clock,handlers=handlers or auth_handlers(self.f.auth))
    def client(self,server,*,certificate="client",private=None,server_pin=None):
        _,ctx=contexts(self.certs,client=certificate)
        return Client(context=ctx,address=server.address,server_pin=server_pin or self.certs["server"]["pin"],
            scope=server.scope,role=server.role,private=private or self.rpc_client,server_public=self.rpc_server.public_key(),clock=self.clock)
    def floor(self,role="auth",limits=None):
        self.serial+=1
        projector,publisher,reader,signer=[Ed25519PrivateKey.generate() for _ in range(4)]
        scope=fx.SCOPE if role=="auth" else digest(canonical(["intelligence",fx.VAULT,fx.EPOCH]))
        p=NativeProjection(role=role,scope=scope,projector_public=projector.public_key(),
            owner_public=self.f.owner.public_key(),auth_public=self.f.authkey.public_key(),trust=self.f.trust)
        cfg=config(p,publisher=publisher.public_key(),reader=reader.public_key(),floor=signer.public_key(),limits=limits)
        d=self.root/("floor-fixture-"+str(self.serial));d.mkdir(mode=0o700)
        bridge=Bridge(d/"floor.sqlite",cfg,signer,self.clock)
        pub=FloorClient(projection=p,cfg=cfg,private=publisher,floor_public=signer.public_key(),send=bridge.send,clock=self.clock)
        rd=FloorClient(projection=p,cfg=cfg,private=reader,floor_public=signer.public_key(),send=bridge.send,clock=self.clock)
        raw=self.f.auth_receipt if role=="auth" else self.f.r
        initial=p.sign(raw,projector);pub.request(initial)
        pin=DurablePin(d/"pin.sqlite",p,signer.public_key(),initial=initial,create=True)
        return p,cfg,bridge,pub,rd,pin,projector
    def test_actual_mtls_auth_authority_roundtrip(self):
        with self.server() as server:
            remote=RemoteAuth(self.client(server))
            guard=AuthGuard(scope=fx.SCOPE,owner_public=self.f.owner.public_key(),public=self.f.authkey.public_key(),
                            latest=remote.latest,advance=remote.advance,clock=self.clock)
            old=guard.latest();self.assertEqual(old,self.f.auth_receipt)
            self.f.now+=1;state=dict(self.f.state,counter=1,highwater=self.f.now)
            new=guard.advance(old,state);self.assertEqual(guard.latest(),new)
            self.assertEqual(self.f.auth.audit()["sequence"],2)
    def test_actual_mtls_missing_wrong_certificate_and_key_denied(self):
        with self.server() as server:
            for kw in ({"certificate":None},{"certificate":"other"},{"private":Ed25519PrivateKey.generate()},{"server_pin":"f"*64}):
                with self.subTest(kw=list(kw)):
                    with self.assertRaises((OSError,EOFError,ValueError)):RemoteAuth(self.client(server,**kw)).latest(nonce(),self.f.now)
            self.assertEqual(RemoteAuth(self.client(server)).latest("a"*64,self.f.now),self.f.auth.latest("a"*64,self.f.now))
            self.assertEqual(self.f.auth.audit()["sequence"],1)
    def test_actual_mtls_replay_persists_across_server_restart(self):
        path=self.nroot/"restart";ledger=Nonces(path,scope=fx.SCOPE,role="auth",client_public=self.rpc_client.public_key(),create=True)
        raw=canonical({"nonce":"a"*64,"now":self.f.now})
        with self.server(ledger=ledger) as s:self.client(s).call("latest",raw,request_nonce="b"*64)
        ledger=Nonces(path,scope=fx.SCOPE,role="auth",client_public=self.rpc_client.public_key())
        with self.server(ledger=ledger) as s:
            with self.assertRaises((OSError,EOFError,ValueError)):self.client(s).call("latest",raw,request_nonce="b"*64)
            self.client(s).call("latest",raw,request_nonce="c"*64)
    def test_actual_transport_outage_no_cached_fallback(self):
        with self.server() as s:
            remote=RemoteAuth(self.client(s));remote.latest(nonce(),self.f.now)
        with self.assertRaises((OSError,EOFError,ValueError)):remote.latest(nonce(),self.f.now)
        with self.server() as s:self.assertTrue(RemoteAuth(self.client(s)).latest(nonce(),self.f.now))
    def test_signed_payload_scope_and_stale_request_denied(self):
        raw=header_for(scope=fx.SCOPE,role="auth",operation="latest",request_nonce="a"*64,issued_at=self.f.now,payload=b"one",private=self.rpc_client)
        for payload,scope,now in ((b"two",fx.SCOPE,self.f.now),(b"one","f"*64,self.f.now),(b"one",fx.SCOPE,self.f.now+6)):
            with self.assertRaises(ValueError):check_request(raw,payload,scope=scope,role="auth",public=self.rpc_client.public_key(),now=now)
    def test_third_domain_auth_publish_over_actual_mtls(self):
        p,cfg,bridge,pub,rd,pin,projector=self.floor()
        bound=BoundFloor(p,rd,pin)
        native=PublishedAuth(self.f.auth,bound,pub,projector)
        with self.server(handlers=auth_handlers(native)) as server:
            remote=RemoteAuth(self.client(server))
            guard=GuardedAuth(remote,bound,self.clock).guard()
            old=guard.latest();self.f.now+=1
            new=guard.advance(old,dict(self.f.state,counter=1,highwater=self.f.now))
            self.assertEqual(guard.latest(),new)
            self.assertEqual(bridge.invoke("audit")["report"]["sequence"],2)
            with sqlite3.connect(bridge.path) as db:
                saved=" ".join(x[0] for x in db.execute("SELECT projection FROM vf_entries"))
                self.assertNotIn('"pending"',saved);self.assertNotIn('"grant"',saved)
    def test_third_domain_witness_publish_over_actual_mtls(self):
        self.f.start_intel()
        p,cfg,bridge,pub,rd,pin,projector=self.floor("intelligence")
        bound=BoundFloor(p,rd,pin)
        published=PublishedWitness(self.f.w,bound,pub,projector,self.clock)
        with self.server(handlers=witness_handlers(published),role="witness",scope=p.scope) as s:
            remote=RemoteWitness(self.client(s))
            guarded=GuardedWitness(remote,bound,self.clock)
            self.assertTrue(guarded.latest(nonce(),self.f.now))
            candidate=self.f.candidate();self.f.now+=1
            r=remote.advance(candidate,expected=digest(self.f.r),now=self.f.now)
            self.f.f.retain(r)
            anchor=self.f.reader().checkpoint(guarded.latest,self.f.f.latest)
            self.assertEqual(anchor.sequence,2)
            self.assertEqual(bridge.invoke("audit")["report"]["sequence"],2)
    def test_floor_outage_before_commit_and_after_commit_fail_closed(self):
        p,cfg,bridge,pub,rd,pin,projector=self.floor()
        bound=BoundFloor(p,rd,pin);native=PublishedAuth(self.f.auth,bound,pub,projector)
        bridge.available=False
        with self.assertRaises(ValueError):native.advance(digest(self.f.auth_receipt),self.f.state,self.f.now)
        self.assertEqual(self.f.auth.audit()["sequence"],1)
        bridge.available=True;native.latest(nonce(),self.f.now)
        self.f.now+=1;state=dict(self.f.state,highwater=self.f.now,counter=1)
        with patch.object(pub,"request",side_effect=ValueError("lost publication")):
            with self.assertRaises(ValueError):native.advance(digest(self.f.auth_receipt),state,self.f.now)
        self.assertEqual(self.f.auth.audit()["sequence"],2)
        with self.assertRaises(ValueError):native.latest(nonce(),self.f.now)
        # Explicit fixture operator reconciliation of exact native receipt.
        raw=canonical(strict_json(self.f.auth.latest(nonce(),self.f.now))["body"]["receipt"])
        pub.request(p.sign(raw,projector));self.assertTrue(native.latest(nonce(),self.f.now))
    def test_floor_rollback_and_durable_reader_pin(self):
        p,cfg,bridge,pub,rd,pin,projector=self.floor()
        snapshot=bridge.path.read_bytes()
        self.f.auth_step(counter=1);pub.request(p.sign(self.f.auth_receipt,projector))
        bound=BoundFloor(p,rd,pin);bound.require(self.f.auth_receipt)
        # Restored old provider DB is still correctly signed but not current.
        bridge.path.write_bytes(snapshot)
        pin=DurablePin(pin.path,p,bridge.key.public_key())
        with self.assertRaises(ValueError):BoundFloor(p,rd,pin).require(self.f.auth_receipt)
        older=rd.request()
        with self.assertRaisesRegex(ValueError,"rollback"):pin.accept(older)
    def test_floor_authentication_metadata_rollback_and_fork(self):
        p,cfg,bridge,pub,rd,pin,projector=self.floor()
        self.f.auth_step(counter=1);pub.request(p.sign(self.f.auth_receipt,projector))
        good=p.body(self.f.auth_receipt)
        rollback=dict(good,sequence=3,previous=good["receipt_sha256"],receipt_sha256="f"*64,counter=0)
        with self.assertRaisesRegex(ValueError,"rollback"):pub.request(signed(PROJECTION,rollback,projector))
        fork=dict(good,receipt_sha256="e"*64)
        with self.assertRaises(ValueError):pub.request(signed(PROJECTION,fork,projector))
        self.assertEqual(bridge.invoke("audit")["report"]["sequence"],2)
    def test_floor_request_replay_wrong_actor_and_quota_exhaustion(self):
        limits=dict(LIMITS,requests=3)
        p,cfg,bridge,pub,rd,pin,projector=self.floor(limits=limits)
        # A valid reader key cannot authorize a retain action; a valid
        # publisher key cannot impersonate a reader. Neither consumes quota.
        body={"version":1,"scope":p.scope,"role":"auth","action":"retain",
              "nonce":"d"*64,"issued_at":self.f.now,"projection":strict_json(p.sign(self.f.auth_receipt,projector)),
              "key_id":kid(rd.private.public_key())}
        with self.assertRaisesRegex(ValueError,"actor"):bridge.send(signed(FLOOR_REQUEST,body,rd.private))
        body.update(action="latest",projection=None,key_id=kid(pub.private.public_key()))
        with self.assertRaisesRegex(ValueError,"actor"):bridge.send(signed(FLOOR_REQUEST,body,pub.private))
        rd.request(challenge="a"*64)
        with self.assertRaisesRegex(ValueError,"replay"):rd.request(challenge="a"*64)
        rd.request(challenge="b"*64)
        with self.assertRaisesRegex(ValueError,"quota"):rd.request(challenge="c"*64)
        self.assertEqual(bridge.invoke("audit")["report"]["sequence"],1)
        self.f.now+=86400
        self.assertTrue(rd.request())
        self.assertEqual(rd.last_usage["requests"],1)
    def test_floor_missing_history_and_wrong_signer(self):
        p,cfg,bridge,pub,rd,pin,projector=self.floor()
        self.f.auth_step();pub.request(p.sign(self.f.auth_receipt,projector))
        with sqlite3.connect(bridge.path) as db:db.execute("DELETE FROM vf_entries WHERE seq=1")
        with self.assertRaises(ValueError):bridge.invoke("audit")
        old=bridge.key;bridge.key=Ed25519PrivateKey.generate()
        with self.assertRaisesRegex(ValueError,"signer"):rd.request()
        bridge.key=old

class MonitorTests(unittest.TestCase):
    def test_monitor_quota_storage_disagreement_and_stale(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            p=Policy(storage=StoragePolicy(reserve_bytes=1,warning_bytes=2,maximum_archive_bytes=MIB,maximum_parts=100))
            usage=dict(day=1,requests=60,writes=0,reads=0,history_bytes=0)
            limits=dict(requests=100,writes=100,reads=100,history_bytes=100)
            probe=lambda:{"agreement":True,"usage":usage}
            self.assertEqual(inspect(policy=p,root=root,probe=probe,limits=limits,daily_growth=0)["status"],"WARN")
            usage["requests"]=80
            self.assertEqual(inspect(policy=p,root=root,probe=probe,limits=limits,daily_growth=0)["status"],"HOLD")
            self.assertIn("AUTHORITY_UNAVAILABLE_OR_DISAGREES",inspect(policy=p,root=root,probe=lambda:{"agreement":False,"usage":usage},limits=limits,daily_growth=0)["reasons"])
            with patch("phase8_monitor.measure_available",return_value=0):
                self.assertIn("FREE_SPACE_RESERVE",inspect(policy=p,root=root,probe=probe,limits=limits,daily_growth=0)["reasons"])
            t=[0];events=[]
            m=Monitor(policy=p,check=lambda:{"status":"PASS","reasons":[],"warnings":[]},notify=lambda r:events.append(r) or True,clock=lambda:t[0])
            self.assertEqual(m.status()["status"],"HOLD");self.assertEqual(m.tick()["status"],"PASS")
            t[0]=151;self.assertEqual(m.status()["reasons"],["MONITOR_STALE"])
    def test_continuous_monitor_alert_acknowledgment_and_recovery(self):
        p=Policy(interval_s=.001,stale_s=10,repeat_s=1)
        state=[{"status":"HOLD","reasons":["AUTHORITY_UNAVAILABLE_OR_DISAGREES"],"warnings":[]}]
        events=[];ack=[False]
        def notify(r):events.append(r);return ack[0]
        m=Monitor(policy=p,check=lambda:state[0],notify=notify)
        self.assertIn("MONITOR_ALERT_UNACKNOWLEDGED",m.tick()["reasons"])
        ack[0]=True
        m.run(threading.Event(),maximum_ticks=3)
        self.assertEqual(len(events),2)
        state[0]={"status":"PASS","reasons":[],"warnings":[]}
        self.assertEqual(m.tick()["status"],"PASS");self.assertEqual(len(events),3)
