"""Local synthetic capacity and actual rotation crash qualification."""
import copy
import datetime as dt
import multiprocessing as mp
import os
from pathlib import Path
import signal
import tempfile
import unittest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from private_spool import canonical,digest,strict_json
from signed_archive import ZERO,encrypt_backup
from phase6_run import sign_run
from phase7_auth_anchor import AuthAuthority,AuthGuard,REVOKE
from phase7_witness import Trust,History,Witness,Floor,Reader,rotation,signed
from phase7_retention import HOT_ROWS,MAX_SEQUENCE

EPOCH="synthetic-retention-fixture-v1"
VAULT="retention-test-vault"
T=1797260400
SCOPE=digest(b"synthetic-auth-retention-fixture")
def kill():os.kill(os.getpid(),signal.SIGKILL)

class RetentionTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        for n in ("auth","credential","repo","web","witness","floor"):
            (self.root/n).mkdir(mode=0o700)
        self.owner,self.authkey,self.writer,self.wkey,self.fkey=[Ed25519PrivateKey.generate() for _ in range(5)]
        self.trust=Trust(VAULT,EPOCH,self.owner.public_key(),self.wkey.public_key())
        self.now=T
        self.auth_hot=HOT_ROWS;self.intel_hot=HOT_ROWS
        self.auth=None;self.auth_receipt=None;self.state=None
        self.w=self.f=None;self.raw=self.r=self.a=None
    def open_auth(self,create=False):
        return AuthAuthority(self.root/"auth",forbidden_roots=[self.root/"credential",self.root/"repo",self.root/"web"],
            scope=SCOPE,owner_public=self.owner.public_key(),private=self.authkey,create=create,hot_rows=self.auth_hot)
    def start_auth(self,hot=HOT_ROWS):
        self.auth_hot=hot;self.auth=self.open_auth(True)
        self.state={"scope":SCOPE,"counter":0,"revision":1,"revoked":0,"highwater":0,"grant":None,"pending":[]}
        self.auth_receipt=self.auth.advance(ZERO,self.state,self.now)
    def auth_step(self,**updates):
        self.now+=1
        next_state=dict(self.state,highwater=self.now,**updates)
        self.auth_receipt=self.auth.advance(digest(self.auth_receipt),next_state,self.now)
        self.state=next_state
        return self.auth_receipt
    def guard(self):
        return AuthGuard(scope=SCOPE,owner_public=self.owner.public_key(),public=self.authkey.public_key(),
            latest=self.auth.latest,advance=self.auth.advance,clock=lambda:self.now)
    def open_intel(self,create=False):
        wh=History(self.root/"witness",role="witness",vault=VAULT,epoch=EPOCH,create=create,hot_rows=self.intel_hot)
        fh=History(self.root/"floor",role="floor",vault=VAULT,epoch=EPOCH,create=create,hot_rows=self.intel_hot)
        return Witness(wh,self.trust,self.writer.public_key(),self.wkey),Floor(fh,self.trust,self.fkey)
    def start_intel(self,hot=HOT_ROWS):
        self.intel_hot=hot;self.w,self.f=self.open_intel(True)
        self.intel_step()
    def candidate(self):
        return sign_run(self.writer,epoch=EPOCH,previous=self.a,previous_raw=self.raw,
            now=dt.datetime.fromtimestamp(self.now+1,dt.timezone.utc))
    def intel_step(self):
        raw=self.candidate();self.now+=1
        r=self.w.advance(raw,expected=digest(self.r) if self.r is not None else ZERO,now=self.now)
        self.f.retain(r);self.raw,self.r,self.a=raw,r,self.trust.receipt(r)[0]
    def reader(self):
        return Reader(self.trust,self.writer.public_key(),self.fkey.public_key(),lambda:self.now)
    def hot_count(self,authority):
        with authority.connection() as db:return db.execute("SELECT count(*) FROM records").fetchone()[0]
    def actual_kill(self,fn):
        # No live connection is inherited; each operation opens its own DB.
        p=mp.get_context("fork").Process(target=fn)
        p.start();p.join(30)
        if p.is_alive():
            p.kill();p.join(5);self.fail("rotation child timeout")
        self.assertEqual(p.exitcode,-signal.SIGKILL)
        p.close()
    def test_authentication_capacity_beyond_4096(self):
        self.start_auth()
        genesis=self.auth_receipt
        for _ in range(4096):self.auth_step()
        result=self.auth.audit()
        self.assertEqual(result["sequence"],4097)
        self.assertGreater(result["segments"],1)
        self.assertLessEqual(self.hot_count(self.auth),HOT_ROWS)
        self.assertEqual(self.auth.historical(1),genesis)
        self.auth=self.open_auth()
        self.assertEqual(self.guard().latest(),self.auth_receipt)
        self.auth_step()
        self.assertEqual(self.auth.audit()["sequence"],4098)
        print("AUTH_RETENTION_CAPACITY_PASS sequence=4098")
    def test_intelligence_capacity_beyond_256(self):
        self.start_intel()
        genesis=(self.r,self.raw)
        for _ in range(256):self.intel_step()
        self.assertEqual(self.a.sequence,257)
        for authority in (self.w,self.f):
            report=authority.audit()
            self.assertEqual(report["sequence"],257)
            self.assertGreater(report["segments"],1)
            self.assertLessEqual(self.hot_count(authority.history),HOT_ROWS)
        self.assertEqual(self.w.historical(1),(1,*genesis))
        self.assertEqual(self.f.historical(1),(1,genesis[0],None))
        self.w,self.f=self.open_intel()
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest),self.a)
        self.intel_step()
        self.assertEqual(self.a.sequence,258)
        print("INTELLIGENCE_RETENTION_CAPACITY_PASS sequence=258")
    def test_consumed_challenge_and_revocation_survive_rotation(self):
        self.start_auth(4)
        pending={"handle":"a"*64,"token":"b"*64,"intent":"c"*64,"challenge":"d"*64,"expires":self.now+30,"revision":1}
        self.auth_step(pending=[pending]);self.auth_step(pending=[],counter=1)
        for _ in range(8):self.auth_step()
        self.auth=self.open_auth()
        resurrect=dict(self.state,highwater=self.now+1,pending=[dict(pending,expires=self.now+30)])
        with self.assertRaises(ValueError):self.auth.advance(digest(self.auth_receipt),resurrect,self.now+1)
        grant=signed(REVOKE,{"version":1,"action":"REVOKE","scope":SCOPE,"expected_revision":1,"issued_at":self.now},self.owner)
        self.auth_step(revision=2,revoked=1,grant=grant.hex())
        for _ in range(8):self.auth_step()
        self.auth=self.open_auth()
        result=self.auth.audit()
        self.assertEqual(result["issued"],1)
        self.assertEqual(self.guard().receipt(self.guard().latest())["state"],self.state)
        undo=dict(self.state,revision=1,revoked=0,grant=None)
        with self.assertRaises(ValueError):self.auth.advance(digest(self.auth_receipt),undo,self.now)
        with self.auth.connection() as db:db.execute("DELETE FROM issued")
        with self.assertRaisesRegex(ValueError,"issued challenge index mismatch"):self.auth.audit()
        with self.assertRaises(ValueError):self.open_auth()
    def test_archive_payload_and_manifest_tampering_denied(self):
        self.start_auth(4)
        for _ in range(9):self.auth_step()
        with self.auth.connection() as db:
            manifest,payload=db.execute("SELECT manifest,payload FROM retention_segments WHERE idx=1").fetchone()
            db.execute("UPDATE retention_segments SET payload=? WHERE idx=1",(payload[:-1]+bytes([payload[-1]^1]),))
        with self.assertRaises(ValueError):self.auth.audit()
        with self.assertRaises(ValueError):self.open_auth()
        with self.auth.connection() as db:
            db.execute("UPDATE retention_segments SET payload=? WHERE idx=1",(payload,))
            forged=strict_json(manifest);forged["body"]["raw_bytes"]+=1
            db.execute("UPDATE retention_segments SET manifest=? WHERE idx=1",(canonical(forged),))
        with self.assertRaises(ValueError):self.auth.audit()
    def test_missing_segment_and_role_substitution_denied(self):
        self.start_intel(4)
        for _ in range(6):self.intel_step()
        with self.w.history.connection() as db:
            segment=db.execute("SELECT idx,first_seq,last_seq,manifest,payload FROM retention_segments WHERE idx=1").fetchone()
        with self.f.history.connection() as db:
            db.execute("UPDATE retention_segments SET manifest=?,payload=? WHERE idx=1",(segment[3],segment[4]))
        with self.assertRaises(ValueError):self.f.audit()
        with self.w.history.connection() as db:db.execute("DELETE FROM retention_segments WHERE idx=1")
        with self.assertRaises(ValueError):self.w.latest("a"*64,self.now)
        with self.assertRaises(ValueError):self.open_intel()
    def test_historical_archive_recovery_and_key_rotation(self):
        self.start_intel(4)
        oldraw,oldanchor=self.raw,self.a
        for _ in range(5):self.intel_step()
        previous=self.r
        new=Ed25519PrivateKey.generate()
        self.trust=self.trust.rotate(rotation(self.owner,self.trust,previous,new.public_key()),previous)
        self.wkey=new
        self.w,self.f=self.open_intel()
        for _ in range(6):self.intel_step()
        self.w,self.f=self.open_intel()
        self.assertEqual(self.w.historical(1)[2],oldraw)
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest),self.a)
        key=os.urandom(32)
        old=encrypt_backup(oldraw,self.writer.public_key(),oldanchor,key)
        latest=encrypt_backup(self.raw,self.writer.public_key(),self.a,key)
        with self.assertRaises(ValueError):self.reader().recover(old,key,self.w.latest,self.f.latest)
        self.assertEqual(self.reader().recover(latest,key,self.w.latest,self.f.latest),self.raw)
    def test_auth_rotation_actual_sigkill(self):
        self.start_auth(2);self.auth_step()
        prior=self.auth_receipt
        for hook in ("before_archive_delete","before_commit","after_commit"):
            self.now+=1
            state=dict(self.state,highwater=self.now)
            self.actual_kill(lambda:self.auth.advance(digest(prior),state,self.now,**{hook:kill}))
            self.auth=self.open_auth()
            report=self.auth.audit()
            if hook!="after_commit":
                self.assertEqual((report["sequence"],report["segments"]),(2,0))
                self.assertEqual(self.guard().latest(),prior)
            else:
                self.assertEqual((report["sequence"],report["segments"]),(3,1))
                self.assertEqual(self.guard().receipt(self.guard().latest())["state"],state)
        print("AUTH_RETENTION_REAL_SIGKILL_PASS boundaries=3")
    def test_witness_and_floor_rotation_actual_sigkill(self):
        self.start_intel(2);self.intel_step()
        previous=self.r;raw=self.candidate();self.now+=1
        for hook in ("before_archive_delete","before_commit","after_commit"):
            self.actual_kill(lambda:self.w.advance(raw,expected=digest(previous),now=self.now,**{hook:kill}))
            self.w,self.f=self.open_intel()
            report=self.w.audit()
            self.assertEqual((report["sequence"],report["segments"]), (3,1) if hook=="after_commit" else (2,0))
        receipt=self.w.historical(3)[1]
        with self.assertRaises(ValueError):self.reader().checkpoint(self.w.latest,self.f.latest)
        for hook in ("before_archive_delete","before_commit","after_commit"):
            self.actual_kill(lambda:self.f.retain(receipt,**{hook:kill}))
            self.w,self.f=self.open_intel()
            report=self.f.audit()
            self.assertEqual((report["sequence"],report["segments"]), (3,1) if hook=="after_commit" else (2,0))
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest).bundle_sha256,digest(raw))
        self.assertEqual(self.w.historical(2)[1],previous)
        print("WITNESS_FLOOR_RETENTION_REAL_SIGKILL_PASS boundaries=6")
