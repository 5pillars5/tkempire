"""Encrypted portable history regression tests; synthetic credentials only."""
import os
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import test_phase7_retention as fixtures
from private_spool import canonical,digest,strict_json
from phase7_auth_anchor import REVOKE
from phase7_witness import signed
from phase7_encrypted_export import PublicAudit,export_history,restore_history,CAT_NAME,CATALOG
from phase7_capacity import StoragePolicy,evaluate,measure_tree,measured_growth,MIB

POLICY=StoragePolicy(reserve_bytes=MIB,warning_bytes=2*MIB,maximum_archive_bytes=256*MIB,maximum_parts=10000)

class EncryptedHistoryTests(unittest.TestCase):
    def setUp(self):
        self.fx=fixtures.RetentionTests("test_authentication_capacity_beyond_4096")
        self.addCleanup(self.fx.doCleanups);self.fx.setUp()
        self.root=self.fx.root
        self.signer=Ed25519PrivateKey.generate();self.key=os.urandom(32)
        self.forbidden=[self.root/n for n in ("auth","credential","repo","web","witness","floor")]
        self.n=0
    def fresh(self):
        self.n+=1
        p=self.root/("scratch-"+str(self.n));p.mkdir(mode=0o700)
        return p
    def auth_fixture(self):
        f=self.fx;f.start_auth(4)
        pending={"handle":"a"*64,"token":"b"*64,"intent":"c"*64,"challenge":"d"*64,"expires":f.now+30,"revision":1}
        f.auth_step(pending=[pending]);f.auth_step(pending=[],counter=1)
        for _ in range(4):f.auth_step()
        grant=signed(REVOKE,{"version":1,"action":"REVOKE","scope":fixtures.SCOPE,"expected_revision":1,"issued_at":f.now},f.owner)
        f.auth_step(revision=2,revoked=1,grant=grant.hex())
        for _ in range(4):f.auth_step()
        audit=PublicAudit(role="auth",scope=fixtures.SCOPE,hot_rows=4,owner=f.owner.public_key(),auth_public=f.authkey.public_key())
        return audit
    def intel_fixture(self):
        f=self.fx;f.start_intel(4)
        for _ in range(7):f.intel_step()
        return [PublicAudit(role=role,scope=digest(canonical([role,fixtures.VAULT,fixtures.EPOCH])),
            hot_rows=4,trust=f.trust,writer=f.writer.public_key(),floor_public=f.fkey.public_key()) for role in ("witness","floor")]
    def authority(self,audit):
        f=self.fx
        return f.auth if audit.role=="auth" else (f.w.history if audit.role=="witness" else f.f.history)
    def pin(self,audit):
        f=self.fx
        if audit.role=="auth":
            raw=f.guard().latest()
            return f.guard().receipt(raw)["sequence"],digest(raw)
        anchor=f.reader().checkpoint(f.w.latest,f.f.latest)
        raw=f.w.historical(anchor.sequence)[1]
        return anchor.sequence,digest(raw)
    def export(self,audit,**kw):
        d=self.fresh();seq,tip=self.pin(audit)
        args=dict(directory=d,forbidden=self.forbidden,key=self.key,export_signer=self.signer,
                  expected_sequence=seq,expected_tip=tip,policy=POLICY)
        args.update(kw)
        with self.authority(audit).connection() as db:
            db.execute("BEGIN")
            pin=export_history(db,audit,**args)
        return d,pin
    def restore(self,audit,d,pin,*,destination=None,**kw):
        out=destination or self.fresh()
        args=dict(directory=d,destination=out,forbidden=self.forbidden,key=self.key,export_public=self.signer.public_key(),
                  expected_catalog=pin["catalog_sha256"],expected_sequence=pin["sequence"],expected_tip=pin["tip_sha256"],policy=POLICY)
        args.update(kw)
        result=restore_history(audit,**args)
        return out,result
    def check_restored(self,audit,d,pin,out,report):
        self.assertEqual(report["sequence"],pin["sequence"])
        self.assertEqual(report["tip_sha256"],pin["tip_sha256"])
        self.assertEqual(strict_json((out/"VERIFIED.json").read_bytes())["report"],report)
        self.assertEqual((out/"recovered.sqlite").stat().st_mode&0o777,0o600)
        with sqlite3.connect(out/"recovered.sqlite") as db:
            self.assertEqual(audit.audit(db),report)
            self.assertFalse(db.execute("SELECT name FROM sqlite_master WHERE name IN ('config','scope')").fetchall())
            if audit.role=="auth":
                self.assertEqual(db.execute("SELECT handle FROM issued").fetchall(),[("a"*64,)])
                last=db.execute("SELECT receipt FROM records ORDER BY seq DESC LIMIT 1").fetchone()[0]
                state=self.fx.guard().receipt(last)["state"]
                self.assertEqual((state["counter"],state["revoked"],state["revision"]),(1,1,2))
        for part in d.glob("part-*.bin"):
            raw=part.read_bytes()
            self.assertTrue(raw.startswith(b"VRE1"))
            self.assertNotIn(b'"challenge"',raw)
            self.assertEqual(part.stat().st_mode&0o777,0o600)
    def test_auth_export_recovery_rebuilds_consumed_index_and_revocation(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        out,report=self.restore(audit,d,pin)
        self.assertGreater(report["segments"],0)
        self.check_restored(audit,d,pin,out,report)
    def test_witness_and_floor_export_recovery(self):
        for audit in self.intel_fixture():
            d,pin=self.export(audit);out,report=self.restore(audit,d,pin)
            self.check_restored(audit,d,pin,out,report)
            self.assertGreater(report["segments"],0)
    def test_wrong_encryption_and_export_signing_keys_denied(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        for kw in ({"key":os.urandom(32)},{"export_public":Ed25519PrivateKey.generate().public_key()}):
            out=self.fresh()
            with self.assertRaises(ValueError):self.restore(audit,d,pin,destination=out,**kw)
            self.assertFalse((out/"VERIFIED.json").exists())
    def test_ciphertext_tampering_denied(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        part=d/"part-00000001.bin";raw=part.read_bytes();part.write_bytes(raw[:-1]+bytes([raw[-1]^1]))
        out=self.fresh()
        with self.assertRaises(ValueError):self.restore(audit,d,pin,destination=out)
        self.assertFalse((out/"VERIFIED.json").exists())
    def test_part_swap_and_missing_part_denied(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        a,b=d/"part-00000001.bin",d/"part-00000002.bin"
        x,y=a.read_bytes(),b.read_bytes();a.write_bytes(y);b.write_bytes(x)
        with self.assertRaises(ValueError):self.restore(audit,d,pin)
        a.write_bytes(x);b.unlink()
        with self.assertRaises(ValueError):self.restore(audit,d,pin)
    def test_catalog_tampering_and_external_pin_required(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        path=d/CAT_NAME;raw=path.read_bytes()
        with self.assertRaises(ValueError):self.restore(audit,d,pin,expected_catalog="0"*64)
        catalog=strict_json(raw);catalog["body"]["cipher_bytes"]+=1
        path.write_bytes(canonical(catalog))
        with self.assertRaises(ValueError):self.restore(audit,d,pin,expected_catalog=digest(path.read_bytes()))
    def test_correctly_resigned_stale_catalog_rejected_by_latest_tip(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        self.fx.auth_step();seq,tip=self.pin(audit)
        # Even a genuine older catalog cannot be restored against the new tip.
        with self.assertRaises(ValueError):self.restore(audit,d,pin,expected_sequence=seq,expected_tip=tip)
        body=strict_json((d/CAT_NAME).read_bytes())["body"]
        body["report"]["sequence"]=seq;body["report"]["tip_sha256"]=tip
        forged=signed(CATALOG,body,self.signer);(d/CAT_NAME).write_bytes(forged)
        with self.assertRaises(ValueError):self.restore(audit,d,pin,expected_catalog=digest(forged),expected_sequence=seq,expected_tip=tip)
    def test_export_rejects_wrong_external_tip_and_native_signer(self):
        audit=self.auth_fixture()
        with self.assertRaises(ValueError):self.export(audit,expected_tip="f"*64)
        with self.assertRaises(ValueError):self.export(audit,export_signer=self.fx.authkey)
    def test_cross_authority_and_unsafe_destinations_denied(self):
        witness,floor=self.intel_fixture();d,pin=self.export(witness)
        with self.assertRaises(ValueError):self.restore(floor,d,pin)
        with self.assertRaises(ValueError):self.restore(witness,d,pin,destination=self.fx.w.history.root)
        out=self.fresh();(out/"existing").write_bytes(b"keep")
        with self.assertRaises(ValueError):self.restore(witness,d,pin,destination=out)
        self.assertEqual((out/"existing").read_bytes(),b"keep")
    def test_symlink_and_public_permissions_denied(self):
        audit=self.auth_fixture();d,pin=self.export(audit)
        path=d/"part-00000001.bin";raw=path.read_bytes()
        path.chmod(0o644)
        with self.assertRaises(ValueError):self.restore(audit,d,pin)
        path.unlink();target=self.fresh()/"target";target.write_bytes(raw);target.chmod(0o600);path.symlink_to(target)
        with self.assertRaises((ValueError,OSError)):self.restore(audit,d,pin)
    def test_storage_hold_during_export_and_recovery(self):
        audit=self.auth_fixture()
        with patch("phase7_encrypted_export.measure_available",return_value=0):
            with self.assertRaisesRegex(ValueError,"storage HOLD"):self.export(audit)
        d,pin=self.export(audit);out=self.fresh()
        with patch("phase7_encrypted_export.measure_available",return_value=0):
            with self.assertRaisesRegex(ValueError,"storage HOLD"):self.restore(audit,d,pin,destination=out)
        self.assertFalse((out/"VERIFIED.json").exists())
        tiny=StoragePolicy(reserve_bytes=1,warning_bytes=2,maximum_archive_bytes=128,maximum_parts=4)
        with self.assertRaisesRegex(ValueError,"storage HOLD"):self.export(audit,policy=tiny)
        self.assertEqual(self.fx.auth.audit()["sequence"],pin["sequence"])

class CapacityTests(unittest.TestCase):
    def test_alarm_and_reserve_exact_boundaries(self):
        p=StoragePolicy(reserve_bytes=20,warning_bytes=50,maximum_archive_bytes=100,maximum_parts=10,minimum_recovery_days=7)
        def check(**kw):
            args=dict(policy=p,available=1000,archive_bytes=0,parts=0);args.update(kw)
            return evaluate(**args)
        self.assertEqual(check()["status"],"PASS")
        self.assertEqual(check(available=50)["status"],"WARN")
        self.assertEqual(check(available=20)["status"],"WARN")
        self.assertIn("FREE_SPACE_RESERVE",check(available=20,planned_bytes=1)["reasons"])
        self.assertEqual(check(archive_bytes=80,parts=8)["status"],"WARN")
        self.assertEqual(check(archive_bytes=100,parts=10)["status"],"WARN")
        self.assertIn("RETENTION_BUDGET",check(archive_bytes=100,planned_bytes=1)["reasons"])
        self.assertIn("EXPORT_PART_BUDGET",check(parts=10,planned_parts=1)["reasons"])
        self.assertEqual(check(archive_bytes=30,daily_growth=10)["days_to_limit"],7)
        r=check(archive_bytes=31,daily_growth=10)
        self.assertIn("RECOVERY_HORIZON",r["reasons"]);self.assertFalse(r["prune_authorized"])
    def test_capacity_invalid_inputs_and_growth_ordering(self):
        p=StoragePolicy()
        for bad in (-1,True,1.5):
            with self.assertRaises(ValueError):evaluate(policy=p,available=bad,archive_bytes=0,parts=0)
        a={"sequence":1,"logical_bytes":10,"allocated_bytes":20,"elapsed_s":0}
        b={"sequence":11,"logical_bytes":110,"allocated_bytes":220,"elapsed_s":1}
        self.assertEqual(measured_growth([a,b])["allocated_bytes_per_record"],20)
        with self.assertRaises(ValueError):measured_growth([b,a])
