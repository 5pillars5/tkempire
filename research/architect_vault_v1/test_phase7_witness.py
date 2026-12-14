import datetime as dt
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization
from private_spool import digest,strict_json,canonical
from signed_archive import ZERO,encrypt_backup
from phase6_run import sign_run
from phase7_witness import Trust,History,Witness,Floor,Reader,rotation,nonce,check_latest,RECEIPT,signed,kid

EPOCH="synthetic-phase7-epoch-12345"
VAULT="fixture-vault"
AT=dt.datetime(2026,12,14,15,0,tzinfo=dt.timezone.utc)
T=int(AT.timestamp())

class WitnessTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.wroot=self.root/"witness";self.wroot.mkdir(mode=0o700)
        self.froot=self.root/"floor";self.froot.mkdir(mode=0o700)
        self.owner=Ed25519PrivateKey.generate();self.wkey=Ed25519PrivateKey.generate()
        self.fkey=Ed25519PrivateKey.generate();self.writer=Ed25519PrivateKey.generate()
        self.trust=Trust(VAULT,EPOCH,self.owner.public_key(),self.wkey.public_key())
        self.wh=History(self.wroot,role="witness",vault=VAULT,epoch=EPOCH,create=True)
        self.fh=History(self.froot,role="floor",vault=VAULT,epoch=EPOCH,create=True)
        self.w=Witness(self.wh,self.trust,self.writer.public_key(),self.wkey)
        self.f=Floor(self.fh,self.trust,self.fkey)
        self.clock=T
        self.raw=self.make()
        self.r=self.w.advance(self.raw,expected=ZERO,now=T)
        self.f.retain(self.r)
        self.a=self.trust.receipt(self.r)[0]
    def reader(self):
        return Reader(self.trust,self.writer.public_key(),self.fkey.public_key(),lambda:self.clock)
    def make(self,prior=None,raw=None,seconds=0,failures=()):
        return sign_run(self.writer,epoch=EPOCH,previous=prior,previous_raw=raw,
                        now=AT+dt.timedelta(seconds=seconds),failures=failures)
    def next(self,retain=True):
        self.clock=T+1
        raw=self.make(self.a,self.raw,seconds=1)
        r=self.w.advance(raw,expected=digest(self.r),now=self.clock)
        if retain:self.f.retain(r)
        return raw,r
    def test_dual_latest_and_exact_signed_bundle(self):
        g=self.reader().read(self.raw,self.w.latest,self.f.latest)
        self.assertEqual(g["mode"],"SYNTHETIC_ONLY")
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest),self.a)
    def test_lost_reply_idempotent_retry(self):
        raw,r=self.next(False)
        retry=self.w.advance(raw,expected=digest(self.r),now=self.clock+1)
        self.assertEqual(retry,r)
        self.assertEqual(self.wh.latest()[0],2)
        self.f.retain(r);self.f.retain(r)
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest).sequence,2)
    def test_witness_floor_lag_and_unavailability(self):
        raw,r=self.next(False)
        reader=self.reader()
        with self.assertRaisesRegex(ValueError,"floor disagreement"):reader.read(raw,self.w.latest,self.f.latest)
        def offline(*args):raise OSError("fixture outage")
        with self.assertRaises(OSError):reader.read(raw,self.w.latest,offline)
        self.f.retain(r)
        self.assertEqual(reader.checkpoint(self.w.latest,self.f.latest).sequence,2)
    def test_whole_vault_rollback_fresh_reader_denied(self):
        raw,r=self.next()
        # A new reader with no local high-water state models a restored VPS.
        with self.assertRaises(ValueError):self.reader().read(self.raw,self.w.latest,self.f.latest)
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest).bundle_sha256,digest(raw))
    def test_witness_database_rollback_detected_by_independent_floor(self):
        old=self.wh.path.read_bytes()
        raw,r=self.next()
        self.wh.path.write_bytes(old)
        reopened=Witness(History(self.wroot,role="witness",vault=VAULT,epoch=EPOCH),
                         self.trust,self.writer.public_key(),self.wkey)
        self.assertEqual(reopened.history.latest()[0],1)
        with self.assertRaisesRegex(ValueError,"floor disagreement"):self.reader().read(self.raw,reopened.latest,self.f.latest)
    def test_floor_database_rollback_detected(self):
        old=self.fh.path.read_bytes()
        raw,r=self.next()
        self.fh.path.write_bytes(old)
        with self.assertRaisesRegex(ValueError,"floor disagreement"):self.reader().read(raw,self.w.latest,self.f.latest)
    def test_nonce_replay_and_response_age(self):
        challenge=nonce();old=self.w.latest(challenge,T)
        with self.assertRaises(ValueError):check_latest(self.trust,"witness",old,nonce(),T)
        with self.assertRaises(ValueError):check_latest(self.trust,"witness",old,challenge,T+6)
        with self.assertRaises(ValueError):self.reader().checkpoint(lambda *args:old,self.f.latest)
    def test_forged_response_and_role_swap(self):
        def forge(challenge,now):
            obj=strict_json(self.w.latest(challenge,now))
            obj["body"]["issued_at"]+=1
            return canonical(obj)
        with self.assertRaises(ValueError):self.reader().checkpoint(forge,self.f.latest)
        with self.assertRaises(ValueError):self.reader().checkpoint(self.f.latest,self.w.latest)
    def test_cas_fork_and_floor_chain_denied(self):
        raw,r=self.next()
        alternate=self.make(self.a,self.raw,seconds=2)
        with self.assertRaises(ValueError):self.w.advance(alternate,expected=digest(self.r),now=T+2)
        with self.assertRaises(ValueError):self.f.retain(self.r)
    def test_concurrent_cas_one_winner(self):
        candidates=[self.make(self.a,self.raw,seconds=x) for x in (1,2)]
        def run(raw):
            try:return self.w.advance(raw,expected=digest(self.r),now=T+2)
            except ValueError:return None
        with ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(run,candidates))
        self.assertEqual(sum(x is not None for x in results),1)
        self.assertEqual(self.wh.latest()[0],2)
    def test_owner_authorized_rotation_and_retired_key(self):
        new=Ed25519PrivateKey.generate()
        grant=rotation(self.owner,self.trust,self.r,new.public_key())
        with self.assertRaises(ValueError):self.trust.rotate(rotation(self.writer,self.trust,self.r,new.public_key()),self.r)
        self.trust=self.trust.rotate(grant,self.r)
        raw=self.make(self.a,self.raw,seconds=1)
        self.clock=T+1
        old_w=Witness(self.wh,self.trust,self.writer.public_key(),self.wkey)
        with self.assertRaises(ValueError):old_w.advance(raw,expected=digest(self.r),now=self.clock)
        self.w=Witness(self.wh,self.trust,self.writer.public_key(),new)
        self.f=Floor(self.fh,self.trust,self.fkey)
        receipt=self.w.advance(raw,expected=digest(self.r),now=self.clock)
        self.f.retain(receipt)
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest).sequence,2)
        with self.assertRaises(ValueError):old_w.latest(nonce(),self.clock)
        body=strict_json(receipt)["body"];body["key_id"]=kid(self.wkey.public_key())
        with self.assertRaises(ValueError):self.trust.receipt(signed(RECEIPT,body,self.wkey))
    def test_recovery_requires_latest_anchor_and_key(self):
        key=os.urandom(32)
        old=encrypt_backup(self.raw,self.writer.public_key(),self.a,key)
        raw,r=self.next()
        a=self.trust.receipt(r)[0]
        latest=encrypt_backup(raw,self.writer.public_key(),a,key)
        with self.assertRaises(ValueError):self.reader().recover(old,key,self.w.latest,self.f.latest)
        with self.assertRaises(ValueError):self.reader().recover(latest,os.urandom(32),self.w.latest,self.f.latest)
        self.assertEqual(self.reader().recover(latest,key,self.w.latest,self.f.latest),raw)
    def test_missing_history_never_bootstraps(self):
        self.wh.path.unlink()
        with self.assertRaises((OSError,ValueError)):History(self.wroot,role="witness",vault=VAULT,epoch=EPOCH)
    def test_actual_witness_process_kill_before_and_after_commit(self):
        raw=self.make(self.a,self.raw,seconds=1)
        # Keys and payload are invented fixture material in a private temp dir.
        root=self.root/"child";root.mkdir(mode=0o700)
        def save(name,data):
            p=root/name;p.write_bytes(data);p.chmod(0o600)
        for name,key in (("owner",self.owner),("witness",self.wkey),("writer",self.writer)):
            save(name,key.private_bytes(serialization.Encoding.Raw,serialization.PrivateFormat.Raw,serialization.NoEncryption()))
        save("raw",raw)
        code="""import os,signal,sys
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from phase7_witness import History,Trust,Witness
p=Path(sys.argv[1])
def key(n):return Ed25519PrivateKey.from_private_bytes((p/n).read_bytes())
trust=Trust(sys.argv[3],sys.argv[4],key('owner').public_key(),key('witness').public_key())
h=History(Path(sys.argv[2]),role='witness',vault=sys.argv[3],epoch=sys.argv[4])
w=Witness(h,trust,key('writer').public_key(),key('witness'))
def kill():os.kill(os.getpid(),signal.SIGKILL)
w.advance((p/'raw').read_bytes(),expected=sys.argv[5],now=int(sys.argv[6]),**{sys.argv[7]:kill})
"""
        env=dict(os.environ,PYTHONPATH=str(Path(__file__).resolve().parent))
        def crash(phase):
            result=subprocess.run([sys.executable,"-B","-c",code,str(root),str(self.wroot),VAULT,EPOCH,digest(self.r),str(T+1),phase],env=env,capture_output=True,timeout=20)
            self.assertEqual(result.returncode,-signal.SIGKILL,result.stderr.decode())
        crash("before_commit")
        self.assertEqual(self.wh.latest()[0],1)
        crash("after_commit")
        seq,receipt,saved=self.wh.latest()
        self.assertEqual((seq,saved),(2,raw))
        self.clock=T+1
        with self.assertRaises(ValueError):self.reader().checkpoint(self.w.latest,self.f.latest)
        self.f.retain(receipt)
        self.assertEqual(self.reader().checkpoint(self.w.latest,self.f.latest).sequence,2)
